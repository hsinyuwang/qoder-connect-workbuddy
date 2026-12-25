import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { configPath, loadConfig } from './config.js';
import { KIND_STATUS, WorkBuddyNoAccountError, WorkBuddyPoolExhaustedError, modelDisplayName } from './stack.js';
import { gateForBody, RecoveryStream } from './recovery-stream.js';
import { startAutomationScheduler } from './automation.js';
import { prepareChatBody, rewriteSessionTitleModel } from './upstream.js';
const REQUEST_BODY_LIMIT = 64 * 1024 * 1024;
const CATALOG_WAIT_MS = 8_000;
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function writeJson(res, status, body, headers) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(text)),
        ...headers
    });
    res.end(text);
}
export function openAiErrorBody(message, type, code) {
    return {
        error: {
            message,
            type,
            param: null,
            ...code === undefined ? {} : {
                code
            }
        }
    };
}
function writeError(res, status, message, type, code, headers) {
    writeJson(res, status, openAiErrorBody(message, type, code), headers);
}
export function tokenMatches(header, apiKey) {
    if (apiKey === '' || header === undefined) return false;
    const raw = Array.isArray(header) ? header[0] : header;
    if (raw === undefined) return false;
    const value = raw.trim();
    const presented = value.toLowerCase().startsWith('bearer ') ? value.slice(7).trim() : value;
    const a = Buffer.from(presented, 'utf8');
    const b = Buffer.from(apiKey, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
}
export function canonicalModelId(region, upstreamModelId) {
    return region === 'global' ? `global/${upstreamModelId}` : upstreamModelId;
}
export function resolveModelTarget(requested, options) {
    const trimmed = requested.trim();
    if (trimmed === '') return undefined;
    if (trimmed.startsWith('global/')) {
        const id = trimmed.slice('global/'.length);
        return id === '' ? undefined : {
            region: 'global',
            upstreamModelId: id,
            canonicalId: trimmed
        };
    }
    if (trimmed.startsWith('cn/')) {
        const id = trimmed.slice('cn/'.length);
        return id === '' ? undefined : {
            region: 'cn',
            upstreamModelId: id,
            canonicalId: trimmed
        };
    }
    const { config, regionHasAccounts, modelIdsInRegion } = options;
    const usable = (region)=>config.regions[region].enabled !== false && regionHasAccounts[region];
    const preferred = config.defaultRegion;
    if (preferred !== 'auto') {
        if (usable(preferred) && modelIdsInRegion(preferred, trimmed)) {
            return {
                region: preferred,
                upstreamModelId: trimmed,
                canonicalId: canonicalModelId(preferred, trimmed)
            };
        }
        const other = preferred === 'cn' ? 'global' : 'cn';
        if (usable(other) && modelIdsInRegion(other, trimmed)) {
            return {
                region: other,
                upstreamModelId: trimmed,
                canonicalId: canonicalModelId(other, trimmed)
            };
        }
        return undefined;
    }
    const cnKnown = usable('cn') && modelIdsInRegion('cn', trimmed);
    const globalKnown = usable('global') && modelIdsInRegion('global', trimmed);
    if (cnKnown) return {
        region: 'cn',
        upstreamModelId: trimmed,
        canonicalId: trimmed
    };
    if (globalKnown) return {
        region: 'global',
        upstreamModelId: trimmed,
        canonicalId: canonicalModelId('global', trimmed)
    };
    return undefined;
}
function readBody(req) {
    return new Promise((resolve, reject)=>{
        const chunks = [];
        let size = 0;
        req.on('data', (chunk)=>{
            size += chunk.length;
            if (size > REQUEST_BODY_LIMIT) {
                reject(Object.assign(new Error('request body too large'), {
                    code: 'BODY_TOO_LARGE'
                }));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', ()=>resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}
function delay(ms) {
    return new Promise((resolve)=>{
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
    });
}
export function requestHasImages(body) {
    const messages = body['messages'];
    if (!Array.isArray(messages)) return false;
    for (const message of messages){
        if (!isRecord(message)) continue;
        const content = message['content'];
        if (!Array.isArray(content)) continue;
        for (const part of content){
            if (!isRecord(part)) continue;
            const type = typeof part['type'] === 'string' ? part['type'].toLowerCase() : '';
            if (type === 'image_url' || type === 'image' || type === 'input_image') return true;
            if (part['image_url'] !== undefined) return true;
        }
    }
    return false;
}
export class CompletionCollector {
    writable = true;
    carry = '';
    frames = [];
    decoder = new TextDecoder('utf-8');
    done = false;
    write(chunk) {
        this.carry += chunk;
        for(;;){
            const match = /\r?\n\r?\n/u.exec(this.carry);
            if (match === null) break;
            const frame = this.carry.slice(0, match.index);
            this.carry = this.carry.slice(match.index + match[0].length);
            this.consumeFrame(frame);
        }
    }
    end() {
        if (this.carry.trim() !== '') {
            this.consumeFrame(this.carry);
            this.carry = '';
        }
    }
    consumeFrame(frame) {
        let payload;
        for (const line of frame.split('\n')){
            const trimmed = line.trimEnd();
            if (trimmed.startsWith('data:')) {
                payload = trimmed.slice('data:'.length).trim();
                break;
            }
        }
        if (payload === undefined) return;
        if (payload === '[DONE]') {
            this.done = true;
            return;
        }
        try {
            const parsed = JSON.parse(payload);
            if (isRecord(parsed)) this.frames.push(parsed);
        } catch  {}
    }
    toCompletion(requestedModel) {
        this.decoder.decode();
        let id = '';
        let created = 0;
        let model = requestedModel;
        let content = '';
        let reasoning = '';
        let finishReason;
        let usage;
        const toolCalls = new Map();
        for (const chunk of this.frames){
            if (typeof chunk['id'] === 'string' && id === '') id = chunk['id'];
            if (typeof chunk['created'] === 'number' && created === 0) created = chunk['created'];
            if (typeof chunk['model'] === 'string' && chunk['model'] !== '') model = chunk['model'];
            const usageRaw = chunk['usage'];
            if (isRecord(usageRaw)) usage = usageRaw;
            const choices = chunk['choices'];
            const choice = Array.isArray(choices) ? choices[0] : undefined;
            if (!isRecord(choice)) continue;
            const delta = isRecord(choice['delta']) ? choice['delta'] : {};
            if (typeof delta['content'] === 'string') content += delta['content'];
            for (const key of [
                'reasoning_content',
                'reasoning',
                'reasoning_text'
            ]){
                const value = delta[key];
                if (typeof value === 'string' && value !== '') reasoning += value;
            }
            const calls = delta['tool_calls'];
            if (Array.isArray(calls)) {
                for (const call of calls){
                    if (!isRecord(call)) continue;
                    const index = typeof call['index'] === 'number' ? call['index'] : toolCalls.size;
                    const entry = toolCalls.get(index) ?? {
                        id: '',
                        type: 'function',
                        function: {
                            name: '',
                            arguments: ''
                        }
                    };
                    if (typeof call['id'] === 'string' && call['id'] !== '') entry.id = call['id'];
                    if (typeof call['type'] === 'string' && call['type'] !== '') entry.type = call['type'];
                    const fn = call['function'];
                    if (isRecord(fn)) {
                        if (typeof fn['name'] === 'string') entry.function.name += fn['name'];
                        if (typeof fn['arguments'] === 'string') entry.function.arguments += fn['arguments'];
                        else if (isRecord(fn['arguments'])) entry.function.arguments += JSON.stringify(fn['arguments']);
                    }
                    toolCalls.set(index, entry);
                }
                for (const [index, entry] of toolCalls){
                    if (entry.id === '') entry.id = `call_${index}_${Date.now().toString(36)}`;
                }
            }
            const reason = choice['finish_reason'];
            if (typeof reason === 'string' && reason !== '') finishReason = reason;
        }
        const message = {
            role: 'assistant',
            content: content === '' && toolCalls.size > 0 ? null : content
        };
        if (reasoning !== '') message['reasoning_content'] = reasoning;
        if (toolCalls.size > 0) {
            message['tool_calls'] = [
                ...toolCalls.entries()
            ].sort(([left], [right])=>left - right).map(([, entry])=>entry);
        }
        const effectiveFinish = toolCalls.size > 0 && (finishReason === undefined || finishReason === 'stop') ? 'tool_calls' : finishReason ?? (toolCalls.size > 0 ? 'tool_calls' : 'stop');
        const completion = {
            id: id === '' ? `chatcmpl-${Date.now().toString(36)}` : id,
            object: 'chat.completion',
            created: created === 0 ? Math.floor(Date.now() / 1000) : created,
            model,
            choices: [
                {
                    index: 0,
                    message,
                    finish_reason: effectiveFinish
                }
            ]
        };
        if (usage !== undefined) {
            completion['usage'] = usage;
        }
        return completion;
    }
    framesSeen() {
        return this.frames.length;
    }
    sawDone() {
        return this.done;
    }
}
function responseSink(res) {
    return {
        write (chunk) {
            if (!res.destroyed && !res.writableEnded) res.write(chunk);
        },
        end () {
            if (!res.writableEnded) res.end();
        },
        get writable () {
            return !res.destroyed && !res.writableEnded;
        }
    };
}
export async function startGateway(options) {
    const { config, stacks } = options;
    const logger = options.logger ?? {
        warn: ()=>undefined,
        error: ()=>undefined
    };
    const host = options.host ?? config.gateway.host;
    const port = options.port ?? config.gateway.port;
    const startedAt = Date.now();
    let lastConfigMtimeMs = 0;
    try {
        lastConfigMtimeMs = (await stat(configPath())).mtimeMs;
    } catch  {
        lastConfigMtimeMs = 0;
    }
    async function refreshConfig() {
        let mtimeMs;
        try {
            mtimeMs = (await stat(configPath())).mtimeMs;
        } catch  {
            return;
        }
        if (mtimeMs === lastConfigMtimeMs) return;
        lastConfigMtimeMs = mtimeMs;
        try {
            const fresh = await loadConfig({
                ensureApiKey: false
            });
            if (fresh.gateway.apiKey === '') fresh.gateway.apiKey = config.gateway.apiKey;
            config.gateway.apiKey = fresh.gateway.apiKey;
            config.gateway.autoStart = fresh.gateway.autoStart;
            config.defaultRegion = fresh.defaultRegion;
            config.regions = fresh.regions;
            config.pool = fresh.pool;
            config.accounts = fresh.accounts;
            config.request = fresh.request;
            config.catalog = fresh.catalog;
            for (const region of [
                'cn',
                'global'
            ]){
                stacks[region].applyRegionConfig(fresh.regions[region]);
                stacks[region].selectAccount(fresh.regions[region].accountId);
            }
        } catch  {}
    }
    async function regionAvailability() {
        const out = {
            cn: false,
            global: false
        };
        await Promise.all([
            'cn',
            'global'
        ].map(async (region)=>{
            if (config.regions[region].enabled === false) return;
            try {
                out[region] = (await stacks[region].accounts()).length > 0;
            } catch  {
                out[region] = false;
            }
        }));
        return out;
    }
    async function listAllModels() {
        const available = await regionAvailability();
        await Promise.race([
            Promise.all([
                'cn',
                'global'
            ].map(async (region)=>{
                if (!available[region]) return;
                await stacks[region].ensureCatalog();
            })),
            delay(CATALOG_WAIT_MS)
        ]);
        const rows = [];
        for (const region of [
            'cn',
            'global'
        ]){
            if (!available[region]) continue;
            for (const model of stacks[region].models()){
                rows.push({
                    ...model,
                    gatewayId: canonicalModelId(region, model.id),
                    ownedBy: region === 'cn' ? 'workbuddy' : 'workbuddy-global'
                });
            }
        }
        return rows;
    }
    function authorized(req) {
        const header = req.headers['authorization'] ?? req.headers['x-api-key'];
        return tokenMatches(header, config.gateway.apiKey);
    }
    async function handleModelList(res) {
        const rows = await listAllModels();
        writeJson(res, 200, {
            object: 'list',
            data: rows.map((row)=>({
                    id: row.gatewayId,
                    object: 'model',
                    created: 0,
                    owned_by: row.ownedBy,
                    name: row.displayName,
                    context_window: row.contextWindow,
                    max_output_tokens: row.maxTokens,
                    ...row.creditMultiplier === undefined ? {} : {
                        credit_multiplier: row.creditMultiplier
                    },
                    supports_images: row.supportsImages,
                    supports_tools: row.supportsToolCall,
                    region: row.region
                }))
        });
    }
    async function handleChatCompletions(req, res) {
        const controller = new AbortController();
        res.on('close', ()=>{
            if (!res.writableEnded) controller.abort();
        });
        let raw;
        try {
            raw = (await readBody(req)).toString('utf8');
        } catch (error) {
            if (error?.code === 'BODY_TOO_LARGE') {
                writeError(res, 413, 'request body exceeds the local 64 MiB limit', 'invalid_request_error', 'request_too_large');
            } else {
                writeError(res, 400, `could not read request body: ${String(error)}`, 'invalid_request_error');
            }
            return;
        }
        let parsedBody;
        try {
            parsedBody = JSON.parse(raw);
        } catch  {
            writeError(res, 400, 'request body is not valid JSON', 'invalid_request_error');
            return;
        }
        if (!isRecord(parsedBody)) {
            writeError(res, 400, 'request body must be a JSON object', 'invalid_request_error');
            return;
        }
        const requestedModel = typeof parsedBody['model'] === 'string' ? parsedBody['model'] : '';
        if (requestedModel === '') {
            writeError(res, 400, 'missing required field: model', 'invalid_request_error');
            return;
        }
        const streaming = parsedBody['stream'] === true;
        const available = await regionAvailability();
        const modelIdsInRegion = (region, modelId)=>stacks[region].catalog.current().some((model)=>model.id === modelId);
        const target = resolveModelTarget(requestedModel, {
            config,
            regionHasAccounts: available,
            modelIdsInRegion
        });
        if (target === undefined) {
            const known = [
                ...stacks.cn.models(),
                ...stacks.global.models()
            ];
            writeError(res, 404, `model "${requestedModel}" is not offered by any signed-in WorkBuddy region. Available: ${known.map((model)=>canonicalModelId(model.region, model.id)).join(', ') || '(none)'}`, 'invalid_request_error', 'model_not_found');
            return;
        }
        const stack = stacks[target.region];
        if (!available[target.region]) {
            writeError(res, 401, `no WorkBuddy account is signed in for the ${target.region} region`, 'not_signed_in', 'not_signed_in');
            return;
        }
        const bodyForUpstream = {
            ...parsedBody,
            model: target.upstreamModelId
        };
        if (requestHasImages(parsedBody) && !stack.imageInputAllowed(target.upstreamModelId)) {
            writeError(res, 400, `image input is disabled for model "${requestedModel}" (enable its 图片 checkbox in the WorkBuddy panel or remove image parts)`, 'invalid_request_error', 'image_input_disabled');
            return;
        }
        let prepared = prepareChatBody(JSON.stringify(bodyForUpstream), {
            keepPromptLast: config.request.keepPromptLast
        });
        if (config.request.sessionTitleModel) {
            prepared = rewriteSessionTitleModel(prepared, {
                enabled: true
            });
        }
        let outcome;
        try {
            outcome = await stack.chat(prepared, target.upstreamModelId, controller.signal);
        } catch (error) {
            if (error instanceof WorkBuddyNoAccountError) {
                writeError(res, 401, error.message, 'not_signed_in', error.code);
            } else if (error instanceof WorkBuddyPoolExhaustedError) {
                writeError(res, 503, error.message, 'pool_exhausted', error.code);
            } else {
                logger.error(`qoder-connect-workbuddy: gateway chat failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
                writeError(res, 500, error instanceof Error ? error.message : String(error), 'internal_error');
            }
            return;
        }
        if (controller.signal.aborted) return;
        if (!outcome.ok) {
            const { result } = outcome;
            const status = KIND_STATUS[result.kind] ?? 502;
            const note = outcome.attempts > 1 ? `（已尝试 ${outcome.attempts} 个账号）` : '';
            const message = `WorkBuddy upstream failed: ${result.kind} (http ${result.status})${note}: ${result.message.slice(0, 500)}`;
            const headers = {};
            if (result.kind === 'soft_rate' && result.retryAfter !== undefined && result.retryAfter !== null && result.retryAfter !== '') {
                headers['Retry-After'] = result.retryAfter;
            }
            writeError(res, status, message, result.kind, result.kind === 'soft_rate' ? 429 : undefined, headers);
            return;
        }
        await relaySuccess(outcome, {
            res,
            stack,
            prepared,
            streaming,
            requestedModel,
            upstreamModelId: target.upstreamModelId,
            controller,
            logger
        });
    }
    async function relaySuccess(outcome, context) {
        const { res, stack, prepared, streaming, requestedModel, upstreamModelId, controller, logger: log } = context;
        const gate = gateForBody(prepared);
        const notice = stack.failoverNotice(outcome);
        const onCredit = (credit)=>{
            stack.noteCredit(upstreamModelId, credit);
            log.info?.(`qoder-connect-workbuddy: upstream reported credit=${credit}`);
        };
        if (!streaming) {
            const collector = new CompletionCollector();
            const writer = new RecoveryStream(collector, gate, {
                warn: (message, error)=>log.warn(`${message} ${error === undefined ? '' : String(error)}`)
            }, undefined, undefined, onCredit);
            await writer.consume(outcome.response.body);
            if (gate !== undefined && !writer.delivered && writer.residueSeen && !controller.signal.aborted) {
                log.warn('qoder-connect-workbuddy: the turn produced tool-call markup only; retrying it once');
                try {
                    const retry = await stack.chat(prepared, upstreamModelId, controller.signal);
                    if (retry.ok) {
                        writer.discard();
                        const retried = new RecoveryStream(collector, gate, {
                            warn: (message, error)=>log.warn(`${message} ${error === undefined ? '' : String(error)}`)
                        }, undefined, undefined, onCredit);
                        await retried.consume(retry.response.body);
                        retried.finish();
                        writeJson(res, 200, collector.toCompletion(requestedModel));
                        return;
                    }
                } catch  {}
            }
            writer.finish();
            writeJson(res, 200, collector.toCompletion(requestedModel));
            return;
        }
        res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no'
        });
        const sink = responseSink(res);
        const writer = new RecoveryStream(sink, gate, {
            warn: (message, error)=>log.warn(`${message} ${error === undefined ? '' : String(error)}`)
        }, notice, undefined, onCredit);
        await writer.consume(outcome.response.body);
        if (gate !== undefined && !writer.delivered && writer.residueSeen && !controller.signal.aborted) {
            log.warn('qoder-connect-workbuddy: the turn produced tool-call markup only; retrying it once');
            try {
                const retry = await stack.chat(prepared, upstreamModelId, controller.signal);
                if (retry.ok) {
                    writer.discard();
                    const retried = new RecoveryStream(sink, gate, {
                        warn: (message, error)=>log.warn(`${message} ${error === undefined ? '' : String(error)}`)
                    }, undefined, undefined, onCredit);
                    await retried.consume(retry.response.body);
                    retried.finish();
                    return;
                }
            } catch  {}
        }
        writer.finish();
    }
    const server = createServer((req, res)=>{
        void (async ()=>{
            try {
                await refreshConfig();
                const method = req.method ?? 'GET';
                const url = new URL(req.url ?? '/', 'http://127.0.0.1');
                const path = url.pathname;
                if (method === 'GET' && (path === '/health' || path === '/')) {
                    const available = await regionAvailability();
                    writeJson(res, 200, {
                        ok: true,
                        name: 'qoder-connect-workbuddy',
                        uptimeMs: Date.now() - startedAt,
                        regions: {
                            cn: {
                                enabled: config.regions.cn.enabled !== false,
                                accounts: available.cn,
                                models: stacks.cn.models().length
                            },
                            global: {
                                enabled: config.regions.global.enabled !== false,
                                accounts: available.global,
                                models: stacks.global.models().length
                            }
                        }
                    });
                    return;
                }
                if (method === 'GET' && path === '/stats') {
                    if (!authorized(req)) {
                        writeError(res, 401, 'invalid or missing local API key (Authorization: Bearer <key>)', 'invalid_request_error', 'invalid_api_key');
                        return;
                    }
                    const regionStats = (region)=>{
                        const s = stacks[region].stats;
                        return {
                            stats: {
                                requests: s.requests,
                                successes: s.successes,
                                failures: s.failures,
                                failovers: s.failovers,
                                credits: Math.round(s.credits * 1e6) / 1e6,
                                byModel: [
                                    ...s.byModel.entries()
                                ].map(([modelId, row])=>({
                                        modelId,
                                        requests: row.requests,
                                        credits: Math.round(row.credits * 1e6) / 1e6
                                    }))
                            },
                            probes: stacks[region].probesList()
                        };
                    };
                    writeJson(res, 200, {
                        name: 'qoder-connect-workbuddy',
                        uptimeMs: Date.now() - startedAt,
                        nowMs: Date.now(),
                        regions: {
                            cn: regionStats('cn'),
                            global: regionStats('global')
                        }
                    });
                    return;
                }
                if (method === 'POST' && path === '/cooldowns/clear') {
                    if (!authorized(req)) {
                        writeError(res, 401, 'invalid or missing local API key (Authorization: Bearer <key>)', 'invalid_request_error', 'invalid_api_key');
                        return;
                    }
                    const regionParam = url.searchParams.get('region');
                    const targets = regionParam === 'cn' || regionParam === 'global' ? [
                        regionParam
                    ] : [
                        'cn',
                        'global'
                    ];
                    await Promise.all(targets.map((region)=>stacks[region].clearProbes()));
                    writeJson(res, 200, {
                        ok: true,
                        cleared: [
                            ...targets
                        ]
                    });
                    return;
                }
                if (!path.startsWith('/v1/')) {
                    writeError(res, 404, `no such route: ${method} ${path}`, 'not_found');
                    return;
                }
                if (!authorized(req)) {
                    writeError(res, 401, 'invalid or missing local API key (Authorization: Bearer <key>)', 'invalid_request_error', 'invalid_api_key', {
                        'WWW-Authenticate': 'Bearer'
                    });
                    return;
                }
                if (method === 'GET' && (path === '/v1/models' || path === '/v1/models/')) {
                    await handleModelList(res);
                    return;
                }
                if (method === 'GET' && path.startsWith('/v1/models/')) {
                    const requested = decodeURIComponent(path.slice('/v1/models/'.length));
                    const rows = await listAllModels();
                    const row = rows.find((item)=>item.gatewayId === requested || item.id === requested);
                    if (row === undefined) {
                        writeError(res, 404, `model "${requested}" not found`, 'invalid_request_error', 'model_not_found');
                        return;
                    }
                    writeJson(res, 200, {
                        id: row.gatewayId,
                        object: 'model',
                        created: 0,
                        owned_by: row.ownedBy,
                        name: row.displayName,
                        context_window: row.contextWindow,
                        max_output_tokens: row.maxTokens,
                        ...row.creditMultiplier === undefined ? {} : {
                            credit_multiplier: row.creditMultiplier
                        },
                        supports_images: row.supportsImages,
                        supports_tools: row.supportsToolCall,
                        region: row.region
                    });
                    return;
                }
                if (method === 'POST' && (path === '/v1/chat/completions' || path === '/v1/chat/completions/')) {
                    await handleChatCompletions(req, res);
                    return;
                }
                writeError(res, 404, `no such route: ${method} ${path}`, 'not_found');
            } catch (error) {
                logger.error(`qoder-connect-workbuddy: gateway error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
                if (!res.headersSent) {
                    writeError(res, 500, error instanceof Error ? error.message : String(error), 'internal_error');
                } else if (!res.writableEnded) {
                    res.end();
                }
            }
        })();
    });
    server.requestTimeout = 0;
    server.timeout = 0;
    server.headersTimeout = 65_000;
    server.keepAliveTimeout = 65_000;
    await new Promise((resolve, reject)=>{
        const onError = (error)=>{
            server.off('listening', onListening);
            reject(error);
        };
        const onListening = ()=>{
            server.off('error', onError);
            resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
    });
    const address = server.address();
    const actualPort = address.port;
    const stopAutomation = startAutomationScheduler(config, stacks, logger);
    return {
        server,
        host,
        port: actualPort,
        baseUrl: `http://${host.includes(':') ? `[${host}]` : host}:${actualPort}/v1`,
        close () {
            stopAutomation();
            return new Promise((resolve)=>{
                server.close(()=>resolve());
                server.closeAllConnections?.();
            });
        }
    };
}
export { delay, modelDisplayName };


//# sourceURL=gateway.ts