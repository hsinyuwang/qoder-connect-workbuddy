/**
 * Panel snapshot builder: aggregates config, accounts, credits, catalog, probes and stats.
 * Never exposes tokens or the full gateway API key.
 * @module qoder-connect-workbuddy/panel/snapshot
 */

import type { QoderWorkBuddyConfig, WorkBuddyRegionConfig } from '../config.ts'
import { REGIONS, type Stacks } from '../ops.ts'
import { WorkBuddyNoAccountError, modelDisplayName, type StackLogger, type WorkBuddyStack } from '../stack.ts'
import { checkGateway, gatewayBaseUrl, gatewayOrigin } from '../daemon.ts'
import { localDay } from '../automation.ts'
import { hasUsage, readUsageStats } from '../stats-store.ts'
import { readAccountProbes } from '../probe-store.ts'
import { PLUGIN_NAME, WORKBUDDY_CONNECT_VERSION } from '../version.ts'
import { resolveWorkBuddyHome } from '../host-peers.ts'
import type { WorkBuddyRegion } from '../upstream.ts'
import type { WorkBuddyModelInfo } from '../catalog.ts'
import type { PanelContext } from './types.ts'
import { isRecord, mergeProbes, maskApiKey, configRevision } from './utils.ts'

function canonicalGatewayId(_region: WorkBuddyRegion, id: string): string {
  return id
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
      request: config.request,
      catalog: config.catalog,
      regions: config.regions,
    },
    regions,
    automation: { day: localDay(nowMs) },
  }
}
