import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { resolveDshHome, withFileLock, writeFileAtomic } from './host-peers.js';
import { clearAtRestKeyCache, deriveAtRestKeyId, encryptedFieldKeyId, isEncryptedFieldWrapper, openEncryptedField, readAtRestKey, WORKBUDDY_APP_EXECUTABLE_ENV } from './at-rest.js';
import { protectCredentialDirectory } from './windows-acl.js';
import { resolveHostEnvironment } from './host-environment.js';
import { isCredentialRejectedError, regionOf } from './upstream.js';
import { isAuthoritativeVaultOwner, isReadOnlyCredentialOwner, isRenewableCredentialOwner, isWorkBuddyCredentialOwner } from './credential-owner.js';
import { CREDENTIAL } from './constants.js';
export const ENCRYPTED_CREDENTIAL_CODE = 'WORKBUDDY_ENCRYPTED_CREDENTIAL';
export class WorkBuddyEncryptedCredentialError extends Error {
    code = ENCRYPTED_CREDENTIAL_CODE;
    paths;
    constructor(paths){
        const where = paths.length > 0 ? paths.join(', ') : 'the credential file';
        super(`workbuddy: your WorkBuddy sign-in is present but encrypted, so it cannot be read` + ` (${where}). The WorkBuddy desktop app must be present to hand over its key;` + ` install it, or set ${WORKBUDDY_APP_EXECUTABLE_ENV} to its executable if it lives elsewhere.` + ` Signing in again will not change this.`);
        this.name = 'WorkBuddyEncryptedCredentialError';
        this.paths = paths;
    }
}
export function isEncryptedCredentialError(value) {
    return typeof value === 'object' && value !== null && value.code === ENCRYPTED_CREDENTIAL_CODE;
}
export const READ_ONLY_CREDENTIAL_CODE = 'WORKBUDDY_READ_ONLY_CREDENTIAL';
export class WorkBuddyReadOnlyCredentialError extends Error {
    code = READ_ONLY_CREDENTIAL_CODE;
    owner;
    constructor(owner){
        super(owner === 'desktop' ? 'workbuddy: this sign-in belongs to the WorkBuddy desktop app and is read-only here;' + ' sign in again in the desktop app, then retry' : 'workbuddy: this imported credential is read-only and cannot be refreshed;' + ' import a fresh credential, then retry');
        this.name = 'WorkBuddyReadOnlyCredentialError';
        this.owner = owner;
    }
}
export function isReadOnlyCredentialError(value) {
    return typeof value === 'object' && value !== null && value.code === READ_ONLY_CREDENTIAL_CODE;
}
export function preferredAccountName(fields) {
    for (const candidate of [
        fields.displayName,
        fields.enterpriseUserName,
        fields.nickname
    ]){
        if (candidate !== undefined && candidate.trim() !== '') return candidate;
    }
    return '';
}
export function mergeCredentialDisplayNames(previous, next) {
    if (previous === undefined) return next;
    return {
        ...next,
        ...next.displayName === undefined && previous.displayName !== undefined ? {
            displayName: previous.displayName
        } : {},
        ...next.enterpriseUserName === undefined && previous.enterpriseUserName !== undefined ? {
            enterpriseUserName: previous.enterpriseUserName
        } : {},
        ...next.nickname === undefined && previous.nickname !== undefined ? {
            nickname: previous.nickname
        } : {}
    };
}
export const WORKBUDDY_AUTH_FILENAME = '.workbuddy-auth.json';
export const WORKBUDDY_AUTH_FILE_ENV = 'WORKBUDDY_AUTH_FILE';
const WORKBUDDY_LIVE_FILENAMES = [
    'workbuddy-desktop.info',
    'workbuddy-desktop-ai.info'
];
const WORKBUDDY_LIVE_FILENAME = WORKBUDDY_LIVE_FILENAMES[0];
export function isLiveDesktopAuthFileName(name) {
    return WORKBUDDY_LIVE_FILENAMES.includes(name);
}
const WORKBUDDY_OWN_PREFIX = '.workbuddy-auth';
export const WORKBUDDY_VAULT_DIRNAME = 'workbuddy-vault';
const OWN_FORMAT_VERSION = 1;
export function workbuddyOwnAuthPath(region) {
    return join(resolveDshHome(), `${WORKBUDDY_OWN_PREFIX}.${region}.json`);
}
export function legacyWorkbuddyOwnAuthPath() {
    return join(resolveDshHome(), WORKBUDDY_AUTH_FILENAME);
}
export function workbuddyVaultDir(region) {
    return join(resolveDshHome(), WORKBUDDY_VAULT_DIRNAME, region);
}
function vaultDocument(credential, accountId, refreshedFrom) {
    return {
        version: VAULT_FORMAT_VERSION,
        accountId,
        refreshedAtMs: Date.now(),
        owner: credentialOwnerOf(credential),
        ...refreshedFrom === undefined ? {} : {
            refreshedFrom: authFileName(refreshedFrom)
        },
        auth: {
            accessToken: credential.accessToken,
            refreshToken: credential.refreshToken,
            expiresAt: credential.expiresAtMs > 0 ? Math.floor(credential.expiresAtMs / 1000) : 0,
            ...credential.refreshExpiresAtMs === undefined ? {} : {
                refreshExpiresAt: Math.floor(credential.refreshExpiresAtMs / 1000)
            },
            ...credential.lastRefreshAtMs === undefined ? {} : {
                lastRefreshTime: Math.floor(credential.lastRefreshAtMs / 1000)
            },
            domain: credential.domain
        },
        account: {
            uid: credential.uid,
            ...credential.enterpriseId === undefined ? {} : {
                enterpriseId: credential.enterpriseId
            },
            ...credential.nickname === undefined ? {} : {
                nickname: credential.nickname
            },
            ...credential.displayName === undefined ? {} : {
                displayName: credential.displayName
            },
            ...credential.enterpriseUserName === undefined ? {} : {
                enterpriseUserName: credential.enterpriseUserName
            },
            ...credential.uin === undefined ? {} : {
                uin: credential.uin
            }
        }
    };
}
function parseVaultDocument(text, filePath) {
    const parsed = parseVaultDocumentWithWriteTime(text, filePath);
    return parsed === undefined ? undefined : parsed.credential;
}
function parseVaultDocumentWithWriteTime(text, filePath) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch  {
        return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const document = parsed;
    if (document['version'] !== VAULT_FORMAT_VERSION) return undefined;
    if (typeof document['auth'] !== 'object' || document['auth'] === null) return undefined;
    const credential = parseWorkBuddyAuth(JSON.stringify({
        auth: document['auth'],
        account: document['account']
    }), filePath);
    if (credential === undefined) return undefined;
    const refreshedAtMs = typeof document['refreshedAtMs'] === 'number' && document['refreshedAtMs'] > 0 ? document['refreshedAtMs'] : undefined;
    const refreshedFrom = typeof document['refreshedFrom'] === 'string' && document['refreshedFrom'] !== '' ? document['refreshedFrom'] : undefined;
    const recordedOwner = document['owner'];
    const owner = recordedOwner === 'plugin' || recordedOwner === 'import' || recordedOwner === 'desktop' ? recordedOwner : refreshedFrom === undefined ? 'desktop' : 'plugin';
    return {
        credential: {
            ...credential,
            source: 'dsh',
            owner
        },
        ...refreshedAtMs === undefined ? {} : {
            refreshedAtMs
        },
        ...refreshedFrom === undefined ? {} : {
            refreshedFrom
        }
    };
}
const VAULT_DISMISSED_FILENAME = '.dismissed.json';
const DISMISSED_FORMAT_VERSION = 1;
const DISMISSED_LIMIT = 1000;
const SCAN_SHARE_WINDOW_MS = 1000;
async function readDismissed(dir) {
    const dismissed = new Set();
    try {
        const parsed = JSON.parse(await readFile(join(dir, VAULT_DISMISSED_FILENAME), 'utf8'));
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return dismissed;
        const document = parsed;
        if (document['version'] !== DISMISSED_FORMAT_VERSION) return dismissed;
        const ids = document['accountIds'];
        if (!Array.isArray(ids)) return dismissed;
        for (const id of ids){
            if (typeof id === 'string' && VAULT_ACCOUNT_ID_RE.test(id)) dismissed.add(id);
        }
    } catch  {}
    return dismissed;
}
async function writeDismissed(dir, dismissed) {
    const path = join(dir, VAULT_DISMISSED_FILENAME);
    const ids = [
        ...dismissed
    ].slice(-DISMISSED_LIMIT);
    const document = {
        version: DISMISSED_FORMAT_VERSION,
        accountIds: ids
    };
    await withFileLock(path, async ()=>{
        await writeFileAtomic(path, `${JSON.stringify(document, null, 2)}\n`, {
            mode: 0o600,
            dirMode: 0o700
        });
    });
}
function isVaultCredentialFileName(name) {
    if (!name.endsWith('.json')) return false;
    return VAULT_ACCOUNT_ID_RE.test(name.slice(0, -'.json'.length));
}
const VAULT_FORMAT_VERSION = 1;
const CREDENTIAL_REFRESH_MARGIN_MS = CREDENTIAL.REFRESH_MARGIN_MS;
const CREDENTIAL_REFRESH_MARGIN_RATIO = CREDENTIAL.REFRESH_MARGIN_RATIO;
export function credentialOwnerOf(credential) {
    return credential.owner === undefined || credential.owner === 'unknown' ? 'desktop' : credential.owner;
}
function readOnlyOwnerOf(credential) {
    const owner = credentialOwnerOf(credential);
    return isReadOnlyCredentialOwner(owner) ? owner : undefined;
}
function isCredentialExpired(credential, nowMs = Date.now()) {
    return credential.expiresAtMs <= 0 || nowMs >= credential.expiresAtMs;
}
const OPENHARMONY_USER_HOME = '/storage/Users/currentUser';
export function defaultDesktopAuthDirs(platform = process.platform, home = homedir(), env = process.env, host = resolveHostEnvironment({
    platform,
    env
})) {
    if (platform === 'darwin') {
        return [
            posix.join(home, '.workbuddy', 'auth'),
            posix.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
        ];
    }
    if (platform === 'win32') {
        const local = nonEmptyEnv(env['LOCALAPPDATA']) ?? join(home, 'AppData', 'Local');
        const roaming = nonEmptyEnv(env['APPDATA']) ?? join(home, 'AppData', 'Roaming');
        return [
            join(home, '.workbuddy', 'auth'),
            join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
            join(roaming, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
        ];
    }
    if (platform === 'openharmony') {
        const root = nonEmptyEnv(env['WORKBUDDY_USER_HOME']) ?? OPENHARMONY_USER_HOME;
        return [
            posix.join(root, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
        ];
    }
    if (platform === 'linux') {
        const config = nonEmptyEnv(env['XDG_CONFIG_HOME']) ?? posix.join(home, '.config');
        const data = nonEmptyEnv(env['XDG_DATA_HOME']) ?? posix.join(home, '.local', 'share');
        const dirs = [
            posix.join(config, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
            posix.join(data, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
        ];
        dirs.push(...host.desktopAuthDirs());
        return dirs;
    }
    return [];
}
function nonEmptyEnv(value) {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
export function defaultDesktopAuthCandidates() {
    const candidates = [];
    for (const dir of defaultDesktopAuthDirs()){
        for (const name of WORKBUDDY_LIVE_FILENAMES)candidates.push(join(dir, name));
    }
    return candidates;
}
export function defaultDesktopAuthPath() {
    return defaultDesktopAuthCandidates()[0];
}
export function expiryToMs(value) {
    if (value <= 0) return 0;
    return value > 1e12 ? value : value * 1000;
}
export function issuanceFromJwt(accessToken) {
    const dot = accessToken.indexOf('.');
    if (dot <= 0) return undefined;
    const second = accessToken.indexOf('.', dot + 1);
    if (second <= dot + 1) return undefined;
    let payload;
    try {
        payload = JSON.parse(Buffer.from(accessToken.slice(dot + 1, second), 'base64url').toString('utf8'));
    } catch  {
        return undefined;
    }
    const iat = typeof payload === 'object' && payload !== null ? payload['iat'] : undefined;
    if (typeof iat !== 'number' || !Number.isFinite(iat) || iat <= 0) return undefined;
    const issuedAtMs = iat * 1000;
    return issuedAtMs > 0 && issuedAtMs < 8.64e15 ? issuedAtMs : undefined;
}
function credentialField(value, key) {
    if (typeof value === 'string') return value;
    if (!isEncryptedFieldWrapper(value)) return undefined;
    if (key === undefined) return undefined;
    return openEncryptedField(value, key);
}
function optionalCredentialField(value, key) {
    if (typeof value === 'string') return value === '' ? undefined : value;
    if (!isEncryptedFieldWrapper(value)) return undefined;
    if (key === undefined) return undefined;
    try {
        return openEncryptedField(value, key);
    } catch  {
        return undefined;
    }
}
export function parseWorkBuddyAuth(text, filePath, atRestKey) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch  {
        return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const document = parsed;
    let auth;
    let identity;
    if (typeof document['auth'] === 'object' && document['auth'] !== null) {
        auth = document['auth'];
        identity = typeof document['account'] === 'object' && document['account'] !== null ? document['account'] : {};
    } else {
        auth = document;
        identity = document;
    }
    let accessToken;
    let refreshToken;
    try {
        accessToken = credentialField(auth['accessToken'], atRestKey);
        refreshToken = credentialField(auth['refreshToken'], atRestKey);
    } catch  {
        return undefined;
    }
    if (accessToken === undefined || accessToken === '') return undefined;
    const expiresAtMs = typeof auth['expiresAt'] === 'number' ? expiryToMs(auth['expiresAt']) : 0;
    const refreshExpiresAtMs = typeof auth['refreshExpiresAt'] === 'number' ? expiryToMs(auth['refreshExpiresAt']) : undefined;
    const lastRefreshAtMs = typeof auth['lastRefreshTime'] === 'number' ? expiryToMs(auth['lastRefreshTime']) : issuanceFromJwt(accessToken);
    const enterpriseId = optionalCredentialField(identity['enterpriseId'], atRestKey);
    const nickname = optionalCredentialField(identity['nickname'], atRestKey);
    const displayName = optionalCredentialField(identity['displayName'], atRestKey);
    const enterpriseUserName = optionalCredentialField(identity['enterpriseUserName'], atRestKey);
    const uin = optionalCredentialField(identity['uin'], atRestKey);
    const credential = {
        accessToken,
        refreshToken: refreshToken ?? '',
        expiresAtMs,
        ...refreshExpiresAtMs === undefined ? {} : {
            refreshExpiresAtMs
        },
        domain: optionalCredentialField(auth['domain'], atRestKey) ?? '',
        uid: optionalCredentialField(identity['uid'], atRestKey) ?? '',
        ...enterpriseId === undefined ? {} : {
            enterpriseId
        },
        ...nickname === undefined ? {} : {
            nickname
        },
        ...displayName === undefined ? {} : {
            displayName
        },
        ...enterpriseUserName === undefined ? {} : {
            enterpriseUserName
        },
        ...uin === undefined ? {} : {
            uin
        },
        ...lastRefreshAtMs === undefined ? {} : {
            lastRefreshAtMs
        },
        source: 'desktop',
        filePath
    };
    return credential;
}
export function hasEncryptedCredentialFields(text) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch  {
        return false;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    const document = parsed;
    const auth = typeof document['auth'] === 'object' && document['auth'] !== null ? document['auth'] : document;
    const identity = typeof document['account'] === 'object' && document['account'] !== null ? document['account'] : document;
    return isEncryptedFieldWrapper(auth['accessToken']) || isEncryptedFieldWrapper(auth['refreshToken']) || isEncryptedFieldWrapper(identity['nickname']) || isEncryptedFieldWrapper(identity['uin']) || isEncryptedFieldWrapper(identity['uid']) || isEncryptedFieldWrapper(identity['enterpriseId']) || isEncryptedFieldWrapper(auth['domain']);
}
function encryptedCredentialKeyId(text) {
    try {
        const parsed = JSON.parse(text);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
        const document = parsed;
        const auth = typeof document['auth'] === 'object' && document['auth'] !== null ? document['auth'] : document;
        for (const field of [
            auth['accessToken'],
            auth['refreshToken']
        ]){
            if (isEncryptedFieldWrapper(field)) return encryptedFieldKeyId(field);
        }
    } catch  {}
    return undefined;
}
function fileRank(path) {
    return isLiveDesktopAuthFileName(authFileName(path)) ? 0 : 1;
}
function isFresher(candidate, incumbent) {
    const rankDiff = fileRank(candidate.filePath) - fileRank(incumbent.filePath);
    if (rankDiff !== 0) return rankDiff < 0;
    const candidateRefresh = candidate.lastRefreshAtMs;
    const incumbentRefresh = incumbent.lastRefreshAtMs;
    if (candidateRefresh !== undefined && incumbentRefresh !== undefined) {
        if (candidateRefresh !== incumbentRefresh) return candidateRefresh > incumbentRefresh;
    } else if (candidateRefresh !== undefined) {
        return true;
    } else if (incumbentRefresh !== undefined) {
        return false;
    }
    return candidate.expiresAtMs > incumbent.expiresAtMs;
}
export function authFileName(path) {
    const separator = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    return separator === -1 ? path : path.slice(separator + 1);
}
export const VAULT_ACCOUNT_ID_RE = /^[0-9a-f]{24}$/;
export function isVaultAccountId(value) {
    return typeof value === 'string' && VAULT_ACCOUNT_ID_RE.test(value);
}
export function workbuddyAccountId(credential) {
    const stable = credential.uin ?? credential.uid ?? credential.nickname ?? 'unknown';
    return createHash('sha256').update(`workbuddy\0${stable}`).digest('hex').slice(0, 24);
}
function parseOwnDocument(text, filePath) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch  {
        return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const document = parsed;
    if (document['version'] !== OWN_FORMAT_VERSION) return undefined;
    if (typeof document['credential'] !== 'object' || document['credential'] === null) return undefined;
    const credential = parseWorkBuddyAuth(JSON.stringify({
        auth: document['credential']
    }), filePath);
    if (credential === undefined) return undefined;
    const runtime = document['credential'];
    const legacyExpiry = typeof runtime['expiresAtMs'] === 'number' ? expiryToMs(runtime['expiresAtMs']) : 0;
    return {
        ...credential,
        ...credential.expiresAtMs === 0 && legacyExpiry > 0 ? {
            expiresAtMs: legacyExpiry
        } : {},
        source: 'dsh',
        owner: 'plugin'
    };
}
function isENOENT(error) {
    return error?.code === 'ENOENT';
}
function shouldReplaceVaultEntry(candidate, incumbent) {
    const incumbentOwner = credentialOwnerOf(incumbent.credential);
    if (isAuthoritativeVaultOwner(incumbentOwner)) return false;
    if (fileRank(candidate.filePath) !== 0) return false;
    if (incumbentOwner === 'desktop') return true;
    const writeMs = incumbent.refreshedAtMs;
    if (writeMs === undefined) return true;
    const issuanceMs = candidate.lastRefreshAtMs;
    if (issuanceMs === undefined) return candidate.expiresAtMs > incumbent.credential.expiresAtMs;
    return issuanceMs > writeMs;
}
async function readVaultEntries(dir) {
    const entries = new Map();
    let names;
    try {
        names = await readdir(dir);
    } catch (error) {
        if (isENOENT(error)) return entries;
        throw error;
    }
    for (const name of names){
        if (!isVaultCredentialFileName(name)) continue;
        const path = join(dir, name);
        try {
            const parsed = parseVaultDocumentWithWriteTime(await readFile(path, 'utf8'), path);
            if (parsed === undefined) continue;
            const id = name.slice(0, -'.json'.length);
            if (workbuddyAccountId(parsed.credential) !== id) continue;
            entries.set(id, parsed);
        } catch  {}
    }
    return entries;
}
async function writeVaultEntry(dir, accountId, credential, refreshedFrom, guard) {
    const path = join(dir, `${accountId}.json`);
    await protectCredentialDirectory(vaultRootToHarden(dir));
    let wrote = false;
    await withFileLock(path, async ()=>{
        if (guard !== undefined) {
            let existing;
            try {
                existing = parseVaultDocumentWithWriteTime(await readFile(path, 'utf8'), path);
            } catch (error) {
                if (!isENOENT(error)) return;
            }
            if (!guard(existing)) return;
        }
        await writeFileAtomic(path, `${JSON.stringify(vaultDocument(credential, accountId, refreshedFrom), null, 2)}\n`, {
            mode: 0o600,
            dirMode: 0o700
        });
        wrote = true;
    });
    return wrote;
}
function vaultRootToHarden(dir) {
    const parent = dirname(dir);
    return resolve(parent) === resolve(resolveDshHome()) ? dir : parent;
}
async function probeAuthFile(path, resolveAtRestKey) {
    let text;
    try {
        text = await readFile(path, 'utf8');
    } catch (error) {
        const missing = isENOENT(error);
        return {
            failure: {
                reason: missing ? 'missing' : 'unreadable',
                ...missing ? {} : {
                    message: error instanceof Error ? error.message : String(error)
                }
            }
        };
    }
    const plain = parseWorkBuddyAuth(text, path);
    if (plain !== undefined) return {
        credential: plain
    };
    const encrypted = hasEncryptedCredentialFields(text);
    if (!encrypted) {
        return isParseableJson(text) ? {
            failure: {
                reason: 'invalid',
                message: 'no access token in the document'
            }
        } : {
            failure: {
                reason: 'invalid',
                message: 'the file is not valid JSON'
            }
        };
    }
    let key;
    try {
        key = await resolveAtRestKey();
    } catch (error) {
        return {
            failure: {
                reason: 'encrypted',
                message: error instanceof Error ? error.message : String(error)
            }
        };
    }
    if (key === undefined) {
        return {
            failure: {
                reason: 'encrypted',
                message: `the credential fields are encrypted and no key was available; the WorkBuddy desktop app must be present (or set ${WORKBUDDY_APP_EXECUTABLE_ENV})`
            }
        };
    }
    const decrypted = parseWorkBuddyAuth(text, path, key);
    const envelopeKeyId = encryptedCredentialKeyId(text);
    if (decrypted === undefined && envelopeKeyId !== undefined && envelopeKeyId !== deriveAtRestKeyId(key)) {
        clearAtRestKeyCache();
        let freshKey;
        try {
            freshKey = await resolveAtRestKey();
        } catch  {
            freshKey = undefined;
        }
        if (freshKey !== undefined && !freshKey.equals(key)) {
            const retried = parseWorkBuddyAuth(text, path, freshKey);
            if (retried !== undefined) return {
                credential: retried
            };
        }
    }
    return decrypted === undefined ? {
        failure: {
            reason: 'invalid',
            message: 'the encrypted credential fields could not be opened with the desktop app\'s key'
        }
    } : {
        credential: decrypted
    };
}
function isParseableJson(text) {
    try {
        JSON.parse(text);
        return true;
    } catch  {
        return false;
    }
}
async function readAuthFile(path, resolveAtRestKey) {
    const probe = await probeAuthFile(path, resolveAtRestKey);
    return 'credential' in probe ? probe.credential : undefined;
}
export class WorkBuddyCredentialStore {
    refresh;
    onRefreshAudit;
    refreshMarginMs;
    earlyRefreshEnabled;
    region;
    ownPathExplicit;
    legacyOwnPath;
    legacyOwnPathExplicit;
    vaultDirExplicit;
    vaultDirResolved;
    authDirs;
    resolveAtRestKey;
    desktopPathOverride;
    accountId;
    refreshByCredential = new Map();
    scanInflight;
    scanFinishedAtMs = 0;
    rotatedAccountId;
    constructor(options){
        this.refresh = options.refresh;
        this.onRefreshAudit = options.onRefreshAudit;
        this.refreshMarginMs = options.refreshMarginMs ?? CREDENTIAL_REFRESH_MARGIN_MS;
        this.earlyRefreshEnabled = options.earlyRefreshEnabled ?? (()=>true);
        this.region = options.region;
        this.ownPathExplicit = options.ownPath;
        this.legacyOwnPath = options.legacyOwnPath ?? legacyWorkbuddyOwnAuthPath();
        this.legacyOwnPathExplicit = options.legacyOwnPath;
        this.vaultDirExplicit = options.vaultDir;
        this.vaultDirResolved = options.vaultDir ?? (options.region !== undefined ? workbuddyVaultDir(options.region) : join(resolveDshHome(), WORKBUDDY_VAULT_DIRNAME));
        this.authDirs = options.authDirs;
        this.desktopPathOverride = options.desktopPath;
        this.resolveAtRestKey = options.resolveAtRestKey ?? readAtRestKey;
    }
    matchesRegion(domain) {
        return this.region === undefined || regionOf(domain) === this.region;
    }
    ownAuthPath() {
        if (this.ownPathExplicit !== undefined) return this.ownPathExplicit;
        return this.region !== undefined ? workbuddyOwnAuthPath(this.region) : this.legacyOwnPath;
    }
    ownCandidates() {
        if (this.ownPathExplicit !== undefined) {
            return this.legacyOwnPathExplicit !== undefined ? [
                this.ownPathExplicit,
                this.legacyOwnPathExplicit
            ] : [
                this.ownPathExplicit
            ];
        }
        if (this.region !== undefined) {
            return [
                workbuddyOwnAuthPath(this.region),
                this.legacyOwnPath
            ];
        }
        return [
            this.legacyOwnPath,
            workbuddyOwnAuthPath('cn'),
            workbuddyOwnAuthPath('global')
        ];
    }
    vaultDir() {
        return this.vaultDirResolved;
    }
    setDesktopPath(path) {
        this.desktopPathOverride = path;
        this.invalidateScan();
    }
    selectAccount(accountId) {
        this.accountId = accountId === '' ? undefined : accountId;
        this.invalidateScan();
    }
    selectedAccountId() {
        return this.accountId;
    }
    hasExplicitSelection() {
        return this.accountId !== undefined;
    }
    resolveDesktopCandidates() {
        return [];
    }
    desktopAuthPath() {
        return this.resolveDesktopCandidates()[0];
    }
    async candidateFiles() {
        return [];
    }
    async backupsBeside(path) {
        const dir = dirname(path);
        const base = path.slice(dir.length + 1);
        try {
            const entries = await readdir(dir);
            return entries.filter((name)=>name !== base && name.endsWith('.info')).sort().reverse().map((name)=>join(dir, name));
        } catch  {
            return [];
        }
    }
    async readAll() {
        if (this.scanInflight !== undefined) {
            if (this.scanFinishedAtMs === 0 || Date.now() - this.scanFinishedAtMs < SCAN_SHARE_WINDOW_MS) {
                return this.scanInflight;
            }
        }
        this.scanFinishedAtMs = 0;
        const scan = this.scanAll().then((credentials)=>{
            this.scanFinishedAtMs = Date.now();
            return credentials;
        }, (error)=>{
            if (this.scanInflight === scan) this.scanInflight = undefined;
            this.scanFinishedAtMs = 0;
            throw error;
        });
        this.scanInflight = scan;
        return scan;
    }
    invalidateScan() {
        this.scanInflight = undefined;
        this.scanFinishedAtMs = 0;
    }
    async scanAll() {
        const files = await this.candidateFiles();
        const dismissed = await readDismissed(this.vaultDir());
        const byId = new Map();
        const rejectedById = new Map();
        for (const file of files){
            const raw = await readAuthFile(file, this.resolveAtRestKey);
            if (raw === undefined || !this.matchesRegion(raw.domain)) continue;
            const credential = {
                ...raw,
                owner: 'desktop'
            };
            const id = workbuddyAccountId(credential);
            if (dismissed.has(id)) continue;
            if (this.isEdgeRejected(credential)) {
                rejectedById.set(id, credential);
                continue;
            }
            const existing = byId.get(id);
            if (existing === undefined) {
                byId.set(id, credential);
                continue;
            }
            if (isFresher(credential, existing)) byId.set(id, mergeCredentialDisplayNames(existing, credential));
            else byId.set(id, mergeCredentialDisplayNames(credential, existing));
        }
        for (const own of (await this.readOwns())){
            if (!this.matchesRegion(own.domain)) continue;
            const id = workbuddyAccountId(own);
            if (dismissed.has(id)) continue;
            const existing = byId.get(id);
            if (existing === undefined) {
                byId.set(id, own);
            } else if (fileRank(existing.filePath) !== 0 && own.expiresAtMs > existing.expiresAtMs) {
                byId.set(id, own);
            }
        }
        await this.syncVault(byId, dismissed);
        for (const [id, credential] of rejectedById){
            if (!byId.has(id)) byId.set(id, credential);
        }
        const owned = [
            ...byId.values()
        ].filter((credential)=>credentialOwnerOf(credential) === 'plugin');
        return Object.freeze(owned);
    }
    async syncVault(scan, dismissed) {
        const dir = this.vaultDir();
        let entries;
        try {
            entries = await readVaultEntries(dir);
        } catch  {
            return;
        }
        let dirReady = false;
        const rejectedVaultEntries = new Map();
        for (const [id, credential] of scan){
            if (dismissed.has(id)) continue;
            const incumbent = entries.get(id);
            if (incumbent !== undefined && !shouldReplaceVaultEntry(credential, incumbent)) continue;
            if (!dirReady) {
                try {
                    await mkdir(dir, {
                        recursive: true
                    });
                    dirReady = true;
                } catch  {
                    return;
                }
            }
            const wrote = await this.writeVaultCredential(dir, id, credential, undefined, incumbent === undefined || incumbent.credential.accessToken !== credential.accessToken, (existing)=>existing === undefined || shouldReplaceVaultEntry(credential, existing));
            if (!wrote) continue;
            entries.set(id, {
                credential: {
                    ...credential,
                    source: 'dsh'
                },
                refreshedAtMs: Date.now()
            });
        }
        for (const [id, entry] of entries){
            if (!this.matchesRegion(entry.credential.domain)) continue;
            const existing = scan.get(id);
            if (dismissed.has(id)) continue;
            if (this.isEdgeRejected(entry.credential)) {
                rejectedVaultEntries.set(id, entry.credential);
                continue;
            }
            if (existing === undefined) {
                scan.set(id, entry.credential);
            } else if (isAuthoritativeVaultOwner(credentialOwnerOf(entry.credential))) {
                scan.set(id, entry.credential);
            } else if (credentialOwnerOf(entry.credential) === 'desktop' && fileRank(existing.filePath) === 0) {
                scan.set(id, existing);
            } else if (entry.refreshedFrom !== undefined && entry.refreshedFrom === authFileName(existing.filePath)) {
                scan.set(id, entry.credential);
            } else if (entry.credential.lastRefreshAtMs !== undefined && existing.lastRefreshAtMs !== undefined && entry.credential.lastRefreshAtMs > existing.lastRefreshAtMs) {
                scan.set(id, entry.credential);
            } else if (fileRank(existing.filePath) !== 0) {
                scan.set(id, entry.credential);
            }
        }
        for (const [id, credential] of rejectedVaultEntries){
            if (!scan.has(id)) scan.set(id, credential);
        }
    }
    preferred(credentials) {
        if (credentials.length === 0) return undefined;
        const usable = credentials.filter((credential)=>readOnlyOwnerOf(credential) === undefined || !isCredentialExpired(credential));
        const candidates = usable.length > 0 ? usable : credentials;
        return candidates.reduce((best, credential)=>isFresher(credential, best) ? credential : best);
    }
    async accounts() {
        const credentials = await this.readAll();
        if (credentials.length === 0) return [];
        const hasExplicitSelection = this.accountId !== undefined;
        const selectedExists = hasExplicitSelection && credentials.some((credential)=>workbuddyAccountId(credential) === this.accountId);
        const defaultSelected = this.preferred(credentials);
        const rotatedId = this.rotatedAccountId !== undefined && credentials.some((credential)=>workbuddyAccountId(credential) === this.rotatedAccountId) ? this.rotatedAccountId : undefined;
        return credentials.map((credential)=>{
            const id = workbuddyAccountId(credential);
            return {
                id,
                accountName: preferredAccountName(credential),
                domain: credential.domain,
                ...credential.enterpriseId === undefined || credential.enterpriseId === '' ? {} : {
                    enterprise: true
                },
                source: credential.source,
                credentialOwner: credentialOwnerOf(credential),
                tokenExpiresAtMs: credential.expiresAtMs,
                ...credential.lastRefreshAtMs === undefined ? {} : {
                    credentialIssuedAtMs: credential.lastRefreshAtMs
                },
                filePath: credential.filePath,
                selected: rotatedId !== undefined ? id === rotatedId : selectedExists ? id === this.accountId : !hasExplicitSelection && credential === defaultSelected
            };
        });
    }
    async selectionLost() {
        if (this.accountId === undefined) return false;
        const credentials = await this.readAll();
        if (credentials.length === 0) return false;
        return !credentials.some((credential)=>workbuddyAccountId(credential) === this.accountId);
    }
    async vaultReadError() {
        try {
            await readdir(this.vaultDir());
            return undefined;
        } catch (error) {
            if (isENOENT(error)) return undefined;
            return error instanceof Error ? error.message : String(error);
        }
    }
    async current() {
        const credentials = await this.readAll();
        if (this.rotatedAccountId !== undefined) {
            const rotated = credentials.find((credential)=>workbuddyAccountId(credential) === this.rotatedAccountId);
            if (rotated !== undefined) return rotated;
        }
        if (this.accountId === undefined) return this.preferred(credentials);
        return credentials.find((credential)=>workbuddyAccountId(credential) === this.accountId);
    }
    setRotatedAccount(accountId) {
        this.rotatedAccountId = accountId;
    }
    rotatedAccount() {
        return this.rotatedAccountId;
    }
    async credentialFor(accountId) {
        const credentials = await this.readAll();
        return credentials.find((credential)=>workbuddyAccountId(credential) === accountId);
    }
    edgeRejectedFiles = new Map();
    isEdgeRejected(credential) {
        const rejected = this.edgeRejectedFiles.get(credential.filePath);
        return rejected !== undefined && (rejected === null || rejected === credential.accessToken);
    }
    demoteEdgeRejectedFile(filePath, rejectedAccessToken) {
        if (filePath === undefined || filePath === '') return;
        this.edgeRejectedFiles.set(filePath, rejectedAccessToken ?? null);
        this.invalidateScan();
    }
    async writeVaultCredential(dir, accountId, credential, refreshedFrom, clearRejection = true, guard) {
        const path = join(dir, `${accountId}.json`);
        const wrote = await writeVaultEntry(dir, accountId, credential, refreshedFrom, guard);
        if (wrote && clearRejection) this.edgeRejectedFiles.delete(path);
        return wrote;
    }
    async credentialForUse(accountId, reason = 'on-demand') {
        const credential = await this.credentialFor(accountId);
        if (credential === undefined || !this.needsRefresh(credential)) return credential;
        const readOnly = readOnlyOwnerOf(credential);
        if (readOnly !== undefined) {
            if (isCredentialExpired(credential)) {
                this.auditRefresh(credential, 'blocked', reason);
                throw new WorkBuddyReadOnlyCredentialError(readOnly);
            }
            return credential;
        }
        return await this.renewCredentialForUse(credential, reason);
    }
    async renewCredentialForUse(credential, reason = 'on-demand') {
        const readOnly = readOnlyOwnerOf(credential);
        if (readOnly !== undefined) {
            this.auditRefresh(credential, 'blocked', reason);
            throw new WorkBuddyReadOnlyCredentialError(readOnly);
        }
        const key = createHash('sha256').update(JSON.stringify([
            workbuddyAccountId(credential),
            credential.accessToken,
            credential.refreshToken
        ])).digest('hex');
        let task = this.refreshByCredential.get(key);
        if (task === undefined) {
            task = this.refreshNow(credential, reason).finally(()=>{
                this.refreshByCredential.delete(key);
            });
            this.refreshByCredential.set(key, task);
        }
        return await task;
    }
    async refreshAfterSessionDead(credential) {
        const owner = credentialOwnerOf(credential);
        if (isRenewableCredentialOwner(owner)) return await this.renewCredentialForUse(credential, 'session-dead');
        if (owner === 'desktop') {
            this.invalidateScan();
            const latest = await this.credentialFor(workbuddyAccountId(credential));
            if (latest !== undefined && credentialOwnerOf(latest) === 'desktop' && isLiveDesktopAuthFileName(authFileName(latest.filePath)) && latest.accessToken !== credential.accessToken && !isCredentialExpired(latest)) {
                return latest;
            }
            this.auditRefresh(credential, 'blocked', 'session-dead');
            throw new WorkBuddyReadOnlyCredentialError('desktop');
        }
        this.auditRefresh(credential, 'blocked', 'session-dead');
        throw new WorkBuddyReadOnlyCredentialError('import');
    }
    async resolve(reason = 'selected') {
        const credential = await this.current();
        if (credential === undefined) {
            throw await this.describeMissingCredential();
        }
        if (!this.needsRefresh(credential)) return credential;
        const readOnly = readOnlyOwnerOf(credential);
        if (readOnly !== undefined) {
            if (isCredentialExpired(credential)) {
                this.auditRefresh(credential, 'blocked', reason);
                throw new WorkBuddyReadOnlyCredentialError(readOnly);
            }
            return credential;
        }
        return await this.renewCredentialForUse(credential, reason);
    }
    async describeMissingCredential() {
        const regionLabel = this.region === 'cn' ? '国内版' : this.region === 'global' ? '国际版' : '';
        const regionFlag = this.region === undefined ? '' : ` --region ${this.region}`;
        return new Error(`workbuddy: 未找到已登录的 WorkBuddy 账号${regionLabel === '' ? '' : `（${regionLabel}）`}。` + `请在 Qoder 的 WorkBuddy 设置面板「账号」中点击「+ 登录多账号（浏览器 OAuth）」，` + `或运行：qoder-connect-workbuddy login${regionFlag} 完成登录后再试。`);
    }
    async status() {
        try {
            const credential = await this.current();
            if (credential === undefined) return {
                state: 'signed-out'
            };
            return {
                state: 'signed-in',
                expiresAtMs: credential.expiresAtMs,
                ...credential.refreshExpiresAtMs === undefined ? {} : {
                    refreshExpiresAtMs: credential.refreshExpiresAtMs
                },
                ...credential.nickname === undefined ? {} : {
                    nickname: credential.nickname
                },
                ...credential.domain === '' ? {} : {
                    domain: credential.domain
                },
                source: credential.source
            };
        } catch  {
            return {
                state: 'signed-out'
            };
        }
    }
    async addOAuthAccount(credential, owner = 'plugin') {
        const id = workbuddyAccountId(credential);
        const dir = this.vaultDir();
        await mkdir(dir, {
            recursive: true
        });
        await this.writeVaultCredential(dir, id, {
            ...credential,
            lastRefreshAtMs: credential.lastRefreshAtMs ?? Date.now(),
            source: 'dsh',
            owner,
            filePath: join(dir, `${id}.json`)
        });
        await this.forgetDismissal(dir, id);
        this.invalidateScan();
        return id;
    }
    async forgetDismissal(dir, accountId) {
        try {
            const dismissed = await readDismissed(dir);
            if (!dismissed.has(accountId)) return;
            dismissed.delete(accountId);
            await writeDismissed(dir, dismissed);
        } catch  {}
    }
    async clearDismissals() {
        this.invalidateScan();
        const dir = this.vaultDir();
        const path = join(dir, VAULT_DISMISSED_FILENAME);
        try {
            await rm(path, {
                force: true
            });
        } catch  {
            try {
                await writeDismissed(dir, new Set());
            } catch  {
                return (await readDismissed(dir)).size === 0;
            }
        }
        return (await readDismissed(dir)).size === 0;
    }
    async removeAccount(accountId) {
        if (!VAULT_ACCOUNT_ID_RE.test(accountId)) {
            throw new Error(`workbuddy: refusing to remove '${accountId}': not a vault account id`);
        }
        const path = join(this.vaultDir(), `${accountId}.json`);
        const removed = await withFileLock(path, async ()=>{
            let existed = true;
            try {
                await rm(path, {
                    force: false
                });
            } catch (error) {
                if (!isENOENT(error)) throw error;
                existed = false;
            }
            await rm(`${path}.lock`, {
                force: false
            }).catch(()=>{});
            return existed;
        });
        if (this.rotatedAccountId === accountId) this.rotatedAccountId = undefined;
        if (this.accountId === accountId) {
            this.accountId = undefined;
        }
        const dir = this.vaultDir();
        try {
            await mkdir(dir, {
                recursive: true
            });
            const dismissed = await readDismissed(dir);
            if (!dismissed.has(accountId)) {
                dismissed.add(accountId);
                await writeDismissed(dir, dismissed);
            }
        } catch  {}
        this.invalidateScan();
        return removed;
    }
    async logout() {
        for (const path of this.ownCandidates()){
            await rm(path, {
                force: true
            });
            await rm(`${path}.lock`, {
                force: true
            });
        }
        await rm(this.vaultDir(), {
            recursive: true,
            force: true
        });
        this.invalidateScan();
    }
    refreshMarginMsFor(credential) {
        const issuedAt = credential.lastRefreshAtMs ?? 0;
        const lifetime = issuedAt > 0 && credential.expiresAtMs > issuedAt ? credential.expiresAtMs - issuedAt : 0;
        if (lifetime <= 0) return this.refreshMarginMs;
        return Math.min(this.refreshMarginMs, lifetime * CREDENTIAL_REFRESH_MARGIN_RATIO);
    }
    needsRefresh(credential) {
        const nowMs = Date.now();
        if (credential.expiresAtMs <= 0 || nowMs >= credential.expiresAtMs) return true;
        if (!this.earlyRefreshEnabled()) return false;
        return nowMs + this.refreshMarginMsFor(credential) >= credential.expiresAtMs;
    }
    auditRefresh(credential, outcome, reason, early = credential.expiresAtMs > Date.now() && this.needsRefresh(credential)) {
        try {
            this.onRefreshAudit?.({
                outcome,
                reason,
                owner: credentialOwnerOf(credential),
                source: credential.source,
                accountId: workbuddyAccountId(credential),
                file: this.refreshAuditFile(credential),
                expiresAtMs: credential.expiresAtMs,
                ...credential.lastRefreshAtMs === undefined ? {} : {
                    lastRefreshAtMs: credential.lastRefreshAtMs
                },
                early
            });
        } catch  {}
    }
    refreshAuditFile(credential) {
        const name = authFileName(credential.filePath);
        if (isLiveDesktopAuthFileName(name)) return 'desktop-live';
        if (name.endsWith('.info')) return 'desktop-backup';
        if (credential.filePath === join(this.vaultDirResolved, `${workbuddyAccountId(credential)}.json`)) return 'vault';
        if (credential.filePath === this.legacyOwnPath || this.ownCandidates().includes(credential.filePath)) return 'legacy-own';
        return 'custom';
    }
    async refreshNow(credential, reason) {
        const early = credential.expiresAtMs > Date.now() && this.needsRefresh(credential);
        const readOnly = readOnlyOwnerOf(credential);
        if (readOnly !== undefined) {
            this.auditRefresh(credential, 'blocked', reason, early);
            throw new WorkBuddyReadOnlyCredentialError(readOnly);
        }
        if (credential.refreshToken === '') {
            if (credential.expiresAtMs > Date.now() + 30_000) {
                this.auditRefresh(credential, 'skipped', reason, early);
                return credential;
            }
            this.auditRefresh(credential, 'failed', reason, early);
            throw new Error('workbuddy: access token expired and no refresh token is stored; sign in again in the WorkBuddy desktop app');
        }
        this.auditRefresh(credential, 'started', reason, early);
        try {
            const outcome = await this.refresh(credential);
            const now = Date.now();
            const refreshed = {
                ...credential,
                accessToken: outcome.accessToken,
                ...outcome.refreshToken === undefined ? {} : {
                    refreshToken: outcome.refreshToken
                },
                expiresAtMs: outcome.expiresInSec !== undefined ? now + outcome.expiresInSec * 1000 : credential.expiresAtMs,
                ...outcome.refreshExpiresInSec === undefined ? {} : {
                    refreshExpiresAtMs: now + outcome.refreshExpiresInSec * 1000
                },
                ...outcome.domain === undefined || outcome.domain === '' ? {} : {
                    domain: outcome.domain
                },
                lastRefreshAtMs: now,
                source: 'dsh',
                owner: credentialOwnerOf(credential)
            };
            this.invalidateScan();
            await this.writeVaultCredential(this.vaultDir(), workbuddyAccountId(credential), refreshed, credential.filePath, true, (existing)=>existing === undefined || existing.credential.accessToken === credential.accessToken && existing.credential.refreshToken === credential.refreshToken && credentialOwnerOf(existing.credential) === credentialOwnerOf(credential)).then(()=>{
                this.invalidateScan();
            }).catch(()=>{});
            this.auditRefresh(credential, 'succeeded', reason, early);
            return refreshed;
        } catch (error) {
            this.auditRefresh(credential, 'failed', reason, early);
            if (credential.expiresAtMs > Date.now() + 30_000) return credential;
            if (isCredentialRejectedError(error)) throw error;
            throw new Error(`workbuddy: token refresh failed and the access token is expired (${String(error)});` + ' open the WorkBuddy desktop app once to sign in again');
        }
    }
    async readOwns() {
        const copies = [];
        for (const path of this.ownCandidates()){
            try {
                const parsed = parseOwnDocument(await readFile(path, 'utf8'), path);
                if (parsed !== undefined) copies.push(parsed);
            } catch  {}
        }
        return copies;
    }
    async desktopFilePresent() {
        for (const path of this.resolveDesktopCandidates()){
            try {
                if ((await stat(path)).isFile()) return true;
            } catch  {}
        }
        return false;
    }
    async diagnose() {
        const candidates = [];
        const desktopTried = this.resolveDesktopCandidates();
        const probed = [];
        for (const path of (await this.candidateFiles())){
            probed.push({
                path,
                probe: await probeAuthFile(path, this.resolveAtRestKey)
            });
        }
        const accountedDirs = new Set();
        for (const entry of probed){
            if ('credential' in entry.probe) {
                accountedDirs.add(dirname(entry.path));
                continue;
            }
            if (entry.probe.failure.reason !== 'missing') accountedDirs.add(dirname(entry.path));
        }
        const missingReported = new Set();
        for (const { path, probe } of probed){
            if ('credential' in probe) {
                if (!this.matchesRegion(probe.credential.domain)) {
                    candidates.push({
                        path,
                        source: 'desktop',
                        reason: 'wrong-region',
                        message: `holds a ${regionOf(probe.credential.domain)} sign-in, but this tab reads the ${this.region} region`
                    });
                }
                continue;
            }
            if (probe.failure.reason === 'missing') {
                const dir = dirname(path);
                if (accountedDirs.has(dir) || missingReported.has(dir)) continue;
                missingReported.add(dir);
            }
            candidates.push({
                path,
                source: 'desktop',
                ...probe.failure
            });
        }
        for (const path of this.ownCandidates()){
            let text;
            try {
                text = await readFile(path, 'utf8');
            } catch (error) {
                if (isENOENT(error)) continue;
                candidates.push({
                    path,
                    source: 'dsh',
                    reason: 'unreadable',
                    message: error instanceof Error ? error.message : String(error)
                });
                continue;
            }
            const parsed = parseOwnDocument(text, path);
            if (parsed === undefined || !this.matchesRegion(parsed.domain)) {
                candidates.push({
                    path,
                    source: 'dsh',
                    reason: 'invalid',
                    message: 'not a readable plugin-owned credential'
                });
                continue;
            }
            continue;
        }
        const tried = [
            ...await this.candidateFiles(),
            ...this.ownCandidates()
        ];
        try {
            const names = await readdir(this.vaultDir());
            for (const name of names.filter(isVaultCredentialFileName)){
                const path = join(this.vaultDir(), name);
                tried.push(path);
                let text;
                try {
                    text = await readFile(path, 'utf8');
                } catch (error) {
                    if (!isENOENT(error)) {
                        candidates.push({
                            path,
                            source: 'dsh',
                            reason: 'unreadable',
                            message: error instanceof Error ? error.message : String(error)
                        });
                    }
                    continue;
                }
                const parsed = parseVaultDocument(text, path);
                if (parsed === undefined) {
                    candidates.push({
                        path,
                        source: 'dsh',
                        reason: 'invalid',
                        message: 'not a readable vault credential'
                    });
                }
            }
        } catch  {}
        return {
            tried: [
                ...desktopTried,
                ...this.ownCandidates()
            ],
            failures: candidates
        };
    }
}


//# sourceURL=auth.ts