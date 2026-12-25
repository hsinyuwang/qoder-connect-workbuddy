import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeviceSalt } from './device-id.js';
import { resolveDshHome, withFileLock, writeFileAtomic } from './host-peers.js';
export const DEVICE_SALT_VERSION = 1;
export const DEVICE_SALT_FILE_NAME = '.workbuddy-device.json';
export function deviceSaltPath(dir) {
    const base = typeof dir === 'string' && dir !== '' ? dir : resolveDshHome();
    return join(base, DEVICE_SALT_FILE_NAME);
}
function parseDeviceSaltPayload(raw) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {
        reason: 'not a JSON object'
    };
    const document = raw;
    const version = document['version'];
    if (version !== DEVICE_SALT_VERSION) {
        return {
            reason: `version ${typeof version === 'number' ? version : '(absent)'} is not readable by this build`
        };
    }
    const salt = document['salt'];
    if (typeof salt !== 'string' || !isDeviceSalt(salt)) {
        return {
            reason: 'salt field is not 64 lowercase hex characters'
        };
    }
    return {
        salt
    };
}
export async function readDeviceSalt(options = {}) {
    const path = deviceSaltPath(options.dir);
    let text;
    try {
        text = await readFile(path, 'utf8');
    } catch (error) {
        const code = error?.code;
        if (code === 'ENOENT') return {
            path,
            state: 'absent'
        };
        return {
            path,
            state: 'unreadable',
            reason: code === undefined ? String(error) : code
        };
    }
    let raw;
    try {
        raw = JSON.parse(text);
    } catch  {
        return {
            path,
            state: 'unreadable',
            reason: 'file is not valid JSON'
        };
    }
    const parsed = parseDeviceSaltPayload(raw);
    if ('reason' in parsed) return {
        path,
        state: 'unreadable',
        reason: parsed.reason
    };
    return {
        path,
        state: 'ok',
        salt: parsed.salt
    };
}
export async function ensureDeviceSalt(options = {}) {
    const first = await readDeviceSalt(options);
    if (first.state !== 'absent') return first;
    const path = first.path;
    try {
        return await withFileLock(path, async ()=>{
            const again = await readDeviceSalt(options);
            if (again.state !== 'absent') return again;
            const salt = randomBytes(32).toString('hex');
            await writeFileAtomic(path, `${JSON.stringify({
                version: DEVICE_SALT_VERSION,
                salt,
                createdAt: new Date().toISOString()
            }, null, 2)}\n`, {
                mode: 0o600,
                dirMode: 0o700
            });
            return {
                path,
                state: 'ok',
                salt
            };
        });
    } catch (error) {
        const code = error?.code;
        return {
            path,
            state: 'unwritable',
            reason: code === undefined ? String(error) : code
        };
    }
}


//# sourceURL=device-salt.ts