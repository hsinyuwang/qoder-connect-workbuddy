import { readFile } from 'node:fs/promises';
import { extname, isAbsolute, resolve as resolvePath } from 'node:path';
import { WorkBuddyNoAccountError, WorkBuddyPoolExhaustedError, WorkBuddyStack } from './stack.js';
import { CompletionCollector, openAiErrorBody } from './gateway.js';
import { RecoveryStream, gateForBody } from './recovery-stream.js';
import { createWorkBuddySearchProvider } from './web-search.js';
import { IMAGE_TAG_IMAGE_TO_IMAGE, IMAGE_TAG_TEXT_TO_IMAGE, VIDEO_TAG_IMAGE_TO_VIDEO, VIDEO_TAG_TEXT_TO_VIDEO, pickMediaModel } from './image-gen.js';
import { preferredAccountName } from './auth.js';
import { prepareChatBody } from './upstream.js';
export class OpError extends Error {
    code;
    status;
    constructor(message, code, status = 500){
        super(message);
        this.name = 'OpError';
        this.code = code;
        this.status = status;
    }
}
export function createStacks(config, logger, overrides) {
    const make = (region)=>new WorkBuddyStack({
            region,
            logger,
            request: config.request,
            earlyRefreshEnabled: ()=>config.regions[region].refreshCredentials !== false,
            regionConfig: config.regions[region],
            catalogTtlMs: config.catalog.ttlMs,
            ...overrides?.[region]
        });
    return {
        cn: make('cn'),
        global: make('global')
    };
}
const configByStacks = new WeakMap();
export const REGIONS = [
    'cn',
    'global'
];
function logSink(logger) {
    return logger ?? {
        warn: ()=>undefined,
        error: ()=>undefined
    };
}
export async function pickStack(config, stacks, region, model) {
    const forced = normalizeRegion(region);
    if (forced !== undefined) {
        if (config.regions[forced].enabled === false) throw new OpError(`region ${forced} is disabled in the plugin config`, 'region_disabled', 400);
        return stacks[forced];
    }
    if (model !== undefined && model.startsWith('global/')) return stacks.global;
    if (model !== undefined && model.startsWith('cn/')) return stacks.cn;
    if (config.defaultRegion !== 'auto') {
        if (config.regions[config.defaultRegion].enabled !== false) return stacks[config.defaultRegion];
    }
    for (const candidate of REGIONS){
        if (config.regions[candidate].enabled === false) continue;
        try {
            if ((await stacks[candidate].accounts()).length > 0) return stacks[candidate];
        } catch  {}
    }
    throw new OpError('no signed-in WorkBuddy account is available in any region', 'not_signed_in', 401);
}
export function normalizeRegion(region) {
    if (region === undefined) return undefined;
    const value = region.trim().toLowerCase();
    if (value === 'cn' || value === 'china' || value === '国内' || value === '国内版') return 'cn';
    if (value === 'global' || value === 'intl' || value === 'international' || value === '国际' || value === '国际版') return 'global';
    if (value === '' || value === 'auto') return undefined;
    throw new OpError(`unknown region "${region}" (expected cn | global | auto)`, 'invalid_args', 400);
}
export function stripRegionPrefix(model) {
    if (model.startsWith('global/')) return {
        region: 'global',
        upstreamId: model.slice('global/'.length)
    };
    if (model.startsWith('cn/')) return {
        region: 'cn',
        upstreamId: model.slice('cn/'.length)
    };
    return {
        upstreamId: model
    };
}
const MIME_BY_EXT = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.pdf': 'application/pdf',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4'
};
export async function toDataUrl(input) {
    const value = input.trim();
    if (/^https?:\/\//iu.test(value) || value.startsWith('data:')) return value;
    const path = isAbsolute(value) ? value : resolvePath(process.cwd(), value);
    const mime = MIME_BY_EXT[extname(path).toLowerCase()] ?? 'application/octet-stream';
    const bytes = await readFile(path);
    return `data:${mime};base64,${bytes.toString('base64')}`;
}
export function defaultModelFor(stack) {
    const models = stack.models();
    if (models.length === 0) return undefined;
    const preferredId = 'deepseek-v4.1-flash';
    const preferred = models.find((model)=>model.id === preferredId);
    if (preferred !== undefined) return preferred.id;
    const free = models.filter((model)=>model.creditMultiplier === 0).sort((a, b)=>b.contextWindow - a.contextWindow)[0];
    return (free ?? models[0])?.id;
}
export async function ask(config, stacks, logger, params) {
    if (typeof params.prompt !== 'string' || params.prompt.trim() === '') {
        throw new OpError('prompt is required', 'invalid_args', 400);
    }
    const prefix = params.model === undefined ? undefined : stripRegionPrefix(params.model);
    const stack = await pickStack(config, stacks, params.region ?? prefix?.region, params.model);
    await stack.ensureCatalog();
    const requestedId = prefix?.upstreamId;
    const modelId = requestedId === undefined || requestedId === '' ? defaultModelFor(stack) : requestedId;
    if (modelId === undefined) {
        throw new OpError(`no WorkBuddy model is available for the ${stack.region} region`, 'no_model', 400);
    }
    if (!stack.models().some((model)=>model.id === modelId) && requestedId !== undefined) {}
    const images = params.images ?? [];
    let userContent = params.prompt;
    if (images.length > 0) {
        const parts = [
            {
                type: 'text',
                text: params.prompt
            }
        ];
        for (const image of images){
            parts.push({
                type: 'image_url',
                image_url: {
                    url: await toDataUrl(image)
                }
            });
        }
        userContent = parts;
    }
    const messages = [];
    if (params.system !== undefined && params.system !== '') messages.push({
        role: 'system',
        content: params.system
    });
    messages.push({
        role: 'user',
        content: userContent
    });
    const body = {
        model: modelId,
        stream: true,
        messages
    };
    if (typeof params.max_tokens === 'number' && params.max_tokens > 0) body['max_tokens'] = params.max_tokens;
    if (typeof params.temperature === 'number' && Number.isFinite(params.temperature)) body['temperature'] = params.temperature;
    if (typeof params.reasoning_effort === 'string' && params.reasoning_effort !== '') body['reasoning_effort'] = params.reasoning_effort;
    const prepared = prepareChatBody(JSON.stringify(body), {});
    const timeoutMs = Math.min(Math.max(params.timeout_ms ?? 180_000, 5_000), 30 * 60_000);
    const controller = new AbortController();
    const timer = setTimeout(()=>controller.abort(), timeoutMs);
    timer.unref?.();
    try {
        const outcome = await stack.chat(prepared, modelId, controller.signal);
        if (!outcome.ok) {
            const { result } = outcome;
            throw new OpError(`WorkBuddy upstream failed: ${result.kind} (http ${result.status}): ${result.message.slice(0, 500)}`, result.kind, result.status === 429 ? 429 : 502);
        }
        const collector = new CompletionCollector();
        const writer = new RecoveryStream(collector, gateForBody(prepared), {
            warn: (message)=>logger?.warn(`qoder-connect-workbuddy: ${message}`)
        }, undefined, undefined, (credit)=>logger?.info?.(`qoder-connect-workbuddy: credit=${credit}`));
        await writer.consume(outcome.response.body);
        writer.finish();
        const completion = collector.toCompletion(modelId);
        const choice = completion['choices'][0] ?? {};
        const message = choice['message'] ?? {};
        const usage = completion['usage'];
        const credit = typeof usage?.['credit'] === 'number' ? usage['credit'] : undefined;
        const content = typeof message['content'] === 'string' ? message['content'] : '';
        return {
            region: stack.region,
            model: modelId,
            account: {
                id: outcome.accountId,
                name: preferredAccountName(outcome.credential) || outcome.accountId.slice(0, 8)
            },
            content,
            ...typeof message['reasoning_content'] === 'string' && message['reasoning_content'] !== '' ? {
                reasoning_content: message['reasoning_content']
            } : {},
            ...message['tool_calls'] === undefined ? {} : {
                tool_calls: message['tool_calls']
            },
            ...usage === undefined ? {} : {
                usage
            },
            ...credit === undefined ? {} : {
                credits_consumed: credit
            },
            ...typeof choice['finish_reason'] === 'string' ? {
                finish_reason: choice['finish_reason']
            } : {}
        };
    } finally{
        clearTimeout(timer);
    }
}
export async function webSearch(config, stacks, logger, params) {
    if (typeof params.query !== 'string' || params.query.trim() === '') {
        throw new OpError('query is required', 'invalid_args', 400);
    }
    const stack = await pickStack(config, stacks, params.region);
    const provider = createWorkBuddySearchProvider({
        resolveCredential: async ()=>stack.resolveCredential(),
        refreshToken: async (credential)=>{
            await stack.store.renewCredentialForUse(credential, 'session-dead');
            return stack.resolveCredential();
        },
        agentic: ()=>params.mode === 'agentic',
        maxContentChars: ()=>30_000,
        logger: logSink(logger)
    });
    let result;
    try {
        result = await provider.search({
            query: params.query,
            maxResults: params.max_results
        });
    } catch (error) {
        throw new OpError(error instanceof Error ? error.message : String(error), 'search_failed', 502);
    }
    return {
        region: stack.region,
        query: params.query,
        ...result.content === undefined ? {} : {
            content: result.content
        },
        sources: result.sources,
        truncated: result.truncated
    };
}
export async function generateImage(config, stacks, params) {
    if (typeof params.prompt !== 'string' || params.prompt.trim() === '') {
        throw new OpError('prompt is required', 'invalid_args', 400);
    }
    const stack = await pickStack(config, stacks, params.region);
    const credential = await stack.resolveCredential();
    const media = await stack.client.fetchMediaModels(credential).catch(()=>{
        throw new OpError('could not read the WorkBuddy media model catalog', 'no_media_catalog', 502);
    });
    const editing = (params.images?.length ?? 0) > 0;
    const tag = editing ? IMAGE_TAG_IMAGE_TO_IMAGE : IMAGE_TAG_TEXT_TO_IMAGE;
    const model = pickMediaModel(media, params.model, tag);
    try {
        const outcome = editing ? await stack.client.editImage(credential, {
            model: model.id,
            prompt: params.prompt,
            ...params.size === undefined ? {} : {
                size: params.size
            },
            image: await Promise.all((params.images ?? []).map(toDataUrl)),
            ...params.input_fidelity === undefined ? {} : {
                inputFidelity: params.input_fidelity
            }
        }) : await stack.client.generateImage(credential, {
            model: model.id,
            prompt: params.prompt,
            ...params.size === undefined ? {} : {
                size: params.size
            }
        });
        return {
            region: stack.region,
            model: model.id,
            ...outcome.url === undefined ? {} : {
                url: outcome.url
            },
            ...outcome.b64 === undefined ? {} : {
                b64: outcome.b64
            },
            ...outcome.credit === undefined ? {} : {
                credit: outcome.credit
            },
            account: {
                id: 'pool',
                name: preferredAccountName(credential) || 'account'
            }
        };
    } catch (error) {
        throw new OpError(error instanceof Error ? error.message : String(error), 'image_failed', 502);
    }
}
export async function generateVideo(config, stacks, params) {
    if (typeof params.prompt !== 'string' || params.prompt.trim() === '') {
        throw new OpError('prompt is required', 'invalid_args', 400);
    }
    const stack = await pickStack(config, stacks, params.region);
    const credential = await stack.resolveCredential();
    const media = await stack.client.fetchMediaModels(credential).catch(()=>{
        throw new OpError('could not read the WorkBuddy media model catalog', 'no_media_catalog', 502);
    });
    const visual = params.image !== undefined || params.last_image !== undefined || (params.reference_images?.length ?? 0) > 0;
    const tag = visual ? VIDEO_TAG_IMAGE_TO_VIDEO : VIDEO_TAG_TEXT_TO_VIDEO;
    const model = pickMediaModel(media, params.model, tag);
    const controller = new AbortController();
    const timeoutMs = Math.min(Math.max(params.timeout_ms ?? 15 * 60_000, 10_000), 60 * 60_000);
    const timer = setTimeout(()=>controller.abort(), timeoutMs);
    timer.unref?.();
    try {
        const submission = await stack.client.submitVideo(credential, {
            model: model.id,
            prompt: params.prompt,
            seconds: params.seconds ?? 5,
            ...params.negative_prompt === undefined ? {} : {
                negativePrompt: params.negative_prompt
            },
            ...params.image === undefined ? {} : {
                image: await toDataUrl(params.image)
            },
            ...params.last_image === undefined ? {} : {
                lastImage: await toDataUrl(params.last_image)
            },
            ...params.reference_images === undefined ? {} : {
                referenceImages: await Promise.all(params.reference_images.map(toDataUrl))
            },
            ...params.resolution === undefined ? {} : {
                resolution: params.resolution
            },
            ...params.aspect_ratio === undefined ? {} : {
                aspectRatio: params.aspect_ratio
            },
            ...params.enable_audio === undefined ? {} : {
                enableAudio: params.enable_audio
            }
        }, controller.signal);
        const outcome = await stack.client.pollVideoTask(credential, submission.taskId, controller.signal);
        return {
            region: stack.region,
            model: model.id,
            task_id: submission.taskId,
            videos: [
                ...outcome.videos
            ],
            ...outcome.credit === undefined ? {} : {
                credit: outcome.credit
            },
            ...outcome.warnings === undefined || outcome.warnings.length === 0 ? {} : {
                warnings: [
                    ...outcome.warnings
                ]
            }
        };
    } catch (error) {
        throw new OpError(error instanceof Error ? error.message : String(error), 'video_failed', 502);
    } finally{
        clearTimeout(timer);
    }
}
export async function readAllCredits(config, stacks, regionFilter) {
    const only = normalizeRegion(regionFilter);
    const rows = [];
    for (const region of REGIONS){
        if (only !== undefined && region !== only) continue;
        if (config.regions[region].enabled === false) continue;
        let accounts;
        try {
            accounts = await stacks[region].accounts();
        } catch  {
            continue;
        }
        const results = await Promise.all(accounts.map(async (account)=>{
            const row = {
                region,
                accountId: account.id,
                name: account.name,
                selected: account.selected
            };
            try {
                const value = await stacks[region].creditsOf(account.id, true);
                if (value === undefined) {
                    row.error = 'credential unavailable';
                    return row;
                }
                row.credits = {
                    total: value.total,
                    expiringSoon: value.expiringSoon,
                    ...value.resettingSoon === undefined ? {} : {
                        resettingSoon: value.resettingSoon
                    },
                    ...value.nearestExpiryMs === undefined ? {} : {
                        nearestExpiryMs: value.nearestExpiryMs
                    },
                    packages: value.packages.map((pkg)=>({
                            ...pkg.packageName === undefined ? {} : {
                                name: pkg.packageName
                            },
                            remain: pkg.remain,
                            ...pkg.size === undefined ? {} : {
                                size: pkg.size
                            },
                            monthly: pkg.monthly,
                            ...pkg.expiresAtMs === undefined ? {} : {
                                expiresAtMs: pkg.expiresAtMs
                            },
                            ...pkg.refreshAtMs === undefined ? {} : {
                                refreshAtMs: pkg.refreshAtMs
                            }
                        }))
                };
            } catch (error) {
                row.error = error instanceof Error ? error.message : String(error);
            }
            return row;
        }));
        rows.push(...results);
    }
    return rows;
}
export async function checkin(config, stacks, options) {
    const only = normalizeRegion(options?.region);
    const out = [];
    for (const region of REGIONS){
        if (only !== undefined && region !== only) continue;
        if (config.regions[region].enabled === false) continue;
        const accounts = await stacks[region].accounts();
        for (const account of accounts){
            if (options?.account_id !== undefined && !account.id.startsWith(options.account_id)) continue;
            const row = {
                region,
                accountId: account.id,
                name: account.name,
                enterprise: account.enterprise
            };
            if (account.enterprise) {
                row.error = 'enterprise accounts have no consumer daily check-in';
                out.push(row);
                continue;
            }
            const credential = await stacks[region].store.credentialForUse(account.id, 'on-demand').catch(()=>undefined) ?? await stacks[region].credentialFor(account.id);
            if (credential === undefined) {
                row.error = 'credential unavailable';
                out.push(row);
                continue;
            }
            try {
                const status = await stacks[region].client.fetchCheckinStatus(credential);
                row.status = {
                    ...status
                };
                await stacks[region].recordCheckinStatus(account.id, status.todayCheckedIn ? 'checked-in' : 'not-checked-in');
                if (options?.claim === true && !status.todayCheckedIn) {
                    const claim = await stacks[region].client.claimDailyCheckin(credential);
                    row.claim = {
                        ...claim
                    };
                    await stacks[region].recordCheckinStatus(account.id, 'checked-in');
                }
            } catch (error) {
                row.error = error instanceof Error ? error.message : String(error);
            }
            out.push(row);
        }
    }
    return out;
}
export async function benefits(config, stacks, options) {
    const only = normalizeRegion(options?.region);
    const out = [];
    for (const region of REGIONS){
        if (only !== undefined && region !== only) continue;
        if (config.regions[region].enabled === false) continue;
        const accounts = await stacks[region].accounts();
        for (const account of accounts){
            if (account.enterprise) continue;
            const credential = await stacks[region].store.credentialForUse(account.id, 'on-demand').catch(()=>undefined) ?? await stacks[region].credentialFor(account.id);
            if (credential === undefined) continue;
            try {
                const list = await stacks[region].client.fetchBenefits(credential);
                const claimed = [];
                if (options?.claim === true) {
                    for (const benefit of list){
                        if (benefit.active && !benefit.claimed) {
                            await stacks[region].client.claimBenefit(credential, benefit.kind);
                            claimed.push(benefit.kind);
                        }
                    }
                }
                out.push({
                    region,
                    accountId: account.id,
                    name: account.name,
                    benefits: list.map((benefit)=>({
                            ...benefit
                        })),
                    ...claimed.length === 0 ? {} : {
                        claimed
                    }
                });
            } catch (error) {
                out.push({
                    region,
                    accountId: account.id,
                    name: account.name,
                    error: error instanceof Error ? error.message : String(error)
                });
            }
        }
    }
    return out;
}
export { WorkBuddyNoAccountError, WorkBuddyPoolExhaustedError, openAiErrorBody };


//# sourceURL=ops.ts