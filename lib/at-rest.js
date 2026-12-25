import { execFile, execFileSync } from 'node:child_process';
import { createDecipheriv, createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';
import { APP_EXECUTABLE_NAMES, VERSIONED_EXECUTABLE_NAMES, WINDOWS_APP_SUBDIRECTORIES, resolveHostEnvironment, resolveVersionedWindowsExecutable } from './host-environment.js';
import { existsSyncNoAsar } from './native-fs.js';
export function correctVersionedExecutable(platform, executable, probe) {
    if (platform !== 'win32') return executable;
    return resolveVersionedWindowsExecutable(executable, probe ?? {
        exists: (path)=>{
            try {
                return existsSyncNoAsar(path);
            } catch  {
                return false;
            }
        },
        readFile: (path)=>{
            try {
                return readFileSync(path, 'utf8');
            } catch  {
                return undefined;
            }
        },
        readDir: (path)=>{
            try {
                return readdirSync(path);
            } catch  {
                return [];
            }
        }
    }) ?? executable;
}
const FRAMING_CODE = {
    file: 1,
    field: 2,
    record: 3,
    stream: 4
};
const STANDARD_FORMAT_ID = {
    file: 'WBEF1',
    field: 'WBEV1',
    record: 'WBER1',
    stream: 'WBES1'
};
const AAD_DOMAIN = Buffer.from('WB-AAD\0', 'ascii');
const SYMMETRIC_SCHEME = 'sym-v1';
export const WORKBUDDY_APP_EXECUTABLE_ENV = 'WORKBUDDY_APP_EXECUTABLE';
const KEY_FETCH_TIMEOUT_MS = 10_000;
const APP_EXECUTABLE_NAME = APP_EXECUTABLE_NAMES[0];
const MACOS_APP_BUNDLE_NAMES = [
    'WorkBuddy.app',
    'WorkBuddy AI.app'
];
function encodeUint32(value) {
    const bytes = Buffer.allocUnsafe(4);
    bytes.writeUInt32BE(value);
    return bytes;
}
function encodeLengthPrefixed(value) {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([
        encodeUint32(bytes.length),
        bytes
    ]);
}
function fieldAad(keyId, suite, scheme = SYMMETRIC_SCHEME) {
    if (!/^[0-9a-f]{16}$/u.test(keyId)) throw new Error(`workbuddy: envelope keyId is malformed`);
    return Buffer.concat([
        AAD_DOMAIN,
        Buffer.from([
            1
        ]),
        encodeLengthPrefixed(STANDARD_FORMAT_ID['field']),
        encodeLengthPrefixed(scheme),
        encodeUint32(suite),
        encodeLengthPrefixed(keyId),
        Buffer.from([
            FRAMING_CODE['field']
        ]),
        Buffer.from([
            0
        ]),
        Buffer.from([
            0
        ])
    ]);
}
export function isEncryptedFieldWrapper(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const wrapper = value;
    const keys = Object.keys(wrapper).sort();
    return keys.length === 2 && keys[0] === '$wbEncrypted' && keys[1] === 'envelope' && wrapper['$wbEncrypted'] === 1 && typeof wrapper['envelope'] === 'string';
}
export function encryptedFieldKeyId(field) {
    try {
        const envelope = JSON.parse(Buffer.from(field.envelope, 'base64').toString('utf8'));
        if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) return undefined;
        const keyId = envelope['keyId'];
        return typeof keyId === 'string' ? keyId : undefined;
    } catch  {
        return undefined;
    }
}
export function deriveAtRestKeyId(key) {
    return createHash('sha256').update(key).digest('hex').slice(0, 16);
}
export function deriveAtRestKey(payloadJson) {
    let payload;
    try {
        payload = JSON.parse(payloadJson);
    } catch  {
        throw new Error('workbuddy: at-rest key payload is not valid JSON');
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        throw new Error('workbuddy: at-rest key payload is not an object');
    }
    const secret = payload['atRestSecretKey'];
    if (typeof secret !== 'string' || secret === '') {
        throw new Error('workbuddy: at-rest key payload carries no atRestSecretKey');
    }
    return createHash('sha256').update(secret, 'utf8').digest();
}
export function openEncryptedField(field, key) {
    let envelope;
    try {
        envelope = JSON.parse(Buffer.from(field.envelope, 'base64').toString('utf8'));
    } catch  {
        throw new Error('workbuddy: encrypted field envelope is not valid JSON');
    }
    if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) {
        throw new Error('workbuddy: encrypted field envelope is not an object');
    }
    const record = envelope;
    const suite = record['suite'];
    const keyId = record['keyId'];
    const nonce = record['nonce'];
    const authTag = record['authTag'];
    const ciphertext = record['ciphertext'];
    if (typeof suite !== 'number' || typeof keyId !== 'string') {
        throw new Error('workbuddy: encrypted field envelope is missing suite or keyId');
    }
    if (typeof nonce !== 'string' || typeof authTag !== 'string' || typeof ciphertext !== 'string') {
        throw new Error('workbuddy: encrypted field envelope is missing nonce, authTag or ciphertext');
    }
    const expectedKeyId = deriveAtRestKeyId(key);
    if (keyId !== expectedKeyId) {
        throw new Error(`workbuddy: encrypted field belongs to key ${keyId}, not the available key ${expectedKeyId}`);
    }
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64'), {
        authTagLength: 16
    });
    decipher.setAAD(fieldAad(keyId, suite));
    decipher.setAuthTag(Buffer.from(authTag, 'base64'));
    return Buffer.concat([
        decipher.update(Buffer.from(ciphertext, 'base64')),
        decipher.final()
    ]).toString('utf8');
}
export function macosBundleExecutable(bundle) {
    let plist;
    try {
        plist = readFileSync(join(bundle, 'Contents', 'Info.plist'), 'utf8');
    } catch  {
        return undefined;
    }
    const match = /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>([^<]*)<\/string>/u.exec(plist);
    const name = match?.[1]?.trim();
    if (name === undefined || name === '' || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
        return undefined;
    }
    return join(bundle, 'Contents', 'MacOS', name);
}
export function windowsRegistryAppExecutable(query = queryRegistry) {
    return windowsRegistryAppExecutableCandidates(query)[0];
}
export function windowsRegistryAppExecutableCandidates(query = queryRegistry) {
    const keys = [
        'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
        'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
        'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
    ];
    const candidates = [];
    for (const root of keys){
        const listing = query([
            'query',
            root,
            '/s',
            '/f',
            'WorkBuddy',
            '/t',
            'REG_SZ'
        ]);
        if (listing === undefined) continue;
        candidates.push(...registryExecutablesFromQuery(listing), ...registryInstallLocationsFromQuery(listing), ...registryInstallLocationsFromUninstallString(listing));
        if (candidates.length > 0) break;
    }
    return [
        ...new Set(candidates.filter((candidate)=>candidate !== ''))
    ];
}
export function registryExecutableFromQuery(output) {
    return registryExecutablesFromQuery(output)[0];
}
export function registryExecutablesFromQuery(output) {
    const executables = [];
    for (const rawLine of output.split(/\r?\n/u)){
        const match = /^\s*DisplayIcon\s+REG_SZ\s+(.*?)\s*$/u.exec(rawLine);
        if (match === null) continue;
        const executable = normalizeRegistryExecutable(match[1]);
        if (executable !== undefined) executables.push(executable);
    }
    return executables;
}
export function registryInstallLocationFromQuery(output) {
    return registryInstallLocationsFromQuery(output)[0];
}
export function registryInstallLocationsFromQuery(output) {
    const executables = [];
    for (const rawLine of output.split(/\r?\n/u)){
        const match = /^\s*InstallLocation\s+REG_SZ\s+(.*?)\s*$/u.exec(rawLine);
        if (match === null) continue;
        const directory = stripRegistryQuotes(match[1]);
        if (directory === undefined || directory === '') continue;
        executables.push(win32.join(directory, APP_EXECUTABLE_NAME));
    }
    return executables;
}
export function registryInstallLocationsFromUninstallString(output) {
    const executables = [];
    for (const rawLine of output.split(/\r?\n/u)){
        const match = /^\s*UninstallString\s+REG_SZ\s+(.*?)\s*$/u.exec(rawLine);
        if (match === null) continue;
        const uninstaller = stripRegistryQuotes(match[1]);
        if (uninstaller === undefined || uninstaller === '') continue;
        const base = win32.basename(uninstaller).toLowerCase();
        if (!base.includes('uninstall') || !base.includes('workbuddy')) continue;
        const directory = win32.dirname(uninstaller);
        for (const name of APP_EXECUTABLE_NAMES)executables.push(win32.join(directory, name));
    }
    return executables;
}
export function normalizeRegistryExecutable(value) {
    const unquoted = stripRegistryQuotes(value);
    if (unquoted === undefined || unquoted === '') return undefined;
    const withoutIndex = unquoted.replace(/,\s*-?\d+\s*$/u, '');
    if (withoutIndex === '') return undefined;
    const base = win32.basename(withoutIndex).toLowerCase();
    if (!VERSIONED_EXECUTABLE_NAMES.some((name)=>name.toLowerCase() === base)) return undefined;
    return withoutIndex;
}
export function stripRegistryQuotes(value) {
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    if (!trimmed.startsWith('"')) return trimmed;
    const closing = trimmed.indexOf('"', 1);
    if (closing === -1) return undefined;
    return trimmed.slice(1, closing).trim();
}
function queryRegistry(args) {
    try {
        return execFileSync('reg', [
            ...args
        ], REGISTRY_PROBE_OPTIONS);
    } catch  {
        return undefined;
    }
}
const REGISTRY_PROBE_OPTIONS = {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000
};
export function workbuddyAppExecutableCandidates(platform = process.platform, home = homedir(), env = process.env, readBundleExecutable = macosBundleExecutable, host = resolveHostEnvironment({
    platform,
    env
})) {
    const candidates = [
        env[WORKBUDDY_APP_EXECUTABLE_ENV]?.trim()
    ];
    if (platform === 'win32') {
        const local = env['LOCALAPPDATA']?.trim();
        const programFiles = env['ProgramFiles']?.trim();
        const programFilesX86 = env['ProgramFiles(x86)']?.trim();
        const bases = [
            local === undefined || local === '' ? undefined : local,
            programFiles === undefined || programFiles === '' ? undefined : programFiles,
            programFilesX86 === undefined || programFilesX86 === '' ? undefined : programFilesX86
        ];
        for (const base of bases){
            if (base === undefined) continue;
            for (const subdirectory of WINDOWS_APP_SUBDIRECTORIES){
                for (const name of APP_EXECUTABLE_NAMES){
                    candidates.push(win32.join(base, ...subdirectory, name));
                }
            }
        }
    } else if (platform === 'darwin') {
        for (const name of MACOS_APP_BUNDLE_NAMES){
            candidates.push(readBundleExecutable(join('/Applications', name)), readBundleExecutable(join(home, 'Applications', name)));
        }
    } else if (platform === 'linux') {
        candidates.push(...host.appExecutableCandidates());
    }
    return candidates.filter((candidate)=>candidate !== undefined && candidate !== '');
}
const APP_BUNDLE_IDENTIFIER_PREFIXES = [
    'com.tencent.workbuddy',
    'com.workbuddy'
];
export function isWorkbuddyBundle(bundle) {
    let plist;
    try {
        plist = readFileSync(join(bundle, 'Contents', 'Info.plist'), 'utf8');
    } catch  {
        return false;
    }
    const match = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>([^<]*)<\/string>/u.exec(plist);
    const identifier = match?.[1]?.trim().toLowerCase();
    if (identifier === undefined || identifier === '') return false;
    return APP_BUNDLE_IDENTIFIER_PREFIXES.some((prefix)=>identifier === prefix || identifier.startsWith(`${prefix}.`));
}
export function macosNestedAppBundles(parent) {
    let entries;
    try {
        entries = readdirSync(parent);
    } catch  {
        return [];
    }
    const bundles = [];
    for (const entry of entries){
        const nested = join(parent, entry);
        for (const name of MACOS_APP_BUNDLE_NAMES){
            const bundle = join(nested, name);
            try {
                if (!statSync(bundle).isDirectory()) continue;
            } catch  {
                continue;
            }
            if (isWorkbuddyBundle(bundle)) bundles.push(bundle);
        }
    }
    return bundles;
}
export function findWorkbuddyAppExecutableWithSource(platform = process.platform, home = homedir(), env = process.env, readRegistryAppPath = windowsRegistryAppExecutable, readRegistryAppCandidates) {
    const fromEnv = env[WORKBUDDY_APP_EXECUTABLE_ENV]?.trim();
    for (const candidate of workbuddyAppExecutableCandidates(platform, home, env)){
        try {
            if (!existsSync(candidate)) continue;
        } catch  {
            continue;
        }
        const isEnv = fromEnv !== undefined && fromEnv !== '' && candidate === fromEnv;
        return {
            executable: isEnv ? candidate : correctVersionedExecutable(platform, candidate),
            source: isEnv ? 'env' : 'default-layout'
        };
    }
    if (platform === 'win32') {
        const registryCandidates = readRegistryAppCandidates ?? (readRegistryAppPath === windowsRegistryAppExecutable ? windowsRegistryAppExecutableCandidates : ()=>{
            const first = readRegistryAppPath();
            return first === undefined ? [] : [
                first
            ];
        });
        for (const fromRegistry of registryCandidates()){
            try {
                if (!existsSync(fromRegistry)) continue;
                return {
                    executable: correctVersionedExecutable(platform, fromRegistry),
                    source: 'registry'
                };
            } catch  {}
        }
    }
    const executable = findWorkbuddyAppExecutable(platform, home, env, readRegistryAppPath);
    return executable === undefined ? undefined : {
        executable,
        source: 'nested-bundle'
    };
}
export function findWorkbuddyAppExecutable(platform = process.platform, home = homedir(), env = process.env, readRegistryAppPath = windowsRegistryAppExecutable, readRegistryAppCandidates) {
    for (const candidate of workbuddyAppExecutableCandidates(platform, home, env)){
        try {
            if (existsSync(candidate)) return correctVersionedExecutable(platform, candidate);
        } catch  {}
    }
    if (platform === 'win32') {
        const registryCandidates = readRegistryAppCandidates ?? (readRegistryAppPath === windowsRegistryAppExecutable ? windowsRegistryAppExecutableCandidates : ()=>{
            const first = readRegistryAppPath();
            return first === undefined ? [] : [
                first
            ];
        });
        for (const fromRegistry of registryCandidates()){
            try {
                if (existsSync(fromRegistry)) return correctVersionedExecutable(platform, fromRegistry);
            } catch  {}
        }
    }
    if (platform === 'darwin') {
        for (const parent of [
            '/Applications',
            join(home, 'Applications')
        ]){
            for (const bundle of macosNestedAppBundles(parent)){
                const executable = macosBundleExecutable(bundle);
                if (executable === undefined) continue;
                try {
                    if (existsSync(executable)) return executable;
                } catch  {}
            }
        }
    }
    return undefined;
}
export function fetchAtRestKeyPayload(executable, host = resolveHostEnvironment()) {
    return new Promise((resolve, reject)=>{
        const source = "try{process.stdout.write(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet())}" + "catch(e){process.exitCode=3;process.stderr.write(String(e&&e.message||e))}";
        execFile(executable, [
            '-e',
            source
        ], {
            env: atRestSpawnEnv(executable, host),
            timeout: KEY_FETCH_TIMEOUT_MS,
            windowsHide: true,
            maxBuffer: 1024 * 1024
        }, (error, stdout, stderr)=>{
            if (error !== null) {
                reject(new Error(`workbuddy: the desktop app did not provide its at-rest key (${stderr.trim() || error.message})`));
                return;
            }
            const payload = stdout.trim();
            if (payload === '') {
                reject(new Error('workbuddy: the desktop app returned an empty at-rest key payload'));
                return;
            }
            resolve(payload);
        });
    });
}
export function atRestSpawnEnv(executable, host) {
    const crossBoundary = host.windowsPathOf(executable) === undefined ? undefined : host.crossBoundaryEnv([
        'ELECTRON_RUN_AS_NODE'
    ]);
    return {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ...crossBoundary
    };
}
let cachedKey;
let inflightKey;
let cacheGeneration = 0;
let failedKeyAtMs = 0;
let cachedAppExecutable;
const AT_REST_KEY_FAILURE_TTL_MS = 60_000;
const APP_EXECUTABLE_MISS_TTL_MS = 60_000;
function discoverAppExecutable() {
    const now = Date.now();
    if (cachedAppExecutable !== undefined) {
        if (now - cachedAppExecutable.foundAtMs < APP_EXECUTABLE_MISS_TTL_MS) return cachedAppExecutable.executable;
        cachedAppExecutable = undefined;
    }
    const executable = findWorkbuddyAppExecutable();
    if (executable === undefined) {
        cachedAppExecutable = {
            executable: '',
            foundAtMs: now
        };
        return undefined;
    }
    cachedAppExecutable = {
        executable,
        foundAtMs: Number.POSITIVE_INFINITY
    };
    return executable;
}
export function readAtRestKey() {
    if (cachedKey !== undefined) return Promise.resolve(cachedKey);
    if (inflightKey !== undefined) return inflightKey;
    if (failedKeyAtMs !== 0 && Date.now() - failedKeyAtMs < AT_REST_KEY_FAILURE_TTL_MS) {
        return Promise.resolve(undefined);
    }
    const generation = cacheGeneration;
    inflightKey = (async ()=>{
        const executable = discoverAppExecutable();
        if (executable === undefined) return undefined;
        const payload = await fetchAtRestKeyPayload(executable);
        return deriveAtRestKey(payload);
    })().then((key)=>{
        if (generation === cacheGeneration) {
            cachedKey = key;
            failedKeyAtMs = key === undefined ? Date.now() : 0;
        }
        return key;
    }, (error)=>{
        if (generation === cacheGeneration) failedKeyAtMs = Date.now();
        throw error;
    }).finally(()=>{
        if (generation === cacheGeneration) inflightKey = undefined;
    });
    return inflightKey;
}
export function clearAtRestKeyCache() {
    cacheGeneration += 1;
    cachedKey = undefined;
    inflightKey = undefined;
    failedKeyAtMs = 0;
    cachedAppExecutable = undefined;
}


//# sourceURL=at-rest.ts