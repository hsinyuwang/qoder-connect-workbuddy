export const TRAVEL_BATCH_GAP_MS = 400;
export const TRAVEL_IDLE_MS = 30 * 60_000;
export function pickTravelLocation(locations) {
    let best;
    for (const location of locations){
        if (location.id === undefined || !Number.isFinite(location.id)) continue;
        if (best === undefined) {
            best = location;
            continue;
        }
        const sort = location.sort ?? Number.POSITIVE_INFINITY;
        const bestSort = best.sort ?? Number.POSITIVE_INFINITY;
        if (sort < bestSort || sort === bestSort && location.id < best.id) best = location;
    }
    return best;
}
export function travelRemainingMs(status) {
    if (status.arriveAtMs === undefined || status.serverNowMs === undefined) return undefined;
    return Math.max(0, status.arriveAtMs - status.serverNowMs);
}
function tripDetails(status) {
    const remainingMs = travelRemainingMs(status);
    return {
        ...status.location?.name === undefined || status.location.name === '' ? {} : {
            location: status.location.name
        },
        ...status.arriveAtMs === undefined ? {} : {
            arriveAtMs: status.arriveAtMs
        },
        ...remainingMs === undefined ? {} : {
            remainingMs
        },
        ...status.durationHours === undefined ? {} : {
            durationHours: status.durationHours
        }
    };
}
function failure(message, credit) {
    return {
        status: 'failed',
        ...credit === undefined ? {} : {
            credit
        },
        message
    };
}
async function dispatchTrip(credential, ops, claimedCredit, claimedTrip) {
    const claimedPrefix = claimedTrip ? `reward claimed (+${claimedCredit}); ` : '';
    let locations;
    try {
        ops.signal?.throwIfAborted();
        locations = await ops.readLocations(credential);
    } catch (error) {
        return failure(`${claimedPrefix}travel config unreadable: ${String(error)}`, claimedTrip ? claimedCredit : undefined);
    }
    if (locations === undefined) {
        return failure(`${claimedPrefix}travel config was not readable`, claimedTrip ? claimedCredit : undefined);
    }
    const target = pickTravelLocation(locations);
    if (target === undefined) {
        return failure(`${claimedPrefix}no travel destination returned by the server`, claimedTrip ? claimedCredit : undefined);
    }
    let departed;
    try {
        ops.signal?.throwIfAborted();
        departed = await ops.depart(credential, target.id);
    } catch (error) {
        if (ops.isNoBuddy?.(error) === true) {
            if (claimedTrip) {
                return {
                    status: 'claimed',
                    credit: claimedCredit,
                    reason: 'no-active-buddy',
                    message: 'no active Buddy to dispatch'
                };
            }
            return {
                status: 'skipped',
                reason: 'no-active-buddy',
                message: 'no active Buddy; adopt one in the official client first'
            };
        }
        return failure(`${claimedPrefix}dispatch failed: ${String(error)}`, claimedTrip ? claimedCredit : undefined);
    }
    const location = departed.location ?? target;
    const details = tripDetails(departed);
    const merged = {
        ...location.name === '' ? {} : {
            location: location.name
        },
        ...details
    };
    if (claimedTrip) return {
        status: 'claimed',
        credit: claimedCredit,
        ...merged
    };
    return {
        status: 'departed',
        ...merged
    };
}
export async function advanceTravel(credential, ops) {
    let status;
    try {
        ops.signal?.throwIfAborted();
        status = await ops.readStatus(credential);
    } catch (error) {
        return failure(`travel status unreadable: ${String(error)}`);
    }
    if (status === undefined) return failure('travel status was not readable');
    if (status.state === 'traveling') {
        return {
            status: 'traveling',
            ...tripDetails(status)
        };
    }
    if (status.state === 'arrived') {
        let claim;
        try {
            ops.signal?.throwIfAborted();
            claim = await ops.claim(credential, status.recordId);
        } catch (error) {
            return failure(`claim: ${String(error)}`);
        }
        if (claim === undefined) {
            return failure('claim was not confirmed (response carried no reward); no new trip dispatched');
        }
        let after;
        try {
            ops.signal?.throwIfAborted();
            after = await ops.readStatus(credential);
        } catch  {
            after = undefined;
        }
        if (after === undefined) {
            return {
                status: 'claimed',
                credit: claim.rewardCredit,
                message: 'could not re-read status for the next trip'
            };
        }
        if (after.state === 'idle' && after.dailyLimitReached === false) {
            return dispatchTrip(credential, ops, claim.rewardCredit, true);
        }
        return {
            status: 'claimed',
            credit: claim.rewardCredit
        };
    }
    if (status.state === 'idle') {
        if (status.dailyLimitReached === true) {
            return {
                status: 'skipped',
                reason: 'daily-limit-reached',
                message: 'daily travel quota already used'
            };
        }
        if (status.dailyLimitReached !== false) return failure('daily travel quota is unknown; no trip dispatched');
        return dispatchTrip(credential, ops, 0, false);
    }
    return failure(status.state === '' ? 'travel module returned no state (Buddy not adopted or unsupported region?)' : `unrecognized travel state: ${status.state}`);
}
function waitForGap(ms, signal) {
    return new Promise((resolve)=>{
        const timer = setTimeout(finish, ms);
        function finish() {
            clearTimeout(timer);
            signal?.removeEventListener('abort', finish);
            resolve();
        }
        signal?.addEventListener('abort', finish, {
            once: true
        });
    });
}
export async function runTravelAll(targets, deps) {
    const rows = [];
    let issued = 0;
    for (const target of targets){
        if (deps.signal?.aborted) break;
        const base = {
            accountId: target.accountId,
            accountName: target.accountName
        };
        let credential;
        try {
            credential = await deps.credentialFor(target.accountId);
        } catch (error) {
            rows.push({
                ...base,
                status: 'failed',
                message: String(error)
            });
            continue;
        }
        if (deps.signal?.aborted) break;
        if (credential === undefined) {
            rows.push({
                ...base,
                status: 'failed',
                message: 'no stored credential for this account'
            });
            continue;
        }
        if (issued > 0) {
            await (deps.wait ?? waitForGap)(TRAVEL_BATCH_GAP_MS, deps.signal);
            if (deps.signal?.aborted) break;
        }
        issued += 1;
        try {
            const result = await advanceTravel(credential, deps);
            rows.push({
                ...base,
                ...result
            });
        } catch (error) {
            rows.push({
                ...base,
                status: 'failed',
                message: String(error)
            });
        }
    }
    return rows;
}


//# sourceURL=growth-travel.ts