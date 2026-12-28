import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { resolveWorkBuddyHome, writeFileAtomic } from './host-peers.js';
import { CATALOG_TTL_DEFAULT_MS, GATEWAY_DEFAULTS } from './constants.js';
export const DEFAULT_GATEWAY_PORT = GATEWAY_DEFAULTS.PORT;
export const DEFAULT_GATEWAY_HOST = GATEWAY_DEFAULTS.HOST;
export const LOCAL_KEY_PREFIX = 'wbw-';
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function str(value, fallback) {
    return typeof value === 'string' && value.trim() !== '' ? value : fallback;
}
function bool(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
}
function num(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
function stringRecord(value) {
    if (!isRecord(value)) return undefined;
    const out = {};
    for (const [key, raw] of Object.entries(value)){
        if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) out[key] = raw;
    }
    return Object.keys(out).length === 0 ? undefined : out;
}
function stringList(value) {
    if (!Array.isArray(value)) return undefined;
    const out = value.filter((item)=>typeof item === 'string' && item !== '');
    return out.length === 0 ? undefined : out;
}
function baseRegionConfig() {
    return {
        enabled: true,
        pool: {
            enabled: true,
            creditFloor: 0,
            mode: 'auto',
            cascadeGuard: true,
            autoWaitForReset: false
        },
        autoCheckin: false,
        growthRedeem: false,
        growthActivity: false,
        growthTravel: false,
        refreshCredentials: true
    };
}
function parseRegionConfig(value) {
    const defaults = baseRegionConfig();
    const raw = isRecord(value) ? value : {};
    const accountId = typeof raw['accountId'] === 'string' && raw['accountId'] !== '' ? raw['accountId'] : undefined;
    const budgets = stringRecord(raw['contextBudgets']);
    const disabled = stringList(raw['disabledModels']) ?? [];
    const enabledModels = stringList(raw['enabledModelIds']);
    const imageModels = stringList(raw['imageModelIds']);
    const rawPool = isRecord(raw['pool']) ? raw['pool'] : {};
    const order = stringList(rawPool['order']);
    const selected = stringList(rawPool['selected']);
    const poolModeRaw = rawPool['mode'];
    const poolMode = poolModeRaw === 'manual' ? 'manual' : poolModeRaw === 'auto' ? 'auto' : defaults.pool.mode;
    return {
        enabled: bool(raw['enabled'], true),
        ...accountId === undefined ? {} : {
            accountId
        },
        ...budgets === undefined ? {} : {
            contextBudgets: budgets
        },
        ...disabled.length === 0 ? {} : {
            disabledModels: disabled
        },
        ...enabledModels === undefined ? {} : {
            enabledModelIds: enabledModels
        },
        ...imageModels === undefined ? {} : {
            imageModelIds: imageModels
        },
        pool: {
            enabled: bool(rawPool['enabled'], defaults.pool.enabled),
            creditFloor: Math.max(0, num(rawPool['creditFloor'], defaults.pool.creditFloor)),
            mode: poolMode,
            cascadeGuard: bool(rawPool['cascadeGuard'], defaults.pool.cascadeGuard),
            autoWaitForReset: bool(rawPool['autoWaitForReset'], defaults.pool.autoWaitForReset),
            ...order === undefined ? {} : {
                order
            },
            ...selected === undefined ? {} : {
                selected
            }
        },
        autoCheckin: bool(raw['autoCheckin'], defaults.autoCheckin),
        growthRedeem: bool(raw['growthRedeem'], defaults.growthRedeem),
        growthActivity: bool(raw['growthActivity'], defaults.growthActivity),
        growthTravel: bool(raw['growthTravel'], defaults.growthTravel),
        refreshCredentials: bool(raw['refreshCredentials'], defaults.refreshCredentials)
    };
}
export function generateLocalApiKey() {
    return `${LOCAL_KEY_PREFIX}${randomBytes(24).toString('hex')}`;
}
export function defaultConfig() {
    return {
        version: 3,
        gateway: {
            host: DEFAULT_GATEWAY_HOST,
            port: DEFAULT_GATEWAY_PORT,
            apiKey: '',
            autoStart: true
        },
        regions: {
            cn: baseRegionConfig()
        },
        request: {
            keepPromptLast: false,
            channelPerturbation: 'failure',
            usageIdentity: false,
            sessionTitleModel: false
        },
        catalog: {
            ttlMs: CATALOG_TTL_DEFAULT_MS
        }
    };
}
export function normalizeConfig(value) {
    const defaults = defaultConfig();
    const raw = isRecord(value) ? value : {};
    const gateway = isRecord(raw['gateway']) ? raw['gateway'] : {};
    const request = isRecord(raw['request']) ? raw['request'] : {};
    const catalog = isRecord(raw['catalog']) ? raw['catalog'] : {};
    const regions = isRecord(raw['regions']) ? raw['regions'] : {};
    const port = Math.trunc(num(gateway['port'], defaults.gateway.port));
    const perturbation = request['channelPerturbation'];
    const channelPerturbation = perturbation === 'off' || perturbation === 'always' ? perturbation : 'failure';
    const wireProfileRaw = request['wireProfile'];
    const wireProfile = wireProfileRaw === 'balanced' || wireProfileRaw === 'conservative' ? wireProfileRaw : undefined;
    return {
        version: 3,
        gateway: {
            host: str(gateway['host'], defaults.gateway.host),
            port: port >= 1024 && port <= 65535 ? port : defaults.gateway.port,
            apiKey: str(gateway['apiKey'], ''),
            autoStart: bool(gateway['autoStart'], defaults.gateway.autoStart)
        },
        regions: {
            cn: parseRegionConfig(regions['cn'])
        },
        request: {
            keepPromptLast: bool(request['keepPromptLast'], defaults.request.keepPromptLast),
            channelPerturbation,
            usageIdentity: bool(request['usageIdentity'], defaults.request.usageIdentity),
            ...wireProfile === undefined ? {} : {
                wireProfile
            },
            sessionTitleModel: bool(request['sessionTitleModel'], defaults.request.sessionTitleModel)
        },
        catalog: {
            ttlMs: Math.max(15_000, Math.trunc(num(catalog['ttlMs'], defaults.catalog.ttlMs)))
        }
    };
}
export function configPath() {
    return join(resolveWorkBuddyHome(), 'config.json');
}
export async function loadConfig(options) {
    let parsed;
    try {
        parsed = JSON.parse(await readFile(configPath(), 'utf8'));
    } catch  {
        parsed = undefined;
    }
    const config = normalizeConfig(parsed);
    const ensureKey = options?.ensureApiKey !== false;
    if (ensureKey && config.gateway.apiKey === '') {
        config.gateway.apiKey = generateLocalApiKey();
        await saveConfig(config);
    }
    return config;
}
export async function saveConfig(config) {
    await writeFileAtomic(configPath(), `${JSON.stringify(config, null, 2)}\n`, {
        mode: 0o600
    });
}


//# sourceURL=config.ts