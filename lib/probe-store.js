import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveWorkBuddyHome, withFileLock, writeFileAtomic } from './host-peers.js';
export function accountProbesPath() {
    return join(resolveWorkBuddyHome(), 'account-probes.json');
}
export function emptyAccountProbes() {
    return {
        version: 1,
        updatedAtMs: 0,
        regions: {
            cn: [],
            global: []
        }
    };
}
function normalizeProbe(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const raw = value;
    if (typeof raw['accountId'] !== 'string' || raw['accountId'] === '') return undefined;
    if (typeof raw['outcome'] !== 'string' || raw['outcome'] === '') return undefined;
    if (typeof raw['atMs'] !== 'number' || !Number.isFinite(raw['atMs'])) return undefined;
    return {
        accountId: raw['accountId'],
        outcome: raw['outcome'],
        atMs: raw['atMs'],
        ...typeof raw['modelId'] === 'string' ? {
            modelId: raw['modelId']
        } : {},
        ...typeof raw['message'] === 'string' ? {
            message: raw['message']
        } : {},
        ...typeof raw['status'] === 'string' ? {
            status: raw['status'],
            statusAtMs: typeof raw['statusAtMs'] === 'number' && Number.isFinite(raw['statusAtMs']) ? raw['statusAtMs'] : raw['atMs']
        } : {}
    };
}
function normalizeProbeList(value) {
    if (!Array.isArray(value)) return [];
    const byAccount = new Map();
    for (const item of value){
        const probe = normalizeProbe(item);
        if (probe === undefined) continue;
        const previous = byAccount.get(probe.accountId);
        if (previous === undefined || probe.atMs >= previous.atMs) byAccount.set(probe.accountId, probe);
    }
    return [
        ...byAccount.values()
    ];
}
export function normalizeAccountProbes(value) {
    const raw = typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
    const regions = typeof raw['regions'] === 'object' && raw['regions'] !== null && !Array.isArray(raw['regions']) ? raw['regions'] : {};
    return {
        version: 1,
        updatedAtMs: typeof raw['updatedAtMs'] === 'number' && Number.isFinite(raw['updatedAtMs']) ? raw['updatedAtMs'] : 0,
        regions: {
            cn: normalizeProbeList(regions['cn']),
            global: normalizeProbeList(regions['global'])
        }
    };
}
export async function readAccountProbes() {
    try {
        return normalizeAccountProbes(JSON.parse(await readFile(accountProbesPath(), 'utf8')));
    } catch  {
        return undefined;
    }
}
export async function recordAccountProbe(region, probe) {
    const path = accountProbesPath();
    try {
        await withFileLock(path, async ()=>{
            const current = await readAccountProbes() ?? emptyAccountProbes();
            const normalized = normalizeProbe(probe);
            if (normalized === undefined) return;
            const existing = current.regions[region].find((item)=>item.accountId === normalized.accountId);
            if (existing !== undefined && existing.atMs > normalized.atMs) return;
            const rest = current.regions[region].filter((item)=>item.accountId !== normalized.accountId);
            current.regions[region] = [
                ...rest,
                normalized
            ];
            current.updatedAtMs = Date.now();
            await writeFileAtomic(path, `${JSON.stringify(current, null, 2)}\n`, {
                mode: 0o600
            });
        }, {
            waitMs: 5000
        });
    } catch  {}
}
export async function clearAccountProbes(region) {
    const path = accountProbesPath();
    try {
        await withFileLock(path, async ()=>{
            const current = await readAccountProbes() ?? emptyAccountProbes();
            if (current.regions[region].length === 0) return;
            current.regions[region] = [];
            current.updatedAtMs = Date.now();
            await writeFileAtomic(path, `${JSON.stringify(current, null, 2)}\n`, {
                mode: 0o600
            });
        }, {
            waitMs: 5000
        });
    } catch  {}
}
export async function removeAccountProbe(region, accountId) {
    const path = accountProbesPath();
    try {
        await withFileLock(path, async ()=>{
            const current = await readAccountProbes() ?? emptyAccountProbes();
            const next = current.regions[region].filter((item)=>item.accountId !== accountId);
            if (next.length === current.regions[region].length) return;
            current.regions[region] = next;
            current.updatedAtMs = Date.now();
            await writeFileAtomic(path, `${JSON.stringify(current, null, 2)}\n`, {
                mode: 0o600
            });
        }, {
            waitMs: 5000
        });
    } catch  {}
}


//# sourceURL=probe-store.ts