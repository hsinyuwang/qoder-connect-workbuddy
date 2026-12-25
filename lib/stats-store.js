import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveWorkBuddyHome, withFileLock, writeFileAtomic } from './host-peers.js';
export function emptyRegionUsage() {
    return {
        requests: 0,
        successes: 0,
        failures: 0,
        failovers: 0,
        credits: 0,
        byModel: {}
    };
}
export function emptyUsageStats() {
    return {
        version: 1,
        updatedAtMs: 0,
        regions: {
            cn: emptyRegionUsage(),
            global: emptyRegionUsage()
        }
    };
}
export function usageStatsPath() {
    return join(resolveWorkBuddyHome(), 'usage-stats.json');
}
function round6(value) {
    return Math.round(value * 1e6) / 1e6;
}
function numberAt(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}
function normalizeRegionUsage(value) {
    const raw = typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
    const byModel = {};
    if (typeof raw['byModel'] === 'object' && raw['byModel'] !== null && !Array.isArray(raw['byModel'])) {
        for (const [modelId, row] of Object.entries(raw['byModel'])){
            if (typeof row !== 'object' || row === null || Array.isArray(row)) continue;
            const record = row;
            byModel[modelId] = {
                requests: numberAt(record['requests']),
                credits: round6(numberAt(record['credits']))
            };
        }
    }
    return {
        requests: numberAt(raw['requests']),
        successes: numberAt(raw['successes']),
        failures: numberAt(raw['failures']),
        failovers: numberAt(raw['failovers']),
        credits: round6(numberAt(raw['credits'])),
        byModel
    };
}
export function normalizeUsageStats(value) {
    const raw = typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
    const regions = typeof raw['regions'] === 'object' && raw['regions'] !== null && !Array.isArray(raw['regions']) ? raw['regions'] : {};
    return {
        version: 1,
        updatedAtMs: numberAt(raw['updatedAtMs']),
        regions: {
            cn: normalizeRegionUsage(regions['cn']),
            global: normalizeRegionUsage(regions['global'])
        }
    };
}
export async function readUsageStats() {
    try {
        return normalizeUsageStats(JSON.parse(await readFile(usageStatsPath(), 'utf8')));
    } catch  {
        return undefined;
    }
}
export function hasUsage(stats) {
    if (stats === undefined) return false;
    return stats.requests > 0 || stats.successes > 0 || stats.failures > 0 || stats.failovers > 0 || stats.credits > 0;
}
export async function bumpUsageStats(region, delta) {
    const path = usageStatsPath();
    try {
        await withFileLock(path, async ()=>{
            const current = await readUsageStats() ?? emptyUsageStats();
            const target = current.regions[region];
            target.requests += delta.requests ?? 0;
            target.successes += delta.successes ?? 0;
            target.failures += delta.failures ?? 0;
            target.failovers += delta.failovers ?? 0;
            target.credits = round6(target.credits + (delta.credits ?? 0));
            if (delta.modelId !== undefined && delta.modelId !== '') {
                const row = target.byModel[delta.modelId] ?? {
                    requests: 0,
                    credits: 0
                };
                row.requests += delta.modelRequests ?? 0;
                row.credits = round6(row.credits + (delta.modelCredits ?? 0));
                target.byModel[delta.modelId] = row;
            }
            current.updatedAtMs = Date.now();
            await writeFileAtomic(path, `${JSON.stringify(current, null, 2)}\n`, {
                mode: 0o600
            });
        }, {
            waitMs: 5000
        });
    } catch  {}
}


//# sourceURL=stats-store.ts