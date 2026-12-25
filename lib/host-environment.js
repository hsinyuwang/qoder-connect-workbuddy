import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { posix, win32 } from 'node:path';
export const APP_EXECUTABLE_NAMES = [
    'WorkBuddy.exe',
    'WorkBuddyAI.exe'
];
export function resolveVersionedWindowsExecutable(executable, probe, flavor = win32) {
    const install = flavor.dirname(executable);
    if (probe.exists(flavor.join(install, 'resources', 'app.asar'))) return executable;
    const versionsDir = flavor.join(install, 'versions');
    const record = probe.readFile?.(flavor.join(install, 'activation.record'));
    if (record !== undefined) {
        const version = record.split(/\r?\n/u)[3]?.trim();
        if (version !== undefined && /^\d[\w.\-+]*$/u.test(version)) {
            for (const name of VERSIONED_EXECUTABLE_NAMES){
                const candidate = flavor.join(versionsDir, version, name);
                if (probe.exists(candidate)) return candidate;
            }
        }
    }
    const versionEntries = probe.readDir?.(versionsDir) ?? [];
    for (const entry of versionEntries){
        const layout = probe.readFile?.(flavor.join(versionsDir, entry, '.versioned-layout-complete.json'));
        if (layout === undefined) continue;
        try {
            const parsed = JSON.parse(layout);
            if (typeof parsed.version !== 'string' || typeof parsed.executable !== 'string') continue;
            const name = win32.basename(parsed.executable);
            if (!VERSIONED_EXECUTABLE_NAMES.some((allowed)=>allowed.toLowerCase() === name.toLowerCase())) continue;
            const candidate = flavor.join(versionsDir, parsed.version, name);
            if (probe.exists(candidate)) return candidate;
        } catch  {}
    }
    for (const entry of [
        ...versionEntries
    ].sort((a, b)=>b.localeCompare(a, undefined, {
            numeric: true
        }))){
        if (entry.startsWith('.')) continue;
        const appAsar = flavor.join(versionsDir, entry, 'resources', 'app.asar');
        if (!probe.exists(appAsar)) continue;
        for (const name of VERSIONED_EXECUTABLE_NAMES){
            const candidate = flavor.join(versionsDir, entry, name);
            if (probe.exists(candidate)) return candidate;
        }
    }
    return undefined;
}
export const VERSIONED_EXECUTABLE_NAMES = [
    'WorkBuddy-app.exe',
    ...APP_EXECUTABLE_NAMES
];
export const WINDOWS_APP_SUBDIRECTORIES = [
    [
        'Programs',
        'WorkBuddy'
    ],
    [
        'WorkBuddy'
    ],
    [
        'Programs',
        'WorkBuddyAI'
    ],
    [
        'WorkBuddyAI'
    ]
];
const SKIPPED_WINDOWS_USER_DIRS = new Set([
    'Public',
    'Default',
    'Default User',
    'All Users',
    'defaultuser0'
]);
const NATIVE_HOST = {
    kind: 'native',
    desktopAuthDirs: ()=>[],
    appExecutableCandidates: ()=>[],
    sdkDirFromExecutable: ()=>undefined,
    windowsPathOf: ()=>undefined,
    uncPathOf: ()=>undefined,
    crossBoundaryEnv: ()=>undefined
};
export function nativeHostEnvironment() {
    return NATIVE_HOST;
}
function unescapeMountField(field) {
    return field.replace(/\\([0-7]{3})/gu, (_match, octal)=>String.fromCharCode(Number.parseInt(octal, 8)));
}
export function parseDrvfsMounts(mountsFile) {
    const mounts = [];
    for (const line of mountsFile.split('\n')){
        const marker = /aname=drvfs;path=([A-Za-z]):/u.exec(line);
        if (marker === null) continue;
        const fields = line.trim().split(/\s+/u);
        const rawMount = fields[1];
        if (rawMount === undefined) continue;
        const mount = unescapeMountField(rawMount);
        if (!mount.startsWith('/')) continue;
        mounts.push({
            drive: marker[1].toUpperCase(),
            mount
        });
    }
    return mounts;
}
export function windowsUserHomes(mounts, readDir) {
    const homes = [];
    for (const { mount } of mounts){
        let names;
        try {
            names = readDir(posix.join(mount, 'Users'));
        } catch  {
            continue;
        }
        for (const name of names){
            if (SKIPPED_WINDOWS_USER_DIRS.has(name)) continue;
            homes.push(posix.join(mount, 'Users', name));
        }
    }
    return homes;
}
export function createWslHostEnvironment(input) {
    const { env, driveMounts, userHomes, probe } = input;
    const distro = (env['WSL_DISTRO_NAME'] ?? '').trim();
    let cachedExecutableCandidates;
    return {
        kind: 'wsl',
        desktopAuthDirs () {
            const dirs = [];
            for (const home of userHomes){
                dirs.push(posix.join(home, '.workbuddy', 'auth'));
                for (const base of [
                    'Local',
                    'Roaming'
                ]){
                    dirs.push(posix.join(home, 'AppData', base, 'CodeBuddyExtension', 'Data', 'Public', 'auth'));
                }
            }
            return dirs;
        },
        appExecutableCandidates () {
            if (cachedExecutableCandidates !== undefined) return cachedExecutableCandidates;
            const flat = [];
            for (const { mount } of driveMounts){
                for (const programFiles of [
                    'Program Files',
                    'Program Files (x86)'
                ]){
                    for (const name of APP_EXECUTABLE_NAMES){
                        flat.push(posix.join(mount, programFiles, 'WorkBuddy', name));
                        flat.push(posix.join(mount, programFiles, 'WorkBuddyAI', name));
                    }
                }
            }
            for (const home of userHomes){
                const local = posix.join(home, 'AppData', 'Local');
                for (const subdirectory of WINDOWS_APP_SUBDIRECTORIES){
                    for (const name of APP_EXECUTABLE_NAMES)flat.push(posix.join(local, ...subdirectory, name));
                }
            }
            const versioned = [];
            if (probe !== undefined) {
                for (const candidate of flat){
                    const real = resolveVersionedWindowsExecutable(candidate, probe, posix);
                    if (real !== undefined && real !== candidate && !versioned.includes(real)) versioned.push(real);
                }
            }
            cachedExecutableCandidates = [
                ...versioned,
                ...flat
            ];
            return cachedExecutableCandidates;
        },
        sdkDirFromExecutable (executable) {
            return posix.join(posix.dirname(executable), 'resources', 'app.asar.unpacked', 'native', 'turing-sdk');
        },
        windowsPathOf (path) {
            for (const { drive, mount } of driveMounts){
                const prefix = mount.endsWith('/') ? mount : `${mount}/`;
                if (path === mount) return `${drive}:/`;
                if (path.startsWith(prefix)) return `${drive}:/${path.slice(prefix.length)}`;
            }
            return undefined;
        },
        uncPathOf (path) {
            if (distro === '') return undefined;
            return `\\\\wsl.localhost\\${distro}${path.split('/').join('\\')}`;
        },
        crossBoundaryEnv (names) {
            return names.length === 0 ? undefined : {
                WSLENV: names.join(':')
            };
        }
    };
}
let cachedDefault;
export function resolveHostEnvironment(options = {}) {
    const platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;
    const isProcessIdentity = platform === process.platform && env === process.env;
    if (isProcessIdentity && cachedDefault !== undefined) return cachedDefault;
    const host = looksLikeWsl(platform, env) ? detectWslHost(env, options) : NATIVE_HOST;
    if (isProcessIdentity) cachedDefault = host;
    return host;
}
function looksLikeWsl(platform, env) {
    if (platform !== 'linux') return false;
    return (env['WSL_DISTRO_NAME'] ?? '').trim() !== '' || (env['WSL_INTEROP'] ?? '').trim() !== '';
}
function detectWslHost(env, options) {
    const readFile = options.readFile ?? ((path)=>readFileSync(path, 'utf8'));
    const readDir = options.readDir ?? ((path)=>readdirSync(path));
    let mounts = [];
    try {
        mounts = parseDrvfsMounts(readFile('/proc/mounts'));
    } catch  {
        mounts = [];
    }
    const probe = {
        exists: (path)=>{
            try {
                return existsSync(path);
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
    };
    return createWslHostEnvironment({
        env,
        driveMounts: mounts,
        userHomes: windowsUserHomes(mounts, readDir),
        probe
    });
}


//# sourceURL=host-environment.ts