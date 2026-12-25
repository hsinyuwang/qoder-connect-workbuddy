import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveWorkBuddyHome, withFileLock, writeFileAtomic } from './host-peers.js';
export function catalogCachePath() {
    return join(resolveWorkBuddyHome(), 'catalog-cache.json');
}
function sanitizeModel(raw) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    const model = raw;
    if (typeof model['id'] !== 'string' || model['id'] === '') return undefined;
    const id = model['id'];
    const name = typeof model['name'] === 'string' && model['name'] !== '' ? model['name'] : id;
    const contextWindow = typeof model['contextWindow'] === 'number' && Number.isFinite(model['contextWindow']) && model['contextWindow'] > 0 ? model['contextWindow'] : 1_000_000;
    const maxTokens = typeof model['maxTokens'] === 'number' && Number.isFinite(model['maxTokens']) && model['maxTokens'] > 0 ? model['maxTokens'] : 64_000;
    return {
        ...model,
        id,
        name,
        contextWindow,
        maxTokens
    };
}
export function normalizeCatalogCache(value) {
    const file = {
        version: 1,
        updatedAtMs: 0,
        regions: {}
    };
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return file;
    const raw = value;
    file.updatedAtMs = typeof raw['updatedAtMs'] === 'number' && Number.isFinite(raw['updatedAtMs']) ? raw['updatedAtMs'] : 0;
    const regions = typeof raw['regions'] === 'object' && raw['regions'] !== null && !Array.isArray(raw['regions']) ? raw['regions'] : {};
    for (const region of [
        'cn',
        'global'
    ]){
        const entry = regions[region];
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
        const record = entry;
        if (!Array.isArray(record['models'])) continue;
        const models = [];
        for (const item of record['models']){
            const model = sanitizeModel(item);
            if (model !== undefined) models.push(model);
        }
        if (models.length === 0) continue;
        const fetchedAtMs = typeof record['fetchedAtMs'] === 'number' && Number.isFinite(record['fetchedAtMs']) && record['fetchedAtMs'] > 0 ? record['fetchedAtMs'] : Date.now();
        file.regions[region] = {
            fetchedAtMs,
            models,
            ...record['degraded'] === undefined ? {} : {
                degraded: record['degraded']
            }
        };
    }
    return file;
}
export function readCatalogCacheSync(region) {
    try {
        return normalizeCatalogCache(JSON.parse(readFileSync(catalogCachePath(), 'utf8'))).regions[region];
    } catch  {
        return undefined;
    }
}
export async function readCatalogCache(region) {
    try {
        return normalizeCatalogCache(JSON.parse(await readFile(catalogCachePath(), 'utf8'))).regions[region];
    } catch  {
        return undefined;
    }
}
export async function saveCatalogCache(region, entry) {
    const models = [];
    for (const model of entry.models){
        const clean = sanitizeModel(model);
        if (clean !== undefined) models.push(clean);
    }
    if (models.length === 0) return;
    try {
        await withFileLock(catalogCachePath(), async ()=>{
            let file;
            try {
                file = normalizeCatalogCache(JSON.parse(await readFile(catalogCachePath(), 'utf8')));
            } catch  {
                file = {
                    version: 1,
                    updatedAtMs: 0,
                    regions: {}
                };
            }
            file.regions[region] = {
                fetchedAtMs: entry.fetchedAtMs,
                models,
                ...entry.degraded === undefined ? {} : {
                    degraded: entry.degraded
                }
            };
            file.updatedAtMs = Date.now();
            await writeFileAtomic(catalogCachePath(), `${JSON.stringify(file, null, 2)}\n`, {
                mode: 0o600
            });
        }, {
            waitMs: 5000
        });
    } catch  {}
}


//# sourceURL=catalog-store.ts