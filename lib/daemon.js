import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveWorkBuddyHome } from './host-peers.js';
export const SERVER_NAME = 'qoder-connect-workbuddy';
export function gatewayOrigin(config) {
    const host = config.gateway.host.includes(':') ? `[${config.gateway.host}]` : config.gateway.host;
    return `http://${host}:${config.gateway.port}`;
}
export function gatewayBaseUrl(config) {
    return `${gatewayOrigin(config)}/v1`;
}
export function gatewayPidPath() {
    return join(resolveWorkBuddyHome(), 'gateway.pid');
}
function sleep(ms) {
    return new Promise((resolve)=>setTimeout(resolve, ms));
}
const execFileAsync = promisify(execFile);
export async function findListeningPid(port) {
    try {
        if (process.platform === 'win32') {
            const { stdout } = await execFileAsync('netstat', [
                '-ano',
                '-p',
                'tcp'
            ], {
                windowsHide: true,
                maxBuffer: 4 * 1024 * 1024
            });
            const pattern = new RegExp(`^\\s*TCP\\s+\\S+:${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)\\s*$`, 'mi');
            const match = pattern.exec(stdout);
            const pid = match === null ? undefined : Number(match[1]);
            return pid !== undefined && Number.isInteger(pid) && pid > 0 ? pid : undefined;
        }
        if (process.platform === 'darwin') {
            const { stdout } = await execFileAsync('lsof', [
                '-nP',
                `-iTCP:${port}`,
                '-sTCP:LISTEN',
                '-t'
            ], {
                maxBuffer: 1024 * 1024
            });
            const pid = Number(stdout.trim().split(/\s+/)[0]);
            return Number.isInteger(pid) && pid > 0 ? pid : undefined;
        }
        const { stdout } = await execFileAsync('ss', [
            '-ltnp'
        ], {
            maxBuffer: 4 * 1024 * 1024
        });
        for (const line of stdout.split('\n')){
            if (!line.includes(`:${port} `)) continue;
            const match = /pid=(\d+)/.exec(line);
            if (match !== null) {
                const pid = Number(match[1]);
                if (Number.isInteger(pid) && pid > 0) return pid;
            }
        }
        return undefined;
    } catch  {
        return undefined;
    }
}
export async function checkGateway(config, timeoutMs = 1_500) {
    try {
        const response = await fetch(`${gatewayOrigin(config)}/health`, {
            signal: AbortSignal.timeout(timeoutMs)
        });
        if (!response.ok) return {
            running: false
        };
        const body = await response.json();
        if (body['name'] !== SERVER_NAME) return {
            running: false,
            conflict: true
        };
        return {
            running: true,
            detail: body
        };
    } catch (error) {
        const cause = error?.cause?.code;
        void cause;
        return {
            running: false
        };
    }
}
export function packageRoot() {
    return fileURLToPath(new URL('..', import.meta.url));
}
function spawnDetachedGateway() {
    const root = packageRoot();
    const libCli = join(root, 'lib', 'cli.js');
    const args = existsSync(libCli) ? [
        libCli,
        'serve',
        '--quiet'
    ] : [
        '--experimental-transform-types',
        '--no-warnings',
        join(root, 'src', 'cli.ts'),
        'serve',
        '--quiet'
    ];
    const child = spawn(process.execPath, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        cwd: root,
        env: process.env
    });
    child.unref();
}
export async function ensureGateway(config, options) {
    const baseUrl = gatewayBaseUrl(config);
    const first = await checkGateway(config);
    if (first.running) return {
        running: true,
        started: false,
        conflict: false,
        baseUrl
    };
    if (first.conflict === true) {
        return {
            running: false,
            started: false,
            conflict: true,
            baseUrl,
            message: `port ${config.gateway.port} is already used by another service; change gateway.port in config.json`
        };
    }
    if (config.gateway.autoStart !== true && options?.force !== true) {
        return {
            running: false,
            started: false,
            conflict: false,
            baseUrl,
            message: 'gateway.autoStart is disabled in config.json; run: qoder-connect-workbuddy start'
        };
    }
    spawnDetachedGateway();
    const deadline = Date.now() + (options?.waitMs ?? 10_000);
    while(Date.now() < deadline){
        await sleep(250);
        const probe = await checkGateway(config);
        if (probe.running) return {
            running: true,
            started: true,
            conflict: false,
            baseUrl
        };
    }
    return {
        running: false,
        started: false,
        conflict: false,
        baseUrl,
        message: `gateway did not answer ${gatewayOrigin(config)}/health within the wait window; start it manually with: qoder-connect-workbuddy serve`
    };
}
export async function stopGateway(config) {
    let pid;
    try {
        const raw = (await readFile(gatewayPidPath(), 'utf8')).trim();
        const parsed = Number(raw);
        if (Number.isInteger(parsed) && parsed > 0) pid = parsed;
    } catch  {}
    if (pid === undefined) {
        const probe = await checkGateway(config);
        if (!probe.running) return {
            stopped: false,
            message: 'the gateway is not running'
        };
        const listener = await findListeningPid(config.gateway.port);
        if (listener === undefined) {
            return {
                stopped: false,
                message: 'the gateway is running but its pid file is missing; stop it with its terminal (Ctrl+C) or task manager'
            };
        }
        pid = listener;
    }
    try {
        process.kill(pid, 'SIGTERM');
    } catch (error) {
        const code = error?.code;
        if (code === 'ESRCH') {
            const listener = await findListeningPid(config.gateway.port);
            if (listener === undefined) {
                await rm(gatewayPidPath(), {
                    force: true
                }).catch(()=>undefined);
                return {
                    stopped: true,
                    message: `gateway pid ${pid} was gone; pid file cleaned`
                };
            }
            pid = listener;
            try {
                process.kill(pid, 'SIGTERM');
            } catch (retryError) {
                return {
                    stopped: false,
                    message: `could not stop pid ${pid}: ${String(retryError)}`
                };
            }
        } else {
            return {
                stopped: false,
                message: `could not stop pid ${pid}: ${String(error)}`
            };
        }
    }
    for(let i = 0; i < 20; i += 1){
        await sleep(150);
        const probe = await checkGateway(config, 500);
        if (!probe.running) {
            await rm(gatewayPidPath(), {
                force: true
            }).catch(()=>undefined);
            return {
                stopped: true,
                message: `stopped gateway pid ${pid}`
            };
        }
    }
    return {
        stopped: false,
        message: `pid ${pid} did not exit; kill it manually if needed`
    };
}


//# sourceURL=daemon.ts