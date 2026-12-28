import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveWorkBuddyHome, withFileLock, writeFileAtomic } from './host-peers.js';
const MINUTE = 60_000;
const WINDOW = 30 * MINUTE;
const STEPS = [
    5,
    10,
    20,
    40,
    60
];
function key(id) {
    return createHash('sha256').update(id).digest('hex').slice(0, 24);
}
function emptyState() {
    return {
        version: 1,
        models: {}
    };
}
async function load(path) {
    try {
        const raw = await readFile(path, 'utf8');
        const doc = JSON.parse(raw);
        if (doc.version !== 1 || typeof doc.models !== 'object' || doc.models === null) return emptyState();
        return {
            version: 1,
            models: doc.models
        };
    } catch  {
        return emptyState();
    }
}
function prune(state, at) {
    for (const [id, gate] of Object.entries(state.models)){
        for (const [account, hit] of Object.entries(gate.hits))if (hit + WINDOW <= at) delete gate.hits[account];
        for (const [account, reset] of Object.entries(gate.resets))if (reset <= at) delete gate.resets[account];
        if (!gate.until || gate.until <= at) {
            if (Object.keys(gate.hits).length === 0 && Object.keys(gate.resets).length === 0) delete state.models[id];
            else gate.until = 0;
        }
    }
}
function pauseOf(gate, at, accountId) {
    const accountReset = accountId === undefined ? Math.max(0, ...Object.values(gate.resets)) : gate.resets[key(accountId)];
    const reset = accountReset !== undefined && accountReset > at ? accountReset : undefined;
    const until = Math.max(gate.until, reset ?? 0);
    if (until <= at) return undefined;
    return {
        until,
        ...reset === undefined ? {} : {
            accountReset: reset
        }
    };
}
export function pauseFailureMessage(pause) {
    const account = pause.accountReset === undefined ? '本地已暂停发送，未向上游重试。' : `上游 6004：当前账号被限流，账号冷却至 ${new Date(pause.accountReset).toISOString()}。未向其他账号重放。`;
    return `[wb-cn-cooldown] ${account}该模型最早可于 ${new Date(pause.until).toISOString()} 再试。建议先缩短上下文或降低并发。`;
}
export function createCascadeGuard(options = {}) {
    const now = options.now ?? Date.now;
    const path = options.path ?? join(resolveWorkBuddyHome(), 'cascade-guard.json');
    let tail = Promise.resolve();
    let warned = false;
    function access(write, action) {
        const task = tail.then(async ()=>{
            const run = async ()=>{
                const state = await load(path);
                const at = now();
                prune(state, at);
                const value = action(state, at);
                if (write) {
                    await writeFileAtomic(path, `${JSON.stringify(state, null, 2)}\n`, {
                        mode: 0o600,
                        dirMode: 0o700
                    });
                }
                return value;
            };
            try {
                return await (write ? withFileLock(path, run) : run());
            } catch  {
                if (!warned) {
                    warned = true;
                    try {
                        options.warn?.('WorkBuddy: cascade state unavailable; using local protection only.');
                    } catch  {}
                }
                const memory = emptyState();
                return action(memory, now());
            }
        });
        tail = task.then(()=>undefined, ()=>undefined);
        return task;
    }
    return {
        async check (modelId, accountId) {
            return access(false, (state, at)=>{
                const gate = state.models[key(modelId)];
                return gate === undefined ? undefined : pauseOf(gate, at, accountId);
            });
        },
        async limit (modelId, accountId, resetAtMs) {
            return access(true, (state, at)=>{
                const id = key(modelId);
                const gate = state.models[id] ??= {
                    until: 0,
                    hits: {},
                    resets: {}
                };
                const account = key(accountId);
                const reset = Math.ceil(resetAtMs);
                if (Number.isSafeInteger(reset) && reset > at) {
                    gate.resets[account] = Math.max(gate.resets[account] ?? 0, reset);
                }
                const duplicate = gate.hits[account] !== undefined;
                gate.hits[account] = at;
                if (!duplicate || gate.until <= at) {
                    const step = Math.min(Object.keys(gate.hits).length, STEPS.length) - 1;
                    gate.until = Math.max(gate.until, at + STEPS[step] * MINUTE);
                }
                return pauseOf(gate, at, accountId) ?? {
                    until: gate.until
                };
            });
        },
        async success (modelId) {
            await access(true, (state)=>{
                const id = key(modelId);
                const gate = state.models[id];
                if (gate === undefined) return;
                gate.until = 0;
            });
        },
        async reset () {
            await access(true, (state)=>{
                state.models = {};
            });
        }
    };
}


//# sourceURL=cascade-guard.ts