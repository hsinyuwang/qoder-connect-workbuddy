/**
 * Local OpenAI-compatible gateway for Qoder's "Custom model" (OpenAI
 * Compatible -> Chat Completions API) settings.
 *
 *   Base URL : http://127.0.0.1:17890/v1
 *   API key  : config.gateway.apiKey   (printed by `qoder-connect-workbuddy serve`)
 *   Models   : see `GET /v1/models` or `qoder-connect-workbuddy models`
 *
 * Routes:
 *   GET  /health                liveness + per-region counts (no secrets)
 *   GET  /v1/models             OpenAI model list (CN plain id, global `global/<id>`)
 *   GET  /v1/models/<id>        one model
 *   POST /v1/chat/completions   streaming (SSE pass-through) or non-streaming JSON
 *
 * Loopback only + bearer token: this endpoint spends WorkBuddy credits.
 *
 * @module qoder-connect-workbuddy/gateway
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { stat } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { configPath, loadConfig, type QoderWorkBuddyConfig } from './config.ts'
import {
  KIND_STATUS,
  WorkBuddyNoAccountError,
  WorkBuddyPoolExhaustedError,
  modelDisplayName,
  type ChatSuccess,
  type StackLogger,
  type WorkBuddyStack,
} from './stack.ts'
import { gateForBody, RecoveryStream, type SseSink, type UpstreamUsage } from './recovery-stream.ts'
import { startAutomationScheduler } from './automation.ts'
import {
  prepareChatBody,
  rewriteSessionTitleModel,
  type WorkBuddyRegion,
} from './upstream.ts'
import type { RecoveryGate } from './dsml-recovery.ts'

/** Request body ceiling (mirrors the reference shim). */
const REQUEST_BODY_LIMIT = 64 * 1024 * 1024
/** Model-list refresh wait before answering from the fallback roster. */
const CATALOG_WAIT_MS = 8_000

export interface GatewayOptions {
  config: QoderWorkBuddyConfig
  stacks: Record<WorkBuddyRegion, WorkBuddyStack>
  logger?: StackLogger
  /** Test seams. */
  host?: string
  port?: number
}

export interface GatewayHandle {
  server: Server
  host: string
  port: number
  /** e.g. http://127.0.0.1:17890/v1 */
  baseUrl: string
  close(): Promise<void>
}

/** What a requested gateway model id maps to upstream. */
export interface ModelTarget {
  region: WorkBuddyRegion
  upstreamModelId: string
  /** The canonical id this request was addressed by (never the upstream id). */
  canonicalId: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function writeJson(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(text)),
    ...headers,
  })
  res.end(text)
}

/** OpenAI-shaped error body. */
export function openAiErrorBody(message: string, type: string, code?: string | number): Record<string, unknown> {
  return { error: { message, type, param: null, ...code === undefined ? {} : { code } } }
}

function writeError(res: ServerResponse, status: number, message: string, type: string, code?: string | number, headers?: Record<string, string>): void {
  writeJson(res, status, openAiErrorBody(message, type, code), headers)
}

/** Constant-time bearer token check. */
export function tokenMatches(header: string | string[] | undefined, apiKey: string): boolean {
  if (apiKey === '' || header === undefined) return false
  const raw = Array.isArray(header) ? header[0] : header
  if (raw === undefined) return false
  const value = raw.trim()
  const presented = value.toLowerCase().startsWith('bearer ') ? value.slice(7).trim() : value
  const a = Buffer.from(presented, 'utf8')
  const b = Buffer.from(apiKey, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** Region-prefixed canonical gateway id for one upstream model id. */
export function canonicalModelId(region: WorkBuddyRegion, upstreamModelId: string): string {
  return region === 'global' ? `global/${upstreamModelId}` : upstreamModelId
}

/**
 * Map a requested model id onto a region + upstream model id.
 *
 * - `global/<id>` always means the international region.
 * - `cn/<id>` always means the mainland region.
 * - a bare id: `defaultRegion` when the user pinned one, else CN when this
 *   region is enabled, signed in and knows the model (or when CN is simply the
 *   only region with accounts), otherwise global.
 */
export function resolveModelTarget(
  requested: string,
  options: {
    config: QoderWorkBuddyConfig
    regionHasAccounts: Record<WorkBuddyRegion, boolean>
    modelIdsInRegion: (region: WorkBuddyRegion, modelId: string) => boolean
  },
): ModelTarget | undefined {
  const trimmed = requested.trim()
  if (trimmed === '') return undefined
  if (trimmed.startsWith('global/')) {
    const id = trimmed.slice('global/'.length)
    return id === '' ? undefined : { region: 'global', upstreamModelId: id, canonicalId: trimmed }
  }
  if (trimmed.startsWith('cn/')) {
    const id = trimmed.slice('cn/'.length)
    return id === '' ? undefined : { region: 'cn', upstreamModelId: id, canonicalId: trimmed }
  }
  const { config, regionHasAccounts, modelIdsInRegion } = options
  const usable = (region: WorkBuddyRegion): boolean =>
    config.regions[region].enabled !== false && regionHasAccounts[region]
  const preferred = config.defaultRegion
  if (preferred !== 'auto') {
    if (usable(preferred) && modelIdsInRegion(preferred, trimmed)) {
      return { region: preferred, upstreamModelId: trimmed, canonicalId: canonicalModelId(preferred, trimmed) }
    }
    const other: WorkBuddyRegion = preferred === 'cn' ? 'global' : 'cn'
    if (usable(other) && modelIdsInRegion(other, trimmed)) {
      return { region: other, upstreamModelId: trimmed, canonicalId: canonicalModelId(other, trimmed) }
    }
    return undefined
  }
  // auto: a model known to exactly one usable region wins; when both know it,
  // CN first (its ids are the canonical bare ids).
  const cnKnown = usable('cn') && modelIdsInRegion('cn', trimmed)
  const globalKnown = usable('global') && modelIdsInRegion('global', trimmed)
  if (cnKnown) return { region: 'cn', upstreamModelId: trimmed, canonicalId: trimmed }
  if (globalKnown) return { region: 'global', upstreamModelId: trimmed, canonicalId: canonicalModelId('global', trimmed) }
  return undefined
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > REQUEST_BODY_LIMIT) {
        reject(Object.assign(new Error('request body too large'), { code: 'BODY_TOO_LARGE' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.() })
}

/** Whether an OpenAI chat body carries any image input part. */
export function requestHasImages(body: Record<string, unknown>): boolean {
  const messages = body['messages']
  if (!Array.isArray(messages)) return false
  for (const message of messages) {
    if (!isRecord(message)) continue
    const content = message['content']
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (!isRecord(part)) continue
      const type = typeof part['type'] === 'string' ? part['type'].toLowerCase() : ''
      if (type === 'image_url' || type === 'image' || type === 'input_image') return true
      if (part['image_url'] !== undefined) return true
    }
  }
  return false
}

/** Collect an SSE relay into one non-streaming `chat.completion` object. */
export class CompletionCollector implements SseSink {
  readonly writable = true
  private carry = ''
  private readonly frames: Record<string, unknown>[] = []
  private readonly decoder = new TextDecoder('utf-8')
  private done = false

  write(chunk: string): void {
    // RecoveryStream always hands over complete frames ending in a blank line,
    // but keep the carry logic anyway so a partial frame can never be parsed.
    this.carry += chunk
    for (;;) {
      const match = /\r?\n\r?\n/u.exec(this.carry)
      if (match === null) break
      const frame = this.carry.slice(0, match.index)
      this.carry = this.carry.slice(match.index + match[0].length)
      this.consumeFrame(frame)
    }
  }

  end(): void {
    if (this.carry.trim() !== '') {
      this.consumeFrame(this.carry)
      this.carry = ''
    }
  }

  private consumeFrame(frame: string): void {
    let payload: string | undefined
    for (const line of frame.split('\n')) {
      const trimmed = line.trimEnd()
      if (trimmed.startsWith('data:')) {
        payload = trimmed.slice('data:'.length).trim()
        break
      }
    }
    if (payload === undefined) return
    if (payload === '[DONE]') {
      this.done = true
      return
    }
    try {
      const parsed: unknown = JSON.parse(payload)
      if (isRecord(parsed)) this.frames.push(parsed)
    } catch {
      // unparsable frames are dropped, like downstream SSE clients do
    }
  }

  /** Build the final OpenAI chat.completion JSON. */
  toCompletion(requestedModel: string): Record<string, unknown> {
    this.decoder.decode()
    let id = ''
    let created = 0
    let model = requestedModel
    let content = ''
    let reasoning = ''
    let finishReason: string | undefined
    let usage: Record<string, unknown> | undefined
    const toolCalls = new Map<number, { id: string; type: string; function: { name: string; arguments: string } }>()

    for (const chunk of this.frames) {
      if (typeof chunk['id'] === 'string' && id === '') id = chunk['id']
      if (typeof chunk['created'] === 'number' && created === 0) created = chunk['created']
      if (typeof chunk['model'] === 'string' && chunk['model'] !== '') model = chunk['model']
      const usageRaw = chunk['usage']
      if (isRecord(usageRaw)) usage = usageRaw
      const choices = chunk['choices']
      const choice = Array.isArray(choices) ? choices[0] : undefined
      if (!isRecord(choice)) continue
      const delta = isRecord(choice['delta']) ? choice['delta'] : {}
      if (typeof delta['content'] === 'string') content += delta['content']
      for (const key of ['reasoning_content', 'reasoning', 'reasoning_text'] as const) {
        const value = delta[key]
        if (typeof value === 'string' && value !== '') reasoning += value
      }
      const calls = delta['tool_calls']
      if (Array.isArray(calls)) {
        for (const call of calls) {
          if (!isRecord(call)) continue
          const index = typeof call['index'] === 'number' ? call['index'] : toolCalls.size
          const entry = toolCalls.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
          if (typeof call['id'] === 'string' && call['id'] !== '') entry.id = call['id']
          if (typeof call['type'] === 'string' && call['type'] !== '') entry.type = call['type']
          const fn = call['function']
          if (isRecord(fn)) {
            if (typeof fn['name'] === 'string') entry.function.name += fn['name']
            if (typeof fn['arguments'] === 'string') entry.function.arguments += fn['arguments']
            else if (isRecord(fn['arguments'])) entry.function.arguments += JSON.stringify(fn['arguments'])
          }
          toolCalls.set(index, entry)
        }
        // Recovered calls arrive complete; give them an id when upstream sent none.
        for (const [index, entry] of toolCalls) {
          if (entry.id === '') entry.id = `call_${index}_${Date.now().toString(36)}`
        }
      }
      const reason = choice['finish_reason']
      if (typeof reason === 'string' && reason !== '') finishReason = reason
    }

    const message: Record<string, unknown> = { role: 'assistant', content: content === '' && toolCalls.size > 0 ? null : content }
    if (reasoning !== '') message['reasoning_content'] = reasoning
    if (toolCalls.size > 0) {
      message['tool_calls'] = [...toolCalls.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, entry]) => entry)
    }
    // A recovered tool call makes the turn a tool-call turn even when the
    // upstream's own trailing frame still says `stop` (the recovered
    // `finish_reason: tool_calls` frame is emitted before that trailing frame).
    const effectiveFinish = toolCalls.size > 0 && (finishReason === undefined || finishReason === 'stop')
      ? 'tool_calls'
      : finishReason ?? (toolCalls.size > 0 ? 'tool_calls' : 'stop')
    const completion: Record<string, unknown> = {
      id: id === '' ? `chatcmpl-${Date.now().toString(36)}` : id,
      object: 'chat.completion',
      created: created === 0 ? Math.floor(Date.now() / 1000) : created,
      model,
      choices: [{
        index: 0,
        message,
        finish_reason: effectiveFinish,
      }],
    }
    if (usage !== undefined) {
      completion['usage'] = usage
    }
    return completion
  }

  framesSeen(): number {
    return this.frames.length
  }

  sawDone(): boolean {
    return this.done
  }
}

/** Wrap a node ServerResponse as an SseSink. */
function responseSink(res: ServerResponse): SseSink {
  return {
    write(chunk: string): void {
      if (!res.destroyed && !res.writableEnded) res.write(chunk)
    },
    end(): void {
      if (!res.writableEnded) res.end()
    },
    get writable(): boolean {
      return !res.destroyed && !res.writableEnded
    },
  }
}

export async function startGateway(options: GatewayOptions): Promise<GatewayHandle> {
  const { config, stacks } = options
  const logger = options.logger ?? { warn: () => undefined, error: () => undefined }
  const host = options.host ?? config.gateway.host
  const port = options.port ?? config.gateway.port
  const startedAt = Date.now()
  let lastConfigMtimeMs = 0
  try {
    lastConfigMtimeMs = (await stat(configPath())).mtimeMs
  } catch {
    lastConfigMtimeMs = 0
  }

  /**
   * Pick up account-selection / region-switch / API-key edits made by a CLI
   * command or MCP tool while the gateway is running. Port, host and request
   * policy changes still need a restart (`stop` then `start`).
   */
  async function refreshConfig(): Promise<void> {
    let mtimeMs: number
    try {
      mtimeMs = (await stat(configPath())).mtimeMs
    } catch {
      return
    }
    if (mtimeMs === lastConfigMtimeMs) return
    lastConfigMtimeMs = mtimeMs
    try {
      const fresh = await loadConfig({ ensureApiKey: false })
      if (fresh.gateway.apiKey === '') fresh.gateway.apiKey = config.gateway.apiKey
      config.gateway.apiKey = fresh.gateway.apiKey
      config.gateway.autoStart = fresh.gateway.autoStart
      config.defaultRegion = fresh.defaultRegion
      config.regions = fresh.regions
      config.pool = fresh.pool
      config.accounts = fresh.accounts
      config.request = fresh.request
      config.catalog = fresh.catalog
      for (const region of ['cn', 'global'] as const) {
        stacks[region].applyRegionConfig(fresh.regions[region])
        stacks[region].selectAccount(fresh.regions[region].accountId)
      }
    } catch {
      // A torn or invalid edit keeps the previous in-memory configuration.
    }
  }

  /** Regions that are switched on and have at least one local account. */
  async function regionAvailability(): Promise<Record<WorkBuddyRegion, boolean>> {
    const out: Record<WorkBuddyRegion, boolean> = { cn: false, global: false }
    await Promise.all((['cn', 'global'] as const).map(async region => {
      if (config.regions[region].enabled === false) return
      try {
        out[region] = (await stacks[region].accounts()).length > 0
      } catch {
        out[region] = false
      }
    }))
    return out
  }

  /** All gateway-visible models, refreshing catalogs in parallel with a wait bound. */
  async function listAllModels(): Promise<Array<ReturnType<WorkBuddyStack['models']>[number] & { gatewayId: string; ownedBy: string }>> {
    const available = await regionAvailability()
    await Promise.race([
      Promise.all((['cn', 'global'] as const).map(async region => {
        if (!available[region]) return
        await stacks[region].ensureCatalog()
      })),
      delay(CATALOG_WAIT_MS),
    ])
    const rows: Array<ReturnType<WorkBuddyStack['models']>[number] & { gatewayId: string; ownedBy: string }> = []
    for (const region of ['cn', 'global'] as const) {
      if (!available[region]) continue
      for (const model of stacks[region].models()) {
        rows.push({
          ...model,
          gatewayId: canonicalModelId(region, model.id),
          ownedBy: region === 'cn' ? 'workbuddy' : 'workbuddy-global',
        })
      }
    }
    return rows
  }

  function authorized(req: IncomingMessage): boolean {
    const header = req.headers['authorization'] ?? req.headers['x-api-key']
    return tokenMatches(header, config.gateway.apiKey)
  }

  async function handleModelList(res: ServerResponse): Promise<void> {
    const rows = await listAllModels()
    writeJson(res, 200, {
      object: 'list',
      data: rows.map(row => ({
        id: row.gatewayId,
        object: 'model',
        created: 0,
        owned_by: row.ownedBy,
        // Extra metadata for clients that read it; standard fields stay first.
        name: row.displayName,
        context_window: row.contextWindow,
        max_output_tokens: row.maxTokens,
        ...row.creditMultiplier === undefined ? {} : { credit_multiplier: row.creditMultiplier },
        supports_images: row.supportsImages,
        supports_tools: row.supportsToolCall,
        region: row.region,
      })),
    })
  }

  async function handleChatCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const controller = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })
    let raw: string
    try {
      raw = (await readBody(req)).toString('utf8')
    } catch (error: unknown) {
      if ((error as { code?: string } | undefined)?.code === 'BODY_TOO_LARGE') {
        writeError(res, 413, 'request body exceeds the local 64 MiB limit', 'invalid_request_error', 'request_too_large')
      } else {
        writeError(res, 400, `could not read request body: ${String(error)}`, 'invalid_request_error')
      }
      return
    }
    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(raw)
    } catch {
      writeError(res, 400, 'request body is not valid JSON', 'invalid_request_error')
      return
    }
    if (!isRecord(parsedBody)) {
      writeError(res, 400, 'request body must be a JSON object', 'invalid_request_error')
      return
    }
    const requestedModel = typeof parsedBody['model'] === 'string' ? parsedBody['model'] : ''
    if (requestedModel === '') {
      writeError(res, 400, 'missing required field: model', 'invalid_request_error')
      return
    }
    const streaming = parsedBody['stream'] === true

    // Region resolution needs to know which regions have accounts and models.
    const available = await regionAvailability()
    const modelIdsInRegion = (region: WorkBuddyRegion, modelId: string): boolean =>
      stacks[region].catalog.current().some(model => model.id === modelId)
    const target = resolveModelTarget(requestedModel, {
      config,
      regionHasAccounts: available,
      modelIdsInRegion,
    })
    if (target === undefined) {
      const known = [...stacks.cn.models(), ...stacks.global.models()]
      writeError(res, 404, `model "${requestedModel}" is not offered by any signed-in WorkBuddy region. Available: ${known.map(model => canonicalModelId(model.region, model.id)).join(', ') || '(none)'}`, 'invalid_request_error', 'model_not_found')
      return
    }
    const stack = stacks[target.region]
    if (!available[target.region]) {
      writeError(res, 401, `no WorkBuddy account is signed in for the ${target.region} region`, 'not_signed_in', 'not_signed_in')
      return
    }

    // Rewrite the model id to the upstream id BEFORE prepareChatBody, which
    // carries all the gateway-required normalizations (developer->system,
    // system head, tool_choice flattening, tool schema normalizing, stream:true).
    const bodyForUpstream = { ...parsedBody, model: target.upstreamModelId }
    // Per-model image-input switch (panel's 模型 tab image checkbox).
    if (requestHasImages(parsedBody) && !stack.imageInputAllowed(target.upstreamModelId)) {
      writeError(res, 400, `image input is disabled for model "${requestedModel}" (enable its 图片 checkbox in the WorkBuddy panel or remove image parts)`, 'invalid_request_error', 'image_input_disabled')
      return
    }
    let prepared = prepareChatBody(JSON.stringify(bodyForUpstream), {
      keepPromptLast: config.request.keepPromptLast,
    })
    if (config.request.sessionTitleModel) {
      prepared = rewriteSessionTitleModel(prepared, { enabled: true })
    }

    let outcome
    try {
      outcome = await stack.chat(prepared, target.upstreamModelId, controller.signal)
    } catch (error: unknown) {
      if (error instanceof WorkBuddyNoAccountError) {
        writeError(res, 401, error.message, 'not_signed_in', error.code)
      } else if (error instanceof WorkBuddyPoolExhaustedError) {
        writeError(res, 503, error.message, 'pool_exhausted', error.code)
      } else {
        logger.error(`qoder-connect-workbuddy: gateway chat failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
        writeError(res, 500, error instanceof Error ? error.message : String(error), 'internal_error')
      }
      return
    }
    if (controller.signal.aborted) return

    if (!outcome.ok) {
      const { result } = outcome
      const status = KIND_STATUS[result.kind] ?? 502
      const note = outcome.attempts > 1 ? `（已尝试 ${outcome.attempts} 个账号）` : ''
      const message = `WorkBuddy upstream failed: ${result.kind} (http ${result.status})${note}: ${result.message.slice(0, 500)}`
      const headers: Record<string, string> = {}
      if (result.kind === 'soft_rate' && result.retryAfter !== undefined && result.retryAfter !== null && result.retryAfter !== '') {
        headers['Retry-After'] = result.retryAfter
      }
      writeError(res, status, message, result.kind, result.kind === 'soft_rate' ? 429 : undefined, headers)
      return
    }
    await relaySuccess(outcome, {
      res,
      stack,
      prepared,
      streaming,
      requestedModel,
      upstreamModelId: target.upstreamModelId,
      controller,
      logger,
    })
  }

  async function relaySuccess(
    outcome: ChatSuccess,
    context: {
      res: ServerResponse
      stack: WorkBuddyStack
      prepared: string
      streaming: boolean
      requestedModel: string
      upstreamModelId: string
      controller: AbortController
      logger: StackLogger
    },
  ): Promise<void> {
    const { res, stack, prepared, streaming, requestedModel, upstreamModelId, controller, logger: log } = context
    const gate: RecoveryGate | undefined = gateForBody(prepared)
    const notice = stack.failoverNotice(outcome)
    const onCredit = (credit: number): void => {
      stack.noteCredit(upstreamModelId, credit)
      log.info?.(`qoder-connect-workbuddy: upstream reported credit=${credit}`)
    }

    if (!streaming) {
      const collector = new CompletionCollector()
      const writer = new RecoveryStream(collector, gate, { warn: (message, error) => log.warn(`${message} ${error === undefined ? '' : String(error)}`) }, undefined, undefined, onCredit)
      await writer.consume(outcome.response.body)
      // Markup-only turn: retry once (nothing was delivered yet because a
      // markup-only turn is still held by the relay), then use whichever
      // attempt produced a real answer.
      if (gate !== undefined && !writer.delivered && writer.residueSeen && !controller.signal.aborted) {
        log.warn('qoder-connect-workbuddy: the turn produced tool-call markup only; retrying it once')
        try {
          const retry = await stack.chat(prepared, upstreamModelId, controller.signal)
          if (retry.ok) {
            writer.discard()
            const retried = new RecoveryStream(collector, gate, { warn: (message, error) => log.warn(`${message} ${error === undefined ? '' : String(error)}`) }, undefined, undefined, onCredit)
            await retried.consume(retry.response.body)
            retried.finish()
            writeJson(res, 200, collector.toCompletion(requestedModel))
            return
          }
        } catch {
          // fall through: show what actually arrived
        }
      }
      writer.finish()
      writeJson(res, 200, collector.toCompletion(requestedModel))
      return
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    const sink = responseSink(res)
    const writer = new RecoveryStream(sink, gate, { warn: (message, error) => log.warn(`${message} ${error === undefined ? '' : String(error)}`) }, notice, undefined, onCredit)
    await writer.consume(outcome.response.body)

    if (gate !== undefined && !writer.delivered && writer.residueSeen && !controller.signal.aborted) {
      log.warn('qoder-connect-workbuddy: the turn produced tool-call markup only; retrying it once')
      try {
        const retry = await stack.chat(prepared, upstreamModelId, controller.signal)
        if (retry.ok) {
          writer.discard()
          const retried = new RecoveryStream(sink, gate, { warn: (message, error) => log.warn(`${message} ${error === undefined ? '' : String(error)}`) }, undefined, undefined, onCredit)
          await retried.consume(retry.response.body)
          retried.finish()
          return
        }
      } catch {
        // fall through: show what actually arrived
      }
    }
    writer.finish()
  }

  const server = createServer((req, res) => {
    void (async () => {
      try {
        await refreshConfig()
        const method = req.method ?? 'GET'
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const path = url.pathname
        if (method === 'GET' && (path === '/health' || path === '/')) {
          const available = await regionAvailability()
          writeJson(res, 200, {
            ok: true,
            name: 'qoder-connect-workbuddy',
            uptimeMs: Date.now() - startedAt,
            regions: {
              cn: { enabled: config.regions.cn.enabled !== false, accounts: available.cn, models: stacks.cn.models().length },
              global: { enabled: config.regions.global.enabled !== false, accounts: available.global, models: stacks.global.models().length },
            },
          })
          return
        }
        if (method === 'GET' && path === '/stats') {
          // Local-only runtime stats for the settings panel's 统计/诊断 tabs
          // (request counters and account probes live in THIS process's memory).
          if (!authorized(req)) {
            writeError(res, 401, 'invalid or missing local API key (Authorization: Bearer <key>)', 'invalid_request_error', 'invalid_api_key')
            return
          }
          const regionStats = (region: 'cn' | 'global'): Record<string, unknown> => {
            const s = stacks[region].stats
            return {
              stats: {
                requests: s.requests,
                successes: s.successes,
                failures: s.failures,
                failovers: s.failovers,
                credits: Math.round(s.credits * 1e6) / 1e6,
                byModel: [...s.byModel.entries()].map(([modelId, row]) => ({
                  modelId,
                  requests: row.requests,
                  credits: Math.round(row.credits * 1e6) / 1e6,
                })),
              },
              probes: stacks[region].probesList(),
            }
          }
          writeJson(res, 200, {
            name: 'qoder-connect-workbuddy',
            uptimeMs: Date.now() - startedAt,
            nowMs: Date.now(),
            regions: { cn: regionStats('cn'), global: regionStats('global') },
          })
          return
        }
        if (method === 'POST' && path === '/cooldowns/clear') {
          // Clear the gateway process's in-memory account cooldown/probe table
          // (used by the panel's 清除冷却 button; same local-key auth as /stats).
          if (!authorized(req)) {
            writeError(res, 401, 'invalid or missing local API key (Authorization: Bearer <key>)', 'invalid_request_error', 'invalid_api_key')
            return
          }
          const regionParam = url.searchParams.get('region')
          const targets = regionParam === 'cn' || regionParam === 'global'
            ? [regionParam] as const
            : ['cn', 'global'] as const
          await Promise.all(targets.map(region => stacks[region].clearProbes()))
          writeJson(res, 200, { ok: true, cleared: [...targets] })
          return
        }
        if (!path.startsWith('/v1/')) {
          writeError(res, 404, `no such route: ${method} ${path}`, 'not_found')
          return
        }
        if (!authorized(req)) {
          writeError(res, 401, 'invalid or missing local API key (Authorization: Bearer <key>)', 'invalid_request_error', 'invalid_api_key', { 'WWW-Authenticate': 'Bearer' })
          return
        }
        if (method === 'GET' && (path === '/v1/models' || path === '/v1/models/')) {
          await handleModelList(res)
          return
        }
        if (method === 'GET' && path.startsWith('/v1/models/')) {
          const requested = decodeURIComponent(path.slice('/v1/models/'.length))
          const rows = await listAllModels()
          const row = rows.find(item => item.gatewayId === requested || item.id === requested)
          if (row === undefined) {
            writeError(res, 404, `model "${requested}" not found`, 'invalid_request_error', 'model_not_found')
            return
          }
          writeJson(res, 200, {
            id: row.gatewayId,
            object: 'model',
            created: 0,
            owned_by: row.ownedBy,
            name: row.displayName,
            context_window: row.contextWindow,
            max_output_tokens: row.maxTokens,
            ...row.creditMultiplier === undefined ? {} : { credit_multiplier: row.creditMultiplier },
            supports_images: row.supportsImages,
            supports_tools: row.supportsToolCall,
            region: row.region,
          })
          return
        }
        if (method === 'POST' && (path === '/v1/chat/completions' || path === '/v1/chat/completions/')) {
          await handleChatCompletions(req, res)
          return
        }
        writeError(res, 404, `no such route: ${method} ${path}`, 'not_found')
      } catch (error: unknown) {
        logger.error(`qoder-connect-workbuddy: gateway error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
        if (!res.headersSent) {
          writeError(res, 500, error instanceof Error ? error.message : String(error), 'internal_error')
        } else if (!res.writableEnded) {
          res.end()
        }
      }
    })()
  })

  // Long model answers must be able to stream for more than Node's default
  // 5-minute request timeout; headers/keep-alive stay bounded.
  server.requestTimeout = 0
  server.timeout = 0
  server.headersTimeout = 65_000
  server.keepAliveTimeout = 65_000

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => { server.off('listening', onListening); reject(error) }
    const onListening = (): void => { server.off('error', onError); resolve() }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
  const address = server.address() as AddressInfo
  const actualPort = address.port
  const stopAutomation = startAutomationScheduler(config, stacks, logger)

  return {
    server,
    host,
    port: actualPort,
    baseUrl: `http://${host.includes(':') ? `[${host}]` : host}:${actualPort}/v1`,
    close(): Promise<void> {
      stopAutomation()
      return new Promise(resolve => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}

/** Export helpers used by tests and the MCP `workbuddy_ask` tool. */
export { delay, modelDisplayName, type UpstreamUsage }
