import { randomBytes } from 'node:crypto';
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
const ATOMIC_WRITE = '@deepseek-ai/dsh-atomic-write';
async function loadHostModule(specifier) {
    try {
        return await import(specifier);
    } catch  {
        return undefined;
    }
}
let atomicWrite;
function hostAtomicWrite() {
    atomicWrite ??= loadHostModule(ATOMIC_WRITE);
    return atomicWrite;
}
const WORKBUDDY_HOME_DIR_NAME = '.qoder-connect-workbuddy';
const WORKBUDDY_HOME_ENV = 'QODER_WORKBUDDY_HOME';
function expandHomePath(path) {
    if (path === '~') return homedir();
    if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
    return path;
}
function resolveHome(configured, env = process.env) {
    const fromEnv = env[WORKBUDDY_HOME_ENV];
    const chosen = configured ?? (fromEnv !== undefined && fromEnv.trim().length > 0 ? fromEnv : join(homedir(), WORKBUDDY_HOME_DIR_NAME));
    return resolve(expandHomePath(chosen));
}
export function resolveWorkBuddyHome(configured) {
    return resolveHome(configured);
}
const WINDOWS_TRANSIENT_RENAME_ERRORS = new Set([
    'EACCES',
    'EBUSY',
    'EPERM'
]);
const WINDOWS_RENAME_RETRY_INITIAL_MS = 20;
const WINDOWS_RENAME_RETRY_MAX_MS = 200;
const WINDOWS_RENAME_RETRY_LIMIT = 8;
function isTransientWindowsRenameError(error) {
    if (process.platform !== 'win32') return false;
    return WINDOWS_TRANSIENT_RENAME_ERRORS.has(error?.code ?? '');
}
async function renameAtomicTemp(temp, filename) {
    let delay = WINDOWS_RENAME_RETRY_INITIAL_MS;
    for(let retries = 0;; retries += 1){
        try {
            await rename(temp, filename);
            return;
        } catch (error) {
            if (!isTransientWindowsRenameError(error)) throw error;
            if (retries >= WINDOWS_RENAME_RETRY_LIMIT) throw error;
        }
        await new Promise((resolve)=>setTimeout(resolve, delay));
        delay = Math.min(delay * 2, WINDOWS_RENAME_RETRY_MAX_MS);
    }
}
async function fallbackWriteFileAtomic(filename, content, options) {
    await mkdir(dirname(filename), {
        recursive: true,
        ...options.dirMode === undefined ? {} : {
            mode: options.dirMode
        }
    });
    const temp = `${filename}.${randomBytes(6).toString('hex')}.tmp`;
    try {
        await writeFile(temp, content, {
            mode: options.mode,
            flag: 'wx'
        });
        await renameAtomicTemp(temp, filename);
    } catch (error) {
        await rm(temp, {
            force: true
        });
        throw error;
    }
}
async function isLockContention(error, lockPath) {
    const code = error?.code;
    if (code === 'EEXIST') return true;
    if (code !== 'EPERM') return false;
    try {
        await lstat(lockPath);
        return true;
    } catch  {
        return false;
    }
}
const LOCK_RETRY_INITIAL_MS = 20;
const LOCK_RETRY_MAX_MS = 200;
const DEFAULT_LOCK_WAIT_MS = 2000;
async function fallbackWithFileLock(filename, operation, options) {
    const lockPath = `${filename}.lock`;
    const deadline = Date.now() + (options?.waitMs ?? DEFAULT_LOCK_WAIT_MS);
    let delay = LOCK_RETRY_INITIAL_MS;
    let retriedUnconfirmedPermissionError = false;
    for(;;){
        try {
            await writeFile(lockPath, `${process.pid}\n`, {
                mode: 0o600,
                flag: 'wx'
            });
            break;
        } catch (error) {
            if (!await isLockContention(error, lockPath)) {
                const code = error?.code;
                if (process.platform !== 'win32' || code !== 'EPERM' || retriedUnconfirmedPermissionError) throw error;
                retriedUnconfirmedPermissionError = true;
            }
        }
        if (Date.now() >= deadline) throw new Error(`atomic-write: timed out waiting for the writer lock at ${lockPath}`);
        await new Promise((resolve)=>setTimeout(resolve, delay));
        delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS);
    }
    try {
        return await operation();
    } finally{
        await rm(lockPath, {
            force: true
        });
    }
}
export function resolveDshHome(configured) {
    return resolveHome(configured);
}
export async function writeFileAtomic(filename, content, options) {
    return fallbackWriteFileAtomic(filename, content, options);
}
export async function withFileLock(filename, operation, options) {
    return fallbackWithFileLock(filename, operation, options);
}
export async function hostPeersInfo() {
    return {
        atomicWrite: 'fallback'
    };
}


//# sourceURL=host-peers.ts