import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deriveDeviceId, isDeviceId } from './device-id.js';
import { readDeviceSalt } from './device-salt.js';
import { resolveDshHome, withFileLock, writeFileAtomic } from './host-peers.js';
export const DEVICE_PROFILE_VERSION = 1;
export const DEVICE_PROFILE_FILE_NAME = '.workbuddy-device-profiles.json';
function emptyDocument() {
    return {
        version: DEVICE_PROFILE_VERSION,
        mode: 'virtual',
        accounts: {},
        sdkDir: '',
        sdkFallbackToVirtual: true
    };
}
const CACHE_MS = 5_000;
const cache = new Map();
function invalidate() {
    cache.clear();
}
export function deviceProfilePath(dir) {
    const base = typeof dir === 'string' && dir !== '' ? dir : resolveDshHome();
    return join(base, DEVICE_PROFILE_FILE_NAME);
}
export function isDeviceMode(value) {
    return value === 'virtual' || value === 'real';
}
function sanitizeAccount(raw) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    const record = raw;
    const account = {};
    if (typeof record['uid'] === 'string' && record['uid'] !== '') account.uid = record['uid'];
    if (typeof record['machineId'] === 'string' && isDeviceId(record['machineId'])) account.machineId = record['machineId'];
    if (typeof record['sessionId'] === 'string' && isDeviceId(record['sessionId'])) account.sessionId = record['sessionId'];
    if (typeof record['updatedAt'] === 'string') account.updatedAt = record['updatedAt'];
    return account.uid === undefined && account.machineId === undefined && account.sessionId === undefined ? undefined : account;
}
async function readStored(dir, nowMs = Date.now(), fresh = false) {
    const path = deviceProfilePath(dir);
    const hit = cache.get(path);
    if (!fresh && hit !== undefined && nowMs - hit.at < CACHE_MS) return hit.document;
    const remember = (document)=>{
        cache.set(path, {
            at: nowMs,
            document
        });
        return document;
    };
    let text;
    try {
        text = await readFile(path, 'utf8');
    } catch  {
        return remember(emptyDocument());
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch  {
        return remember(emptyDocument());
    }
    const record = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {};
    if (record['version'] !== DEVICE_PROFILE_VERSION) return remember(emptyDocument());
    const accounts = {};
    const rawAccounts = record['accounts'];
    if (typeof rawAccounts === 'object' && rawAccounts !== null && !Array.isArray(rawAccounts)) {
        for (const [id, value] of Object.entries(rawAccounts)){
            const account = sanitizeAccount(value);
            if (account !== undefined) accounts[id] = account;
        }
    }
    const document = {
        version: DEVICE_PROFILE_VERSION,
        mode: isDeviceMode(record['mode']) ? record['mode'] : 'virtual',
        accounts,
        sdkDir: typeof record['sdkDir'] === 'string' ? record['sdkDir'].trim() : '',
        sdkFallbackToVirtual: record['sdkFallbackToVirtual'] !== false
    };
    return remember(document);
}
function toSettings(document) {
    const accounts = {};
    for (const [id, account] of Object.entries(document.accounts)){
        const profile = {
            ...account.machineId === undefined ? {} : {
                machineId: account.machineId
            },
            ...account.sessionId === undefined ? {} : {
                sessionId: account.sessionId
            }
        };
        if (profile.machineId !== undefined || profile.sessionId !== undefined) accounts[id] = profile;
    }
    return {
        mode: document.mode,
        accounts,
        sdkDir: document.sdkDir,
        sdkFallbackToVirtual: document.sdkFallbackToVirtual
    };
}
export async function readDeviceSettings(options = {}) {
    return toSettings(await readStored(options.dir));
}
export async function describeDerivedDevices(entries, options = {}) {
    let salt = options.salt;
    if (salt === undefined) {
        const readout = options.dir === undefined ? await readDeviceSalt() : await readDeviceSalt({
            dir: options.dir
        });
        if (readout.state !== 'ok') return undefined;
        salt = readout.salt;
    }
    if (salt === '') return undefined;
    const derived = {};
    for (const entry of entries){
        if (entry.accountId === '' || entry.uid === '') continue;
        derived[entry.accountId] = {
            machineId: deriveDeviceId(entry.uid, 'machine', salt),
            sessionId: deriveDeviceId(entry.uid, 'session', salt)
        };
    }
    return derived;
}
async function writeStored(document, dir) {
    await writeFileAtomic(deviceProfilePath(dir), `${JSON.stringify(document, null, 2)}\n`, {
        mode: 0o600,
        dirMode: 0o700
    });
    invalidate();
}
export async function setDeviceMode(mode, options = {}) {
    return withFileLock(deviceProfilePath(options.dir), async ()=>{
        const document = await readStored(options.dir, Date.now(), true);
        const next = {
            ...document,
            mode
        };
        await writeStored(next, options.dir);
        return toSettings(next);
    });
}
export async function saveDeviceSdkSettings(values, options = {}) {
    return withFileLock(deviceProfilePath(options.dir), async ()=>{
        const document = await readStored(options.dir, Date.now(), true);
        const next = {
            ...document,
            ...typeof values.sdkDir === 'string' ? {
                sdkDir: values.sdkDir.trim()
            } : {},
            ...typeof values.sdkFallbackToVirtual === 'boolean' ? {
                sdkFallbackToVirtual: values.sdkFallbackToVirtual
            } : {}
        };
        await writeStored(next, options.dir);
        return toSettings(next);
    });
}
export async function saveDeviceProfile(accountId, values, options = {}) {
    for (const value of [
        values.machineId,
        values.sessionId
    ]){
        if (value !== undefined && value !== '' && !isDeviceId(value)) {
            throw new Error('device id must be 36 lowercase hex characters');
        }
    }
    return withFileLock(deviceProfilePath(options.dir), async ()=>{
        const document = await readStored(options.dir, Date.now(), true);
        const previous = document.accounts[accountId] ?? {};
        const next = {
            ...previous
        };
        if (values.uid !== undefined && values.uid !== '') next.uid = values.uid;
        for (const key of [
            'machineId',
            'sessionId'
        ]){
            const value = values[key];
            if (value === undefined) continue;
            if (value === '') delete next[key];
            else next[key] = value;
        }
        next.updatedAt = new Date().toISOString();
        const accounts = {
            ...document.accounts,
            [accountId]: next
        };
        if (next.machineId === undefined && next.sessionId === undefined) delete accounts[accountId];
        const merged = {
            ...document,
            accounts
        };
        await writeStored(merged, options.dir);
        return toSettings(merged);
    });
}
export function createDeviceProfileLookup(options = {}) {
    const byUid = (document)=>{
        const map = new Map();
        for (const account of Object.values(document.accounts)){
            if (account.uid === undefined) continue;
            const profile = {
                ...account.machineId === undefined ? {} : {
                    machineId: account.machineId
                },
                ...account.sessionId === undefined ? {} : {
                    sessionId: account.sessionId
                }
            };
            if (profile.machineId !== undefined || profile.sessionId !== undefined) map.set(account.uid, profile);
        }
        return map;
    };
    return {
        async forUid (uid) {
            if (uid === '') return undefined;
            return byUid(await readStored(options.dir)).get(uid);
        },
        async mode () {
            return (await readStored(options.dir)).mode;
        },
        async fallbackToVirtual () {
            return (await readStored(options.dir)).sdkFallbackToVirtual;
        },
        async sdkDir () {
            return (await readStored(options.dir)).sdkDir;
        }
    };
}


//# sourceURL=device-profile.ts