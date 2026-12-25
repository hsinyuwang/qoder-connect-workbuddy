import { isExpiredReadOnlyOwner } from './credential-owner.js';
import { monthlyAtRiskOf } from './credit-timing.js';
export const POOL_UNKNOWN_COOLDOWN_MS = 30 * 60_000;
export const TRANSPORT_COOLDOWN_MS = 60_000;
export const MODEL_BUSY_COOLDOWN_MS = 2 * 60_000;
export function exclusionOf(probe, nowMs) {
    if (probe === undefined) return undefined;
    switch(probe.outcome){
        case 'ok':
            return undefined;
        case 'credential-rejected':
            return 'credential-rejected';
        case 'account-restricted':
            return 'account-restricted';
        case 'not-found':
            return 'not-found';
        case 'unavailable':
            return retryDue(probe, nowMs) ? undefined : 'unavailable';
        case 'failed':
            return retryDue(probe, nowMs) ? undefined : 'failed';
        case 'rate-limited':
            return retryDue(probe, nowMs) ? undefined : 'rate-limited';
        case 'model-busy':
            return retryDue(probe, nowMs, MODEL_BUSY_COOLDOWN_MS) ? undefined : 'model-busy';
        case 'out-of-credit':
            return 'out-of-credit';
        case 'policy-rejected':
            return undefined;
        case 'channel-rejected':
            return undefined;
        case 'model-not-found':
            return undefined;
        case 'model-tier':
            return undefined;
        case 'skipped':
            return undefined;
        default:
            return 'unusable';
    }
}
function retryDue(probe, nowMs, fallbackMs = POOL_UNKNOWN_COOLDOWN_MS) {
    const until = probe.retryAtMs ?? probe.atMs + fallbackMs;
    return nowMs >= until;
}
function recoversAtOf(probe, excludedBy, fallbackMs = POOL_UNKNOWN_COOLDOWN_MS) {
    if (probe === undefined) return Number.POSITIVE_INFINITY;
    switch(excludedBy){
        case 'rate-limited':
        case 'unavailable':
        case 'failed':
            return probe.retryAtMs ?? probe.atMs + fallbackMs;
        case 'model-busy':
            return probe.retryAtMs ?? probe.atMs + MODEL_BUSY_COOLDOWN_MS;
        case 'out-of-credit':
            return probe.retryAtMs ?? Number.POSITIVE_INFINITY;
        default:
            return Number.POSITIVE_INFINITY;
    }
}
export function creditFloorExclusion(member, creditFloor) {
    if (creditFloor <= 0) return undefined;
    if (member.credits === undefined) return undefined;
    return member.credits.total < creditFloor ? 'below-credit-floor' : undefined;
}
export function rankPool(members, nowMs, orderAccountIds, incumbentAccountId, creditFloor = 0) {
    const order = new Map();
    for (const [index, id] of (orderAccountIds ?? []).entries()){
        if (!order.has(id)) order.set(id, index);
    }
    const automatic = !members.some((member)=>order.has(member.account.id));
    const rows = members.map((member)=>{
        const excludedBy = poolExclusionOf(member, nowMs, creditFloor);
        let atRiskAmount = member.credits?.expiringSoon ?? 0;
        let firstDeadline = atRiskAmount > 0 ? member.credits?.nearestExpiryMs ?? Number.POSITIVE_INFINITY : Number.POSITIVE_INFINITY;
        if (automatic && excludedBy === undefined) {
            const monthly = monthlyAtRiskOf(member.credits?.packages, nowMs, member.account.enterprise === true);
            atRiskAmount += monthly.amount;
            if (monthly.earliestMs !== undefined) {
                firstDeadline = Math.min(firstDeadline, monthly.earliestMs);
            }
        }
        return {
            account: member.account,
            score: scoreOf(member),
            ...member.tokenExpiresAtMs === undefined ? {} : {
                tokenExpiresAtMs: member.tokenExpiresAtMs
            },
            ...excludedBy === undefined ? {} : {
                excludedBy
            },
            _usable: excludedBy === undefined,
            _order: order.get(member.account.id) ?? Number.POSITIVE_INFINITY,
            _atRisk: atRiskAmount > 0,
            _expiringAmount: atRiskAmount,
            _expiring: firstDeadline,
            _incumbent: incumbentAccountId !== undefined && member.account.id === incumbentAccountId,
            _tokenExpiresAtMs: member.tokenExpiresAtMs ?? 0,
            _recoversAt: excludedBy === undefined ? Number.POSITIVE_INFINITY : recoversAtOf(member.probe, excludedBy)
        };
    });
    rows.sort((left, right)=>{
        if (left._usable !== right._usable) return left._usable ? -1 : 1;
        if (!left._usable && !right._usable && left._recoversAt !== right._recoversAt) {
            return left._recoversAt - right._recoversAt;
        }
        if (left._atRisk !== right._atRisk) return left._atRisk ? -1 : 1;
        if (left._order !== right._order) return left._order - right._order;
        if (left._atRisk && right._atRisk && left._expiring !== right._expiring) {
            return left._expiring - right._expiring;
        }
        if (left._atRisk && right._atRisk && left._incumbent !== right._incumbent) {
            return left._incumbent ? -1 : 1;
        }
        if (left._expiringAmount !== right._expiringAmount) {
            return right._expiringAmount - left._expiringAmount;
        }
        if (left.score !== right.score) return right.score - left.score;
        if (left._tokenExpiresAtMs !== right._tokenExpiresAtMs) {
            return right._tokenExpiresAtMs - left._tokenExpiresAtMs;
        }
        return left.account.id < right.account.id ? -1 : left.account.id > right.account.id ? 1 : 0;
    });
    return rows.map(({ account, score, excludedBy, tokenExpiresAtMs })=>({
            account,
            score,
            ...tokenExpiresAtMs === undefined ? {} : {
                tokenExpiresAtMs
            },
            ...excludedBy === undefined ? {} : {
                excludedBy
            }
        }));
}
export function poolExclusionOf(member, nowMs, creditFloor = 0) {
    const owner = member.account.credentialOwner;
    return exclusionOf(member.probe, nowMs) ?? creditFloorExclusion(member, creditFloor) ?? (owner !== undefined && isExpiredReadOnlyOwner(owner, member.tokenExpiresAtMs, nowMs) ? 'credential-expired' : undefined);
}
export function effectiveMembersOf(orderedIds, listedIds) {
    return orderedIds.filter((id)=>listedIds.has(id));
}
export function pickAccount(members, nowMs, orderAccountIds, incumbentAccountId, creditFloor = 0) {
    return rankPool(members, nowMs, orderAccountIds, incumbentAccountId, creditFloor).find((row)=>row.excludedBy === undefined)?.account;
}
function scoreOf(member) {
    return member.credits?.total ?? 0;
}
export function pickFreeModel(catalog) {
    let best;
    for (const model of catalog){
        if (model.creditMultiplier !== 0) continue;
        if (best === undefined || model.contextWindow > best.contextWindow) best = model;
    }
    return best;
}
export function createLatestWins() {
    const generations = {};
    return {
        begin (key) {
            const generation = (generations[key] ?? 0) + 1;
            generations[key] = generation;
            return ()=>generations[key] !== generation;
        }
    };
}
export function resolveProbeModel(catalog, savedTargetId, observedModelId) {
    if (savedTargetId === '' && observedModelId !== undefined) {
        const offered = catalog.some((model)=>model.id === observedModelId);
        if (offered) return {
            modelId: observedModelId,
            source: 'observed'
        };
    }
    return resolveTargetModel(catalog, savedTargetId);
}
export function resolveTargetModel(catalog, preferredId) {
    if (preferredId !== undefined && preferredId !== '') {
        return catalog.some((model)=>model.id === preferredId) ? {
            modelId: preferredId,
            source: 'preferred'
        } : {
            staleModelId: preferredId,
            source: 'stale'
        };
    }
    const free = pickFreeModel(catalog);
    return free === undefined ? {
        source: 'none'
    } : {
        modelId: free.id,
        source: 'free'
    };
}


//# sourceURL=account-pool.ts