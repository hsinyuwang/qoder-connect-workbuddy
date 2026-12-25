import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
export const DEVICE_TOKEN_MAX_BYTES = 4096;
export const DEVICE_TOKEN_DEFAULT_TTL_MS = 5 * 60 * 1000;
export const WORKBUDDY_DEVICE_TOKEN_FILE_ENV = 'WORKBUDDY_DEVICE_TOKEN_FILE';
export function resolveDeviceTokenPath(file) {
    const trimmed = file.trim();
    if (trimmed === '~') return homedir();
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(homedir(), trimmed.slice(2));
    return resolve(trimmed);
}
function parseDeviceTokenDocument(text) {
    const trimmed = text.trim();
    if (trimmed === '') return {
        reason: 'file is empty'
    };
    if (trimmed.startsWith('{')) {
        let document;
        try {
            document = JSON.parse(trimmed);
        } catch  {
            return {
                reason: 'file starts with { but is not valid JSON'
            };
        }
        if (typeof document !== 'object' || document === null || Array.isArray(document)) {
            return {
                reason: 'JSON document is not an object'
            };
        }
        const token = document['token'];
        if (typeof token !== 'string' || token.trim() === '') return {
            reason: 'JSON envelope has no non-empty token field'
        };
        return {
            token: token.trim()
        };
    }
    if (/\s/u.test(trimmed)) return {
        reason: 'raw token must be a single line without whitespace'
    };
    return {
        token: trimmed
    };
}
export async function readDeviceTokenFile(file, nowMs = Date.now()) {
    const path = resolveDeviceTokenPath(file);
    let size;
    let modifiedMs;
    try {
        const info = await stat(path);
        if (!info.isFile()) return {
            path,
            state: 'unreadable',
            reason: 'path is not a regular file'
        };
        size = info.size;
        modifiedMs = info.mtimeMs;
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
    if (size > DEVICE_TOKEN_MAX_BYTES) {
        return {
            path,
            state: 'too-large',
            reason: `${size} bytes exceeds the ${DEVICE_TOKEN_MAX_BYTES}-byte limit`
        };
    }
    let text;
    try {
        text = await readFile(path, 'utf8');
    } catch (error) {
        const code = error?.code;
        return {
            path,
            state: 'unreadable',
            reason: code === undefined ? String(error) : code
        };
    }
    const parsed = parseDeviceTokenDocument(text);
    if ('reason' in parsed) return {
        path,
        state: 'unreadable',
        reason: parsed.reason
    };
    return {
        path,
        state: 'ok',
        token: parsed.token,
        ageMs: Math.max(0, nowMs - modifiedMs)
    };
}
export function createDeviceTokenReader(options) {
    const ttlMs = options.ttlMs !== undefined && Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEVICE_TOKEN_DEFAULT_TTL_MS;
    let cached;
    let lastBadState;
    return {
        async current (nowMs = Date.now()) {
            if (cached !== undefined && nowMs - cached.at < ttlMs) return cached.readout.token;
            const readout = await readDeviceTokenFile(options.file, nowMs);
            cached = {
                at: nowMs,
                readout
            };
            if (readout.state === 'ok') {
                lastBadState = undefined;
                return readout.token;
            }
            if (readout.state !== lastBadState) {
                lastBadState = readout.state;
                options.warn?.(`device token file is ${readout.state}${readout.reason === undefined ? '' : ` (${readout.reason})`}; ` + `X-Device-Token will not be sent. Path: ${readout.path}`);
            }
            return undefined;
        },
        last () {
            return cached?.readout;
        }
    };
}


//# sourceURL=device-token.ts