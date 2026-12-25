export const CREDIT_SOON_MS = 72 * 60 * 60 * 1000;
export function monthlyAtRiskOf(packages, nowMs, enterprise = false) {
    if (enterprise) return {
        amount: 0
    };
    let amount = 0;
    let earliestMs;
    for (const pack of packages ?? []){
        if (!pack.monthly) continue;
        if (!Number.isFinite(pack.remain) || pack.remain <= 0) continue;
        const refreshAtMs = pack.refreshAtMs;
        if (refreshAtMs === undefined || !Number.isFinite(refreshAtMs)) continue;
        const untilReset = refreshAtMs - nowMs;
        if (!(untilReset > 0 && untilReset <= CREDIT_SOON_MS)) continue;
        amount += pack.remain;
        if (earliestMs === undefined || refreshAtMs < earliestMs) earliestMs = refreshAtMs;
    }
    return {
        amount,
        ...earliestMs === undefined ? {} : {
            earliestMs
        }
    };
}
export function nextExpiryOf(packages, nowMs) {
    let next;
    for (const pack of packages ?? []){
        if (pack.monthly) continue;
        if (!Number.isFinite(pack.remain) || pack.remain <= 0) continue;
        const at = pack.expiresAtMs;
        if (at === undefined || !Number.isFinite(at) || at <= nowMs) continue;
        if (next === undefined || at < next.atMs) next = {
            amount: pack.remain,
            atMs: at
        };
    }
    return next;
}


//# sourceURL=credit-timing.ts