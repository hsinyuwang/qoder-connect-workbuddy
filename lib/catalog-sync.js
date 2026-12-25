import { fallbackModelsFor, withoutRouters } from './catalog.js';
const LIVE_OWNED_FIELDS = [
    'reasoning',
    'creditMultiplier',
    'supportsImages'
];
export function overlayLiveCapabilities(saved, live) {
    if (live === undefined) return saved;
    const overlay = {};
    for (const field of LIVE_OWNED_FIELDS){
        const value = live[field];
        if (value !== undefined) overlay[field] = value;
    }
    const livePromos = live.promos;
    const savedPromos = saved.promos;
    const promosDiffer = livePromos !== savedPromos && (livePromos !== undefined || savedPromos !== undefined);
    if (Object.keys(overlay).length === 0 && !promosDiffer) return saved;
    if (livePromos !== undefined) {
        overlay['promos'] = livePromos;
        return {
            ...saved,
            ...overlay
        };
    }
    const { promos: _stalePromos, ...rest } = saved;
    return {
        ...rest,
        ...overlay
    };
}
function samePromos(left, right) {
    if (left === right) return true;
    return JSON.stringify(left) === JSON.stringify(right);
}
export function withLiveMultipliers(saved, live) {
    const liveById = new Map(live.map((model)=>[
            model.id,
            model
        ]));
    let changed = false;
    const next = saved.map((model)=>{
        const fresh = liveById.get(model.id);
        if (fresh === undefined) return model;
        const priceChanged = fresh.creditMultiplier !== undefined && fresh.creditMultiplier !== model.creditMultiplier;
        const promosChanged = !samePromos(model.promos, fresh.promos);
        if (!priceChanged && !promosChanged) return model;
        changed = true;
        const { promos: _stalePromos, ...withoutPromos } = model;
        const base = promosChanged && fresh.promos === undefined ? withoutPromos : model;
        return {
            ...base,
            ...priceChanged ? {
                creditMultiplier: fresh.creditMultiplier
            } : {},
            ...promosChanged && fresh.promos !== undefined ? {
                promos: fresh.promos
            } : {}
        };
    });
    return changed ? next : saved;
}
export function mergeRoster(saved, live) {
    const liveById = new Map(live.map((model)=>[
            model.id,
            model
        ]));
    const savedById = new Map(saved.map((model)=>[
            model.id,
            model
        ]));
    const merged = [];
    const seen = new Set();
    for (const model of live){
        if (seen.has(model.id)) continue;
        seen.add(model.id);
        const savedEntry = savedById.get(model.id);
        merged.push(savedEntry === undefined ? model : overlayLiveCapabilities(savedEntry, model));
    }
    for (const model of saved){
        if (seen.has(model.id)) continue;
        seen.add(model.id);
        merged.push(model);
    }
    return merged;
}
export function catalogFingerprint(models) {
    return JSON.stringify(models.map((model)=>({
            id: model.id,
            ...model.reasoning === undefined ? {} : {
                reasoning: model.reasoning
            },
            ...model.creditMultiplier === undefined ? {} : {
                creditMultiplier: model.creditMultiplier
            },
            ...model.supportsImages === undefined ? {} : {
                supportsImages: model.supportsImages
            }
        })));
}
export function repairedCatalog(saved, live) {
    return mergeRoster(saved, live);
}
export function isUnconfiguredFallbackSnapshot(saved, region) {
    const fallback = fallbackModelsFor(region);
    if (saved.length !== fallback.length) return false;
    const fallbackIds = fallback.map((model)=>model.id);
    const savedIds = saved.map((model)=>model.id);
    if (!fallbackIds.every((id, index)=>id === savedIds[index])) return false;
    return saved.every((model)=>model.reasoning === undefined && model.creditMultiplier === undefined);
}
export function rosterOfRead(saved, read) {
    if (read.degraded === undefined) return read.models;
    return mergeRoster(saved, read.models);
}
export function resolveRoster(saved, live, region, options = {}) {
    const savedRoster = withoutRouters(saved);
    const liveRoster = withoutRouters(live);
    const source = liveRoster.length > 0 ? liveRoster : savedRoster.length > 0 ? savedRoster : withoutRouters(fallbackModelsFor(region));
    const merged = liveRoster.length > 0 ? mergeRoster(savedRoster, liveRoster) : source;
    if (options.keepLoadLevel === true) return merged;
    return merged.map((model)=>{
        if (model.busyLevel === undefined) return model;
        const { busyLevel: _dropped, ...rest } = model;
        return rest;
    });
}


//# sourceURL=catalog-sync.ts