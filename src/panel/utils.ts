/**
 * Pure panel utilities shared by the snapshot / set / actions modules.
 * @module qoder-connect-workbuddy/panel/utils
 */

import { createHash } from 'node:crypto'
import type { QoderWorkBuddyConfig } from '../config.ts'

export function isRecord(value: unknown): value is Record<string, unknown> {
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
