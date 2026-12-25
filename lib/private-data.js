import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
export const PRIVATE_DATA_HEADER = 'X-Private-Data';
export const PRIVATE_DATA_ENV = 'DSH_WORKBUDDY_PRIVATE_DATA';
export const WORKBUDDY_SETTINGS_FILE_ENV = 'WORKBUDDY_SETTINGS_FILE';
export const PRIVATE_DATA_CACHE_MS = 30_000;
export function settingsFilePath() {
    const override = (process.env[WORKBUDDY_SETTINGS_FILE_ENV] ?? '').trim();
    return override === '' ? join(homedir(), '.workbuddy', 'settings.json') : override;
}
export function parseModelOptimizationEnabled(text) {
    let doc;
    try {
        doc = JSON.parse(text);
    } catch  {
        return undefined;
    }
    if (typeof doc !== 'object' || doc === null) return undefined;
    const gate = doc.enableModelOptimization;
    if (typeof gate !== 'object' || gate === null) return undefined;
    const enabled = gate.enabled;
    return typeof enabled === 'boolean' ? enabled : undefined;
}
export function privateDataValueFor(enabled) {
    return enabled === true ? 'false' : 'true';
}
export function parsePrivateDataOverride(raw) {
    const value = (raw ?? '').trim().toLowerCase();
    if (value === 'on' || value === '1') return 'true';
    if (value === 'off' || value === '0') return 'false';
    return undefined;
}
let cached;
export function privateDataValue(pinned) {
    if (pinned === 'true' || pinned === 'false') return pinned;
    const now = Date.now();
    if (cached !== undefined && now - cached.at < PRIVATE_DATA_CACHE_MS) return cached.value;
    let value = parsePrivateDataOverride(process.env[PRIVATE_DATA_ENV]);
    if (value === undefined) {
        let enabled;
        try {
            enabled = parseModelOptimizationEnabled(readFileSync(settingsFilePath(), 'utf8'));
        } catch  {
            enabled = undefined;
        }
        value = privateDataValueFor(enabled);
    }
    cached = {
        at: now,
        value
    };
    return value;
}
export function resetPrivateDataCache() {
    cached = undefined;
}


//# sourceURL=private-data.ts