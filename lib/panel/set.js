import { saveConfig } from '../config.js';
import { OpError, REGIONS } from '../ops.js';
import { configRevision, isRecord } from './utils.js';
import { buildSnapshot } from './snapshot.js';
const REQUEST_KEYS = new Set([
    'keepPromptLast',
    'channelPerturbation',
    'usageIdentity',
    'wireProfile',
    'sessionTitleModel'
]);
const REGION_POOL_KEYS = new Set([
    'enabled',
    'creditFloor',
    'mode',
    'order',
    'selected'
]);
const REGION_FLAG_KEYS = new Set([
    'autoCheckin',
    'growthRedeem',
    'growthActivity',
    'refreshCredentials'
]);
const REGION_KEYS = new Set([
    'enabled',
    'accountId',
    'enabledModelIds',
    'imageModelIds',
    'contextBudgets',
    'disabledModels',
    ...REGION_FLAG_KEYS
]);
function asStringArray(value, key, allowNull) {
    if (value === null || value === undefined) {
        if (allowNull) return null;
        throw new OpError(`${key} must be an array of strings`, 'invalid_args', 400);
    }
    if (!Array.isArray(value) || value.some((item)=>typeof item !== 'string')) {
        throw new OpError(`${key} must be an array of strings`, 'invalid_args', 400);
    }
    const cleaned = [
        ...new Set(value.map((item)=>item.trim()).filter((item)=>item !== ''))
    ];
    return cleaned;
}
function normalizeRegionTouched(value, key) {
    const region = typeof value === 'string' ? value.trim() : '';
    if (region === 'cn' || region === 'global') return region;
    throw new OpError(`${key}: region must be cn or global`, 'invalid_args', 400);
}
export async function applyPanelSet(ctx, setRaw, expectedRevision) {
    const { config, stacks } = ctx;
    if (!isRecord(setRaw)) throw new OpError('set must be an object of { "path": value } entries', 'invalid_args', 400);
    const currentRevision = configRevision(config);
    if (expectedRevision !== undefined && expectedRevision !== '' && expectedRevision !== currentRevision) {
        throw new OpError('配置已被其他页面或命令行修改，请刷新后重试', 'revision_conflict', 409);
    }
    const next = structuredClone(config);
    const changed = [];
    const needsRestart = new Set();
    const pushChanged = (key)=>{
        changed.push(key);
    };
    for (const [key, value] of Object.entries(setRaw)){
        const parts = key.split('.');
        if (parts[0] === 'gateway' && parts.length === 2 && parts[1] === 'autoStart') {
            if (typeof value !== 'boolean') throw new OpError(`${key} must be a boolean`, 'invalid_args', 400);
            next.gateway.autoStart = value;
            pushChanged(key);
            continue;
        }
        if (key === 'defaultRegion') {
            if (value !== 'auto' && value !== 'cn' && value !== 'global') throw new OpError(`${key} must be auto | cn | global`, 'invalid_args', 400);
            next.defaultRegion = value;
            pushChanged(key);
            continue;
        }
        if (parts[0] === 'regions' && parts.length === 4 && parts[2] === 'pool') {
            const region = normalizeRegionTouched(parts[1], key);
            const field = parts[3];
            if (!REGION_POOL_KEYS.has(field)) throw new OpError(`unknown setting: ${key}`, 'invalid_args', 400);
            const target = next.regions[region].pool;
            if (field === 'enabled') {
                if (typeof value !== 'boolean') throw new OpError(`${key} must be a boolean`, 'invalid_args', 400);
                target['enabled'] = value;
            } else if (field === 'creditFloor') {
                if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new OpError(`${key} must be a non-negative number`, 'invalid_args', 400);
                target['creditFloor'] = value;
            } else if (field === 'mode') {
                if (value !== 'auto' && value !== 'manual') throw new OpError(`${key} must be auto | manual`, 'invalid_args', 400);
                target['mode'] = value;
            } else if (field === 'order') {
                const order = asStringArray(value, key, true);
                if (order === null || order.length === 0) delete target['order'];
                else target['order'] = order;
            } else if (field === 'selected') {
                const selected = asStringArray(value, key, true);
                if (selected === null || selected.length === 0) delete target['selected'];
                else target['selected'] = selected;
            }
            pushChanged(key);
            continue;
        }
        if (parts[0] === 'request' && parts.length === 2 && REQUEST_KEYS.has(parts[1])) {
            const field = parts[1];
            if (field === 'channelPerturbation') {
                if (value !== 'off' && value !== 'failure' && value !== 'always') throw new OpError(`${key} must be off | failure | always`, 'invalid_args', 400);
                next.request.channelPerturbation = value;
            } else if (field === 'wireProfile') {
                if (value === null || value === undefined || value === '') {
                    delete next.request.wireProfile;
                } else if (value === 'balanced' || value === 'conservative') {
                    next.request.wireProfile = value;
                } else {
                    throw new OpError(`${key} must be balanced | conservative | null`, 'invalid_args', 400);
                }
            } else {
                if (typeof value !== 'boolean') throw new OpError(`${key} must be a boolean`, 'invalid_args', 400);
                next.request[field] = value;
            }
            needsRestart.add(`request.${field}`);
            pushChanged(key);
            continue;
        }
        if (parts[0] === 'regions' && parts.length === 3) {
            const region = normalizeRegionTouched(parts[1], key);
            const field = parts[2];
            if (!REGION_KEYS.has(field)) throw new OpError(`unknown setting: ${key}`, 'invalid_args', 400);
            const target = next.regions[region];
            if (field === 'enabled') {
                if (typeof value !== 'boolean') throw new OpError(`${key} must be a boolean`, 'invalid_args', 400);
                target['enabled'] = value;
            } else if (field === 'accountId') {
                if (value === null || value === undefined || value === '') delete target['accountId'];
                else if (typeof value === 'string') target['accountId'] = value;
                else throw new OpError(`${key} must be a string or null`, 'invalid_args', 400);
            } else if (field === 'enabledModelIds') {
                const ids = asStringArray(value, key, true);
                if (ids === null || ids.length === 0) delete target['enabledModelIds'];
                else target['enabledModelIds'] = ids;
            } else if (field === 'imageModelIds') {
                const ids = asStringArray(value, key, true);
                if (ids === null) delete target['imageModelIds'];
                else target['imageModelIds'] = ids;
            } else if (field === 'disabledModels') {
                const ids = asStringArray(value, key, true);
                if (ids === null || ids.length === 0) delete target['disabledModels'];
                else target['disabledModels'] = ids;
            } else if (field === 'contextBudgets') {
                if (value === null || value === undefined) {
                    delete target['contextBudgets'];
                } else if (isRecord(value)) {
                    const budgets = {};
                    for (const [modelId, raw] of Object.entries(value)){
                        if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) budgets[modelId] = Math.trunc(raw);
                    }
                    if (Object.keys(budgets).length === 0) delete target['contextBudgets'];
                    else target['contextBudgets'] = budgets;
                } else {
                    throw new OpError(`${key} must be an object of { modelId: number } or null`, 'invalid_args', 400);
                }
            } else if (REGION_FLAG_KEYS.has(field)) {
                if (typeof value !== 'boolean') throw new OpError(`${key} must be a boolean`, 'invalid_args', 400);
                target[field] = value;
            }
            pushChanged(key);
            continue;
        }
        throw new OpError(`unknown setting: ${key}`, 'invalid_args', 400);
    }
    if (changed.length > 0) {
        await saveConfig(next);
        Object.assign(config, next);
        for (const region of REGIONS){
            stacks[region].applyRegionConfig(next.regions[region]);
            stacks[region].selectAccount(next.regions[region].accountId);
        }
    }
    return {
        changed,
        needsRestart: [
            ...needsRestart
        ],
        snapshot: await buildSnapshot(ctx)
    };
}


//# sourceURL=panel/set.ts