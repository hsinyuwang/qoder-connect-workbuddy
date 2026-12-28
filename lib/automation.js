import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveWorkBuddyHome, writeFileAtomic } from './host-peers.js';
import { activateGrowth } from './growth-acp.js';
import { preferredAccountName } from './auth.js';
import { isTravelNoBuddyError } from './upstream.js';
import { advanceTravel } from './growth-travel.js';
import { AUTOMATION } from './constants.js';
const GAP_MS = AUTOMATION.GAP_MS;
function sleep(ms) {
    return new Promise((resolve)=>setTimeout(resolve, ms));
}
export function localDay(nowMs = Date.now()) {
    const date = new Date(nowMs);
    const pad = (value)=>String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
export function billingOrigin(_credential) {
    return 'https://www.codebuddy.cn';
}
function accountSelected(accountId, filter) {
    if (filter === undefined || filter.length === 0) return true;
    return filter.some((item)=>accountId === item || accountId.startsWith(item));
}
function accountNameOf(credential, fallback) {
    if (credential === undefined) return fallback;
    return preferredAccountName(credential) || fallback;
}
export async function runSweep(config, stacks, logger, options) {
    const entries = [];
    const regions = options.region === undefined ? [
        'cn'
    ] : [
        options.region
    ];
    for (const region of regions){
        if (config.regions[region].enabled === false) continue;
        const stack = stacks[region];
        let accounts;
        try {
            accounts = await stack.accounts();
        } catch  {
            continue;
        }
        for (const account of accounts){
            if (!accountSelected(account.id, options.accountIds)) continue;
            let credential = await stack.store.credentialForUse(account.id, 'on-demand').catch(()=>undefined) ?? await stack.store.credentialFor(account.id).catch(()=>undefined);
            if (credential === undefined) continue;
            const name = accountNameOf(credential, account.name || account.id.slice(0, 8));
            if (options.checkin === true) {
                if (account.enterprise) {
                    entries.push({
                        region,
                        accountId: account.id,
                        accountName: name,
                        action: 'checkin',
                        ok: true,
                        status: 'skipped-enterprise'
                    });
                } else {
                    try {
                        const status = await stack.client.fetchCheckinStatus(credential);
                        if (status.todayCheckedIn) {
                            await stack.recordCheckinStatus(account.id, 'checked-in');
                            entries.push({
                                region,
                                accountId: account.id,
                                accountName: name,
                                action: 'checkin',
                                ok: true,
                                status: 'already-checked-in'
                            });
                        } else {
                            const claim = await stack.client.claimDailyCheckin(credential);
                            await stack.recordCheckinStatus(account.id, 'checked-in');
                            entries.push({
                                region,
                                accountId: account.id,
                                accountName: name,
                                action: 'checkin',
                                ok: true,
                                status: 'claimed',
                                credit: claim.credit
                            });
                        }
                    } catch (error) {
                        entries.push({
                            region,
                            accountId: account.id,
                            accountName: name,
                            action: 'checkin',
                            ok: false,
                            status: 'failed',
                            detail: error instanceof Error ? error.message.slice(0, 200) : String(error)
                        });
                    }
                }
                await sleep(GAP_MS);
            }
            if (options.redeemGrowth === true) {
                try {
                    const streak = await stack.client.fetchGrowthStreak(credential);
                    const tiers = streak?.availableTiers ?? [];
                    if (tiers.length === 0) {
                        entries.push({
                            region,
                            accountId: account.id,
                            accountName: name,
                            action: 'redeem-growth',
                            ok: true,
                            status: 'none-available'
                        });
                    } else {
                        let total = 0;
                        let redeemed = 0;
                        const failures = [];
                        for (const tier of tiers){
                            try {
                                const result = await stack.client.redeemGrowthTier(credential, tier);
                                redeemed += 1;
                                if (typeof result.credit === 'number') total += result.credit;
                            } catch (error) {
                                failures.push(`${tier}: ${error instanceof Error ? error.message.slice(0, 120) : String(error)}`);
                            }
                            await sleep(GAP_MS);
                        }
                        entries.push({
                            region,
                            accountId: account.id,
                            accountName: name,
                            action: 'redeem-growth',
                            ok: failures.length === 0,
                            status: `redeemed ${redeemed}/${tiers.length}`,
                            ...total > 0 ? {
                                credit: total
                            } : {},
                            ...failures.length > 0 ? {
                                detail: failures.join('; ')
                            } : {}
                        });
                    }
                } catch (error) {
                    entries.push({
                        region,
                        accountId: account.id,
                        accountName: name,
                        action: 'redeem-growth',
                        ok: false,
                        status: 'failed',
                        detail: error instanceof Error ? error.message.slice(0, 200) : String(error)
                    });
                }
                await sleep(GAP_MS);
            }
            if (options.activateToday === true) {
                try {
                    const today = await stack.client.fetchGrowthToday(credential);
                    if (today?.isActive === true) {
                        entries.push({
                            region,
                            accountId: account.id,
                            accountName: name,
                            action: 'activate-today',
                            ok: true,
                            status: 'already-active'
                        });
                    } else {
                        const free = stack.models().find((model)=>model.id === 'hy4.1-flash' && model.creditMultiplier === 0) ?? stack.models().filter((model)=>model.creditMultiplier === 0).sort((a, b)=>b.contextWindow - a.contextWindow)[0] ?? stack.models()[0];
                        if (free === undefined) {
                            entries.push({
                                region,
                                accountId: account.id,
                                accountName: name,
                                action: 'activate-today',
                                ok: false,
                                status: 'failed',
                                detail: 'no model available to send the activation message'
                            });
                        } else {
                            const origin = billingOrigin(credential);
                            const result = await activateGrowth({
                                base: origin,
                                accessToken: credential.accessToken,
                                origin,
                                model: free.id,
                                heatmap: async ()=>{
                                    const now = await stack.client.fetchGrowthToday(credential);
                                    return now === undefined ? undefined : {
                                        isActive: now.isActive,
                                        score: now.score
                                    };
                                }
                            });
                            entries.push({
                                region,
                                accountId: account.id,
                                accountName: name,
                                action: 'activate-today',
                                ok: result.status !== 'failed',
                                status: result.status,
                                ...result.reason === undefined ? {} : {
                                    detail: result.reason.slice(0, 200)
                                }
                            });
                        }
                    }
                } catch (error) {
                    entries.push({
                        region,
                        accountId: account.id,
                        accountName: name,
                        action: 'activate-today',
                        ok: false,
                        status: 'failed',
                        detail: error instanceof Error ? error.message.slice(0, 200) : String(error)
                    });
                }
                await sleep(GAP_MS);
            }
            if (options.travel === true) {
                try {
                    const result = await advanceTravel(credential, {
                        readStatus: (c)=>stack.client.fetchTravelStatus(c),
                        readLocations: (c)=>stack.client.fetchTravelConfig(c),
                        depart: (c, id)=>stack.client.departTravel(c, id),
                        claim: (c, id)=>stack.client.claimTravel(c, id),
                        isNoBuddy: isTravelNoBuddyError
                    });
                    const status = result.reason === undefined ? result.status : `${result.status}:${result.reason}`;
                    entries.push({
                        region,
                        accountId: account.id,
                        accountName: name,
                        action: 'travel',
                        ok: result.status !== 'failed',
                        status,
                        ...result.credit === undefined ? {} : {
                            credit: result.credit
                        },
                        ...result.message === undefined ? {} : {
                            detail: result.message.slice(0, 200)
                        }
                    });
                } catch (error) {
                    entries.push({
                        region,
                        accountId: account.id,
                        accountName: name,
                        action: 'travel',
                        ok: false,
                        status: 'failed',
                        detail: error instanceof Error ? error.message.slice(0, 200) : String(error)
                    });
                }
                await sleep(GAP_MS);
            }
        }
    }
    if (entries.length > 0) {
        logger?.info?.(`qoder-connect-workbuddy: automation run: ${entries.map((entry)=>`${entry.action}/${entry.accountName}=${entry.status}`).join(', ')}`);
    }
    return entries;
}
function statePath() {
    return join(resolveWorkBuddyHome(), 'automation-state.json');
}
async function readState() {
    const today = localDay();
    try {
        const parsed = JSON.parse(await readFile(statePath(), 'utf8'));
        if (parsed.day === today && typeof parsed.done === 'object' && parsed.done !== null) {
            return {
                day: today,
                done: parsed.done
            };
        }
    } catch  {}
    return {
        day: today,
        done: {}
    };
}
async function writeState(state) {
    try {
        await writeFileAtomic(statePath(), `${JSON.stringify(state, null, 2)}\n`, {
            mode: 0o600
        });
    } catch  {}
}
export function stateKey(action, region, accountId) {
    return `${action}:${region}:${accountId}`;
}
const AUTOMATION_INTERVAL_MS = AUTOMATION.INTERVAL_MS;
const AUTOMATION_FIRST_RUN_MS = AUTOMATION.FIRST_RUN_MS;
export function startAutomationScheduler(config, stacks, logger) {
    let stopped = false;
    let running = false;
    const tick = async ()=>{
        if (stopped || running) return;
        const enabledActions = (_region)=>{
            const rc = config.regions.cn;
            return {
                checkin: rc.autoCheckin === true,
                redeem: rc.growthRedeem === true,
                activate: rc.growthActivity === true,
                travel: rc.growthTravel === true,
                refresh: rc.refreshCredentials !== false
            };
        };
        const initialFlags = enabledActions('cn');
        if (!initialFlags.checkin && !initialFlags.redeem && !initialFlags.activate && !initialFlags.travel && !initialFlags.refresh) return;
        running = true;
        try {
            const state = await readState();
            for (const region of [
                'cn'
            ]){
                if (config.regions.cn.enabled === false) continue;
                const flags = enabledActions(region);
                const pending = [];
                if (flags.checkin) pending.push({
                    action: 'checkin',
                    option: {
                        checkin: true
                    }
                });
                if (flags.redeem) pending.push({
                    action: 'redeem-growth',
                    option: {
                        redeemGrowth: true
                    }
                });
                if (flags.activate) pending.push({
                    action: 'activate-today',
                    option: {
                        activateToday: true
                    }
                });
                if (flags.travel) pending.push({
                    action: 'travel',
                    option: {
                        travel: true
                    }
                });
                if (pending.length === 0 && !flags.refresh) continue;
                let accounts;
                try {
                    accounts = await stacks[region].accounts();
                } catch  {
                    continue;
                }
                if (flags.refresh) {
                    for (const account of accounts){
                        await stacks[region].store.credentialForUse(account.id, 'background').catch(()=>undefined);
                    }
                }
                for (const { action, option } of pending){
                    const accountIds = accounts.filter((account)=>!(action === 'checkin' && account.enterprise)).filter((account)=>action === 'travel' || state.done[stateKey(action, region, account.id)] === undefined).map((account)=>account.id);
                    if (accountIds.length === 0) continue;
                    const results = await runSweep(config, stacks, logger, {
                        ...option,
                        region,
                        accountIds
                    });
                    for (const entry of results){
                        if (entry.ok && entry.action !== 'travel') {
                            state.done[stateKey(entry.action, entry.region, entry.accountId)] = {
                                atMs: Date.now(),
                                status: entry.status
                            };
                        }
                    }
                }
            }
            await writeState(state);
        } catch (error) {
            logger?.warn(`qoder-connect-workbuddy: automation tick failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally{
            running = false;
        }
    };
    const first = setTimeout(()=>{
        void tick();
    }, AUTOMATION_FIRST_RUN_MS);
    const interval = setInterval(()=>{
        void tick();
    }, AUTOMATION_INTERVAL_MS);
    first.unref?.();
    interval.unref?.();
    return ()=>{
        stopped = true;
        clearTimeout(first);
        clearInterval(interval);
    };
}


//# sourceURL=automation.ts