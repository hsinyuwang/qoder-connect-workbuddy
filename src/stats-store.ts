/**
 * Durable usage counters shared by the gateway process and the MCP server
 * process. Every WorkBuddy chat request (gateway HTTP, `/workbuddy`, MCP
 * `workbuddy_ask`, …) bumps this file under a cross-process lock, so the
 * panel's 统计 / 诊断 always reflect real usage — across processes and
 * restarts.
 *
 * @module qoder-connect-workbuddy/stats-store
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveWorkBuddyHome, withFileLock, writeFileAtomic } from './host-peers.ts'
import type { WorkBuddyRegion } from './upstream.ts'

export interface RegionUsageStats {
  requests: number
  successes: number
  failures: number
  failovers: number
  credits: number
  byModel: Record<string, { requests: number; credits: number }>
}

export interface UsageStatsFile {
  version: 1
  updatedAtMs: number
  regions: Record<WorkBuddyRegion, RegionUsageStats>
}

export interface UsageDelta {
  requests?: number
  successes?: number
  failures?: number
  failovers?: number
  credits?: number
  /** When set, the same deltas are also applied to this model's row. */
  modelId?: string
  modelRequests?: number
  modelCredits?: number
}

export function emptyRegionUsage(): RegionUsageStats {
  return { requests: 0, successes: 0, failures: 0, failovers: 0, credits: 0, byModel: {} }
}

export function emptyUsageStats(): UsageStatsFile {
  return { version: 1, updatedAtMs: 0, regions: { cn: emptyRegionUsage(), global: emptyRegionUsage() } }
}

export function usageStatsPath(): string {
  return join(resolveWorkBuddyHome(), 'usage-stats.json')
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6
}

function numberAt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function normalizeRegionUsage(value: unknown): RegionUsageStats {
  const raw = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const byModel: Record<string, { requests: number; credits: number }> = {}
  if (typeof raw['byModel'] === 'object' && raw['byModel'] !== null && !Array.isArray(raw['byModel'])) {
    for (const [modelId, row] of Object.entries(raw['byModel'] as Record<string, unknown>)) {
      if (typeof row !== 'object' || row === null || Array.isArray(row)) continue
      const record = row as Record<string, unknown>
      byModel[modelId] = { requests: numberAt(record['requests']), credits: round6(numberAt(record['credits'])) }
    }
  }
  return {
    requests: numberAt(raw['requests']),
    successes: numberAt(raw['successes']),
    failures: numberAt(raw['failures']),
    failovers: numberAt(raw['failovers']),
    credits: round6(numberAt(raw['credits'])),
    byModel,
  }
}

export function normalizeUsageStats(value: unknown): UsageStatsFile {
  const raw = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const regions = typeof raw['regions'] === 'object' && raw['regions'] !== null && !Array.isArray(raw['regions'])
    ? raw['regions'] as Record<string, unknown>
    : {}
  return {
    version: 1,
    updatedAtMs: numberAt(raw['updatedAtMs']),
    regions: {
      cn: normalizeRegionUsage(regions['cn']),
      global: normalizeRegionUsage(regions['global']),
    },
  }
}

/** Read the persisted usage counters; undefined when the file is missing/corrupt. */
export async function readUsageStats(): Promise<UsageStatsFile | undefined> {
  try {
    return normalizeUsageStats(JSON.parse(await readFile(usageStatsPath(), 'utf8')))
  } catch {
    return undefined
  }
}

/** Whether a region has any recorded activity. */
export function hasUsage(stats: RegionUsageStats | undefined): boolean {
  if (stats === undefined) return false
  return stats.requests > 0 || stats.successes > 0 || stats.failures > 0 || stats.failovers > 0 || stats.credits > 0
}

/**
 * Apply one delta atomically under the sibling lock. Never throws: usage
 * accounting must never fail a chat request.
 */
export async function bumpUsageStats(region: WorkBuddyRegion, delta: UsageDelta): Promise<void> {
  const path = usageStatsPath()
  try {
    await withFileLock(path, async () => {
      const current = await readUsageStats() ?? emptyUsageStats()
      const target = current.regions[region]
      target.requests += delta.requests ?? 0
      target.successes += delta.successes ?? 0
      target.failures += delta.failures ?? 0
      target.failovers += delta.failovers ?? 0
      target.credits = round6(target.credits + (delta.credits ?? 0))
      if (delta.modelId !== undefined && delta.modelId !== '') {
        const row = target.byModel[delta.modelId] ?? { requests: 0, credits: 0 }
        row.requests += delta.modelRequests ?? 0
        row.credits = round6(row.credits + (delta.modelCredits ?? 0))
        target.byModel[delta.modelId] = row
      }
      current.updatedAtMs = Date.now()
      await writeFileAtomic(path, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 })
    }, { waitMs: 5000 })
  } catch {
    // Best-effort diagnostics only.
  }
}
