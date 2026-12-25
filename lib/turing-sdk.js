import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { correctVersionedExecutable, windowsRegistryAppExecutable, workbuddyAppExecutableCandidates } from './at-rest.js';
import { resolveHostEnvironment } from './host-environment.js';
const WORKER_CROSS_BOUNDARY_ENV_NAMES = [
    'ELECTRON_RUN_AS_NODE',
    'TURING_SDK_DIR',
    'TURING_CHANNEL_ID',
    'TURING_PRODUCT_NAME',
    'TURING_PRODUCT_VERSION',
    'TURING_TIMEOUT_MS',
    'TURING_KEYCHAIN_STORAGE'
];
export const TURING_SDK_DIR_ENV = 'WORKBUDDY_TURING_SDK_DIR';
export const TURING_CHANNEL_ID_ENV = 'WORKBUDDY_TURING_CHANNEL_ID';
export const TURING_PRODUCT_NAME_ENV = 'WORKBUDDY_TURING_PRODUCT_NAME';
export const TURING_PRODUCT_VERSION_ENV = 'WORKBUDDY_TURING_PRODUCT_VERSION';
export const TURING_KEYCHAIN_STORAGE_ENV = 'WORKBUDDY_TURING_KEYCHAIN_STORAGE';
export const TURING_SDK_ENABLED_ENV = 'WORKBUDDY_DEVICE_SDK_ENABLED';
export const TURING_TOKEN_TTL_MS = 10 * 60 * 1000;
const TURING_TOKEN_STALE_MS = 24 * 60 * 60 * 1000;
const RUN_TIMEOUT_MS = 20_000;
const PROBE_CACHE_MS = 60_000;
const RETRY_BACKOFF_MS = 30_000;
const KEEP_ALIVE_LEAD_MS = 15_000;
const KEEP_ALIVE_RETRY_MS = 60_000;
const KEEP_ALIVE_UNAVAILABLE_MS = 5 * 60_000;
const KEEP_ALIVE_MIN_DELAY_MS = 5_000;
export const TURING_KEEP_ALIVE_TIMING = {
    leadMs: KEEP_ALIVE_LEAD_MS,
    retryMs: KEEP_ALIVE_RETRY_MS,
    unavailableMs: KEEP_ALIVE_UNAVAILABLE_MS,
    minDelayMs: KEEP_ALIVE_MIN_DELAY_MS
};
export function nextAutoRefreshDelayMs(input, timing = TURING_KEEP_ALIVE_TIMING) {
    const { nowMs, ttlMs, fetchedAtMs, lastFailureAtMs, sdkState } = input;
    if (fetchedAtMs !== undefined) {
        if (lastFailureAtMs !== undefined && lastFailureAtMs >= fetchedAtMs) return timing.retryMs;
        const remainMs = ttlMs - timing.leadMs - (nowMs - fetchedAtMs);
        return Math.max(remainMs, timing.minDelayMs);
    }
    return sdkState !== undefined && sdkState !== 'ready' ? timing.unavailableMs : timing.retryMs;
}
export function bundledSdkBundleId(platform = process.platform, arch = process.arch) {
    return `${platform}-${arch}`;
}
export function bundledSdkRoot() {
    return fileURLToPath(new URL('../native/turing-sdk', import.meta.url));
}
function workerPath() {
    return join(bundledSdkRoot(), 'worker.cjs');
}
function installedSdkDirFromExecutable(platform, executable, host = resolveHostEnvironment({
    platform
})) {
    if (platform === 'win32') {
        const install = win32.dirname(executable);
        return win32.join(install, 'resources', 'app.asar.unpacked', 'native', 'turing-sdk');
    }
    if (platform === 'darwin') {
        const contents = posix.dirname(posix.dirname(executable));
        const bundle = posix.dirname(contents);
        return posix.join(bundle, 'Contents', 'Resources', 'app.asar.unpacked', 'native', 'turing-sdk');
    }
    if (platform === 'linux' && host.windowsPathOf(executable) !== undefined) {
        return host.sdkDirFromExecutable(executable);
    }
    return undefined;
}
export function hasTuringSdkBinding(dir, exists = existsSync, platform = process.platform) {
    const parts = [
        'build',
        'Release',
        'turing_sdk.node'
    ];
    const dataJoin = platform === 'win32' ? win32.join : posix.join;
    const alternateJoin = platform === 'win32' ? posix.join : win32.join;
    const dataPath = dataJoin(dir, ...parts);
    if (exists(dataPath)) return true;
    const alternatePath = alternateJoin(dir, ...parts);
    return alternatePath !== dataPath && exists(alternatePath);
}
export function discoverInstalledSdkDir(options = {}) {
    const platform = options.platform ?? process.platform;
    const home = options.home ?? homedir();
    const env = options.env ?? process.env;
    const exists = options.exists ?? existsSync;
    const versionedProbe = options.versionedProbe ?? (options.exists === undefined ? undefined : {
        exists: options.exists
    });
    const host = options.host ?? resolveHostEnvironment({
        platform,
        env
    });
    const executables = workbuddyAppExecutableCandidates(platform, home, env, undefined, host);
    if (platform === 'win32') {
        const fromRegistry = (options.readRegistryAppPath ?? windowsRegistryAppExecutable)();
        if (fromRegistry !== undefined) executables.push(fromRegistry);
    }
    const seen = new Set();
    for (const executable of executables){
        const corrected = platform === 'win32' ? correctVersionedExecutable(platform, executable, versionedProbe) : executable;
        const dir = installedSdkDirFromExecutable(platform, corrected, host);
        if (dir === undefined || seen.has(dir)) continue;
        seen.add(dir);
        if (!exists(corrected)) continue;
        if (hasTuringSdkBinding(dir, exists, platform)) return dir;
    }
    return undefined;
}
export function maskToken(token) {
    if (token === '') return '';
    const colon = token.indexOf(':');
    const prefix = colon > 0 && colon <= 8 ? token.slice(0, colon + 1) : '';
    return `${prefix}${'*'.repeat(16)}`;
}
export function workerSpawnPlan(options) {
    const native = {
        runtime: options.execPath ?? process.execPath,
        script: options.worker,
        sdkDir: options.dir,
        crossBoundaryEnv: undefined
    };
    const windowsSdkDir = options.host.windowsPathOf(options.dir);
    if (windowsSdkDir === undefined) return native;
    const platform = options.platform ?? (options.host.kind === 'wsl' ? 'linux' : process.platform);
    const candidates = options.executableCandidates ?? workbuddyAppExecutableCandidates(platform, homedir(), process.env, undefined, options.host);
    const runtime = candidates.find((candidate)=>{
        const dir = installedSdkDirFromExecutable(platform, candidate, options.host);
        return dir !== undefined && posix.resolve(dir) === posix.resolve(options.dir);
    });
    if (runtime === undefined) return native;
    const script = options.host.uncPathOf(options.worker);
    if (script === undefined) return native;
    return {
        runtime,
        script,
        sdkDir: windowsSdkDir,
        crossBoundaryEnv: options.host.crossBoundaryEnv(WORKER_CROSS_BOUNDARY_ENV_NAMES)
    };
}
function runWorker(mode, options) {
    return new Promise((resolve)=>{
        const plan = workerSpawnPlan({
            dir: options.dir,
            worker: options.worker,
            host: options.host ?? resolveHostEnvironment()
        });
        const runtime = plan.runtime;
        const env = {
            TURING_SDK_DIR: plan.sdkDir,
            TURING_CHANNEL_ID: options.channelId,
            TURING_PRODUCT_NAME: options.productName,
            TURING_PRODUCT_VERSION: options.productVersion,
            TURING_TIMEOUT_MS: String(options.timeoutMs ?? RUN_TIMEOUT_MS - 2000),
            TURING_KEYCHAIN_STORAGE: options.keychainStorage === true ? '1' : '0'
        };
        for (const name of [
            'PATH',
            'SystemRoot',
            'windir',
            'TEMP',
            'TMP',
            'USERPROFILE',
            'HOME',
            'LOCALAPPDATA',
            'APPDATA',
            'PROCESSOR_ARCHITECTURE',
            'NUMBER_OF_PROCESSORS',
            'LANG',
            'LC_ALL'
        ]){
            const value = process.env[name];
            if (value !== undefined) env[name] = value;
        }
        if (process.versions.electron !== undefined) env['ELECTRON_RUN_AS_NODE'] = '1';
        if (plan.crossBoundaryEnv !== undefined) {
            Object.assign(env, plan.crossBoundaryEnv);
            env['ELECTRON_RUN_AS_NODE'] = '1';
        }
        let stdout = '';
        let stderr = '';
        let settled = false;
        const settle = (answer)=>{
            if (settled) return;
            settled = true;
            clearTimeout(killer);
            resolve(answer);
        };
        const child = spawn(runtime, [
            plan.script,
            mode
        ], {
            env,
            windowsHide: true,
            stdio: [
                'ignore',
                'pipe',
                'pipe'
            ]
        });
        const killer = setTimeout(()=>{
            child.kill('SIGKILL');
            settle({
                ok: false,
                reason: 'timeout',
                message: `worker did not answer within ${options.timeoutMs ?? RUN_TIMEOUT_MS}ms`
            });
        }, options.timeoutMs ?? RUN_TIMEOUT_MS);
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk)=>{
            stdout += chunk;
        });
        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk)=>{
            stderr = `${stderr}${chunk}`.split('\n').slice(-4).join('\n');
        });
        child.on('error', (error)=>{
            settle({
                ok: false,
                reason: 'spawn-failed',
                message: error.message
            });
        });
        child.on('close', (code)=>{
            const line = stdout.trim().split('\n').filter(Boolean).at(-1);
            if (line === undefined) {
                settle({
                    ok: false,
                    reason: 'no-output',
                    message: stderr.trim() || `worker exited with code ${String(code)}`
                });
                return;
            }
            try {
                settle(JSON.parse(line));
            } catch  {
                settle({
                    ok: false,
                    reason: 'bad-output',
                    message: stderr.trim() || 'worker printed no JSON'
                });
            }
        });
    });
}
export function createDeviceSdkPort(options) {
    const snap = async ()=>({
            tier: await options.mode(),
            sdk: await options.sdk.info(),
            token: options.sdk.tokens.readout()
        });
    return {
        read: snap,
        async refresh () {
            await options.sdk.tokens.refresh();
            return snap();
        },
        reveal: ()=>options.sdk.tokens.reveal(),
        readEnabled: async ()=>options.enabled === undefined ? undefined : options.enabled.read(),
        writeEnabled: async (enabled)=>options.enabled === undefined ? false : options.enabled.write(enabled)
    };
}
export function createTuringSdk(options = {}) {
    const now = options.now ?? (()=>Date.now());
    const worker = options.worker ?? workerPath();
    const ttlMs = options.ttlMs ?? TURING_TOKEN_TTL_MS;
    const keepAliveTiming = {
        ...TURING_KEEP_ALIVE_TIMING,
        ...options.keepAliveTiming
    };
    const isEnabled = ()=>options.enabled !== undefined ? options.enabled !== false : /^(?:1|true)$/u.test(String((options.env ?? process.env)[TURING_SDK_ENABLED_ENV] ?? '').trim());
    const platform = options.platform ?? process.platform;
    const arch = options.arch ?? process.arch;
    const env = options.env ?? process.env;
    const exists = options.exists ?? existsSync;
    const host = options.host ?? resolveHostEnvironment({
        platform,
        env
    });
    const bundle = bundledSdkBundleId(platform, arch);
    const resolveDir = async ()=>{
        const configured = options.dir ?? env[TURING_SDK_DIR_ENV];
        if (configured !== undefined && configured.trim() !== '') return configured.trim();
        const fromCard = options.dirSource === undefined ? '' : (await options.dirSource()).trim();
        if (fromCard !== '') return fromCard;
        return discoverInstalledSdkDir({
            platform,
            home: options.home,
            env,
            exists,
            readRegistryAppPath: options.readRegistryAppPath,
            host
        }) ?? '';
    };
    const channelId = options.channelId ?? env[TURING_CHANNEL_ID_ENV] ?? '109144';
    const productName = options.productName ?? env[TURING_PRODUCT_NAME_ENV] ?? 'WorkBuddy';
    const productVersion = options.productVersion ?? env[TURING_PRODUCT_VERSION_ENV] ?? '5.8.3';
    const keychainStorage = options.keychainStorage ?? /^(?:1|true)$/u.test(String(env[TURING_KEYCHAIN_STORAGE_ENV] ?? '').trim());
    let probeCache;
    let cached;
    let lastAttemptMs;
    let lastFailure;
    let lastFailureAtMs;
    let inFlight;
    let keepAliveTimer;
    let keepAliveActive = false;
    let lastSdkState;
    const runtimeLabel = process.versions.electron === undefined ? process.version.replace(/^v/u, '') : `electron ${process.versions.electron}`;
    const missingInfo = (path)=>{
        const present = path !== '' && exists(path);
        return {
            state: present ? 'error' : 'missing',
            bundle,
            path,
            platform,
            arch,
            runtime: runtimeLabel,
            reason: present ? 'SDK directory exists but the native binding was not found' : `no installed WorkBuddy desktop SDK detected on ${bundle}; install the desktop app or set ${TURING_SDK_DIR_ENV}`
        };
    };
    async function probe() {
        const at = now();
        if (!isEnabled()) {
            return {
                state: 'disabled',
                bundle,
                path: '',
                platform,
                arch,
                runtime: runtimeLabel,
                reason: 'the real-device SDK is turned off in this plugin\'s settings'
            };
        }
        const dir = await resolveDir();
        if (probeCache !== undefined && probeCache.path === dir && at - probeCache.at < PROBE_CACHE_MS) {
            return probeCache.info;
        }
        let info;
        if (dir === '' || !hasTuringSdkBinding(dir, exists, platform)) {
            info = missingInfo(dir);
        } else {
            const answer = await runWorker('probe', {
                dir,
                worker,
                channelId,
                productName,
                productVersion,
                timeoutMs: 15_000,
                keychainStorage,
                host
            });
            const supported = answer.ok === true && answer.supported === true;
            info = {
                state: supported ? 'ready' : answer.ok === true ? 'unsupported' : 'error',
                bundle,
                path: dir,
                platform,
                arch,
                runtime: answer.node ?? runtimeLabel,
                ...supported ? {} : {
                    reason: answer.loadError ?? answer.message ?? answer.reason ?? 'sdk reported unsupported'
                }
            };
        }
        probeCache = {
            at,
            path: dir,
            info
        };
        return info;
    }
    function readout() {
        const at = now();
        if (cached === undefined) {
            return {
                state: 'idle',
                masked: '',
                length: 0,
                ...lastAttemptMs === undefined ? {} : {
                    lastAttemptMs
                },
                ...lastFailure === undefined ? {} : {
                    reason: lastFailure
                }
            };
        }
        const ageMs = at - cached.fetchedAtMs;
        const expired = ageMs > ttlMs;
        const tooOld = ageMs > TURING_TOKEN_STALE_MS;
        const failedSinceFetch = lastFailure !== undefined && lastAttemptMs !== undefined && lastAttemptMs >= cached.fetchedAtMs;
        return {
            state: tooOld ? 'unavailable' : expired || failedSinceFetch ? 'stale' : 'ok',
            masked: maskToken(cached.token),
            length: cached.token.length,
            fetchedAtMs: cached.fetchedAtMs,
            ...lastAttemptMs === undefined ? {} : {
                lastAttemptMs
            },
            ...expired || failedSinceFetch ? {
                reason: lastFailure ?? `older than ${Math.round(ttlMs / 60_000)}m`
            } : {}
        };
    }
    async function fetchOnce() {
        lastAttemptMs = now();
        const info = await probe();
        lastSdkState = info.state;
        if (info.state !== 'ready') {
            lastFailure = info.reason ?? `sdk is ${info.state}`;
            lastFailureAtMs = lastAttemptMs;
            return undefined;
        }
        const answer = await runWorker('token', {
            dir: info.path,
            worker,
            channelId,
            productName,
            productVersion,
            keychainStorage,
            host
        });
        const token = typeof answer.token === 'string' ? answer.token.trim() : '';
        if (answer.ok !== true || token === '') {
            lastFailure = answer.message ?? answer.reason ?? 'sdk returned no token';
            lastFailureAtMs = lastAttemptMs;
            return undefined;
        }
        cached = {
            token,
            fetchedAtMs: now()
        };
        lastFailure = undefined;
        lastFailureAtMs = undefined;
        return token;
    }
    async function current() {
        const at = now();
        if (!isEnabled()) return undefined;
        if (cached !== undefined && at - cached.fetchedAtMs <= ttlMs) return cached.token;
        if (lastFailureAtMs !== undefined && at - lastFailureAtMs < RETRY_BACKOFF_MS) {
            return cached !== undefined && at - cached.fetchedAtMs <= TURING_TOKEN_STALE_MS ? cached.token : undefined;
        }
        if (inFlight !== undefined) return inFlight;
        inFlight = fetchOnce().finally(()=>{
            inFlight = undefined;
        });
        const token = await inFlight;
        if (token !== undefined) return token;
        if (cached !== undefined && now() - cached.fetchedAtMs <= TURING_TOKEN_STALE_MS) return cached.token;
        return undefined;
    }
    async function warm() {
        const at = now();
        if (!isEnabled()) return;
        const failedSinceFetch = cached !== undefined && lastFailureAtMs !== undefined && lastFailureAtMs >= cached.fetchedAtMs;
        const fresh = cached !== undefined && at - cached.fetchedAtMs < ttlMs - keepAliveTiming.leadMs;
        if (fresh && !failedSinceFetch) return;
        if (lastFailureAtMs !== undefined && at - lastFailureAtMs < RETRY_BACKOFF_MS) return;
        if (inFlight !== undefined) {
            await inFlight;
            return;
        }
        inFlight = fetchOnce().finally(()=>{
            inFlight = undefined;
        });
        await inFlight;
    }
    function nextDelayMs() {
        return nextAutoRefreshDelayMs({
            nowMs: now(),
            ttlMs,
            ...cached === undefined ? {} : {
                fetchedAtMs: cached.fetchedAtMs
            },
            ...lastFailureAtMs === undefined ? {} : {
                lastFailureAtMs
            },
            ...lastSdkState === undefined ? {} : {
                sdkState: lastSdkState
            }
        }, keepAliveTiming);
    }
    async function tick() {
        if (!keepAliveActive) return;
        try {
            await warm();
        } catch  {}
        if (!keepAliveActive) return;
        keepAliveTimer = setTimeout(()=>{
            void tick();
        }, nextDelayMs());
        keepAliveTimer.unref?.();
    }
    return {
        info: probe,
        startAutoRefresh () {
            if (!isEnabled()) return;
            if (keepAliveActive) return;
            keepAliveActive = true;
            void tick();
        },
        stopAutoRefresh () {
            keepAliveActive = false;
            if (keepAliveTimer !== undefined) {
                clearTimeout(keepAliveTimer);
                keepAliveTimer = undefined;
            }
        },
        tokens: {
            current,
            readout,
            reveal: current,
            async refresh () {
                if (inFlight !== undefined) return inFlight.then(()=>readout());
                inFlight = fetchOnce().finally(()=>{
                    inFlight = undefined;
                });
                await inFlight;
                return readout();
            }
        }
    };
}


//# sourceURL=turing-sdk.ts