/**
 * One region's WorkBuddy runtime stack: credential store + upstream client +
 * model catalog + the account-pool routing used by both the local gateway and
 * the MCP server.
 *
 * Ported from dsh-connect-workbuddy (MIT) and trimmed to what a Qoder plugin
 * needs: no DSH context, no settings UI, no HTTP routes of its own. The heavy
 * protocol work (headers, fingerprints, encrypted credentials, token refresh,
 * CN gateway fallback, catalog parsing) lives in the ported modules; this file
 * only wires them together and owns the request-time failover loop.
 *
 * @module qoder-connect-workbuddy/stack
 */

import {
  WorkBuddyCredentialStore,
  preferredAccountName,
  workbuddyAccountId,
  type WorkBuddyAccountChoice,
  type WorkBuddyCredential,
} from './auth.ts'
import { WorkBuddyCatalog, deriveCatalog, type WorkBuddyModelInfo } from './catalog.ts'
import { readCatalogCacheSync, saveCatalogCache } from './catalog-store.ts'
import { bumpUsageStats } from './stats-store.ts'
import { clearAccountProbes, recordAccountProbe, removeAccountProbe } from './probe-store.ts'
import { outcomeOfFailure } from './probe.ts'
import {
  MODEL_BUSY_COOLDOWN_MS,
  POOL_UNKNOWN_COOLDOWN_MS,
  rankPool,
  type WorkBuddyPoolAccount,
  type WorkBuddyPoolCredits,
  type WorkBuddyPoolMember,
  type WorkBuddyPoolProbe,
} from './account-pool.ts'
import {
  WorkBuddyUpstreamClient,
  channelGateMemberOf,
  classifyUpstreamError,
  declaredTools,
  describeProvenance,
  forceNeutralHead,
  forceSystemHead,
  perturbChannelFingerprints,
  type UpstreamErrorKind,
  type WorkBuddyChatResult,
  type WorkBuddyCredits,
  type WorkBuddyRegion,
} from './upstream.ts'
import type { WorkBuddyDeviceProfileLookup } from './device-profile.ts'
import type { WorkBuddyRegionConfig } from './config.ts'
import { createCascadeGuard, pauseFailureMessage, type CascadeGuard, type CascadePause } from './cascade-guard.ts'
import { businessCodeOf } from './upstream.ts'
import { parseUpstreamResetAt } from './probe.ts'
import { CREDITS_TTL_MS } from './constants.ts'

/** Minimal logger surface; never writes to stdout (reserved for the MCP protocol). */
export interface StackLogger {
  info?(message: string): void
  warn(message: string): void
  error(message: string): void
}

/** Delay between two account attempts: the upstream's 6004 limit is volume-based. */
export const FAILOVER_ACCOUNT_GAP_MS = 2_000
/** How long a credits reading is reused while ranking the pool. */
const CREDITS_FRESH_MS = CREDITS_TTL_MS

/** One account as the CLI / MCP presents it (token-free). */
export interface RegionAccountRow {
  id: string
  name: string
  source: string
  owner?: WorkBuddyAccountChoice['credentialOwner']
  domain: string
  enterprise: boolean
  selected: boolean
  expiresAtMs: number
  issuedAtMs?: number
}

/** One model as the gateway / MCP presents it. */
export interface RegionModelRow {
  id: string
  name: string
  /** `name · xN` when the upstream published a multiplier. */
  displayName: string
  creditMultiplier?: number
  contextWindow: number
  maxTokens: number
  supportsImages: boolean
  supportsToolCall: boolean
  reasoning?: WorkBuddyModelInfo['reasoning']
  region: WorkBuddyRegion
}

/** A successful chat attempt: the live upstream SSE response plus who answered. */
export interface ChatSuccess {
  ok: true
  response: Response
  credential: WorkBuddyCredential
  accountId: string
  /** Account name the request STARTED on, when the pool failed over. */
  switchedFrom?: string
  switchedBecause?: string
  attempts: number
}

/** A failed chat attempt (all candidates exhausted or a non-failover error). */
export interface ChatFailure {
  ok: false
  result: Extract<WorkBuddyChatResult, { ok: false }>
  attempts: number
  triedAccountIds: string[]
}

export type ChatOutcome = ChatSuccess | ChatFailure

/** No local account could serve this region. */
export class WorkBuddyNoAccountError extends Error {
  readonly code = 'WORKBUDDY_NO_ACCOUNT'
  readonly region: WorkBuddyRegion
  constructor(region: WorkBuddyRegion, detail?: string) {
    super(detail ?? 'no WorkBuddy account is signed in. Run: qoder-connect-workbuddy login (or use the WorkBuddy panel → 账号 → + 登录多账号)')
    this.name = 'WorkBuddyNoAccountError'
    this.region = region
  }
}

/** The pool has accounts, but none may be billed right now (all excluded). */
export class WorkBuddyPoolExhaustedError extends Error {
  readonly code = 'WORKBUDDY_POOL_EXHAUSTED'
  readonly region: WorkBuddyRegion
  constructor(region: WorkBuddyRegion, reasons: readonly string[]) {
    super(`no WorkBuddy account in the ${region} pool is available right now${reasons.length === 0 ? '' : ` (${reasons.join('; ')})`}`)
    this.name = 'WorkBuddyPoolExhaustedError'
    this.region = region
  }
}

/** Whether another ACCOUNT is worth trying after this failure kind. */
export function isFailoverWorthy(kind: UpstreamErrorKind): boolean {
  // Same rule as the reference shim's `isFailoverWorthy`: account-scoped
  // failures rotate; request/model facts (4xx parameters, busy model, plan
  // tier, channel gate, queue, edge gateway auth, retired model id) do not.
  return kind !== 'client' && kind !== 'model_busy' && kind !== 'model_tier' && kind !== 'channel_reject'
    && kind !== 'model_queue' && kind !== 'gateway_auth' && kind !== 'model_not_found'
}

/** Build the display name a Qoder model list shows (`GLM-5.3 · x0.79`). */
export function modelDisplayName(model: Pick<WorkBuddyModelInfo, 'name' | 'creditMultiplier'>): string {
  if (model.creditMultiplier === undefined) return model.name
  return `${model.name} · x${model.creditMultiplier}`
}

export function toModelRow(model: WorkBuddyModelInfo, region: WorkBuddyRegion): RegionModelRow {
  return {
    id: model.id,
    name: model.name,
    displayName: modelDisplayName(model),
    ...model.creditMultiplier === undefined ? {} : { creditMultiplier: model.creditMultiplier },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    supportsImages: model.supportsImages,
    supportsToolCall: model.supportsToolCall,
    ...model.reasoning === undefined ? {} : { reasoning: model.reasoning },
    region,
  }
}

/** Settings this stack needs besides the per-region config. */
export interface StackOptions {
  region: WorkBuddyRegion
  logger?: StackLogger
  request?: {
    usageIdentity?: boolean
    wireProfile?: 'balanced' | 'conservative'
    channelPerturbation?: 'off' | 'failure' | 'always'
  }
  /** Legacy fallback for the pool policy when regionConfig.pool is absent. */
  pool?: { enabled?: boolean; creditFloor?: number; order?: readonly string[]; mode?: 'auto' | 'manual'; selected?: readonly string[]; cascadeGuard?: boolean; autoWaitForReset?: boolean }
  /** Region switch + explicit selection + this region's pool/automation preferences. */
  regionConfig?: WorkBuddyRegionConfig
  /** Whether renewable credentials inside the early-refresh window may refresh (live read). */
  earlyRefreshEnabled?: () => boolean
  catalogTtlMs?: number
  /** Gap between two account attempts (default FAILOVER_ACCOUNT_GAP_MS; tests may shorten). */
  failoverGapMs?: number
  /** Test seams. */
  store?: WorkBuddyCredentialStore
  client?: WorkBuddyUpstreamClient
  catalog?: WorkBuddyCatalog
  deviceProfiles?: WorkBuddyDeviceProfileLookup
  /** Test seam for the cascade guard sidecar. */
  cascadeGuard?: CascadeGuard
}

export class WorkBuddyStack {
  readonly region: WorkBuddyRegion
  readonly client: WorkBuddyUpstreamClient
  readonly store: WorkBuddyCredentialStore
  readonly catalog: WorkBuddyCatalog

  private readonly logger: StackLogger
  private readonly channelPerturbation: 'off' | 'failure' | 'always'
  private poolEnabled: boolean
  private creditFloor: number
  private poolOrder: readonly string[] | undefined
  private poolMode: 'auto' | 'manual'
  private poolSelected: readonly string[] | undefined
  private poolCascadeGuard: boolean
  private poolAutoWaitForReset: boolean
  private readonly guard: CascadeGuard
  private regionConfig: WorkBuddyRegionConfig
  private readonly catalogTtlMs: number
  private readonly failoverGapMs: number

  /** In-memory probes: enough for cooldown-aware routing for this process lifetime. */
  private readonly probes = new Map<string, WorkBuddyPoolProbe & { status?: string; statusAtMs?: number }>()
  private readonly credits = new Map<string, { atMs: number; value: WorkBuddyCredits }>()
  private catalogFetchedAtMs = 0
  private catalogInFlight: Promise<void> | undefined
  private catalogError: string | undefined
  /** Learned channel-gate state (see the reference shim for the rationale). */
  private channelNeedsSystemHead = false
  private channelNeedsPerturbation = false
  /** In-memory request counters for the panel's 统计 tab. */
  readonly stats = {
    requests: 0,
    successes: 0,
    failures: 0,
    failovers: 0,
    credits: 0,
    byModel: new Map<string, { requests: number; credits: number }>(),
  }

  constructor(options: StackOptions) {
    this.region = options.region
    this.logger = options.logger ?? { warn: () => undefined, error: () => undefined }
    this.channelPerturbation = options.request?.channelPerturbation ?? 'failure'
    this.guard = options.cascadeGuard ?? createCascadeGuard({ warn: text => this.logger.warn(text) })
    const regionConfig: WorkBuddyRegionConfig = options.regionConfig ?? {
      enabled: true,
      pool: {
        enabled: options.pool?.enabled !== false,
        creditFloor: options.pool?.creditFloor ?? 0,
        mode: options.pool?.mode === 'manual' ? 'manual' : 'auto',
        ...options.pool?.order === undefined ? {} : { order: [...options.pool.order] },
        ...options.pool?.selected === undefined ? {} : { selected: [...options.pool.selected] },
      },
      autoCheckin: false,
      growthRedeem: false,
      growthActivity: false,
      growthTravel: false,
      refreshCredentials: true,
    }
    this.regionConfig = regionConfig
    this.applyPoolConfig(regionConfig.pool)
    this.catalogTtlMs = options.catalogTtlMs ?? 10 * 60_000
    this.failoverGapMs = options.failoverGapMs ?? FAILOVER_ACCOUNT_GAP_MS

    this.client = options.client ?? new WorkBuddyUpstreamClient(
      message => this.logger.warn(`qoder-connect-workbuddy: ${message}`),
      {
        usageIdentity: options.request?.usageIdentity === true,
        stableConversationId: true,
        ...options.request?.wireProfile === undefined ? {} : { profile: options.request.wireProfile },
      },
    )
    this.store = options.store ?? new WorkBuddyCredentialStore({
      region: options.region,
      refresh: credential => this.client.refreshToken(credential),
      earlyRefreshEnabled: options.earlyRefreshEnabled ?? (() => this.regionConfig.refreshCredentials !== false),
    })
    this.catalog = options.catalog ?? new WorkBuddyCatalog(options.region)
    if (options.catalog === undefined) {
      // Hydrate from the last successful live refresh so a fresh stack (new MCP
      // tool call / gateway restart) keeps the live roster & 刷新时间 instead of
      // falling back to the static snapshot.
      const cached = readCatalogCacheSync(options.region)
      if (cached !== undefined) {
        try {
          this.catalog.set(cached.models, 'upstream', cached.degraded as never)
          this.catalogFetchedAtMs = cached.fetchedAtMs
        } catch (error: unknown) {
          this.logger.warn(`qoder-connect-workbuddy: ignoring cached catalog (${String(error)})`)
        }
      }
    }
    if (this.regionConfig.accountId !== undefined) {
      try {
        this.store.selectAccount(this.regionConfig.accountId)
      } catch (error: unknown) {
        this.logger.warn(`qoder-connect-workbuddy: ignoring saved account selection (${String(error)})`)
      }
    }
  }

  /** Apply a changed per-region config without rebuilding the stack. */
  applyRegionConfig(next: WorkBuddyRegionConfig): void {
    this.regionConfig = next
    if (next.pool !== undefined) this.applyPoolConfig(next.pool)
  }

  /** Apply a changed pool policy (panel save / config hot reload). */
  applyPoolConfig(pool: { enabled?: boolean; creditFloor?: number; order?: readonly string[]; mode?: 'auto' | 'manual'; selected?: readonly string[]; cascadeGuard?: boolean; autoWaitForReset?: boolean } | undefined): void {
    this.poolEnabled = pool?.enabled !== false
    this.creditFloor = pool?.creditFloor ?? 0
    this.poolOrder = pool?.order
    this.poolMode = pool?.mode === 'manual' ? 'manual' : 'auto'
    this.poolSelected = pool?.selected
    this.poolCascadeGuard = pool?.cascadeGuard !== false
    this.poolAutoWaitForReset = pool?.autoWaitForReset === true
  }

  regionEnabled(): boolean {
    return this.regionConfig.enabled !== false
  }

  // -------------------------------------------------------------------------
  // Accounts
  // -------------------------------------------------------------------------

  async accounts(): Promise<RegionAccountRow[]> {
    const choices = await this.store.accounts()
    return choices.map(choice => ({
      id: choice.id,
      name: choice.accountName,
      source: choice.source,
      ...choice.credentialOwner === undefined ? {} : { owner: choice.credentialOwner },
      domain: choice.domain,
      enterprise: choice.enterprise === true,
      selected: choice.selected,
      expiresAtMs: choice.tokenExpiresAtMs,
      ...choice.credentialIssuedAtMs === undefined ? {} : { issuedAtMs: choice.credentialIssuedAtMs },
    }))
  }

  /** Persist an explicit account choice in-process; callers persist it to config too. */
  selectAccount(accountId: string | undefined): void {
    this.store.selectAccount(accountId)
    this.regionConfig = { ...this.regionConfig, ...accountId === undefined ? {} : { accountId } }
  }

  async credentialFor(accountId: string): Promise<WorkBuddyCredential | undefined> {
    return this.store.credentialFor(accountId)
  }

  /**
   * Resolve the credential a one-shot read (catalog, credits) should use.
   * Prefers the explicitly selected account, otherwise the store's own choice.
   */
  async resolveCredential(): Promise<WorkBuddyCredential> {
    try {
      return await this.store.resolve()
    } catch (error: unknown) {
      if (error instanceof Error && /sign-in|signed in|no WorkBuddy|not signed|登录/i.test(error.message + error.name)) {
        throw new WorkBuddyNoAccountError(this.region, `no usable WorkBuddy account for the ${this.region} region: ${error.message}`)
      }
      throw error
    }
  }

  // -------------------------------------------------------------------------
  // Model catalog
  // -------------------------------------------------------------------------

  /** Refresh the live catalog when stale; never throws (fallback roster stays). */
  async ensureCatalog(force = false): Promise<void> {
    if (!force && this.catalog.hasLiveRoster() && Date.now() - this.catalogFetchedAtMs < this.catalogTtlMs) return
    if (this.catalogInFlight !== undefined) return this.catalogInFlight
    this.catalogInFlight = (async () => {
      try {
        const credential = await this.resolveCredential()
        const read = await this.client.fetchModels(credential)
        const models = read.models.filter(model => model.id !== '')
        if (models.length > 0) {
          this.catalog.set(models, 'upstream', read.degraded)
          this.catalogFetchedAtMs = Date.now()
          this.catalogError = undefined
          await saveCatalogCache(this.region, {
            fetchedAtMs: this.catalogFetchedAtMs,
            models,
            ...read.degraded === undefined ? {} : { degraded: read.degraded },
          })
        }
      } catch (error: unknown) {
        this.catalogError = error instanceof Error ? error.message : String(error)
      } finally {
        this.catalogInFlight = undefined
      }
    })()
    return this.catalogInFlight
  }

  /** Models of this region, filtered by the per-region config. */
  models(): RegionModelRow[] {
    if (!this.regionEnabled()) return []
    const disabled = new Set(this.regionConfig.disabledModels ?? [])
    const enabledIds = this.regionConfig.enabledModelIds ?? []
    // deriveCatalog() falls back to the FULL roster when none of the enabled ids
    // still exist, so a stale selection can never empty the model list.
    const roster = deriveCatalog(this.catalog.current(), new Set(enabledIds), this.regionConfig.contextBudgets ?? {})
    return roster
      .filter(model => !disabled.has(model.id))
      .map(model => toModelRow(model, this.region))
  }

  /**
   * Whether image input is allowed for this model: a model the upstream does
   * not advertise as image-capable is never allowed; when the user supplied an
   * explicit `imageModelIds` list (panel image checkboxes) only those ids are.
   */
  imageInputAllowed(modelId: string): boolean {
    const upstream = this.catalog.current().find(model => model.id === modelId)
    if (upstream !== undefined && upstream.supportsImages !== true) return false
    const configured = this.regionConfig.imageModelIds
    if (configured === undefined) return true
    return configured.includes(modelId)
  }

  /** Expose the catalog fetch time for the panel. */
  catalogFetchedAt(): number | undefined {
    return this.catalogFetchedAtMs === 0 ? undefined : this.catalogFetchedAtMs
  }

  /** In-memory cooldown probes, token-free, for the panel/diagnostics. */
  probesList(): Array<{ accountId: string; outcome: WorkBuddyPoolProbe['outcome']; atMs: number; modelId?: string; message?: string; status?: string; statusAtMs?: number }> {
    return [...this.probes.entries()].map(([accountId, probe]) => ({
      accountId,
      outcome: probe.outcome,
      atMs: probe.atMs,
      ...probe.modelId === undefined ? {} : { modelId: probe.modelId },
      ...probe.message === undefined ? {} : { message: probe.message },
      ...probe.status === undefined ? {} : { status: probe.status },
      ...probe.statusAtMs === undefined ? {} : { statusAtMs: probe.statusAtMs },
    }))
  }

  /** Record the result of an explicit panel "test account" probe and persist it for later tool calls. */
  async recordProbe(accountId: string, outcome: WorkBuddyPoolProbe['outcome'], message?: string, status?: string): Promise<void> {
    const atMs = Date.now()
    const probe = {
      outcome,
      atMs,
      ...message === undefined ? {} : { message },
      ...status === undefined ? {} : { status, statusAtMs: atMs },
    }
    this.probes.set(accountId, probe)
    await recordAccountProbe(this.region, { accountId, ...probe })
  }

  /** Clear every cooldown/exclusion so the next request reconsiders all accounts. */
  async clearProbes(): Promise<void> {
    this.probes.clear()
    await clearAccountProbes(this.region)
  }

  /**
   * Record today's check-in state for an account without touching its cooldown
   * outcome (used by manual / automatic check-in so 「今日 x/y 已签」 follows it).
   */
  async recordCheckinStatus(accountId: string, status: 'checked-in' | 'not-checked-in'): Promise<void> {
    const now = Date.now()
    const existing = this.probes.get(accountId)
    const next = existing !== undefined
      ? { ...existing, status, statusAtMs: now }
      : { outcome: 'ok' as const, atMs: now, status, statusAtMs: now }
    this.probes.set(accountId, next)
    await recordAccountProbe(this.region, { accountId, ...next })
  }

  /** Drop an account's in-memory and persisted probe record (after account removal). */
  async forgetProbe(accountId: string): Promise<void> {
    this.probes.delete(accountId)
    this.credits.delete(accountId)
    await removeAccountProbe(this.region, accountId)
  }

  /** Drop cached credit readings (used after a panel save/probe). */
  invalidateCredits(): void {
    this.credits.clear()
  }

  /** Count one upstream request for the panel's 统计 tab. */
  noteRequest(modelId: string): void {
    this.stats.requests += 1
    const row = this.stats.byModel.get(modelId) ?? { requests: 0, credits: 0 }
    row.requests += 1
    this.stats.byModel.set(modelId, row)
    void bumpUsageStats(this.region, { requests: 1, modelId, modelRequests: 1 })
  }

  /** Add the credits an upstream stream reported (`usage.credit`) to the counters. */
  noteCredit(modelId: string, credit: number): void {
    if (!Number.isFinite(credit)) return
    this.stats.credits += credit
    const row = this.stats.byModel.get(modelId) ?? { requests: 0, credits: 0 }
    row.credits += credit
    this.stats.byModel.set(modelId, row)
    void bumpUsageStats(this.region, { credits: credit, modelId, modelCredits: credit })
  }

  async modelsFresh(force = false): Promise<RegionModelRow[]> {
    await this.ensureCatalog(force)
    return this.models()
  }

  catalogIsLive(): boolean {
    return this.catalog.hasLiveRoster()
  }

  catalogLastError(): string | undefined {
    return this.catalogError
  }

  // -------------------------------------------------------------------------
  // Credits
  // -------------------------------------------------------------------------

  /** Read (and cache for a minute) one account's remaining credits. */
  async creditsOf(accountId: string, force = false): Promise<WorkBuddyCredits | undefined> {
    const cached = this.credits.get(accountId)
    if (!force && cached !== undefined && Date.now() - cached.atMs < CREDITS_FRESH_MS) return cached.value
    // Prefer the renewable path (refreshes an expiring plugin-owned login);
    // fall back to the stored credential for read-only owners / refresh errors.
    const credential = await this.store.credentialForUse(accountId, 'on-demand').catch(() => undefined)
      ?? await this.store.credentialFor(accountId)
    if (credential === undefined) return undefined
    try {
      const value = await this.client.fetchCredits(credential)
      this.credits.set(accountId, { atMs: Date.now(), value })
      // Positive balance evidence clears an out-of-credit bench (reference rule).
      const probe = this.probes.get(accountId)
      if (probe !== undefined && probe.outcome === 'out-of-credit' && value.total > 0) {
        this.probes.set(accountId, { outcome: 'ok', atMs: Date.now() })
      }
      return value
    } catch {
      return cached?.value
    }
  }

  private poolCreditsOf(value: WorkBuddyCredits): WorkBuddyPoolCredits {
    return {
      total: value.total,
      expiringSoon: value.expiringSoon,
      ...value.nearestExpiryMs === undefined ? {} : { nearestExpiryMs: value.nearestExpiryMs },
      ...value.resettingSoon === undefined ? {} : { resettingSoon: value.resettingSoon },
      ...value.nearestResetMs === undefined ? {} : { nearestResetMs: value.nearestResetMs },
      packages: value.packages.map(pkg => ({
        remain: pkg.remain,
        monthly: pkg.monthly,
        ...pkg.packageName === undefined ? {} : { packageName: pkg.packageName },
        ...pkg.size === undefined ? {} : { size: pkg.size },
        ...pkg.refreshAtMs === undefined ? {} : { refreshAtMs: pkg.refreshAtMs },
        ...pkg.expiresAtMs === undefined ? {} : { expiresAtMs: pkg.expiresAtMs },
      })),
    }
  }

  // -------------------------------------------------------------------------
  // Pool selection
  // -------------------------------------------------------------------------

  /**
   * Ordered candidate account ids for one request.
   *
   * Pool OFF: only the selected account (or the store's default).
   * Pool ON: `rankPool` over every listed account, excluded accounts skipped,
   * with the selected account as the incumbent (keeps tie-breaks stable).
   */
  private async candidateIds(): Promise<{ ids: string[]; excludedReasons: string[] }> {
    const listed = await this.store.accounts()
    if (listed.length === 0) return { ids: [], excludedReasons: [] }
    if (!this.poolEnabled) {
      const selected = listed.find(choice => choice.selected)
      return { ids: selected === undefined ? [] : [selected.id], excludedReasons: [] }
    }
    // The panel's account checkboxes: absent/empty = every listed account;
    // the `__none__` sentinel = nothing checked (operator error surfaced as
    // pool_exhausted with the reason).
    let choices = listed
    if (this.poolSelected !== undefined && this.poolSelected.length > 0) {
      if (this.poolSelected.includes('__none__')) {
        return { ids: [], excludedReasons: ['no account is checked in the pool'] }
      }
      choices = listed.filter(choice => this.poolSelected!.includes(choice.id))
      if (choices.length === 0) return { ids: [], excludedReasons: ['no checked pool account is signed in'] }
    }
    await Promise.all(choices.map(choice => this.creditsOf(choice.id).catch(() => undefined)))
    const members: WorkBuddyPoolMember[] = choices.map(choice => {
      const account: WorkBuddyPoolAccount = {
        id: choice.id,
        accountName: choice.accountName === '' ? preferredAccountName({}) : choice.accountName,
        ...choice.enterprise === true ? { enterprise: true } : {},
        ...choice.credentialOwner === undefined ? {} : { credentialOwner: choice.credentialOwner },
      }
      const credit = this.credits.get(choice.id)
      const probe = this.probes.get(choice.id)
      return {
        account,
        ...credit === undefined ? {} : { credits: this.poolCreditsOf(credit.value) },
        ...probe === undefined ? {} : { probe },
        tokenExpiresAtMs: choice.tokenExpiresAtMs,
        ...choice.credentialIssuedAtMs === undefined ? {} : { tokenIssuedAtMs: choice.credentialIssuedAtMs },
      }
    })
    const incumbent = choices.find(choice => choice.selected)?.id
    const ranked = rankPool(members, Date.now(), this.poolMode === 'manual' ? this.poolOrder : undefined, incumbent, this.creditFloor)
    return {
      ids: ranked.filter(row => row.excludedBy === undefined).map(row => row.account.id),
      excludedReasons: ranked
        .filter(row => row.excludedBy !== undefined)
        .map(row => `${row.account.accountName || row.account.id.slice(0, 8)}: ${row.excludedBy}`),
    }
  }

  private recordFailure(accountId: string, failure: Extract<WorkBuddyChatResult, { ok: false }>, modelId: string): void {
    const outcome = outcomeOfFailure(failure.status, failure.message ?? '')
    const now = Date.now()
    let retryAtMs: number | undefined
    if (outcome === 'rate-limited') {
      const header = failure.retryAfter
      if (header !== null && header !== undefined && header !== '') {
        const seconds = Number(header)
        if (Number.isFinite(seconds) && seconds > 0) retryAtMs = now + seconds * 1000
        else {
          const at = Date.parse(header)
          if (Number.isFinite(at)) retryAtMs = at
        }
      }
    }
    if (outcome === 'model-busy') retryAtMs = now + MODEL_BUSY_COOLDOWN_MS
    if (outcome === 'failed' || outcome === 'unavailable') retryAtMs = now + POOL_UNKNOWN_COOLDOWN_MS
    this.probes.set(accountId, {
      outcome,
      atMs: now,
      ...retryAtMs === undefined ? {} : { retryAtMs },
      modelId,
      message: (failure.message ?? '').replace(/\s+/gu, ' ').slice(0, 200),
    })
  }

  // -------------------------------------------------------------------------
  // Chat
  // -------------------------------------------------------------------------

  /**
   * Send one prepared OpenAI-shaped body upstream, with the channel-gate rescue
   * ladder and account failover. Returns the live upstream Response on success
   * (still to be drained by the caller) or the final classified failure.
   */
  async chat(
    preparedBody: string,
    modelId: string,
    signal: AbortSignal,
    options?: { sessionConversationId?: string },
  ): Promise<ChatOutcome> {
    const { ids, excludedReasons } = await this.candidateIds()
    if (ids.length === 0) {
      const listed = await this.store.accounts()
      if (listed.length === 0) throw new WorkBuddyNoAccountError(this.region)
      throw new WorkBuddyPoolExhaustedError(this.region, excludedReasons)
    }
    this.noteRequest(modelId)

    const cascadeOn = this.poolCascadeGuard
    const waitedLimit = 5 * 60 * 60 * 1000
    const waitForCascade = async (pause: CascadePause): Promise<boolean> => {
      const delay = pause.until - Date.now()
      if (delay <= 0) return true
      if (signal.aborted || delay > waitedLimit) return false
      return new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(true), delay)
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve(false) }, { once: true })
      })
    }
    const pausedOutcome = (pause: CascadePause): ChatOutcome => {
      const now = Date.now()
      this.stats.failures += 1
      void bumpUsageStats(this.region, { failures: 1 })
      return {
        ok: false,
        result: {
          ok: false,
          status: 429,
          kind: 'rate-limited',
          message: pauseFailureMessage(pause),
          retryAfter: String(Math.max(1, Math.ceil((pause.until - now) / 1000))),
        },
        attempts: 0,
        triedAccountIds: [],
      }
    }
    let waitedForCascade = false
    if (cascadeOn) {
      const pause = await this.guard.check(modelId).catch(() => undefined)
      if (pause !== undefined) {
        if (this.poolAutoWaitForReset && await waitForCascade(pause)) {
          waitedForCascade = true
        } else {
          return pausedOutcome(pause)
        }
      }
    }

    const startPerturbed = this.channelPerturbation === 'always' || this.channelNeedsPerturbation
    const initialSystemHeaded = this.channelNeedsSystemHead ? forceSystemHead(preparedBody) ?? preparedBody : preparedBody
    const preferred = startPerturbed
      ? perturbChannelFingerprints(initialSystemHeaded, this.channelPerturbation === 'always') ?? initialSystemHeaded
      : initialSystemHeaded

    const tried: string[] = []
    let attempts = 0
    let lastFailure: Extract<WorkBuddyChatResult, { ok: false }> | undefined
    let startedOn: string | undefined
    let switchedBecause: string | undefined

    const send = async (credential: WorkBuddyCredential, body: string): Promise<WorkBuddyChatResult> => {
      if (signal.aborted) return { ok: false, status: 0, kind: 'server', message: 'cancelled before send' }
      return this.client.chatStream(credential, body, signal, options?.sessionConversationId)
    }

    /**
     * The channel-gate rescue ladder (reference: shim.ts rescueChannelReject).
     * Four rungs, each only while the upstream still answers channel_reject:
     * system-only neutral head -> sparse perturbation -> dense perturbation ->
     * all-role neutral head. A rung that succeeded is remembered for the next
     * request (system-only head and perturbation only, never the blind head).
     */
    const rescueChannelReject = async (
      credential: WorkBuddyCredential,
      initial: WorkBuddyChatResult,
    ): Promise<WorkBuddyChatResult> => {
      if (initial.ok || initial.kind !== 'channel_reject' || signal.aborted) return initial
      let current: WorkBuddyChatResult = initial
      const forced = forceSystemHead(preparedBody)
      if (forced !== undefined) {
        this.logger.warn('qoder-connect-workbuddy: channel gate refused the body; retrying with the system-only neutral head')
        current = await send(credential, forced)
        if (current.ok) this.channelNeedsSystemHead = true
      }
      if (!current.ok && current.kind === 'channel_reject' && !signal.aborted) {
        const rescued = perturbChannelFingerprints(forced ?? preparedBody)
        if (rescued !== undefined) {
          this.logger.warn('qoder-connect-workbuddy: channel gate refused again; retrying with sparse perturbation')
          current = await send(credential, rescued)
          if (current.ok) this.channelNeedsPerturbation = true
        }
      }
      if (!current.ok && current.kind === 'channel_reject' && !signal.aborted) {
        const dense = perturbChannelFingerprints(forced ?? preparedBody, true)
        if (dense !== undefined) {
          this.logger.warn('qoder-connect-workbuddy: channel gate refused the sparse perturbation; retrying dense')
          current = await send(credential, dense)
          if (current.ok && this.channelPerturbation === 'failure') this.channelNeedsPerturbation = true
        }
      }
      if (!current.ok && current.kind === 'channel_reject' && !signal.aborted) {
        const blind = forceNeutralHead(forced ?? preparedBody)
        if (blind !== undefined) {
          this.logger.warn('qoder-connect-workbuddy: retrying with the all-role neutral head')
          current = await send(credential, blind)
        }
      }
      return current
    }

    for (const accountId of ids) {
      if (signal.aborted) break
      let credential: WorkBuddyCredential | undefined
      try {
        credential = await this.store.credentialForUse(accountId)
      } catch (error: unknown) {
        this.logger.warn(`qoder-connect-workbuddy: account ${accountId.slice(0, 8)} is unusable: ${error instanceof Error ? error.message : String(error)}`)
        this.probes.set(accountId, { outcome: 'credential-rejected', atMs: Date.now(), modelId })
        continue
      }
      if (credential === undefined) continue
      if (attempts > 0) {
        await new Promise<void>(resolve => {
          if (signal.aborted) return resolve()
          const timer = setTimeout(resolve, this.failoverGapMs)
          signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
        })
        if (signal.aborted) break
      }
      tried.push(accountId)
      attempts += 1
      startedOn ??= preferredAccountName(credential) || accountId
      let result = await send(credential, preferred)
      result = await rescueChannelReject(credential, result)
      if (result.ok) {
        if (cascadeOn) void this.guard.success(modelId).catch(() => undefined)
        this.probes.set(accountId, { outcome: 'ok', atMs: Date.now(), modelId })
        this.credits.delete(accountId)
        this.stats.successes += 1
        this.stats.failovers += attempts - 1
        void bumpUsageStats(this.region, { successes: 1, ...attempts > 1 ? { failovers: attempts - 1 } : {} })
        return {
          ok: true,
          response: result.response,
          credential,
          accountId,
          attempts,
          ...attempts > 1 && startedOn !== undefined
            ? { switchedFrom: startedOn, switchedBecause: switchedBecause ?? '请求失败' }
            : {},
        }
      }
      lastFailure = result
      this.recordFailure(accountId, result, modelId)
      if (cascadeOn && result.kind === 'rate-limited' && businessCodeOf(result.message ?? '') === 6004) {
        const resetAt = parseUpstreamResetAt(result.message ?? '') ?? 0
        const pause = await this.guard.limit(modelId, accountId, resetAt).catch(() => undefined)
        if (pause !== undefined) {
          const failure = {
            ...result,
            status: 429,
            kind: 'rate-limited' as const,
            message: pauseFailureMessage(pause),
            retryAfter: String(Math.max(1, Math.ceil((pause.until - Date.now()) / 1000))),
          }
          if (this.poolAutoWaitForReset && !waitedForCascade && await waitForCascade(pause)) {
            waitedForCascade = true
            const retried = await rescueChannelReject(credential, await send(credential, preferred))
            if (retried.ok) {
              void this.guard.success(modelId).catch(() => undefined)
              this.probes.set(accountId, { outcome: 'ok', atMs: Date.now(), modelId })
              this.credits.delete(accountId)
              this.stats.successes += 1
              this.stats.failovers += attempts - 1
              void bumpUsageStats(this.region, { successes: 1, ...attempts > 1 ? { failovers: attempts - 1 } : {} })
              return {
                ok: true,
                response: retried.response,
                credential,
                accountId,
                attempts,
                ...attempts > 1 && startedOn !== undefined
                  ? { switchedFrom: startedOn, switchedBecause: switchedBecause ?? '请求失败' }
                  : {},
              }
            }
            lastFailure = retried
            this.recordFailure(accountId, retried, modelId)
            break
          }
          lastFailure = failure
          break
        }
      }
      const failover = isFailoverWorthy(result.kind)
      // `model_busy` / `model_tier` / request facts are not account problems:
      // stop here rather than walking the rest of the pool into the same wall.
      if (!failover) break
      switchedBecause ??= `返回 ${result.kind} (http ${result.status})`
      this.logger.warn(`qoder-connect-workbuddy: account ${accountId.slice(0, 8)} failed with ${result.kind} (http ${result.status}); trying next pool account`)
    }

    if (lastFailure === undefined) {
      // Every candidate vanished between listing and use (e.g. signed out).
      throw new WorkBuddyNoAccountError(this.region, `no usable WorkBuddy account for the ${this.region} region (accounts changed while routing)`)
    }
    if (signal.aborted) {
      lastFailure = { ok: false, status: 0, kind: 'server', message: 'request aborted by client' }
    }
    this.stats.failures += 1
    void bumpUsageStats(this.region, { failures: 1 })
    return { ok: false, result: lastFailure, attempts, triedAccountIds: tried }
  }

  /** Failover notice text prepended to the first content of a streamed answer. */
  failoverNotice(outcome: ChatSuccess): string | undefined {
    if (outcome.switchedFrom === undefined || outcome.switchedBecause === undefined) return undefined
    return `\n\n> [qoder-connect-workbuddy] 「${outcome.switchedFrom}」${outcome.switchedBecause}，已改用池中另一个账号回答\n\n`
  }

  // -------------------------------------------------------------------------
  // Diagnostics
  // -------------------------------------------------------------------------

  /** A token-free diagnostic snapshot for `doctor` and `status`. */
  async diagnose(): Promise<Record<string, unknown>> {
    const accounts = await this.accounts().catch(() => [])
    let auth: unknown
    try {
      auth = await this.store.diagnose()
    } catch (error: unknown) {
      auth = { error: error instanceof Error ? error.message : String(error) }
    }
    return {
      region: this.region,
      enabled: this.regionEnabled(),
      regionConfig: {
        accountId: this.regionConfig.accountId ?? null,
        disabledModels: this.regionConfig.disabledModels ?? [],
      },
      accounts: accounts.map(account => ({
        id: account.id.slice(0, 8),
        name: account.name,
        source: account.source,
        owner: account.owner ?? null,
        domain: account.domain,
        enterprise: account.enterprise,
        selected: account.selected,
        expiresAt: new Date(account.expiresAtMs).toISOString(),
      })),
      pool: {
        enabled: this.poolEnabled,
        creditFloor: this.creditFloor,
        probes: [...this.probes.entries()].map(([id, probe]) => ({ accountId: id.slice(0, 8), outcome: probe.outcome, atMs: probe.atMs })),
      },
      catalog: {
        live: this.catalog.hasLiveRoster(),
        fetchedAt: this.catalogFetchedAtMs === 0 ? null : new Date(this.catalogFetchedAtMs).toISOString(),
        models: this.models().length,
        lastError: this.catalogError ?? null,
      },
      auth,
    }
  }
}

/** Build the failure text for an exhausted request, mirroring the shim's wording. */
export function describeChatFailure(failure: ChatFailure, errorCode?: number): string {
  const { result } = failure
  const note = failure.attempts > 1 ? `（已尝试 ${failure.attempts} 个账号）` : ''
  const status = result.status === 0 ? '网络错误' : `http ${result.status}`
  const provenance = (result.kind === 'gateway_auth' || result.kind === 'session_dead') && result.provenance !== undefined
    ? ` 凭据来源：${describeProvenance(result.provenance)}。`
    : ''
  return `workbuddy 上游失败：${result.kind}（${status}）${note}${errorCode === undefined ? '' : ` [${errorCode}]`}。${result.message.slice(0, 300)}${provenance}`
}

/** HTTP status the gateway answers for each upstream failure kind. */
export const KIND_STATUS: Readonly<Record<UpstreamErrorKind, number>> = {
  hard_credit: 402,
  soft_rate: 429,
  model_busy: 429,
  model_tier: 403,
  session_dead: 401,
  policy_reject: 400,
  account_restricted: 403,
  channel_reject: 400,
  model_queue: 429,
  not_found: 404,
  model_not_found: 404,
  server: 502,
  gateway_auth: 502,
  client: 400,
}

/** Re-export a few helpers the gateway needs without importing upstream directly. */
export {
  channelGateMemberOf,
  classifyUpstreamError,
  declaredTools,
  workbuddyAccountId,
}
