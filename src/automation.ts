/**
 * Background account care tasks: daily check-in, growth-streak redemption and
 * lighting today's activity heatmap — the three "auto" toggles on the panel's
 * 账号 tab. Executed by the gateway daemon on a timer; results are kept in a
 * small per-day state file so the same action is not repeated on the same day.
 *
 * @module qoder-connect-workbuddy/automation
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveWorkBuddyHome, writeFileAtomic } from './host-peers.ts'
import type { QoderWorkBuddyConfig } from './config.ts'
import { activateGrowth } from './growth-acp.ts'
import { preferredAccountName, type WorkBuddyCredential } from './auth.ts'
import type { StackLogger, WorkBuddyStack } from './stack.ts'
import { isTravelNoBuddyError, type WorkBuddyRegion } from './upstream.ts'
import { advanceTravel } from './growth-travel.ts'
import { AUTOMATION } from './constants.ts'

export type AutomationAction = 'checkin' | 'redeem-growth' | 'activate-today' | 'travel'

export interface AutomationEntry {
  region: WorkBuddyRegion
  accountId: string
  accountName: string
  action: AutomationAction
  ok: boolean
  status: string
  detail?: string
  credit?: number
}

export interface SweepOptions {
  region?: WorkBuddyRegion
  /** Restrict to these account ids (exact or prefix). */
  accountIds?: string[]
  checkin?: boolean
  redeemGrowth?: boolean
  activateToday?: boolean
  /** Advance the Buddy cat travel state machine (CN growth job). */
  travel?: boolean
}


const GAP_MS = AUTOMATION.GAP_MS

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Local calendar day key `YYYY-MM-DD`. */
export function localDay(nowMs: number = Date.now()): string {
  const date = new Date(nowMs)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Billing/console origin an account's care endpoints live on. */
export function billingOrigin(_credential: Pick<WorkBuddyCredential, 'domain'>): string {
  return 'https://www.codebuddy.cn'
}

/** Accounts the user's selection allows: exact ids or unique prefixes. */
function accountSelected(accountId: string, filter: readonly string[] | undefined): boolean {
  if (filter === undefined || filter.length === 0) return true
  return filter.some(item => accountId === item || accountId.startsWith(item))
}

function accountNameOf(credential: Pick<WorkBuddyCredential, 'nickname' | 'displayName' | 'enterpriseUserName' | 'uid'> | undefined, fallback: string): string {
  if (credential === undefined) return fallback
  return preferredAccountName(credential) || fallback
}

/**
 * Run the requested care actions once over the selected accounts.
 * Never throws for an individual account failure: each outcome is one entry.
 */
export async function runSweep(
  config: QoderWorkBuddyConfig,
  stacks: Record<WorkBuddyRegion, WorkBuddyStack>,
  logger: StackLogger | undefined,
  options: SweepOptions,
): Promise<AutomationEntry[]> {
  const entries: AutomationEntry[] = []
  const regions: WorkBuddyRegion[] = options.region === undefined ? ['cn'] : [options.region]
  for (const region of regions) {
    if (config.regions[region].enabled === false) continue
    const stack = stacks[region]
    let accounts
    try {
      accounts = await stack.accounts()
    } catch {
      continue
    }
    for (const account of accounts) {
      if (!accountSelected(account.id, options.accountIds)) continue
      let credential = await stack.store.credentialForUse(account.id, 'on-demand').catch(() => undefined)
        ?? await stack.store.credentialFor(account.id).catch(() => undefined)
      if (credential === undefined) continue
      const name = accountNameOf(credential, account.name || account.id.slice(0, 8))

      if (options.checkin === true) {
        if (account.enterprise) {
          entries.push({ region, accountId: account.id, accountName: name, action: 'checkin', ok: true, status: 'skipped-enterprise' })
        } else {
          try {
            const status = await stack.client.fetchCheckinStatus(credential)
            if (status.todayCheckedIn) {
              await stack.recordCheckinStatus(account.id, 'checked-in')
              entries.push({ region, accountId: account.id, accountName: name, action: 'checkin', ok: true, status: 'already-checked-in' })
            } else {
              const claim = await stack.client.claimDailyCheckin(credential)
              await stack.recordCheckinStatus(account.id, 'checked-in')
              entries.push({ region, accountId: account.id, accountName: name, action: 'checkin', ok: true, status: 'claimed', credit: claim.credit })
            }
          } catch (error: unknown) {
            entries.push({ region, accountId: account.id, accountName: name, action: 'checkin', ok: false, status: 'failed', detail: error instanceof Error ? error.message.slice(0, 200) : String(error) })
          }
        }
        await sleep(GAP_MS)
      }

      if (options.redeemGrowth === true) {
        try {
          const streak = await stack.client.fetchGrowthStreak(credential)
          const tiers = streak?.availableTiers ?? []
          if (tiers.length === 0) {
            entries.push({ region, accountId: account.id, accountName: name, action: 'redeem-growth', ok: true, status: 'none-available' })
          } else {
            let total = 0
            let redeemed = 0
            const failures: string[] = []
            for (const tier of tiers) {
              try {
                const result = await stack.client.redeemGrowthTier(credential, tier)
                redeemed += 1
                if (typeof result.credit === 'number') total += result.credit
              } catch (error: unknown) {
                failures.push(`${tier}: ${error instanceof Error ? error.message.slice(0, 120) : String(error)}`)
              }
              await sleep(GAP_MS)
            }
            entries.push({
              region,
              accountId: account.id,
              accountName: name,
              action: 'redeem-growth',
              ok: failures.length === 0,
              status: `redeemed ${redeemed}/${tiers.length}`,
              ...total > 0 ? { credit: total } : {},
              ...failures.length > 0 ? { detail: failures.join('; ') } : {},
            })
          }
        } catch (error: unknown) {
          entries.push({ region, accountId: account.id, accountName: name, action: 'redeem-growth', ok: false, status: 'failed', detail: error instanceof Error ? error.message.slice(0, 200) : String(error) })
        }
        await sleep(GAP_MS)
      }

      if (options.activateToday === true) {
        try {
          const today = await stack.client.fetchGrowthToday(credential)
          if (today?.isActive === true) {
            entries.push({ region, accountId: account.id, accountName: name, action: 'activate-today', ok: true, status: 'already-active' })
          } else {
            const free = stack.models().find(model => model.id === 'hy4.1-flash' && model.creditMultiplier === 0)
              ?? stack.models().filter(model => model.creditMultiplier === 0).sort((a, b) => b.contextWindow - a.contextWindow)[0]
              ?? stack.models()[0]
            if (free === undefined) {
              entries.push({ region, accountId: account.id, accountName: name, action: 'activate-today', ok: false, status: 'failed', detail: 'no model available to send the activation message' })
            } else {
              const origin = billingOrigin(credential)
              const result = await activateGrowth({
                base: origin,
                accessToken: credential.accessToken,
                origin,
                model: free.id,
                heatmap: async () => {
                  const now = await stack.client.fetchGrowthToday(credential)
                  return now === undefined ? undefined : { isActive: now.isActive, score: now.score }
                },
              })
              entries.push({
                region,
                accountId: account.id,
                accountName: name,
                action: 'activate-today',
                ok: result.status !== 'failed',
                status: result.status,
                ...result.reason === undefined ? {} : { detail: result.reason.slice(0, 200) },
              })
            }
          }
        } catch (error: unknown) {
          entries.push({ region, accountId: account.id, accountName: name, action: 'activate-today', ok: false, status: 'failed', detail: error instanceof Error ? error.message.slice(0, 200) : String(error) })
        }
        await sleep(GAP_MS)
      }

      if (options.travel === true) {
        try {
          const result = await advanceTravel(credential, {
            readStatus: c => stack.client.fetchTravelStatus(c),
            readLocations: c => stack.client.fetchTravelConfig(c),
            depart: (c, id) => stack.client.departTravel(c, id),
            claim: (c, id) => stack.client.claimTravel(c, id),
            isNoBuddy: isTravelNoBuddyError,
          })
          const status = result.reason === undefined ? result.status : `${result.status}:${result.reason}`
          entries.push({
            region,
            accountId: account.id,
            accountName: name,
            action: 'travel',
            ok: result.status !== 'failed',
            status,
            ...result.credit === undefined ? {} : { credit: result.credit },
            ...result.message === undefined ? {} : { detail: result.message.slice(0, 200) },
          })
        } catch (error: unknown) {
          entries.push({ region, accountId: account.id, accountName: name, action: 'travel', ok: false, status: 'failed', detail: error instanceof Error ? error.message.slice(0, 200) : String(error) })
        }
        await sleep(GAP_MS)
      }
    }
  }
  if (entries.length > 0) {
    logger?.info?.(`qoder-connect-workbuddy: automation run: ${entries.map(entry => `${entry.action}/${entry.accountName}=${entry.status}`).join(', ')}`)
  }
  return entries
}

// ---------------------------------------------------------------------------
// Per-day state (so the scheduler does not repeat a finished action today)
// ---------------------------------------------------------------------------

interface AutomationState {
  day: string
  done: Record<string, { atMs: number; status: string }>
}

function statePath(): string {
  return join(resolveWorkBuddyHome(), 'automation-state.json')
}

async function readState(): Promise<AutomationState> {
  const today = localDay()
  try {
    const parsed = JSON.parse(await readFile(statePath(), 'utf8')) as Partial<AutomationState>
    if (parsed.day === today && typeof parsed.done === 'object' && parsed.done !== null) {
      return { day: today, done: parsed.done as AutomationState['done'] }
    }
  } catch {
    // missing/corrupt state starts a fresh day
  }
  return { day: today, done: {} }
}

async function writeState(state: AutomationState): Promise<void> {
  try {
    await writeFileAtomic(statePath(), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  } catch {
    // State is an optimisation, never a correctness requirement.
  }
}

export function stateKey(action: AutomationAction, region: string, accountId: string): string {
  return `${action}:${region}:${accountId}`
}

// ---------------------------------------------------------------------------
// Gateway scheduler
// ---------------------------------------------------------------------------

const AUTOMATION_INTERVAL_MS = AUTOMATION.INTERVAL_MS
const AUTOMATION_FIRST_RUN_MS = AUTOMATION.FIRST_RUN_MS

/**
 * Start the periodic care tasks inside the gateway daemon. The switches live
 * in `config.regions.cn` and are read on every tick, so toggling a flag in the
 * panel takes effect without a restart. Returns a stop function.
 */
export function startAutomationScheduler(
  config: QoderWorkBuddyConfig,
  stacks: Record<WorkBuddyRegion, WorkBuddyStack>,
  logger?: StackLogger,
): () => void {
  let stopped = false
  let running = false

  const tick = async (): Promise<void> => {
    if (stopped || running) return
    const enabledActions = (_region: WorkBuddyRegion): { checkin: boolean; redeem: boolean; activate: boolean; travel: boolean; refresh: boolean } => {
      const rc = config.regions.cn
      return {
        checkin: rc.autoCheckin === true,
        redeem: rc.growthRedeem === true,
        activate: rc.growthActivity === true,
        travel: rc.growthTravel === true,
        refresh: rc.refreshCredentials !== false,
      }
    }
    const initialFlags = enabledActions('cn')
    if (!initialFlags.checkin && !initialFlags.redeem && !initialFlags.activate && !initialFlags.travel && !initialFlags.refresh) return
    running = true
    try {
      const state = await readState()
      for (const region of ['cn'] as const) {
        if (config.regions.cn.enabled === false) continue
        const flags = enabledActions(region)
        const pending: Array<{ action: AutomationAction; option: Partial<SweepOptions> }> = []
        if (flags.checkin) pending.push({ action: 'checkin', option: { checkin: true } })
        if (flags.redeem) pending.push({ action: 'redeem-growth', option: { redeemGrowth: true } })
        if (flags.activate) pending.push({ action: 'activate-today', option: { activateToday: true } })
        if (flags.travel) pending.push({ action: 'travel', option: { travel: true } })
        if (pending.length === 0 && !flags.refresh) continue
        let accounts
        try {
          accounts = await stacks[region].accounts()
        } catch {
          continue
        }
        if (flags.refresh) {
          // Background pass: credentialForUse is a local check until a credential
          // actually enters the early-refresh window (or has expired), then renews.
          for (const account of accounts) {
            await stacks[region].store.credentialForUse(account.id, 'background').catch(() => undefined)
          }
        }
        for (const { action, option } of pending) {
          const accountIds = accounts
            .filter(account => !(action === 'checkin' && account.enterprise))
            .filter(account => action === 'travel' || state.done[stateKey(action, region, account.id)] === undefined)
            .map(account => account.id)
          if (accountIds.length === 0) continue
          const results = await runSweep(config, stacks, logger, { ...option, region, accountIds })
          for (const entry of results) {
            // Only terminal outcomes are marked done: failures retry next tick.
            // Travel is re-evaluated on every tick (traveling is read-only and
            // arrived trips must be claimed as soon as they land).
            if (entry.ok && entry.action !== 'travel') {
              state.done[stateKey(entry.action, entry.region, entry.accountId)] = { atMs: Date.now(), status: entry.status }
            }
          }
        }
      }
      await writeState(state)
    } catch (error: unknown) {
      logger?.warn(`qoder-connect-workbuddy: automation tick failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      running = false
    }
  }

  const first = setTimeout(() => { void tick() }, AUTOMATION_FIRST_RUN_MS)
  const interval = setInterval(() => { void tick() }, AUTOMATION_INTERVAL_MS)
  first.unref?.()
  interval.unref?.()

  return () => {
    stopped = true
    clearTimeout(first)
    clearInterval(interval)
  }
}
