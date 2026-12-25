/**
 * qoder-connect-workbuddy configuration.
 *
 * One JSON document under the plugin home:
 *
 *   $QODER_WORKBUDDY_HOME/config.json      (default ~/.qoder-connect-workbuddy/config.json)
 *
 * Everything here is optional: a missing file, a truncated file, or a field of
 * the wrong type degrades to the default instead of refusing to start. The one
 * value that is WRITTEN BACK on first load is the local gateway's API key, so
 * the "Base URL + API key" pair the user pastes into Qoder stays stable across
 * restarts (and a stable port, so the Base URL never has to be edited).
 *
 * @module qoder-connect-workbuddy/config
 */

import { readFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { resolveWorkBuddyHome, writeFileAtomic } from './host-peers.ts'
import type { WorkBuddyRegion } from './upstream.ts'

/** Default loopback port of the OpenAI-compatible gateway. */
export const DEFAULT_GATEWAY_PORT = 17890
/** Default bind address: loopback only. Never 0.0.0.0 — this endpoint spends credits. */
export const DEFAULT_GATEWAY_HOST = '127.0.0.1'
/** Prefix of the generated local API key (recognizable as "not an upstream token"). */
export const LOCAL_KEY_PREFIX = 'wbw-'

/** One region's account-pool policy (independent for 国内版 and 国际版). */
export interface WorkBuddyRegionPoolConfig {
  /** Whether this region's account pool is active. */
  enabled: boolean
  /** Minimum credits an account must have to be picked (0 = no floor). */
  creditFloor: number
  /** Ranking mode: auto (rank) or manual (follow `order`). */
  mode: 'auto' | 'manual'
  /** Manual account order. */
  order?: string[]
  /**
   * Accounts checked into this region's pool (participate in rotation / batch
   * actions). ABSENT = all listed accounts; the sentinel `__none__` means none.
   */
  selected?: string[]
}

export interface WorkBuddyRegionConfig {
  /** Whether this region's models are offered by the gateway and MCP tools. */
  enabled: boolean
  /** Explicitly selected account id for this region; absent = automatic. */
  accountId?: string
  /** Per-model context-window overrides, passed to deriveCatalog(). */
  contextBudgets?: Record<string, number>
  /** Model ids hidden from /v1/models and MCP listings (never blocks a direct id). */
  disabledModels?: string[]
  /**
   * Enabled model ids (the model tab's checkboxes). ABSENT = every model the
   * upstream publishes is offered; a non-empty array narrows the roster to
   * those ids (deriveCatalog keeps the full roster if none of them still exist).
   */
  enabledModelIds?: string[]
  /**
   * Model ids whose image input checkbox is ON. ABSENT = trust the upstream's
   * `supportsImages` flag; a present array restricts image input to its ids.
   */
  imageModelIds?: string[]
  /** This region's account-pool settings. */
  pool: WorkBuddyRegionPoolConfig
  /** Claim the daily check-in reward automatically (国内版 only; ignored for 国际版). */
  autoCheckin: boolean
  /** Redeem claimable growth streak tiers automatically. */
  growthRedeem: boolean
  /** Light today's "active" heatmap cell automatically. */
  growthActivity: boolean
  /** Refresh renewable credentials inside the early-refresh window. */
  refreshCredentials: boolean
}

export interface QoderWorkBuddyConfig {
  version: 1
  gateway: {
    host: string
    port: number
    /** Bearer token local clients must present. Generated once on first load. */
    apiKey: string
    /** Whether the in-plugin auto-start (MCP + SessionStart hook) may bring the gateway up. */
    autoStart: boolean
  }
  /** Region used for an unprefixed model id when both regions are available. */
  defaultRegion: 'auto' | WorkBuddyRegion
  regions: { cn: WorkBuddyRegionConfig; global: WorkBuddyRegionConfig }
  /** Account pool: automatic failover across accounts on per-account failures. */
  pool: {
    enabled: boolean
    /** Minimum credits an account must have to be picked (0 = no floor). */
    creditFloor: number
    /** Order in which accounts are tried; absent = automatic ranking. */
    order?: string[]
    /** Ranking mode shown by the panel: auto (rank) or manual (follow `order`). */
    mode: 'auto' | 'manual'
    /**
     * Accounts checked in the panel's account list (participate in pool
     * rotation / batch actions). ABSENT = all listed accounts; the sentinel
     * `__none__` means nothing is checked.
     */
    selected?: string[]
  }
  /** Background account care tasks (run by the gateway daemon). */
  accounts: {
    /** Claim the daily check-in reward once per day for every pool account. */
    autoCheckin: boolean
    /** Redeem claimable growth streak tiers once per day. */
    autoRedeemGrowth: boolean
    /** Light today's "active" heatmap cell once per day (sends one short console message). */
    autoActivateToday: boolean
    /** Refresh still-valid renewable credentials inside the early-refresh window. */
    earlyRefresh: boolean
  }
  request: {
    /** Move trailing injected user blocks before the real prompt (usage-page display). */
    keepPromptLast: boolean
    /** Channel-gate perturbation policy: off | failure (learn on success) | always. */
    channelPerturbation: 'off' | 'failure' | 'always'
    /** Send the official client identity headers on chat requests. */
    usageIdentity: boolean
    /** Device wire profile: balanced (default) | conservative. */
    wireProfile?: 'balanced' | 'conservative'
    /** Rewrite DSH-style session-title requests to the free lightweight model. */
    sessionTitleModel: boolean
  }
  catalog: {
    /** How long a live model roster stays fresh before it is re-read. */
    ttlMs: number
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value : fallback
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function stringRecord(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined
  const out: Record<string, number> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) out[key] = raw
  }
  return Object.keys(out).length === 0 ? undefined : out
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((item): item is string => typeof item === 'string' && item !== '')
  return out.length === 0 ? undefined : out
}

function baseRegionConfig(): WorkBuddyRegionConfig {
  return {
    enabled: true,
    pool: { enabled: true, creditFloor: 0, mode: 'auto' },
    autoCheckin: false,
    growthRedeem: false,
    growthActivity: false,
    refreshCredentials: true,
  }
}

function parseRegionConfig(
  value: unknown,
  legacyPool: { enabled: boolean; creditFloor: number; mode: 'auto' | 'manual'; order?: string[]; selected?: string[] } = { enabled: true, creditFloor: 0, mode: 'auto' },
  legacyFlags: { autoCheckin: boolean; growthRedeem: boolean; growthActivity: boolean; refreshCredentials: boolean } = { autoCheckin: false, growthRedeem: false, growthActivity: false, refreshCredentials: true },
): WorkBuddyRegionConfig {
  const raw = isRecord(value) ? value : {}
  const accountId = typeof raw['accountId'] === 'string' && raw['accountId'] !== '' ? raw['accountId'] : undefined
  const budgets = stringRecord(raw['contextBudgets'])
  const disabled = stringList(raw['disabledModels']) ?? []
  const enabledModels = stringList(raw['enabledModelIds'])
  const imageModels = stringList(raw['imageModelIds'])
  const rawPool = isRecord(raw['pool']) ? raw['pool'] : {}
  const order = stringList(rawPool['order']) ?? legacyPool.order
  const selected = stringList(rawPool['selected']) ?? legacyPool.selected
  const poolModeRaw = rawPool['mode']
  const poolMode: 'auto' | 'manual' = poolModeRaw === 'manual' ? 'manual' : poolModeRaw === 'auto' ? 'auto' : legacyPool.mode
  return {
    enabled: bool(raw['enabled'], true),
    ...accountId === undefined ? {} : { accountId },
    ...budgets === undefined ? {} : { contextBudgets: budgets },
    ...disabled.length === 0 ? {} : { disabledModels: disabled },
    ...enabledModels === undefined ? {} : { enabledModelIds: enabledModels },
    ...imageModels === undefined ? {} : { imageModelIds: imageModels },
    pool: {
      enabled: bool(rawPool['enabled'], legacyPool.enabled),
      creditFloor: Math.max(0, num(rawPool['creditFloor'], legacyPool.creditFloor)),
      mode: poolMode,
      ...order === undefined ? {} : { order },
      ...selected === undefined ? {} : { selected },
    },
    autoCheckin: bool(raw['autoCheckin'], legacyFlags.autoCheckin),
    growthRedeem: bool(raw['growthRedeem'], legacyFlags.growthRedeem),
    growthActivity: bool(raw['growthActivity'], legacyFlags.growthActivity),
    refreshCredentials: bool(raw['refreshCredentials'], legacyFlags.refreshCredentials),
  }
}

/** A fresh random local API key. 32 bytes of entropy, hex-encoded. */
export function generateLocalApiKey(): string {
  return `${LOCAL_KEY_PREFIX}${randomBytes(24).toString('hex')}`
}

export function defaultConfig(): QoderWorkBuddyConfig {
  return {
    version: 1,
    gateway: {
      host: DEFAULT_GATEWAY_HOST,
      port: DEFAULT_GATEWAY_PORT,
      apiKey: '',
      autoStart: true,
    },
    defaultRegion: 'auto',
    regions: { cn: baseRegionConfig(), global: baseRegionConfig() },
    pool: { enabled: true, creditFloor: 0, mode: 'auto' },
    accounts: {
      autoCheckin: false,
      autoRedeemGrowth: false,
      autoActivateToday: false,
      earlyRefresh: true,
    },
    request: {
      keepPromptLast: false,
      channelPerturbation: 'failure',
      usageIdentity: false,
      sessionTitleModel: false,
    },
    catalog: { ttlMs: 10 * 60_000 },
  }
}

/** Normalize any parsed JSON into a complete config, never throwing on bad fields. */
export function normalizeConfig(value: unknown): QoderWorkBuddyConfig {
  const defaults = defaultConfig()
  const raw = isRecord(value) ? value : {}
  const gateway = isRecord(raw['gateway']) ? raw['gateway'] : {}
  const pool = isRecord(raw['pool']) ? raw['pool'] : {}
  const accounts = isRecord(raw['accounts']) ? raw['accounts'] : {}
  const request = isRecord(raw['request']) ? raw['request'] : {}
  const catalog = isRecord(raw['catalog']) ? raw['catalog'] : {}
  const regions = isRecord(raw['regions']) ? raw['regions'] : {}

  const port = Math.trunc(num(gateway['port'], defaults.gateway.port))
  const defaultRegionRaw = raw['defaultRegion']
  const defaultRegion: QoderWorkBuddyConfig['defaultRegion'] =
    defaultRegionRaw === 'cn' || defaultRegionRaw === 'global' ? defaultRegionRaw : 'auto'
  const perturbation = request['channelPerturbation']
  const channelPerturbation: QoderWorkBuddyConfig['request']['channelPerturbation'] =
    perturbation === 'off' || perturbation === 'always' ? perturbation : 'failure'
  const wireProfileRaw = request['wireProfile']
  const wireProfile = wireProfileRaw === 'balanced' || wireProfileRaw === 'conservative' ? wireProfileRaw : undefined
  const order = stringList(pool['order'])
  const selected = stringList(pool['selected'])
  const poolMode: QoderWorkBuddyConfig['pool']['mode'] = pool['mode'] === 'manual' ? 'manual' : 'auto'
  // Existing configs stored the pool / automation switches once at the top
  // level; they seed both regions so each region starts with the user's
  // current choices and can then be edited independently.
  const legacyPool = {
    enabled: bool(pool['enabled'], defaults.pool.enabled),
    creditFloor: Math.max(0, num(pool['creditFloor'], 0)),
    mode: poolMode,
    ...order === undefined ? {} : { order },
    ...selected === undefined ? {} : { selected },
  }
  const legacyFlags = {
    autoCheckin: bool(accounts['autoCheckin'], defaults.accounts.autoCheckin),
    growthRedeem: bool(accounts['autoRedeemGrowth'], defaults.accounts.autoRedeemGrowth),
    growthActivity: bool(accounts['autoActivateToday'], defaults.accounts.autoActivateToday),
    refreshCredentials: bool(accounts['earlyRefresh'], defaults.accounts.earlyRefresh),
  }

  return {
    version: 1,
    gateway: {
      host: str(gateway['host'], defaults.gateway.host),
      port: port >= 1024 && port <= 65535 ? port : defaults.gateway.port,
      apiKey: str(gateway['apiKey'], ''),
      autoStart: bool(gateway['autoStart'], defaults.gateway.autoStart),
    },
    defaultRegion,
    regions: {
      cn: parseRegionConfig(regions['cn'], legacyPool, legacyFlags),
      global: parseRegionConfig(regions['global'], legacyPool, legacyFlags),
    },
    pool: {
      enabled: bool(pool['enabled'], defaults.pool.enabled),
      creditFloor: Math.max(0, num(pool['creditFloor'], 0)),
      mode: poolMode,
      ...order !== undefined && order.length > 0 ? { order } : {},
      ...selected !== undefined && selected.length > 0 ? { selected } : {},
    },
    accounts: {
      autoCheckin: bool(accounts['autoCheckin'], defaults.accounts.autoCheckin),
      autoRedeemGrowth: bool(accounts['autoRedeemGrowth'], defaults.accounts.autoRedeemGrowth),
      autoActivateToday: bool(accounts['autoActivateToday'], defaults.accounts.autoActivateToday),
      earlyRefresh: bool(accounts['earlyRefresh'], defaults.accounts.earlyRefresh),
    },
    request: {
      keepPromptLast: bool(request['keepPromptLast'], defaults.request.keepPromptLast),
      channelPerturbation,
      usageIdentity: bool(request['usageIdentity'], defaults.request.usageIdentity),
      ...wireProfile === undefined ? {} : { wireProfile },
      sessionTitleModel: bool(request['sessionTitleModel'], defaults.request.sessionTitleModel),
    },
    catalog: {
      ttlMs: Math.max(15_000, Math.trunc(num(catalog['ttlMs'], defaults.catalog.ttlMs))),
    },
  }
}

/** Absolute path of the configuration document. */
export function configPath(): string {
  return join(resolveWorkBuddyHome(), 'config.json')
}

/**
 * Read the configuration. A missing or unreadable document yields the defaults.
 *
 * When `ensureApiKey` is true (the default) and no key is stored yet, one is
 * generated and persisted, so the value returned is the one the gateway will
 * keep requiring until the user clears it.
 */
export async function loadConfig(options?: { ensureApiKey?: boolean }): Promise<QoderWorkBuddyConfig> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(configPath(), 'utf8')) as unknown
  } catch {
    parsed = undefined
  }
  const config = normalizeConfig(parsed)
  const ensureKey = options?.ensureApiKey !== false
  if (ensureKey && config.gateway.apiKey === '') {
    config.gateway.apiKey = generateLocalApiKey()
    await saveConfig(config)
  }
  return config
}

/** Persist the configuration atomically (0600 on POSIX). */
export async function saveConfig(config: QoderWorkBuddyConfig): Promise<void> {
  await writeFileAtomic(configPath(), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
}
