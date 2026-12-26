/**
 * Durable panel test results shared across MCP tool calls and processes.
 *
 * The MCP server builds a fresh stacks object for every `tools/call`, so its
 * in-memory probe map starts empty each time. Without this file, testing one
 * account erased every other account's "测试于 …" status from the panel.
 *
 * @module qoder-connect-workbuddy/probe-store
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveWorkBuddyHome, withFileLock, writeFileAtomic } from './host-peers.ts'
import type { WorkBuddyProbeOutcome } from './probe.ts'
import type { WorkBuddyRegion } from './upstream.ts'

export interface AccountProbe {
  accountId: string
  outcome: WorkBuddyProbeOutcome
  atMs: number
  modelId?: string
  message?: string
  status?: string
  /** When the check-in status was observed (survives newer probes without status). */
  statusAtMs?: number
}

export interface AccountProbesFile {
  version: 1
  updatedAtMs: number
  regions: Record<WorkBuddyRegion, AccountProbe[]>
}

export function accountProbesPath(): string {
  return join(resolveWorkBuddyHome(), 'account-probes.json')
}

export function emptyAccountProbes(): AccountProbesFile {
  return { version: 1, updatedAtMs: 0, regions: { cn: [], global: [] } }
}

function normalizeProbe(value: unknown): AccountProbe | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw['accountId'] !== 'string' || raw['accountId'] === '') return undefined
  if (typeof raw['outcome'] !== 'string' || raw['outcome'] === '') return undefined
  if (typeof raw['atMs'] !== 'number' || !Number.isFinite(raw['atMs'])) return undefined
  return {
    accountId: raw['accountId'],
    outcome: raw['outcome'] as WorkBuddyProbeOutcome,
    atMs: raw['atMs'],
    ...typeof raw['modelId'] === 'string' ? { modelId: raw['modelId'] } : {},
    ...typeof raw['message'] === 'string' ? { message: raw['message'] } : {},
    ...typeof raw['status'] === 'string'
      ? {
          status: raw['status'],
          statusAtMs: typeof raw['statusAtMs'] === 'number' && Number.isFinite(raw['statusAtMs'])
            ? raw['statusAtMs']
            : raw['atMs'],
        }
      : {},
  }
}

function normalizeProbeList(value: unknown): AccountProbe[] {
  if (!Array.isArray(value)) return []
  const byAccount = new Map<string, AccountProbe>()
  for (const item of value) {
    const probe = normalizeProbe(item)
    if (probe === undefined) continue
    const previous = byAccount.get(probe.accountId)
    if (previous === undefined || probe.atMs >= previous.atMs) byAccount.set(probe.accountId, probe)
  }
  return [...byAccount.values()]
}

export function normalizeAccountProbes(value: unknown): AccountProbesFile {
  const raw = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const regions = typeof raw['regions'] === 'object' && raw['regions'] !== null && !Array.isArray(raw['regions'])
    ? raw['regions'] as Record<string, unknown>
    : {}
  return {
    version: 1,
    updatedAtMs: typeof raw['updatedAtMs'] === 'number' && Number.isFinite(raw['updatedAtMs']) ? raw['updatedAtMs'] : 0,
    regions: {
      cn: normalizeProbeList(regions['cn']),
      global: normalizeProbeList(regions['global']),
    },
  }
}

/** Read the persisted panel probes; undefined when the file is missing/corrupt. */
export async function readAccountProbes(): Promise<AccountProbesFile | undefined> {
  try {
    return normalizeAccountProbes(JSON.parse(await readFile(accountProbesPath(), 'utf8')))
  } catch {
    return undefined
  }
}

/** Upsert one account's last test result under the cross-process lock. Never throws. */
export async function recordAccountProbe(region: WorkBuddyRegion, probe: AccountProbe): Promise<void> {
  const path = accountProbesPath()
  try {
    await withFileLock(path, async () => {
      const current = await readAccountProbes() ?? emptyAccountProbes()
      const normalized = normalizeProbe(probe)
      if (normalized === undefined) return
      const existing = current.regions[region].find(item => item.accountId === normalized.accountId)
      // Out-of-order writes (two processes probing the same account) must not
      // overwrite a newer result with an older one.
      if (existing !== undefined && existing.atMs > normalized.atMs) return
      const rest = current.regions[region].filter(item => item.accountId !== normalized.accountId)
      current.regions[region] = [...rest, normalized]
      current.updatedAtMs = Date.now()
      await writeFileAtomic(path, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 })
    }, { waitMs: 5000 })
  } catch {
    // Best-effort UI status only.
  }
}

/** Clear one region's persisted probes (the panel's "清除冷却"). Never throws. */
export async function clearAccountProbes(region: WorkBuddyRegion): Promise<void> {
  const path = accountProbesPath()
  try {
    await withFileLock(path, async () => {
      const current = await readAccountProbes() ?? emptyAccountProbes()
      if (current.regions[region].length === 0) return
      current.regions[region] = []
      current.updatedAtMs = Date.now()
      await writeFileAtomic(path, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 })
    }, { waitMs: 5000 })
  } catch {
    // Best-effort UI status only.
  }
}

/** Remove one deleted account's persisted probe record. Never throws. */
export async function removeAccountProbe(region: WorkBuddyRegion, accountId: string): Promise<void> {
  const path = accountProbesPath()
  try {
    await withFileLock(path, async () => {
      const current = await readAccountProbes() ?? emptyAccountProbes()
      const next = current.regions[region].filter(item => item.accountId !== accountId)
      if (next.length === current.regions[region].length) return
      current.regions[region] = next
      current.updatedAtMs = Date.now()
      await writeFileAtomic(path, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 })
    }, { waitMs: 5000 })
  } catch {
    // Best-effort UI status only.
  }
}
