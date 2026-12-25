import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { resolveWorkBuddyHome, writeFileAtomic } from './host-peers.js';
export const DEFAULT_GATEWAY_PORT = 17890;
export const DEFAULT_GATEWAY_HOST = '127.0.0.1';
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
            mode: 'auto'
        },
        autoCheckin: false,
        growthRedeem: false,
        growthActivity: false,
        refreshCredentials: true
    };
}
function parseRegionConfig(value, legacyPool = {
    enabled: true,
    creditFloor: 0,
    mode: 'auto'
}, legacyFlags = {
    autoCheckin: false,
    growthRedeem: false,
    growthActivity: false,
    refreshCredentials: true
}) {
    const raw = isRecord(value) ? value : {};
    const accountId = typeof raw['accountId'] === 'string' && raw['accountId'] !== '' ? raw['accountId'] : undefined;
    const budgets = stringRecord(raw['contextBudgets']);
    const disabled = stringList(raw['disabledModels']) ?? [];
    const enabledModels = stringList(raw['enabledModelIds']);
    const imageModels = stringList(raw['imageModelIds']);
    const rawPool = isRecord(raw['pool']) ? raw['pool'] : {};
    const order = stringList(rawPool['order']) ?? legacyPool.order;
    const selected = stringList(rawPool['selected']) ?? legacyPool.selected;
    const poolModeRaw = rawPool['mode'];
    const poolMode = poolModeRaw === 'manual' ? 'manual' : poolModeRaw === 'auto' ? 'auto' : legacyPool.mode;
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
            enabled: bool(rawPool['enabled'], legacyPool.enabled),
            creditFloor: Math.max(0, num(rawPool['creditFloor'], legacyPool.creditFloor)),
            mode: poolMode,
            ...order === undefined ? {} : {
                order
            },
            ...selected === undefined ? {} : {
                selected
            }
        },
        autoCheckin: bool(raw['autoCheckin'], legacyFlags.autoCheckin),
        growthRedeem: bool(raw['growthRedeem'], legacyFlags.growthRedeem),
        growthActivity: bool(raw['growthActivity'], legacyFlags.growthActivity),
        refreshCredentials: bool(raw['refreshCredentials'], legacyFlags.refreshCredentials)
    };
}
export function generateLocalApiKey() {
    return `${LOCAL_KEY_PREFIX}${randomBytes(24).toString('hex')}`;
}
export function defaultConfig() {
    return {
        version: 1,
        gateway: {
            host: DEFAULT_GATEWAY_HOST,
            port: DEFAULT_GATEWAY_PORT,
            apiKey: '',
            autoStart: true
        },
        defaultRegion: 'auto',
        regions: {
            cn: baseRegionConfig(),
            global: baseRegionConfig()
        },
        pool: {
            enabled: true,
            creditFloor: 0,
            mode: 'auto'
        },
        accounts: {
            autoCheckin: false,
            autoRedeemGrowth: false,
            autoActivateToday: false,
            earlyRefresh: true
        },
        request: {
            keepPromptLast: false,
            channelPerturbation: 'failure',
            usageIdentity: false,
            sessionTitleModel: false
        },
        catalog: {
            ttlMs: 10 * 60_000
        }
    };
}
export function normalizeConfig(value) {
    const defaults = defaultConfig();
    const raw = isRecord(value) ? value : {};
    const gateway = isRecord(raw['gateway']) ? raw['gateway'] : {};
    const pool = isRecord(raw['pool']) ? raw['pool'] : {};
    const accounts = isRecord(raw['accounts']) ? raw['accounts'] : {};
    const request = isRecord(raw['request']) ? raw['request'] : {};
    const catalog = isRecord(raw['catalog']) ? raw['catalog'] : {};
    const regions = isRecord(raw['regions']) ? raw['regions'] : {};
    const port = Math.trunc(num(gateway['port'], defaults.gateway.port));
    const defaultRegionRaw = raw['defaultRegion'];
    const defaultRegion = defaultRegionRaw === 'cn' || defaultRegionRaw === 'global' ? defaultRegionRaw : 'auto';
    const perturbation = request['channelPerturbation'];
    const channelPerturbation = perturbation === 'off' || perturbation === 'always' ? perturbation : 'failure';
    const wireProfileRaw = request['wireProfile'];
    const wireProfile = wireProfileRaw === 'balanced' || wireProfileRaw === 'conservative' ? wireProfileRaw : undefined;
    const order = stringList(pool['order']);
    const selected = stringList(pool['selected']);
    const poolMode = pool['mode'] === 'manual' ? 'manual' : 'auto';
    const legacyPool = {
        enabled: bool(pool['enabled'], defaults.pool.enabled),
        creditFloor: Math.max(0, num(pool['creditFloor'], 0)),
        mode: poolMode,
        ...order === undefined ? {} : {
            order
        },
        ...selected === undefined ? {} : {
            selected
        }
    };
    const legacyFlags = {
        autoCheckin: bool(accounts['autoCheckin'], defaults.accounts.autoCheckin),
        growthRedeem: bool(accounts['autoRedeemGrowth'], defaults.accounts.autoRedeemGrowth),
        growthActivity: bool(accounts['autoActivateToday'], defaults.accounts.autoActivateToday),
        refreshCredentials: bool(accounts['earlyRefresh'], defaults.accounts.earlyRefresh)
    };
    return {
        version: 1,
        gateway: {
            host: str(gateway['host'], defaults.gateway.host),
            port: port >= 1024 && port <= 65535 ? port : defaults.gateway.port,
            apiKey: str(gateway['apiKey'], ''),
            autoStart: bool(gateway['autoStart'], defaults.gateway.autoStart)
        },
        defaultRegion,
        regions: {
            cn: parseRegionConfig(regions['cn'], legacyPool, legacyFlags),
            global: parseRegionConfig(regions['global'], legacyPool, legacyFlags)
        },
        pool: {
            enabled: bool(pool['enabled'], defaults.pool.enabled),
            creditFloor: Math.max(0, num(pool['creditFloor'], 0)),
            mode: poolMode,
            ...order !== undefined && order.length > 0 ? {
                order
            } : {},
            ...selected !== undefined && selected.length > 0 ? {
                selected
            } : {}
        },
        accounts: {
            autoCheckin: bool(accounts['autoCheckin'], defaults.accounts.autoCheckin),
            autoRedeemGrowth: bool(accounts['autoRedeemGrowth'], defaults.accounts.autoRedeemGrowth),
            autoActivateToday: bool(accounts['autoActivateToday'], defaults.accounts.autoActivateToday),
            earlyRefresh: bool(accounts['earlyRefresh'], defaults.accounts.earlyRefresh)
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