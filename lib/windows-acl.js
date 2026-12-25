import { execFile } from 'node:child_process';
import { mkdir, readdir } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { resolveDshHome } from './host-peers.js';
const OWNER_RIGHTS_SID = 'S-1-3-4';
const SYSTEM_SID = 'S-1-5-18';
const ADMINISTRATORS_SID = 'S-1-5-32-544';
const ALLOWED_SIDS = new Set([
    OWNER_RIGHTS_SID,
    SYSTEM_SID,
    ADMINISTRATORS_SID
]);
function directoryGrants(userSid) {
    return [
        `*${userSid}:(OI)(CI)(F)`,
        `*${SYSTEM_SID}:(OI)(CI)(F)`,
        `*${ADMINISTRATORS_SID}:(OI)(CI)(F)`
    ];
}
function fileGrants(userSid) {
    return [
        `*${userSid}:(F)`,
        `*${SYSTEM_SID}:(F)`,
        `*${ADMINISTRATORS_SID}:(F)`
    ];
}
const ACL_COMMAND_TIMEOUT_MS = 10_000;
const protectedDirectories = new Set();
const inflightProtection = new Map();
function isWindows() {
    return process.platform === 'win32';
}
function runCommand(file, args) {
    return new Promise((resolve, reject)=>{
        execFile(file, [
            ...args
        ], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: ACL_COMMAND_TIMEOUT_MS
        }, (error, stdout)=>{
            if (error !== null) {
                reject(new Error(`${file} exited ${String(error.code ?? error.message)}`));
                return;
            }
            resolve(stdout);
        });
    });
}
async function applyAcl(path, grants) {
    const args = [
        path,
        '/inheritance:r'
    ];
    for (const grant of grants){
        args.push('/grant:r', grant);
    }
    await runCommand('icacls', args);
}
export async function protectCredentialDirectory(directory) {
    if (!isWindows()) return {
        state: 'not-windows'
    };
    const refusal = harnessHomeRefusal(directory);
    if (refusal !== undefined) return {
        state: 'skipped',
        reason: refusal
    };
    if (protectedDirectories.has(directory)) return {
        state: 'protected'
    };
    const pending = inflightProtection.get(directory);
    if (pending !== undefined) return pending;
    const attempt = hardenDirectory(directory);
    inflightProtection.set(directory, attempt);
    try {
        return await attempt;
    } finally{
        inflightProtection.delete(directory);
    }
}
function harnessHomeRefusal(directory) {
    let home;
    try {
        home = resolve(resolveDshHome());
    } catch  {
        return 'the Harness home could not be resolved, so this directory cannot be proven safe to harden';
    }
    const target = resolve(directory);
    if (target.toLowerCase() === home.toLowerCase()) {
        return `refusing to harden the Harness home itself (${home}); /inheritance:r there would strip the ACEs every other directory under it inherits`;
    }
    const foldedHome = `${home}${sep}`.toLowerCase();
    if (foldedHome.startsWith(`${target}${sep}`.toLowerCase())) {
        return `refusing to harden ${target}, which contains the Harness home (${home}); dropping inherited ACEs on an ancestor breaks the whole home tree`;
    }
    return undefined;
}
let cachedUserSid;
async function resolveUserSid() {
    if (cachedUserSid === undefined) {
        const whoami = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe');
        const stdout = await runCommand(whoami, [
            '/user',
            '/fo',
            'csv',
            '/nh'
        ]);
        const line = stdout.split(/\r?\n/u).map((entry)=>entry.trim()).find((entry)=>/S-1-5-[\d-]+/u.test(entry));
        if (line === undefined) throw new Error('whoami returned no resolvable user SID');
        const match = /"(S-1-5-[\d-]+)"/u.exec(line) ?? /S-1-5-[\d-]+/u.exec(line);
        if (match === null) throw new Error('whoami output has no parseable SID field');
        cachedUserSid = match[1] ?? match[0];
    }
    return cachedUserSid;
}
async function hardenDirectory(directory) {
    try {
        await mkdir(directory, {
            recursive: true
        });
        let grants;
        try {
            grants = directoryGrants(await resolveUserSid());
        } catch (error) {
            return {
                state: 'failed',
                reason: `user SID lookup failed: ${error instanceof Error ? error.message : String(error)}`
            };
        }
        await applyAcl(directory, grants);
        protectedDirectories.add(directory);
        return {
            state: 'protected'
        };
    } catch (error) {
        return {
            state: 'failed',
            reason: error instanceof Error ? error.message : String(error)
        };
    }
}
export async function protectCredentialFile(path) {
    if (!isWindows()) return {
        state: 'not-windows'
    };
    try {
        await applyAcl(path, fileGrants(await resolveUserSid()));
        return {
            state: 'protected'
        };
    } catch (error) {
        return {
            state: 'failed',
            reason: error instanceof Error ? error.message : String(error)
        };
    }
}
export async function inspectCredentialDirectory(directory) {
    if (!isWindows()) return {
        directory,
        state: 'not-windows'
    };
    const script = [
        `$a = Get-Acl -LiteralPath '${directory.replace(/'/gu, "''")}'`,
        '$a.Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }'
    ].join('; ');
    let stdout;
    try {
        stdout = await runCommand('powershell', [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            script
        ]);
    } catch (error) {
        return {
            directory,
            state: 'unverified',
            reason: error instanceof Error ? error.message : String(error)
        };
    }
    const entries = stdout.split(/\r?\n/u).map((line)=>line.trim()).filter((line)=>line !== '' && /^S-1-/u.test(line));
    if (entries.length === 0) {
        return {
            directory,
            state: 'unverified',
            reason: 'Get-Acl returned no principals'
        };
    }
    let userSid;
    try {
        userSid = await resolveUserSid();
    } catch (error) {
        return {
            directory,
            state: 'unverified',
            reason: `user SID lookup failed: ${error instanceof Error ? error.message : String(error)}`
        };
    }
    const weak = entries.filter((sid)=>sid !== userSid && !ALLOWED_SIDS.has(sid));
    return {
        directory,
        state: weak.length === 0 ? 'protected' : 'exposed',
        entries,
        weak
    };
}


//# sourceURL=windows-acl.ts