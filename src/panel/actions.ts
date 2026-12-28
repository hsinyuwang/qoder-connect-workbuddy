/**
 * Panel actions: automation sweeps, probes, catalog refresh, account removal,
 * OAuth login and plugin update / check.
 * @module qoder-connect-workbuddy/panel/actions
 */

import { OpError, REGIONS, normalizeRegion, type Stacks } from '../ops.ts'
import { checkGateway, gatewayOrigin } from '../daemon.ts'
import { runSweep, localDay } from '../automation.ts'
import { hasUsage, readUsageStats } from '../stats-store.ts'
import { readAccountProbes } from '../probe-store.ts'
import { checkForUpdate, runUpdate } from '../updater.ts'
import { oauthPoll, oauthStart } from '../oauth.ts'
import { PLUGIN_NAME, WORKBUDDY_CONNECT_VERSION } from '../version.ts'
import { resolveWorkBuddyHome } from '../host-peers.ts'
import type { WorkBuddyRegion } from '../upstream.ts'
import { isRecord } from './utils.ts'
import type { PanelActionResult, PanelContext } from './types.ts'
import { buildSnapshot } from './snapshot.ts'
import { applyPanelSet } from './set.ts'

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
    case 'activate-today':
    case 'travel': {
      const map: Record<string, 'checkin' | 'redeemGrowth' | 'activateToday' | 'travel'> = {
        'checkin': 'checkin',
        'redeem-growth': 'redeemGrowth',
        'activate-today': 'activateToday',
        'travel': 'travel',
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
