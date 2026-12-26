/**
 * Server side of the WorkBuddy settings panel (Qoder App Plugin / MCP Apps UI).
 *
 * The panel is a single self-contained HTML page (templates/panel.html) served
 * through `resources/read`; the page talks back through `tools/call` on the
 * same MCP server. This module owns everything those tools do:
 *
 *   buildSnapshot()      read-only snapshot of config + accounts + models + credits + stats
 *   applyPanelSet()      whitelisted, validated partial config update (revision guarded)
 *   runPanelAction()     check-in / redeem / activate / probe / refresh / rescan / remove / OAuth
 *
 * Security: the full local gateway API key and every WorkBuddy token stay out of
 * the snapshot — only a masked key hint reaches the page.
 *
 * @module qoder-connect-workbuddy/panel
 */

import { createHash } from 'node:crypto'
import type { QoderWorkBuddyConfig, WorkBuddyRegionConfig } from './config.ts'
import { loadConfig, saveConfig } from './config.ts'
import {
  OpError,
  REGIONS,
  createStacks,
  normalizeRegion,
  readAllCredits,
  type Stacks,
} from './ops.ts'
import {
  WorkBuddyNoAccountError,
  modelDisplayName,
  type StackLogger,
  type WorkBuddyStack,
} from './stack.ts'
import { checkGateway, gatewayBaseUrl, gatewayOrigin } from './daemon.ts'
import { runSweep, localDay } from './automation.ts'
import { hasUsage, readUsageStats } from './stats-store.ts'
import { readAccountProbes } from './probe-store.ts'
import { checkForUpdate, runUpdate } from './updater.ts'
import { oauthPoll, oauthStart } from './oauth.ts'
import { PLUGIN_NAME, WORKBUDDY_CONNECT_VERSION } from './version.ts'
import { resolveWorkBuddyHome } from './host-peers.ts'
import type { WorkBuddyRegion } from './upstream.ts'
import type { WorkBuddyModelInfo } from './catalog.ts'

export const PANEL_RESOURCE_URI = 'ui://workbuddy/panel.html'
export const PANEL_MIME = 'text/html;profile=mcp-app'

export interface PanelContext {
  config: QoderWorkBuddyConfig
  stacks: Stacks
  logger?: StackLogger
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type ProbeRow = Record<string, unknown> & { accountId: string; atMs: number }

/**
 * Merge probe lists by accountId, keeping the newest measurement per account.
 *
 * Gateway probes (from chat traffic) carry no check-in `status`; when such a
 * newer probe replaces an older panel probe that had one, the status and its
 * observation time (`statusAtMs`) are carried over so 「今日 x/y 已签」 is not
 * silently under-counted.
 */
export function mergeProbes(...lists: ReadonlyArray<readonly unknown[]>): ProbeRow[] {
  const byAccount = new Map<string, ProbeRow>()
  for (const list of lists) {
    for (const item of list) {
      if (!isRecord(item) || typeof item['accountId'] !== 'string' || item['accountId'] === '') continue
      const atMs = typeof item['atMs'] === 'number' ? item['atMs'] : 0
      const row: ProbeRow = { ...item, accountId: item['accountId'], atMs }
      const previous = byAccount.get(row.accountId)
      if (previous === undefined) {
        byAccount.set(row.accountId, row['status'] !== undefined && typeof row['statusAtMs'] !== 'number'
          ? { ...row, statusAtMs: atMs }
          : row)
        continue
      }
      if (row.atMs >= previous.atMs) {
        const next: ProbeRow = row['status'] !== undefined
          ? { ...row, statusAtMs: typeof row['statusAtMs'] === 'number' ? row['statusAtMs'] : atMs }
          : row
        if (next['status'] === undefined && previous['status'] !== undefined) {
          next['status'] = previous['status']
          const previousStatusAt = typeof previous['statusAtMs'] === 'number' ? previous['statusAtMs'] : previous.atMs
          next['statusAtMs'] = previousStatusAt
        }
        byAccount.set(row.accountId, next)
      } else if (previous['status'] === undefined && row['status'] !== undefined) {
        // Newer probe had no status, older one did: keep the newer measurement
        // but attach the check-in status observation.
        byAccount.set(row.accountId, {
          ...previous,
          status: row['status'],
          statusAtMs: typeof row['statusAtMs'] === 'number' ? row['statusAtMs'] : atMs,
        })
      }
    }
  }
  return [...byAccount.values()]
}

/** Mask the gateway key for display: keep a recognizable head and tail only. */
export function maskApiKey(apiKey: string): string {
  if (apiKey.length <= 10) return apiKey === '' ? '(not generated yet)' : '••••••'
  return `${apiKey.slice(0, 5)}…${apiKey.slice(-4)}`
}

/** Stable revision over everything in the config EXCEPT the secret API key. */
export function configRevision(config: QoderWorkBuddyConfig): string {
  const copy = structuredClone(config) as QoderWorkBuddyConfig
  copy.gateway.apiKey = ''
  return createHash('sha256').update(JSON.stringify(copy)).digest('hex').slice(0, 16)
}

function canonicalGatewayId(region: WorkBuddyRegion, id: string): string {
  return region === 'global' ? `global/${id}` : id
}

/** One model row for the panel's 模型 tab. */
function modelRowFor(model: WorkBuddyModelInfo, region: WorkBuddyRegion, regionConfig: WorkBuddyRegionConfig, enabledModelIds: readonly string[], visible: boolean): Record<string, unknown> {
  const row = {
    id: model.id,
    gatewayId: canonicalGatewayId(region, model.id),
    region,
    name: model.name,
    displayName: modelDisplayName(model),
    creditMultiplier: model.creditMultiplier ?? null,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    supportsImages: model.supportsImages,
    supportsToolCall: model.supportsToolCall,
    reasoning: model.reasoning ?? null,
    enabled: visible,
    imageEnabled: model.supportsImages === true
      && (regionConfig.imageModelIds === undefined || regionConfig.imageModelIds.includes(model.id)),
    contextBudget: regionConfig.contextBudgets?.[model.id] ?? null,
    ...model.description === undefined ? {} : { description: model.description },
  }
  void enabledModelIds
  return row
}

/** Build the read-only snapshot the panel renders. No secrets. */
export async function buildSnapshot(ctx: PanelContext): Promise<Record<string, unknown>> {
  const { config, stacks, logger } = ctx
  const health = await checkGateway(config, 700).catch(() => ({ running: false as const }))
  const persistedProbes = await readAccountProbes()
  const nowMs = Date.now()
  const regions: Record<string, unknown> = {}

  for (const region of REGIONS) {
    const stack = stacks[region]
    const regionConfig = config.regions[region]
    let accounts: Awaited<ReturnType<WorkBuddyStack['accounts']>> = []
    let accountsError: string | undefined
    try {
      accounts = await stacks[region].accounts()
    } catch (error: unknown) {
      accountsError = error instanceof Error ? error.message : String(error)
    }

    // Credits are read-only and cached for a minute by the stack; first open
    // pays one billing request per account.
    const creditsById = new Map<string, Record<string, unknown>>()
    await Promise.all(accounts.map(async account => {
      try {
        const credits = await stacks[region].creditsOf(account.id)
        if (credits === undefined) return
        creditsById.set(account.id, {
          total: credits.total,
          expiringSoon: credits.expiringSoon,
          ...credits.resettingSoon === undefined ? {} : { resettingSoon: credits.resettingSoon },
          ...credits.nearestExpiryMs === undefined ? {} : { nearestExpiryMs: credits.nearestExpiryMs },
          ...credits.nearestResetMs === undefined ? {} : { nearestResetMs: credits.nearestResetMs },
          packages: credits.packages.map(pkg => ({
            ...pkg.packageName === undefined ? {} : { name: pkg.packageName },
            remain: pkg.remain,
            ...pkg.size === undefined ? {} : { size: pkg.size },
            monthly: pkg.monthly,
            ...pkg.expiresAtMs === undefined ? {} : { expiresAtMs: pkg.expiresAtMs },
            ...pkg.refreshAtMs === undefined ? {} : { refreshAtMs: pkg.refreshAtMs },
          })),
        })
      } catch {
        // a failed credit read leaves the account row without a balance
      }
    }))

    const probes = mergeProbes(persistedProbes?.regions[region] ?? [], stack.probesList())
    const probeById = new Map(probes.map(probe => [probe.accountId, probe]))
    const visibleModels = stack.models()
    const visibleIds = new Set(visibleModels.map(model => model.id))
    const enabledIds = regionConfig.enabledModelIds ?? []
    const models = stack.catalog.current().map(model =>
      modelRowFor(model, region, regionConfig, enabledIds, enabledIds.length === 0 ? true : visibleIds.has(model.id)))
    // Models hidden by `disabledModels` or an enabled-id selection are easier
    // to render when every roster row is present with an `enabled` flag; the
    // selection itself is shown through enabledModelIds.
    const selectedAccount = accounts.find(account => account.selected)

    const stats = stack.stats
    regions[region] = {
      enabled: regionConfig.enabled !== false,
      accountId: regionConfig.accountId ?? null,
      accounts: accounts.map(account => ({
        id: account.id,
        shortId: account.id.slice(0, 8),
        name: account.name,
        source: account.source,
        owner: account.owner ?? null,
        ownerLabel: account.owner === 'plugin' ? '插件登录' : '插件',
        domain: account.domain,
        enterprise: account.enterprise,
        selected: account.selected,
        expiresAtMs: account.expiresAtMs,
        ...account.issuedAtMs === undefined ? {} : { issuedAtMs: account.issuedAtMs },
        expiresInDays: Math.max(0, Math.floor((account.expiresAtMs - nowMs) / 86_400_000)),
        renewalAtMs: account.issuedAtMs === undefined ? null : Math.min(account.expiresAtMs, account.issuedAtMs + 5 * 86_400_000),
        credits: creditsById.get(account.id) ?? null,
        probe: probeById.get(account.id) ?? null,
      })),
      ...accountsError === undefined ? {} : { accountsError },
      selectedName: selectedAccount?.name ?? null,
      selectedId: selectedAccount?.id ?? null,
      models,
      modelsVisible: visibleModels.map(model => model.id),
      enabledModelIds: enabledIds,
      imageModelIds: regionConfig.imageModelIds ?? null,
      catalog: {
        live: stack.catalogIsLive(),
        fetchedAtMs: stack.catalogFetchedAt() ?? null,
        error: stack.catalogLastError() ?? null,
      },
      stats: {
        requests: stats.requests,
        successes: stats.successes,
        failures: stats.failures,
        failovers: stats.failovers,
        credits: Math.round(stats.credits * 1e6) / 1e6,
        byModel: [...stats.byModel.entries()].map(([modelId, row]) => ({ modelId, requests: row.requests, credits: Math.round(row.credits * 1e6) / 1e6 })),
      },
      probes,
      upstream: region === 'cn' ? 'https://copilot.tencent.com' : 'https://www.workbuddy.ai · https://www.codebuddy.ai',
    }
  }

  // Request/credit counters are persisted to usage-stats.json by BOTH the
  // gateway process (custom-model HTTP traffic) and the MCP server process
  // (`/workbuddy`, workbuddy_ask, …), so the panel reads the shared file first.
  const persistedUsage = await readUsageStats().catch(() => undefined)
  if (persistedUsage !== undefined) {
    for (const region of REGIONS) {
      const usage = persistedUsage.regions[region]
      if (!hasUsage(usage)) continue
      const target = regions[region] as Record<string, unknown> | undefined
      if (target === undefined) continue
      target['stats'] = {
        requests: usage.requests,
        successes: usage.successes,
        failures: usage.failures,
        failovers: usage.failovers,
        credits: usage.credits,
        byModel: Object.entries(usage.byModel).map(([modelId, row]) => ({ modelId, requests: row.requests, credits: row.credits })),
      }
    }
  }

  // The gateway process additionally owns the live account probes; merge them
  // when reachable. Its in-memory counters are only a fallback when no
  // persisted usage exists yet.
  if (health.running === true && config.gateway.apiKey !== '') {
    try {
      const response = await fetch(`${gatewayOrigin(config)}/stats`, {
        headers: { Authorization: `Bearer ${config.gateway.apiKey}` },
        signal: AbortSignal.timeout(900),
      })
      if (response.ok) {
        const body = await response.json() as { regions?: Record<string, { stats?: unknown; probes?: unknown }> }
        for (const region of REGIONS) {
          const remote = body.regions?.[region]
          const target = regions[region] as Record<string, unknown> | undefined
          if (remote === undefined || target === undefined) continue
          if (isRecord(remote.stats) && !(persistedUsage !== undefined && hasUsage(persistedUsage.regions[region]))) {
            target['stats'] = remote.stats
          }
          if (Array.isArray(remote.probes)) {
            // Merge: persisted/local probes plus the gateway's live probes, newest per account wins.
            const list = mergeProbes((target['probes'] as readonly unknown[] | undefined) ?? [], remote.probes)
            target['probes'] = list
            target['accounts'] = (target['accounts'] as Array<Record<string, unknown>>).map(account => {
              const probe = list.find(item => item.accountId === account['id'])
              return probe === undefined ? account : { ...account, probe }
            })
          }
        }
      }
    } catch {
      // Gateway unreachable or key rotated: keep the local fallback snapshot.
    }
  }

  return {
    revision: configRevision(config),
    nowMs,
    day: localDay(nowMs),
    plugin: {
      name: PLUGIN_NAME,
      version: WORKBUDDY_CONNECT_VERSION,
      home: resolveWorkBuddyHome(),
    },
    gateway: {
      host: config.gateway.host,
      port: config.gateway.port,
      baseUrl: gatewayBaseUrl(config),
      apiKeyMasked: maskApiKey(config.gateway.apiKey),
      apiKeySet: config.gateway.apiKey !== '',
      autoStart: config.gateway.autoStart,
      running: health.running === true,
      setupCommand: 'node bin/qoder-connect-workbuddy.mjs setup',
    },
    config: {
      defaultRegion: config.defaultRegion,
      pool: config.pool,
      accounts: config.accounts,
      request: config.request,
      catalog: config.catalog,
      regions: config.regions,
    },
    regions,
    automation: { day: localDay(nowMs) },
  }
}

// ---------------------------------------------------------------------------
// applyPanelSet: validated partial config update
// ---------------------------------------------------------------------------

const REQUEST_KEYS = new Set(['keepPromptLast', 'channelPerturbation', 'usageIdentity', 'wireProfile', 'sessionTitleModel'])
const REGION_POOL_KEYS = new Set(['enabled', 'creditFloor', 'mode', 'order', 'selected'])
const REGION_FLAG_KEYS = new Set(['autoCheckin', 'growthRedeem', 'growthActivity', 'refreshCredentials'])
const REGION_KEYS = new Set(['enabled', 'accountId', 'enabledModelIds', 'imageModelIds', 'contextBudgets', 'disabledModels', ...REGION_FLAG_KEYS])

function asStringArray(value: unknown, key: string, allowNull: boolean): string[] | null {
  if (value === null || value === undefined) {
    if (allowNull) return null
    throw new OpError(`${key} must be an array of strings`, 'invalid_args', 400)
  }
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new OpError(`${key} must be an array of strings`, 'invalid_args', 400)
  }
  const cleaned = [...new Set((value as string[]).map(item => item.trim()).filter(item => item !== ''))]
  return cleaned
}

function normalizeRegionTouched(value: unknown, key: string): WorkBuddyRegion {
  const region = typeof value === 'string' ? value.trim() : ''
  if (region === 'cn' || region === 'global') return region
  throw new OpError(`${key}: region must be cn or global`, 'invalid_args', 400)
}

/**
 * Apply a whitelisted partial config update, revision-guarded. Persists the
 * config and hot-applies the region settings to the in-process stacks.
 */
export async function applyPanelSet(
  ctx: PanelContext,
  setRaw: unknown,
  expectedRevision?: string,
): Promise<{ changed: string[]; needsRestart: string[]; snapshot: Record<string, unknown> }> {
  const { config, stacks } = ctx
  if (!isRecord(setRaw)) throw new OpError('set must be an object of { "path": value } entries', 'invalid_args', 400)
  const currentRevision = configRevision(config)
  if (expectedRevision !== undefined && expectedRevision !== '' && expectedRevision !== currentRevision) {
    throw new OpError('配置已被其他页面或命令行修改，请刷新后重试', 'revision_conflict', 409)
  }

  const next = structuredClone(config) as QoderWorkBuddyConfig
  const changed: string[] = []
  const needsRestart = new Set<string>()

  const pushChanged = (key: string): void => { changed.push(key) }

  for (const [key, value] of Object.entries(setRaw)) {
    const parts = key.split('.')
    if (parts[0] === 'gateway' && parts.length === 2 && (parts[1] === 'autoStart')) {
      if (typeof value !== 'boolean') throw new OpError(`${key} must be a boolean`, 'invalid_args', 400)
      next.gateway.autoStart = value
      pushChanged(key)
      continue
    }
    if (key === 'defaultRegion') {
      if (value !== 'auto' && value !== 'cn' && value !== 'global') throw new OpError(`${key} must be auto | cn | global`, 'invalid_args', 400)
      next.defaultRegion = value
      pushChanged(key)
      continue
    }
    if (parts[0] === 'regions' && parts.length === 4 && parts[2] === 'pool') {
      const region = normalizeRegionTouched(parts[1], key)
      const field = parts[3]!
      if (!REGION_POOL_KEYS.has(field)) throw new OpError(`unknown setting: ${key}`, 'invalid_args', 400)
      const target = next.regions[region].pool as unknown as Record<string, unknown>
      if (field === 'enabled') {
        if (typeof value !== 'boolean') throw new OpError(`${key} must be a boolean`, 'invalid_args', 400)
        target['enabled'] = value
      } else if (field === 'creditFloor') {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new OpError(`${key} must be a non-negative number`, 'invalid_args', 400)
        target['creditFloor'] = value
      } else if (field === 'mode') {
        if (value !== 'auto' && value !== 'manual') throw new OpError(`${key} must be auto | manual`, 'invalid_args', 400)
        target['mode'] = value
      } else if (field === 'order') {
        const order = asStringArray(value, key, true)
        if (order === null || order.length === 0) delete target['order']
        else target['order'] = order
      } else if (field === 'selected') {
        const selected = asStringArray(value, key, true)
        if (selected === null || selected.length === 0) delete target['selected']
        else target['selected'] = selected
      }
      pushChanged(key)
      continue
    }
    if (parts[0] === 'request' && parts.length === 2 && REQUEST_KEYS.has(parts[1]!)) {
      const field = parts[1]!
      if (field === 'channelPerturbation') {
        if (value !== 'off' && value !== 'failure' && value !== 'always') throw new OpError(`${key} must be off | failure | always`, 'invalid_args', 400)
        next.request.channelPerturbation = value
      } else if (field === 'wireProfile') {
        if (value === null || value === undefined || value === '') {
          delete next.request.wireProfile
        } else if (value === 'balanced' || value === 'conservative') {
          next.request.wireProfile = value
        } else {
          throw new OpError(`${key} must be balanced | conservative | null`, 'invalid_args', 400)
        }
      } else {
        if (typeof value !== 'boolean') throw new OpError(`${key} must be a boolean`, 'invalid_args', 400)
        ;(next.request as unknown as Record<string, boolean>)[field] = value
      }
      needsRestart.add(`request.${field}`)
      pushChanged(key)
      continue
    }
    if (parts[0] === 'regions' && parts.length === 3) {
      const region = normalizeRegionTouched(parts[1], key)
      const field = parts[2]!
      if (!REGION_KEYS.has(field)) throw new OpError(`unknown setting: ${key}`, 'invalid_args', 400)
      const target = next.regions[region] as unknown as Record<string, unknown>
      if (field === 'enabled') {
        if (typeof value !== 'boolean') throw new OpError(`${key} must be a boolean`, 'invalid_args', 400)
        target['enabled'] = value
      } else if (field === 'accountId') {
        if (value === null || value === undefined || value === '') delete target['accountId']
        else if (typeof value === 'string') target['accountId'] = value
        else throw new OpError(`${key} must be a string or null`, 'invalid_args', 400)
      } else if (field === 'enabledModelIds') {
        const ids = asStringArray(value, key, true)
        if (ids === null || ids.length === 0) delete target['enabledModelIds']
        else target['enabledModelIds'] = ids
      } else if (field === 'imageModelIds') {
        const ids = asStringArray(value, key, true)
        if (ids === null) delete target['imageModelIds']
        else target['imageModelIds'] = ids
      } else if (field === 'disabledModels') {
        const ids = asStringArray(value, key, true)
        if (ids === null || ids.length === 0) delete target['disabledModels']
        else target['disabledModels'] = ids
      } else if (field === 'contextBudgets') {
        if (value === null || value === undefined) {
          delete target['contextBudgets']
        } else if (isRecord(value)) {
          const budgets: Record<string, number> = {}
          for (const [modelId, raw] of Object.entries(value)) {
            if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) budgets[modelId] = Math.trunc(raw)
          }
          if (Object.keys(budgets).length === 0) delete target['contextBudgets']
          else target['contextBudgets'] = budgets
        } else {
          throw new OpError(`${key} must be an object of { modelId: number } or null`, 'invalid_args', 400)
        }
      } else if (REGION_FLAG_KEYS.has(field)) {
        if (typeof value !== 'boolean') throw new OpError(`${key} must be a boolean`, 'invalid_args', 400)
        target[field] = value
      }
      pushChanged(key)
      continue
    }
    throw new OpError(`unknown setting: ${key}`, 'invalid_args', 400)
  }

  if (changed.length > 0) {
    await saveConfig(next)
    // Adopt in-place so this process's ctx sees the new values too.
    Object.assign(config, next)
    for (const region of REGIONS) {
      stacks[region].applyRegionConfig(next.regions[region])
      stacks[region].selectAccount(next.regions[region].accountId)
    }
  }
  return {
    changed,
    needsRestart: [...needsRestart],
    snapshot: await buildSnapshot(ctx),
  }
}

// ---------------------------------------------------------------------------
// runPanelAction
// ---------------------------------------------------------------------------

export interface PanelActionResult {
  ok: boolean
  action: string
  entries?: unknown[]
  login?: Record<string, unknown>
  check?: Record<string, unknown>
  update?: Record<string, unknown>
  gatewayCleared?: boolean
  error?: string
  code?: string
  snapshot?: Record<string, unknown>
}

function accountFilter(params: Record<string, unknown>): string[] | undefined {
  const raw = params['accountIds']
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.some(item => typeof item !== 'string')) {
    throw new OpError('accountIds must be an array of strings', 'invalid_args', 400)
  }
  return raw as string[]
}

/** Execute one panel action (write or read) and return its outcome + fresh snapshot. */
export async function runPanelAction(
  ctx: PanelContext,
  actionRaw: unknown,
  paramsRaw: unknown,
): Promise<PanelActionResult> {
  const action = typeof actionRaw === 'string' ? actionRaw : ''
  const params = isRecord(paramsRaw) ? paramsRaw : {}
  const region = normalizeRegion(typeof params['region'] === 'string' ? params['region'] : undefined)

  switch (action) {
    case 'checkin':
    case 'redeem-growth':
    case 'activate-today': {
      const map: Record<string, 'checkin' | 'redeemGrowth' | 'activateToday'> = {
        'checkin': 'checkin',
        'redeem-growth': 'redeemGrowth',
        'activate-today': 'activateToday',
      }
      const flag = map[action]!
      const entries = await runSweep(ctx.config, ctx.stacks, ctx.logger, {
        ...region === undefined ? {} : { region },
        ...accountFilter(params) === undefined ? {} : { accountIds: accountFilter(params) },
        [flag]: true,
      } as Parameters<typeof runSweep>[3])
      for (const r of region === undefined ? REGIONS : [region]) ctx.stacks[r].invalidateCredits()
      return { ok: entries.every(entry => entry.ok), action, entries, snapshot: await buildSnapshot(ctx) }
    }
    case 'probe': {
      const entries = await probeRegionAccounts(ctx, region, accountFilter(params))
      return { ok: entries.every(entry => entry.ok), action, entries, snapshot: await buildSnapshot(ctx) }
    }
    case 'refresh-catalog': {
      for (const r of region === undefined ? REGIONS : [region]) {
        if (ctx.config.regions[r].enabled === false) continue
        try {
          await ctx.stacks[r].ensureCatalog(true)
        } catch {
          // ensureCatalog records the error on the stack
        }
      }
      return { ok: true, action, snapshot: await buildSnapshot(ctx) }
    }
    case 'rescan-accounts': {
      for (const r of region === undefined ? REGIONS : [region]) {
        if (ctx.config.regions[r].enabled === false) continue
        await ctx.stacks[r].store.clearDismissals().catch(() => false)
        ctx.stacks[r].invalidateCredits()
      }
      // 重新检测 = 重新扫描账号 + 立即逐个探测（可用性 / 积分 / 今日签到），
      // 这样账号行不会停在“未测试”。
      const entries = await probeRegionAccounts(ctx, region, undefined)
      return { ok: entries.every(entry => entry.ok), action, entries, snapshot: await buildSnapshot(ctx) }
    }
    case 'remove-account': {
      const accountId = typeof params['accountId'] === 'string' ? params['accountId'] : ''
      if (accountId === '') throw new OpError('accountId is required', 'invalid_args', 400)
      let removed = false
      for (const r of region === undefined ? REGIONS : [region]) {
        try {
          if (await ctx.stacks[r].store.removeAccount(accountId)) {
            removed = true
            ctx.stacks[r].invalidateCredits()
            await ctx.stacks[r].forgetProbe(accountId)
          }
        } catch {
          // account may live in the other region
        }
      }
      if (!removed) throw new OpError('account not found', 'account_not_found', 404)
      return { ok: true, action, entries: [{ accountId, removed }], snapshot: await buildSnapshot(ctx) }
    }
    case 'clear-cooldowns': {
      for (const r of region === undefined ? REGIONS : [region]) await ctx.stacks[r].clearProbes()
      // Also clear the gateway process's live cooldown table when reachable
      // (that is where custom-model request exclusions live).
      let gatewayCleared = false
      if (ctx.config.gateway.apiKey !== '' && (await checkGateway(ctx.config)).running === true) {
        try {
          const response = await fetch(`${gatewayOrigin(ctx.config)}/cooldowns/clear${region === undefined ? '' : `?region=${region}`}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${ctx.config.gateway.apiKey}` },
            signal: AbortSignal.timeout(1200),
          })
          gatewayCleared = response.ok
        } catch {
          gatewayCleared = false
        }
      }
      return { ok: true, action, gatewayCleared, snapshot: await buildSnapshot(ctx) }
    }
    case 'check-update': {
      const check = await checkForUpdate({})
      return {
        ok: check.ok,
        action,
        check: check as unknown as Record<string, unknown>,
        ...check.ok ? {} : { error: check.error ?? '检查更新失败', code: 'update_check_failed' },
        snapshot: await buildSnapshot(ctx),
      }
    }
    case 'apply-update': {
      const result = await runUpdate({ config: ctx.config, restartGateway: true })
      return {
        ok: result.ok,
        action,
        update: result as unknown as Record<string, unknown>,
        ...result.ok ? {} : { error: result.error ?? result.message, code: 'update_failed' },
        snapshot: await buildSnapshot(ctx),
      }
    }
    case 'login-start': {
      const target: WorkBuddyRegion = region ?? 'cn'
      const started = await oauthStart(target)
      if ('error' in started) {
        return { ok: false, action, error: started.error, code: 'login_start_failed', snapshot: await buildSnapshot(ctx) }
      }
      return {
        ok: true,
        action,
        login: { region: target, loginId: started.loginId, verificationUri: started.verificationUri, expiresIn: started.expiresIn },
        snapshot: await buildSnapshot(ctx),
      }
    }
    case 'login-poll': {
      const target: WorkBuddyRegion = region ?? 'cn'
      const loginId = typeof params['loginId'] === 'string' ? params['loginId'] : ''
      if (loginId === '') throw new OpError('loginId is required', 'invalid_args', 400)
      const poll = await oauthPoll(loginId, target)
      if (!poll.done) return { ok: true, action, login: { pending: true, loginId, region: target }, snapshot: await buildSnapshot(ctx) }
      if ('error' in poll) {
        return { ok: false, action, error: poll.error, code: 'login_failed', login: { pending: false, error: poll.error }, snapshot: await buildSnapshot(ctx) }
      }
      const stack = ctx.stacks[target]
      const account = poll.account
      const id = await stack.store.addOAuthAccount({
        accessToken: account.accessToken,
        refreshToken: account.refreshToken,
        expiresAtMs: account.expiresAtMs,
        ...account.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs: account.refreshExpiresAtMs },
        domain: account.domain,
        uid: account.uid,
        ...account.nickname === undefined ? {} : { nickname: account.nickname },
        ...account.uin === undefined ? {} : { uin: account.uin },
        ...account.enterpriseId === undefined ? {} : { enterpriseId: account.enterpriseId },
        owner: 'plugin',
      }, 'plugin')
      // Persist the selection through the same whitelisted path.
      const result = await applyPanelSet(ctx, { [`regions.${target}.accountId`]: id })
      return {
        ok: true,
        action,
        login: { pending: false, region: target, accountId: id, name: account.nickname ?? account.uin ?? account.uid },
        snapshot: result.snapshot,
      }
    }
    default:
      throw new OpError(`unknown panel action: ${action}`, 'invalid_args', 400)
  }
}

/** Probe accounts in one (or every) region: availability, credits and today's check-in. */
async function probeRegionAccounts(
  ctx: PanelContext,
  region: WorkBuddyRegion | undefined,
  filter: string[] | undefined,
): Promise<Array<Record<string, unknown>>> {
  const entries: Array<Record<string, unknown>> = []
  for (const r of region === undefined ? REGIONS : [region]) {
    if (ctx.config.regions[r].enabled === false) continue
    const stack = ctx.stacks[r]
    let accounts
    try {
      accounts = await stack.accounts()
    } catch {
      continue
    }
    for (const account of accounts) {
      if (filter !== undefined && filter.length > 0 && !filter.some(item => account.id === item || account.id.startsWith(item))) continue
      if (account.enterprise) {
        await stack.recordProbe(account.id, 'ok', undefined, 'skipped-enterprise')
        entries.push({ region: r, accountId: account.id, accountName: account.name, ok: true, status: 'skipped-enterprise' })
        continue
      }
      try {
        let credential = await stack.store.credentialForUse(account.id, 'on-demand').catch(() => undefined)
        if (credential === undefined) credential = await stack.store.credentialFor(account.id)
        if (credential === undefined) throw new Error('credential unavailable')
        // Both regions expose the daily check-in status; the reward amount comes from upstream.
        let status
        try {
          status = await stack.client.fetchCheckinStatus(credential)
        } catch (firstError: unknown) {
          // A renewable token the edge refused (stale vault copy) gets ONE
          // forced refresh-and-retry before the account is reported failed.
          const renewed = await stack.store.refreshAfterSessionDead(credential).catch(() => undefined)
          if (renewed === undefined || renewed.accessToken === credential.accessToken) throw firstError
          credential = renewed
          status = await stack.client.fetchCheckinStatus(credential)
        }
        const credits = await stack.creditsOf(account.id, true)
        await stack.recordProbe(account.id, 'ok', undefined, status.todayCheckedIn ? 'checked-in' : 'not-checked-in')
        entries.push({
          region: r,
          accountId: account.id,
          accountName: account.name,
          ok: true,
          status: status.todayCheckedIn ? 'checked-in' : 'not-checked-in',
          credits: credits?.total ?? null,
          streakDays: status.streakDays,
        })
      } catch (error: unknown) {
        const raw = error instanceof Error ? error.message.slice(0, 300) : String(error)
        const message = /gateway auth rejection|refused at the edge/i.test(raw)
          ? '上游网关拒绝了这次请求（边缘 401，多为登录会话在别处刷新/过期或边缘抖动）；已尝试自动续期仍未通过，请重新登录后再测试'
          : raw
        await stack.recordProbe(account.id, 'failed', message)
        entries.push({ region: r, accountId: account.id, accountName: account.name, ok: false, status: 'failed', detail: message })
      }
    }
  }
  return entries
}

/** Convenience for callers that only hold a config document. */
export async function panelContextFromDisk(logger?: StackLogger): Promise<PanelContext> {
  const config = await loadConfig({ ensureApiKey: true })
  return { config, stacks: createStacks(config, logger ?? { warn: () => undefined, error: () => undefined }), ...logger === undefined ? {} : { logger } }
}

export { WorkBuddyNoAccountError, readAllCredits }
