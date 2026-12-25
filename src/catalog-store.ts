/**
 * Durable per-region model catalog cache.
 *
 * Every MCP `tools/call` (and every gateway restart) built a fresh stack whose
 * catalog fell back to the static snapshot — so clicking 「刷新模型目录」 showed
 * the live roster only until the next panel action / region refresh rebuilt the
 * snapshot, at which point the live state (and models only upstream publishes)
 * disappeared. Persisting the last successful live roster here makes the
 * refreshed catalog survive subsequent tool calls, region switches and
 * restarts; the usual TTL still decides when the next refresh is due.
 *
 * @module qoder-connect-workbuddy/catalog-store
 */

import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveWorkBuddyHome, withFileLock, writeFileAtomic } from './host-peers.ts'
import type { WorkBuddyModelInfo } from './catalog.ts'
import type { WorkBuddyRegion } from './upstream.ts'

export interface CatalogCacheEntry {
  fetchedAtMs: number
  models: WorkBuddyModelInfo[]
  degraded?: unknown
}

export interface CatalogCacheFile {
  version: 1
  updatedAtMs: number
  regions: Partial<Record<WorkBuddyRegion, CatalogCacheEntry>>
}

export function catalogCachePath(): string {
  return join(resolveWorkBuddyHome(), 'catalog-cache.json')
}

function sanitizeModel(raw: unknown): WorkBuddyModelInfo | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const model = raw as Record<string, unknown>
  if (typeof model['id'] !== 'string' || model['id'] === '') return undefined
  const id = model['id']
  const name = typeof model['name'] === 'string' && model['name'] !== '' ? model['name'] : id
  const contextWindow = typeof model['contextWindow'] === 'number' && Number.isFinite(model['contextWindow']) && model['contextWindow'] > 0
    ? model['contextWindow']
    : 1_000_000
  const maxTokens = typeof model['maxTokens'] === 'number' && Number.isFinite(model['maxTokens']) && model['maxTokens'] > 0
    ? model['maxTokens']
    : 64_000
  return { ...model, id, name, contextWindow, maxTokens } as unknown as WorkBuddyModelInfo
}

export function normalizeCatalogCache(value: unknown): CatalogCacheFile {
  const file: CatalogCacheFile = { version: 1, updatedAtMs: 0, regions: {} }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return file
  const raw = value as Record<string, unknown>
  file.updatedAtMs = typeof raw['updatedAtMs'] === 'number' && Number.isFinite(raw['updatedAtMs']) ? raw['updatedAtMs'] : 0
  const regions = typeof raw['regions'] === 'object' && raw['regions'] !== null && !Array.isArray(raw['regions'])
    ? raw['regions'] as Record<string, unknown>
    : {}
  for (const region of ['cn', 'global'] as const) {
    const entry = regions[region]
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    if (!Array.isArray(record['models'])) continue
    const models: WorkBuddyModelInfo[] = []
    for (const item of record['models']) {
      const model = sanitizeModel(item)
      if (model !== undefined) models.push(model)
    }
    if (models.length === 0) continue
    const fetchedAtMs = typeof record['fetchedAtMs'] === 'number' && Number.isFinite(record['fetchedAtMs']) && record['fetchedAtMs'] > 0
      ? record['fetchedAtMs']
      : Date.now()
    file.regions[region] = {
      fetchedAtMs,
      models,
      ...record['degraded'] === undefined ? {} : { degraded: record['degraded'] },
    }
  }
  return file
}

/** Synchronous read used when constructing a stack (keeps `models()` immediately live). */
export function readCatalogCacheSync(region: WorkBuddyRegion): CatalogCacheEntry | undefined {
  try {
    return normalizeCatalogCache(JSON.parse(readFileSync(catalogCachePath(), 'utf8'))).regions[region]
  } catch {
    return undefined
  }
}

export async function readCatalogCache(region: WorkBuddyRegion): Promise<CatalogCacheEntry | undefined> {
  try {
    return normalizeCatalogCache(JSON.parse(await readFile(catalogCachePath(), 'utf8'))).regions[region]
  } catch {
    return undefined
  }
}

/** Persist the last successful live roster for one region. Best effort; never throws. */
export async function saveCatalogCache(region: WorkBuddyRegion, entry: CatalogCacheEntry): Promise<void> {
  const models: WorkBuddyModelInfo[] = []
  for (const model of entry.models) {
    const clean = sanitizeModel(model)
    if (clean !== undefined) models.push(clean)
  }
  if (models.length === 0) return
  try {
    await withFileLock(catalogCachePath(), async () => {
      let file: CatalogCacheFile
      try {
        file = normalizeCatalogCache(JSON.parse(await readFile(catalogCachePath(), 'utf8')))
      } catch {
        file = { version: 1, updatedAtMs: 0, regions: {} }
      }
      file.regions[region] = {
        fetchedAtMs: entry.fetchedAtMs,
        models,
        ...entry.degraded === undefined ? {} : { degraded: entry.degraded },
      }
      file.updatedAtMs = Date.now()
      await writeFileAtomic(catalogCachePath(), `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
    }, { waitMs: 5000 })
  } catch {
    // Cache is an optimisation only.
  }
}
