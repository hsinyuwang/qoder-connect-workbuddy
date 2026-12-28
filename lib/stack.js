import { WorkBuddyCredentialStore, preferredAccountName, workbuddyAccountId } from './auth.js';
import { WorkBuddyCatalog, deriveCatalog } from './catalog.js';
import { readCatalogCacheSync, saveCatalogCache } from './catalog-store.js';
import { bumpUsageStats } from './stats-store.js';
import { clearAccountProbes, recordAccountProbe, removeAccountProbe } from './probe-store.js';
import { outcomeOfFailure } from './probe.js';
import { MODEL_BUSY_COOLDOWN_MS, POOL_UNKNOWN_COOLDOWN_MS, rankPool } from './account-pool.js';
import { WorkBuddyUpstreamClient, channelGateMemberOf, classifyUpstreamError, declaredTools, describeProvenance, forceNeutralHead, forceSystemHead, perturbChannelFingerprints } from './upstream.js';
import { createCascadeGuard, pauseFailureMessage } from './cascade-guard.js';
import { businessCodeOf } from './upstream.js';
import { parseUpstreamResetAt } from './probe.js';
import { CREDITS_TTL_MS } from './constants.js';
export const FAILOVER_ACCOUNT_GAP_MS = 2_000;
const CREDITS_FRESH_MS = CREDITS_TTL_MS;
export class WorkBuddyNoAccountError extends Error {
    code = 'WORKBUDDY_NO_ACCOUNT';
    region;
    constructor(region, detail){
        super(detail ?? 'no WorkBuddy account is signed in. Run: qoder-connect-workbuddy login (or use the WorkBuddy panel → 账号 → + 登录多账号)');
        this.name = 'WorkBuddyNoAccountError';
        this.region = region;
    }
}
export class WorkBuddyPoolExhaustedError extends Error {
    code = 'WORKBUDDY_POOL_EXHAUSTED';
    region;
    constructor(region, reasons){
        super(`no WorkBuddy account in the ${region} pool is available right now${reasons.length === 0 ? '' : ` (${reasons.join('; ')})`}`);
        this.name = 'WorkBuddyPoolExhaustedError';
        this.region = region;
    }
}
export function isFailoverWorthy(kind) {
    return kind !== 'client' && kind !== 'model_busy' && kind !== 'model_tier' && kind !== 'channel_reject' && kind !== 'model_queue' && kind !== 'gateway_auth' && kind !== 'model_not_found';
}
export function modelDisplayName(model) {
    if (model.creditMultiplier === undefined) return model.name;
    return `${model.name} · x${model.creditMultiplier}`;
}
export function toModelRow(model, region) {
    return {
        id: model.id,
        name: model.name,
        displayName: modelDisplayName(model),
        ...model.creditMultiplier === undefined ? {} : {
            creditMultiplier: model.creditMultiplier
        },
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        supportsImages: model.supportsImages,
        supportsToolCall: model.supportsToolCall,
        ...model.reasoning === undefined ? {} : {
            reasoning: model.reasoning
        },
        region
    };
}
export class WorkBuddyStack {
    region;
    client;
    store;
    catalog;
    logger;
    channelPerturbation;
    poolEnabled;
    creditFloor;
    poolOrder;
    poolMode;
    poolSelected;
    poolCascadeGuard;
    poolAutoWaitForReset;
    guard;
    regionConfig;
    catalogTtlMs;
    failoverGapMs;
    probes = new Map();
    credits = new Map();
    catalogFetchedAtMs = 0;
    catalogInFlight;
    catalogError;
    channelNeedsSystemHead = false;
    channelNeedsPerturbation = false;
    stats = {
        requests: 0,
        successes: 0,
        failures: 0,
        failovers: 0,
        credits: 0,
        byModel: new Map()
    };
    constructor(options){
        this.region = options.region;
        this.logger = options.logger ?? {
            warn: ()=>undefined,
            error: ()=>undefined
        };
        this.channelPerturbation = options.request?.channelPerturbation ?? 'failure';
        this.guard = options.cascadeGuard ?? createCascadeGuard({
            warn: (text)=>this.logger.warn(text)
        });
        const regionConfig = options.regionConfig ?? {
            enabled: true,
            pool: {
                enabled: options.pool?.enabled !== false,
                creditFloor: options.pool?.creditFloor ?? 0,
                mode: options.pool?.mode === 'manual' ? 'manual' : 'auto',
                ...options.pool?.order === undefined ? {} : {
                    order: [
                        ...options.pool.order
                    ]
                },
                ...options.pool?.selected === undefined ? {} : {
                    selected: [
                        ...options.pool.selected
                    ]
                }
            },
            autoCheckin: false,
            growthRedeem: false,
            growthActivity: false,
            growthTravel: false,
            refreshCredentials: true
        };
        this.regionConfig = regionConfig;
        this.applyPoolConfig(regionConfig.pool);
        this.catalogTtlMs = options.catalogTtlMs ?? 10 * 60_000;
        this.failoverGapMs = options.failoverGapMs ?? FAILOVER_ACCOUNT_GAP_MS;
        this.client = options.client ?? new WorkBuddyUpstreamClient((message)=>this.logger.warn(`qoder-connect-workbuddy: ${message}`), {
            usageIdentity: options.request?.usageIdentity === true,
            stableConversationId: true,
            ...options.request?.wireProfile === undefined ? {} : {
                profile: options.request.wireProfile
            }
        });
        this.store = options.store ?? new WorkBuddyCredentialStore({
            region: options.region,
            refresh: (credential)=>this.client.refreshToken(credential),
            earlyRefreshEnabled: options.earlyRefreshEnabled ?? (()=>this.regionConfig.refreshCredentials !== false)
        });
        this.catalog = options.catalog ?? new WorkBuddyCatalog(options.region);
        if (options.catalog === undefined) {
            const cached = readCatalogCacheSync(options.region);
            if (cached !== undefined) {
                try {
                    this.catalog.set(cached.models, 'upstream', cached.degraded);
                    this.catalogFetchedAtMs = cached.fetchedAtMs;
                } catch (error) {
                    this.logger.warn(`qoder-connect-workbuddy: ignoring cached catalog (${String(error)})`);
                }
            }
        }
        if (this.regionConfig.accountId !== undefined) {
            try {
                this.store.selectAccount(this.regionConfig.accountId);
            } catch (error) {
                this.logger.warn(`qoder-connect-workbuddy: ignoring saved account selection (${String(error)})`);
            }
        }
    }
    applyRegionConfig(next) {
        this.regionConfig = next;
        if (next.pool !== undefined) this.applyPoolConfig(next.pool);
    }
    applyPoolConfig(pool) {
        this.poolEnabled = pool?.enabled !== false;
        this.creditFloor = pool?.creditFloor ?? 0;
        this.poolOrder = pool?.order;
        this.poolMode = pool?.mode === 'manual' ? 'manual' : 'auto';
        this.poolSelected = pool?.selected;
        this.poolCascadeGuard = pool?.cascadeGuard !== false;
        this.poolAutoWaitForReset = pool?.autoWaitForReset === true;
    }
    regionEnabled() {
        return this.regionConfig.enabled !== false;
    }
    async accounts() {
        const choices = await this.store.accounts();
        return choices.map((choice)=>({
                id: choice.id,
                name: choice.accountName,
                source: choice.source,
                ...choice.credentialOwner === undefined ? {} : {
                    owner: choice.credentialOwner
                },
                domain: choice.domain,
                enterprise: choice.enterprise === true,
                selected: choice.selected,
                expiresAtMs: choice.tokenExpiresAtMs,
                ...choice.credentialIssuedAtMs === undefined ? {} : {
                    issuedAtMs: choice.credentialIssuedAtMs
                }
            }));
    }
    selectAccount(accountId) {
        this.store.selectAccount(accountId);
        this.regionConfig = {
            ...this.regionConfig,
            ...accountId === undefined ? {} : {
                accountId
            }
        };
    }
    async credentialFor(accountId) {
        return this.store.credentialFor(accountId);
    }
    async resolveCredential() {
        try {
            return await this.store.resolve();
        } catch (error) {
            if (error instanceof Error && /sign-in|signed in|no WorkBuddy|not signed|登录/i.test(error.message + error.name)) {
                throw new WorkBuddyNoAccountError(this.region, `no usable WorkBuddy account for the ${this.region} region: ${error.message}`);
            }
            throw error;
        }
    }
    async ensureCatalog(force = false) {
        if (!force && this.catalog.hasLiveRoster() && Date.now() - this.catalogFetchedAtMs < this.catalogTtlMs) return;
        if (this.catalogInFlight !== undefined) return this.catalogInFlight;
        this.catalogInFlight = (async ()=>{
            try {
                const credential = await this.resolveCredential();
                const read = await this.client.fetchModels(credential);
                const models = read.models.filter((model)=>model.id !== '');
                if (models.length > 0) {
                    this.catalog.set(models, 'upstream', read.degraded);
                    this.catalogFetchedAtMs = Date.now();
                    this.catalogError = undefined;
                    await saveCatalogCache(this.region, {
                        fetchedAtMs: this.catalogFetchedAtMs,
                        models,
                        ...read.degraded === undefined ? {} : {
                            degraded: read.degraded
                        }
                    });
                }
            } catch (error) {
                this.catalogError = error instanceof Error ? error.message : String(error);
            } finally{
                this.catalogInFlight = undefined;
            }
        })();
        return this.catalogInFlight;
    }
    models() {
        if (!this.regionEnabled()) return [];
        const disabled = new Set(this.regionConfig.disabledModels ?? []);
        const enabledIds = this.regionConfig.enabledModelIds ?? [];
        const roster = deriveCatalog(this.catalog.current(), new Set(enabledIds), this.regionConfig.contextBudgets ?? {});
        return roster.filter((model)=>!disabled.has(model.id)).map((model)=>toModelRow(model, this.region));
    }
    imageInputAllowed(modelId) {
        const upstream = this.catalog.current().find((model)=>model.id === modelId);
        if (upstream !== undefined && upstream.supportsImages !== true) return false;
        const configured = this.regionConfig.imageModelIds;
        if (configured === undefined) return true;
        return configured.includes(modelId);
    }
    catalogFetchedAt() {
        return this.catalogFetchedAtMs === 0 ? undefined : this.catalogFetchedAtMs;
    }
    probesList() {
        return [
            ...this.probes.entries()
        ].map(([accountId, probe])=>({
                accountId,
                outcome: probe.outcome,
                atMs: probe.atMs,
                ...probe.modelId === undefined ? {} : {
                    modelId: probe.modelId
                },
                ...probe.message === undefined ? {} : {
                    message: probe.message
                },
                ...probe.status === undefined ? {} : {
                    status: probe.status
                },
                ...probe.statusAtMs === undefined ? {} : {
                    statusAtMs: probe.statusAtMs
                }
            }));
    }
    async recordProbe(accountId, outcome, message, status) {
        const atMs = Date.now();
        const probe = {
            outcome,
            atMs,
            ...message === undefined ? {} : {
                message
            },
            ...status === undefined ? {} : {
                status,
                statusAtMs: atMs
            }
        };
        this.probes.set(accountId, probe);
        await recordAccountProbe(this.region, {
            accountId,
            ...probe
        });
    }
    async clearProbes() {
        this.probes.clear();
        await clearAccountProbes(this.region);
    }
    async recordCheckinStatus(accountId, status) {
        const now = Date.now();
        const existing = this.probes.get(accountId);
        const next = existing !== undefined ? {
            ...existing,
            status,
            statusAtMs: now
        } : {
            outcome: 'ok',
            atMs: now,
            status,
            statusAtMs: now
        };
        this.probes.set(accountId, next);
        await recordAccountProbe(this.region, {
            accountId,
            ...next
        });
    }
    async forgetProbe(accountId) {
        this.probes.delete(accountId);
        this.credits.delete(accountId);
        await removeAccountProbe(this.region, accountId);
    }
    invalidateCredits() {
        this.credits.clear();
    }
    noteRequest(modelId) {
        this.stats.requests += 1;
        const row = this.stats.byModel.get(modelId) ?? {
            requests: 0,
            credits: 0
        };
        row.requests += 1;
        this.stats.byModel.set(modelId, row);
        void bumpUsageStats(this.region, {
            requests: 1,
            modelId,
            modelRequests: 1
        });
    }
    noteCredit(modelId, credit) {
        if (!Number.isFinite(credit)) return;
        this.stats.credits += credit;
        const row = this.stats.byModel.get(modelId) ?? {
            requests: 0,
            credits: 0
        };
        row.credits += credit;
        this.stats.byModel.set(modelId, row);
        void bumpUsageStats(this.region, {
            credits: credit,
            modelId,
            modelCredits: credit
        });
    }
    async modelsFresh(force = false) {
        await this.ensureCatalog(force);
        return this.models();
    }
    catalogIsLive() {
        return this.catalog.hasLiveRoster();
    }
    catalogLastError() {
        return this.catalogError;
    }
    async creditsOf(accountId, force = false) {
        const cached = this.credits.get(accountId);
        if (!force && cached !== undefined && Date.now() - cached.atMs < CREDITS_FRESH_MS) return cached.value;
        const credential = await this.store.credentialForUse(accountId, 'on-demand').catch(()=>undefined) ?? await this.store.credentialFor(accountId);
        if (credential === undefined) return undefined;
        try {
            const value = await this.client.fetchCredits(credential);
            this.credits.set(accountId, {
                atMs: Date.now(),
                value
            });
            const probe = this.probes.get(accountId);
            if (probe !== undefined && probe.outcome === 'out-of-credit' && value.total > 0) {
                this.probes.set(accountId, {
                    outcome: 'ok',
                    atMs: Date.now()
                });
            }
            return value;
        } catch  {
            return cached?.value;
        }
    }
    poolCreditsOf(value) {
        return {
            total: value.total,
            expiringSoon: value.expiringSoon,
            ...value.nearestExpiryMs === undefined ? {} : {
                nearestExpiryMs: value.nearestExpiryMs
            },
            ...value.resettingSoon === undefined ? {} : {
                resettingSoon: value.resettingSoon
            },
            ...value.nearestResetMs === undefined ? {} : {
                nearestResetMs: value.nearestResetMs
            },
            packages: value.packages.map((pkg)=>({
                    remain: pkg.remain,
                    monthly: pkg.monthly,
                    ...pkg.packageName === undefined ? {} : {
                        packageName: pkg.packageName
                    },
                    ...pkg.size === undefined ? {} : {
                        size: pkg.size
                    },
                    ...pkg.refreshAtMs === undefined ? {} : {
                        refreshAtMs: pkg.refreshAtMs
                    },
                    ...pkg.expiresAtMs === undefined ? {} : {
                        expiresAtMs: pkg.expiresAtMs
                    }
                }))
        };
    }
    async candidateIds() {
        const listed = await this.store.accounts();
        if (listed.length === 0) return {
            ids: [],
            excludedReasons: []
        };
        if (!this.poolEnabled) {
            const selected = listed.find((choice)=>choice.selected);
            return {
                ids: selected === undefined ? [] : [
                    selected.id
                ],
                excludedReasons: []
            };
        }
        let choices = listed;
        if (this.poolSelected !== undefined && this.poolSelected.length > 0) {
            if (this.poolSelected.includes('__none__')) {
                return {
                    ids: [],
                    excludedReasons: [
                        'no account is checked in the pool'
                    ]
                };
            }
            choices = listed.filter((choice)=>this.poolSelected.includes(choice.id));
            if (choices.length === 0) return {
                ids: [],
                excludedReasons: [
                    'no checked pool account is signed in'
                ]
            };
        }
        await Promise.all(choices.map((choice)=>this.creditsOf(choice.id).catch(()=>undefined)));
        const members = choices.map((choice)=>{
            const account = {
                id: choice.id,
                accountName: choice.accountName === '' ? preferredAccountName({}) : choice.accountName,
                ...choice.enterprise === true ? {
                    enterprise: true
                } : {},
                ...choice.credentialOwner === undefined ? {} : {
                    credentialOwner: choice.credentialOwner
                }
            };
            const credit = this.credits.get(choice.id);
            const probe = this.probes.get(choice.id);
            return {
                account,
                ...credit === undefined ? {} : {
                    credits: this.poolCreditsOf(credit.value)
                },
                ...probe === undefined ? {} : {
                    probe
                },
                tokenExpiresAtMs: choice.tokenExpiresAtMs,
                ...choice.credentialIssuedAtMs === undefined ? {} : {
                    tokenIssuedAtMs: choice.credentialIssuedAtMs
                }
            };
        });
        const incumbent = choices.find((choice)=>choice.selected)?.id;
        const ranked = rankPool(members, Date.now(), this.poolMode === 'manual' ? this.poolOrder : undefined, incumbent, this.creditFloor);
        return {
            ids: ranked.filter((row)=>row.excludedBy === undefined).map((row)=>row.account.id),
            excludedReasons: ranked.filter((row)=>row.excludedBy !== undefined).map((row)=>`${row.account.accountName || row.account.id.slice(0, 8)}: ${row.excludedBy}`)
        };
    }
    recordFailure(accountId, failure, modelId) {
        const outcome = outcomeOfFailure(failure.status, failure.message ?? '');
        const now = Date.now();
        let retryAtMs;
        if (outcome === 'rate-limited') {
            const header = failure.retryAfter;
            if (header !== null && header !== undefined && header !== '') {
                const seconds = Number(header);
                if (Number.isFinite(seconds) && seconds > 0) retryAtMs = now + seconds * 1000;
                else {
                    const at = Date.parse(header);
                    if (Number.isFinite(at)) retryAtMs = at;
                }
            }
        }
        if (outcome === 'model-busy') retryAtMs = now + MODEL_BUSY_COOLDOWN_MS;
        if (outcome === 'failed' || outcome === 'unavailable') retryAtMs = now + POOL_UNKNOWN_COOLDOWN_MS;
        this.probes.set(accountId, {
            outcome,
            atMs: now,
            ...retryAtMs === undefined ? {} : {
                retryAtMs
            },
            modelId,
            message: (failure.message ?? '').replace(/\s+/gu, ' ').slice(0, 200)
        });
    }
    async chat(preparedBody, modelId, signal, options) {
        const { ids, excludedReasons } = await this.candidateIds();
        if (ids.length === 0) {
            const listed = await this.store.accounts();
            if (listed.length === 0) throw new WorkBuddyNoAccountError(this.region);
            throw new WorkBuddyPoolExhaustedError(this.region, excludedReasons);
        }
        this.noteRequest(modelId);
        const cascadeOn = this.poolCascadeGuard;
        const waitedLimit = 5 * 60 * 60 * 1000;
        const waitForCascade = async (pause)=>{
            const delay = pause.until - Date.now();
            if (delay <= 0) return true;
            if (signal.aborted || delay > waitedLimit) return false;
            return new Promise((resolve)=>{
                const timer = setTimeout(()=>resolve(true), delay);
                signal.addEventListener('abort', ()=>{
                    clearTimeout(timer);
                    resolve(false);
                }, {
                    once: true
                });
            });
        };
        const pausedOutcome = (pause)=>{
            const now = Date.now();
            this.stats.failures += 1;
            void bumpUsageStats(this.region, {
                failures: 1
            });
            return {
                ok: false,
                result: {
                    ok: false,
                    status: 429,
                    kind: 'rate-limited',
                    message: pauseFailureMessage(pause),
                    retryAfter: String(Math.max(1, Math.ceil((pause.until - now) / 1000)))
                },
                attempts: 0,
                triedAccountIds: []
            };
        };
        let waitedForCascade = false;
        if (cascadeOn) {
            const pause = await this.guard.check(modelId).catch(()=>undefined);
            if (pause !== undefined) {
                if (this.poolAutoWaitForReset && await waitForCascade(pause)) {
                    waitedForCascade = true;
                } else {
                    return pausedOutcome(pause);
                }
            }
        }
        const startPerturbed = this.channelPerturbation === 'always' || this.channelNeedsPerturbation;
        const initialSystemHeaded = this.channelNeedsSystemHead ? forceSystemHead(preparedBody) ?? preparedBody : preparedBody;
        const preferred = startPerturbed ? perturbChannelFingerprints(initialSystemHeaded, this.channelPerturbation === 'always') ?? initialSystemHeaded : initialSystemHeaded;
        const tried = [];
        let attempts = 0;
        let lastFailure;
        let startedOn;
        let switchedBecause;
        const send = async (credential, body)=>{
            if (signal.aborted) return {
                ok: false,
                status: 0,
                kind: 'server',
                message: 'cancelled before send'
            };
            return this.client.chatStream(credential, body, signal, options?.sessionConversationId);
        };
        const rescueChannelReject = async (credential, initial)=>{
            if (initial.ok || initial.kind !== 'channel_reject' || signal.aborted) return initial;
            let current = initial;
            const forced = forceSystemHead(preparedBody);
            if (forced !== undefined) {
                this.logger.warn('qoder-connect-workbuddy: channel gate refused the body; retrying with the system-only neutral head');
                current = await send(credential, forced);
                if (current.ok) this.channelNeedsSystemHead = true;
            }
            if (!current.ok && current.kind === 'channel_reject' && !signal.aborted) {
                const rescued = perturbChannelFingerprints(forced ?? preparedBody);
                if (rescued !== undefined) {
                    this.logger.warn('qoder-connect-workbuddy: channel gate refused again; retrying with sparse perturbation');
                    current = await send(credential, rescued);
                    if (current.ok) this.channelNeedsPerturbation = true;
                }
            }
            if (!current.ok && current.kind === 'channel_reject' && !signal.aborted) {
                const dense = perturbChannelFingerprints(forced ?? preparedBody, true);
                if (dense !== undefined) {
                    this.logger.warn('qoder-connect-workbuddy: channel gate refused the sparse perturbation; retrying dense');
                    current = await send(credential, dense);
                    if (current.ok && this.channelPerturbation === 'failure') this.channelNeedsPerturbation = true;
                }
            }
            if (!current.ok && current.kind === 'channel_reject' && !signal.aborted) {
                const blind = forceNeutralHead(forced ?? preparedBody);
                if (blind !== undefined) {
                    this.logger.warn('qoder-connect-workbuddy: retrying with the all-role neutral head');
                    current = await send(credential, blind);
                }
            }
            return current;
        };
        for (const accountId of ids){
            if (signal.aborted) break;
            let credential;
            try {
                credential = await this.store.credentialForUse(accountId);
            } catch (error) {
                this.logger.warn(`qoder-connect-workbuddy: account ${accountId.slice(0, 8)} is unusable: ${error instanceof Error ? error.message : String(error)}`);
                this.probes.set(accountId, {
                    outcome: 'credential-rejected',
                    atMs: Date.now(),
                    modelId
                });
                continue;
            }
            if (credential === undefined) continue;
            if (attempts > 0) {
                await new Promise((resolve)=>{
                    if (signal.aborted) return resolve();
                    const timer = setTimeout(resolve, this.failoverGapMs);
                    signal.addEventListener('abort', ()=>{
                        clearTimeout(timer);
                        resolve();
                    }, {
                        once: true
                    });
                });
                if (signal.aborted) break;
            }
            tried.push(accountId);
            attempts += 1;
            startedOn ??= preferredAccountName(credential) || accountId;
            let result = await send(credential, preferred);
            result = await rescueChannelReject(credential, result);
            if (result.ok) {
                if (cascadeOn) void this.guard.success(modelId).catch(()=>undefined);
                this.probes.set(accountId, {
                    outcome: 'ok',
                    atMs: Date.now(),
                    modelId
                });
                this.credits.delete(accountId);
                this.stats.successes += 1;
                this.stats.failovers += attempts - 1;
                void bumpUsageStats(this.region, {
                    successes: 1,
                    ...attempts > 1 ? {
                        failovers: attempts - 1
                    } : {}
                });
                return {
                    ok: true,
                    response: result.response,
                    credential,
                    accountId,
                    attempts,
                    ...attempts > 1 && startedOn !== undefined ? {
                        switchedFrom: startedOn,
                        switchedBecause: switchedBecause ?? '请求失败'
                    } : {}
                };
            }
            lastFailure = result;
            this.recordFailure(accountId, result, modelId);
            if (cascadeOn && result.kind === 'rate-limited' && businessCodeOf(result.message ?? '') === 6004) {
                const resetAt = parseUpstreamResetAt(result.message ?? '') ?? 0;
                const pause = await this.guard.limit(modelId, accountId, resetAt).catch(()=>undefined);
                if (pause !== undefined) {
                    const failure = {
                        ...result,
                        status: 429,
                        kind: 'rate-limited',
                        message: pauseFailureMessage(pause),
                        retryAfter: String(Math.max(1, Math.ceil((pause.until - Date.now()) / 1000)))
                    };
                    if (this.poolAutoWaitForReset && !waitedForCascade && await waitForCascade(pause)) {
                        waitedForCascade = true;
                        const retried = await rescueChannelReject(credential, await send(credential, preferred));
                        if (retried.ok) {
                            void this.guard.success(modelId).catch(()=>undefined);
                            this.probes.set(accountId, {
                                outcome: 'ok',
                                atMs: Date.now(),
                                modelId
                            });
                            this.credits.delete(accountId);
                            this.stats.successes += 1;
                            this.stats.failovers += attempts - 1;
                            void bumpUsageStats(this.region, {
                                successes: 1,
                                ...attempts > 1 ? {
                                    failovers: attempts - 1
                                } : {}
                            });
                            return {
                                ok: true,
                                response: retried.response,
                                credential,
                                accountId,
                                attempts,
                                ...attempts > 1 && startedOn !== undefined ? {
                                    switchedFrom: startedOn,
                                    switchedBecause: switchedBecause ?? '请求失败'
                                } : {}
                            };
                        }
                        lastFailure = retried;
                        this.recordFailure(accountId, retried, modelId);
                        break;
                    }
                    lastFailure = failure;
                    break;
                }
            }
            const failover = isFailoverWorthy(result.kind);
            if (!failover) break;
            switchedBecause ??= `返回 ${result.kind} (http ${result.status})`;
            this.logger.warn(`qoder-connect-workbuddy: account ${accountId.slice(0, 8)} failed with ${result.kind} (http ${result.status}); trying next pool account`);
        }
        if (lastFailure === undefined) {
            throw new WorkBuddyNoAccountError(this.region, `no usable WorkBuddy account for the ${this.region} region (accounts changed while routing)`);
        }
        if (signal.aborted) {
            lastFailure = {
                ok: false,
                status: 0,
                kind: 'server',
                message: 'request aborted by client'
            };
        }
        this.stats.failures += 1;
        void bumpUsageStats(this.region, {
            failures: 1
        });
        return {
            ok: false,
            result: lastFailure,
            attempts,
            triedAccountIds: tried
        };
    }
    failoverNotice(outcome) {
        if (outcome.switchedFrom === undefined || outcome.switchedBecause === undefined) return undefined;
        return `\n\n> [qoder-connect-workbuddy] 「${outcome.switchedFrom}」${outcome.switchedBecause}，已改用池中另一个账号回答\n\n`;
    }
    async diagnose() {
        const accounts = await this.accounts().catch(()=>[]);
        let auth;
        try {
            auth = await this.store.diagnose();
        } catch (error) {
            auth = {
                error: error instanceof Error ? error.message : String(error)
            };
        }
        return {
            region: this.region,
            enabled: this.regionEnabled(),
            regionConfig: {
                accountId: this.regionConfig.accountId ?? null,
                disabledModels: this.regionConfig.disabledModels ?? []
            },
            accounts: accounts.map((account)=>({
                    id: account.id.slice(0, 8),
                    name: account.name,
                    source: account.source,
                    owner: account.owner ?? null,
                    domain: account.domain,
                    enterprise: account.enterprise,
                    selected: account.selected,
                    expiresAt: new Date(account.expiresAtMs).toISOString()
                })),
            pool: {
                enabled: this.poolEnabled,
                creditFloor: this.creditFloor,
                probes: [
                    ...this.probes.entries()
                ].map(([id, probe])=>({
                        accountId: id.slice(0, 8),
                        outcome: probe.outcome,
                        atMs: probe.atMs
                    }))
            },
            catalog: {
                live: this.catalog.hasLiveRoster(),
                fetchedAt: this.catalogFetchedAtMs === 0 ? null : new Date(this.catalogFetchedAtMs).toISOString(),
                models: this.models().length,
                lastError: this.catalogError ?? null
            },
            auth
        };
    }
}
export function describeChatFailure(failure, errorCode) {
    const { result } = failure;
    const note = failure.attempts > 1 ? `（已尝试 ${failure.attempts} 个账号）` : '';
    const status = result.status === 0 ? '网络错误' : `http ${result.status}`;
    const provenance = (result.kind === 'gateway_auth' || result.kind === 'session_dead') && result.provenance !== undefined ? ` 凭据来源：${describeProvenance(result.provenance)}。` : '';
    return `workbuddy 上游失败：${result.kind}（${status}）${note}${errorCode === undefined ? '' : ` [${errorCode}]`}。${result.message.slice(0, 300)}${provenance}`;
}
export const KIND_STATUS = {
    hard_credit: 402,
    soft_rate: 429,
    model_busy: 429,
    model_tier: 403,
    session_dead: 401,
    policy_reject: 400,
    account_restricted: 403,
    channel_reject: 400,
    model_queue: 429,
    not_found: 404,
    model_not_found: 404,
    server: 502,
    gateway_auth: 502,
    client: 400
};
export { channelGateMemberOf, classifyUpstreamError, declaredTools, workbuddyAccountId,  };


//# sourceURL=stack.ts