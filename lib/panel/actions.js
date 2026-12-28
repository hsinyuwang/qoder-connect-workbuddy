import { OpError, REGIONS, normalizeRegion } from '../ops.js';
import { checkGateway, gatewayOrigin } from '../daemon.js';
import { runSweep, localDay } from '../automation.js';
import { hasUsage, readUsageStats } from '../stats-store.js';
import { readAccountProbes } from '../probe-store.js';
import { checkForUpdate, runUpdate } from '../updater.js';
import { oauthPoll, oauthStart } from '../oauth.js';
import { PLUGIN_NAME, WORKBUDDY_CONNECT_VERSION } from '../version.js';
import { resolveWorkBuddyHome } from '../host-peers.js';
import { isRecord } from './utils.js';
import { buildSnapshot } from './snapshot.js';
import { applyPanelSet } from './set.js';
function accountFilter(params) {
    const raw = params['accountIds'];
    if (raw === undefined || raw === null) return undefined;
    if (!Array.isArray(raw) || raw.some((item)=>typeof item !== 'string')) {
        throw new OpError('accountIds must be an array of strings', 'invalid_args', 400);
    }
    return raw;
}
export async function runPanelAction(ctx, actionRaw, paramsRaw) {
    const action = typeof actionRaw === 'string' ? actionRaw : '';
    const params = isRecord(paramsRaw) ? paramsRaw : {};
    const region = normalizeRegion(typeof params['region'] === 'string' ? params['region'] : undefined);
    switch(action){
        case 'checkin':
        case 'redeem-growth':
        case 'activate-today':
        case 'travel':
            {
                const map = {
                    'checkin': 'checkin',
                    'redeem-growth': 'redeemGrowth',
                    'activate-today': 'activateToday',
                    'travel': 'travel'
                };
                const flag = map[action];
                const entries = await runSweep(ctx.config, ctx.stacks, ctx.logger, {
                    ...region === undefined ? {} : {
                        region
                    },
                    ...accountFilter(params) === undefined ? {} : {
                        accountIds: accountFilter(params)
                    },
                    [flag]: true
                });
                for (const r of region === undefined ? REGIONS : [
                    region
                ])ctx.stacks[r].invalidateCredits();
                return {
                    ok: entries.every((entry)=>entry.ok),
                    action,
                    entries,
                    snapshot: await buildSnapshot(ctx)
                };
            }
        case 'probe':
            {
                const entries = await probeRegionAccounts(ctx, region, accountFilter(params));
                return {
                    ok: entries.every((entry)=>entry.ok),
                    action,
                    entries,
                    snapshot: await buildSnapshot(ctx)
                };
            }
        case 'refresh-catalog':
            {
                for (const r of region === undefined ? REGIONS : [
                    region
                ]){
                    if (ctx.config.regions[r].enabled === false) continue;
                    try {
                        await ctx.stacks[r].ensureCatalog(true);
                    } catch  {}
                }
                return {
                    ok: true,
                    action,
                    snapshot: await buildSnapshot(ctx)
                };
            }
        case 'rescan-accounts':
            {
                for (const r of region === undefined ? REGIONS : [
                    region
                ]){
                    if (ctx.config.regions[r].enabled === false) continue;
                    await ctx.stacks[r].store.clearDismissals().catch(()=>false);
                    ctx.stacks[r].invalidateCredits();
                }
                const entries = await probeRegionAccounts(ctx, region, undefined);
                return {
                    ok: entries.every((entry)=>entry.ok),
                    action,
                    entries,
                    snapshot: await buildSnapshot(ctx)
                };
            }
        case 'remove-account':
            {
                const accountId = typeof params['accountId'] === 'string' ? params['accountId'] : '';
                if (accountId === '') throw new OpError('accountId is required', 'invalid_args', 400);
                let removed = false;
                for (const r of region === undefined ? REGIONS : [
                    region
                ]){
                    try {
                        if (await ctx.stacks[r].store.removeAccount(accountId)) {
                            removed = true;
                            ctx.stacks[r].invalidateCredits();
                            await ctx.stacks[r].forgetProbe(accountId);
                        }
                    } catch  {}
                }
                if (!removed) throw new OpError('account not found', 'account_not_found', 404);
                return {
                    ok: true,
                    action,
                    entries: [
                        {
                            accountId,
                            removed
                        }
                    ],
                    snapshot: await buildSnapshot(ctx)
                };
            }
        case 'clear-cooldowns':
            {
                for (const r of region === undefined ? REGIONS : [
                    region
                ])await ctx.stacks[r].clearProbes();
                let gatewayCleared = false;
                if (ctx.config.gateway.apiKey !== '' && (await checkGateway(ctx.config)).running === true) {
                    try {
                        const response = await fetch(`${gatewayOrigin(ctx.config)}/cooldowns/clear${region === undefined ? '' : `?region=${region}`}`, {
                            method: 'POST',
                            headers: {
                                Authorization: `Bearer ${ctx.config.gateway.apiKey}`
                            },
                            signal: AbortSignal.timeout(1200)
                        });
                        gatewayCleared = response.ok;
                    } catch  {
                        gatewayCleared = false;
                    }
                }
                return {
                    ok: true,
                    action,
                    gatewayCleared,
                    snapshot: await buildSnapshot(ctx)
                };
            }
        case 'check-update':
            {
                const check = await checkForUpdate({});
                return {
                    ok: check.ok,
                    action,
                    check: check,
                    ...check.ok ? {} : {
                        error: check.error ?? '检查更新失败',
                        code: 'update_check_failed'
                    },
                    snapshot: await buildSnapshot(ctx)
                };
            }
        case 'apply-update':
            {
                const result = await runUpdate({
                    config: ctx.config,
                    restartGateway: true
                });
                return {
                    ok: result.ok,
                    action,
                    update: result,
                    ...result.ok ? {} : {
                        error: result.error ?? result.message,
                        code: 'update_failed'
                    },
                    snapshot: await buildSnapshot(ctx)
                };
            }
        case 'login-start':
            {
                const target = region ?? 'cn';
                const started = await oauthStart(target);
                if ('error' in started) {
                    return {
                        ok: false,
                        action,
                        error: started.error,
                        code: 'login_start_failed',
                        snapshot: await buildSnapshot(ctx)
                    };
                }
                return {
                    ok: true,
                    action,
                    login: {
                        region: target,
                        loginId: started.loginId,
                        verificationUri: started.verificationUri,
                        expiresIn: started.expiresIn
                    },
                    snapshot: await buildSnapshot(ctx)
                };
            }
        case 'login-poll':
            {
                const target = region ?? 'cn';
                const loginId = typeof params['loginId'] === 'string' ? params['loginId'] : '';
                if (loginId === '') throw new OpError('loginId is required', 'invalid_args', 400);
                const poll = await oauthPoll(loginId, target);
                if (!poll.done) return {
                    ok: true,
                    action,
                    login: {
                        pending: true,
                        loginId,
                        region: target
                    },
                    snapshot: await buildSnapshot(ctx)
                };
                if ('error' in poll) {
                    return {
                        ok: false,
                        action,
                        error: poll.error,
                        code: 'login_failed',
                        login: {
                            pending: false,
                            error: poll.error
                        },
                        snapshot: await buildSnapshot(ctx)
                    };
                }
                const stack = ctx.stacks[target];
                const account = poll.account;
                const id = await stack.store.addOAuthAccount({
                    accessToken: account.accessToken,
                    refreshToken: account.refreshToken,
                    expiresAtMs: account.expiresAtMs,
                    ...account.refreshExpiresAtMs === undefined ? {} : {
                        refreshExpiresAtMs: account.refreshExpiresAtMs
                    },
                    domain: account.domain,
                    uid: account.uid,
                    ...account.nickname === undefined ? {} : {
                        nickname: account.nickname
                    },
                    ...account.uin === undefined ? {} : {
                        uin: account.uin
                    },
                    ...account.enterpriseId === undefined ? {} : {
                        enterpriseId: account.enterpriseId
                    },
                    owner: 'plugin'
                }, 'plugin');
                const result = await applyPanelSet(ctx, {
                    [`regions.${target}.accountId`]: id
                });
                return {
                    ok: true,
                    action,
                    login: {
                        pending: false,
                        region: target,
                        accountId: id,
                        name: account.nickname ?? account.uin ?? account.uid
                    },
                    snapshot: result.snapshot
                };
            }
        default:
            throw new OpError(`unknown panel action: ${action}`, 'invalid_args', 400);
    }
}
async function probeRegionAccounts(ctx, region, filter) {
    const entries = [];
    for (const r of region === undefined ? REGIONS : [
        region
    ]){
        if (ctx.config.regions[r].enabled === false) continue;
        const stack = ctx.stacks[r];
        let accounts;
        try {
            accounts = await stack.accounts();
        } catch  {
            continue;
        }
        for (const account of accounts){
            if (filter !== undefined && filter.length > 0 && !filter.some((item)=>account.id === item || account.id.startsWith(item))) continue;
            if (account.enterprise) {
                await stack.recordProbe(account.id, 'ok', undefined, 'skipped-enterprise');
                entries.push({
                    region: r,
                    accountId: account.id,
                    accountName: account.name,
                    ok: true,
                    status: 'skipped-enterprise'
                });
                continue;
            }
            try {
                let credential = await stack.store.credentialForUse(account.id, 'on-demand').catch(()=>undefined);
                if (credential === undefined) credential = await stack.store.credentialFor(account.id);
                if (credential === undefined) throw new Error('credential unavailable');
                let status;
                try {
                    status = await stack.client.fetchCheckinStatus(credential);
                } catch (firstError) {
                    const renewed = await stack.store.refreshAfterSessionDead(credential).catch(()=>undefined);
                    if (renewed === undefined || renewed.accessToken === credential.accessToken) throw firstError;
                    credential = renewed;
                    status = await stack.client.fetchCheckinStatus(credential);
                }
                const credits = await stack.creditsOf(account.id, true);
                await stack.recordProbe(account.id, 'ok', undefined, status.todayCheckedIn ? 'checked-in' : 'not-checked-in');
                entries.push({
                    region: r,
                    accountId: account.id,
                    accountName: account.name,
                    ok: true,
                    status: status.todayCheckedIn ? 'checked-in' : 'not-checked-in',
                    credits: credits?.total ?? null,
                    streakDays: status.streakDays
                });
            } catch (error) {
                const raw = error instanceof Error ? error.message.slice(0, 300) : String(error);
                const message = /gateway auth rejection|refused at the edge/i.test(raw) ? '上游网关拒绝了这次请求（边缘 401，多为登录会话在别处刷新/过期或边缘抖动）；已尝试自动续期仍未通过，请重新登录后再测试' : raw;
                await stack.recordProbe(account.id, 'failed', message);
                entries.push({
                    region: r,
                    accountId: account.id,
                    accountName: account.name,
                    ok: false,
                    status: 'failed',
                    detail: message
                });
            }
        }
    }
    return entries;
}


//# sourceURL=panel/actions.ts