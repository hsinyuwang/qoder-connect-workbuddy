/**
 * SSE relay for the local gateway: forwards the upstream's OpenAI-shaped SSE
 * frames to the client while converting tool-call markup the model wrote into
 * real `delta.tool_calls` (via dsml-recovery.ts), holding bytes briefly when a
 * turn has produced markup only so the gateway can retry once.
 *
 * Ported from `src/shim.ts` of dsh-connect-workbuddy (MIT). Changes for Qoder:
 *   - writes to a small {@link SseSink} instead of a node ServerResponse, so
 *     the same relay serves a live streaming response AND an in-memory
 *     non-streaming collector;
 *   - no DSH credit-header / body-report hooks; only token usage and credit are
 *     reported through callbacks.
 *
 * @module qoder-connect-workbuddy/recovery-stream
 */

import { Readable } from 'node:stream'
import { DsmlStreamBuffer } from './dsml-recovery.ts'
import type { BufferOutcome, RecoveredToolCall, RecoveryGate } from './dsml-recovery.ts'
import { declaredTools } from './upstream.ts'

/** The writable side of one SSE response (a real `res` or a collector). */
export interface SseSink {
  write(chunk: string): void
  end(): void
  readonly writable: boolean
}

/** Token usage lifted from an upstream chunk's `usage` block. */
export interface UpstreamUsage {
  promptTokens?: number
  completionTokens?: number
  cachedTokens?: number
  credit?: number
}

export interface RecoveryStreamLogger {
  warn(message: string, error?: unknown): void
}

/** Read token counts (and `credit`) from one parsed chunk, when present. */
export function usageOfChunk(chunk: Record<string, unknown>): UpstreamUsage | undefined {
  const usage = chunk['usage']
  if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) return undefined
  const record = usage as Record<string, unknown>
  const count = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
  const promptTokens = count(record['prompt_tokens'])
  const completionTokens = count(record['completion_tokens'])
  const details = record['prompt_tokens_details']
  const fromDetails = typeof details === 'object' && details !== null && !Array.isArray(details)
    ? count((details as Record<string, unknown>)['cached_tokens'])
    : undefined
  const cachedTokens = fromDetails ?? count(record['prompt_cache_hit_tokens'])
  const credit = count(record['credit'])
  if (promptTokens === undefined && completionTokens === undefined && cachedTokens === undefined && credit === undefined) {
    return undefined
  }
  return {
    ...promptTokens === undefined ? {} : { promptTokens },
    ...completionTokens === undefined ? {} : { completionTokens },
    ...cachedTokens === undefined ? {} : { cachedTokens },
    ...credit === undefined ? {} : { credit },
  }
}

/** The SSE `data:` payload of one frame, or nothing when it carries none. */
function dataPayload(frame: string): string | undefined {
  for (const line of frame.split('\n')) {
    const trimmed = line.trimEnd()
    if (!trimmed.startsWith('data:')) continue
    return trimmed.slice('data:'.length).trim()
  }
  return undefined
}

/** A frame's `finish_reason`, or '' when it carries none. */
function finishReasonOf(choice: Record<string, unknown>): string {
  const reason = choice['finish_reason']
  return typeof reason === 'string' ? reason : ''
}

/** One frame carrying recovered calls, in the OpenAI streaming shape. */
function callsFrame(
  chunk: Record<string, unknown>,
  choice: Record<string, unknown>,
  calls: readonly RecoveredToolCall[],
): string {
  const toolCalls = calls.map((call, index) => ({
    index,
    id: call.id,
    type: 'function',
    function: { name: call.name, arguments: call.arguments },
  }))
  const next = { ...chunk, choices: [{ ...choice, delta: { tool_calls: toolCalls }, finish_reason: 'tool_calls' }] }
  return `data: ${JSON.stringify(next)}\n\n`
}

/** One frame carrying replacement text for a frame whose content was consumed. */
function contentFrame(
  chunk: Record<string, unknown>,
  choice: Record<string, unknown>,
  content: string,
): string {
  const delta = { ...(choice['delta'] as Record<string, unknown> | undefined), content }
  const next = { ...chunk, choices: [{ ...choice, delta }] }
  return `data: ${JSON.stringify(next)}\n\n`
}

/**
 * Rewrites the upstream SSE stream: converts tool-call markup the model wrote
 * into real `delta.tool_calls`, and (when a whole turn produced nothing but
 * markup) holds the bytes long enough for the caller to retry once.
 *
 * Frame order is never changed; nothing is held until the first content-bearing
 * frame, and everything held is flushed the moment real prose or a native call
 * arrives. An ordinary answer therefore pays no latency.
 */
export class RecoveryStream {
  private carry = ''
  private readonly decoder = new TextDecoder('utf-8')
  private held: Array<{ frame: string; final: boolean }> = []
  private windowOpened = false
  private windowClosed = false
  private wroteContent = false
  private sawResidue = false
  private sawDone = false
  private nativeCallsSeen = false
  private lastChunk: Record<string, unknown> | undefined
  private lastChoice: Record<string, unknown> | undefined
  private readonly buffer: DsmlStreamBuffer | undefined
  private notice: string | undefined
  private usageReported = false
  private creditReported = false

  constructor(
    private readonly sink: SseSink,
    gate: RecoveryGate | undefined,
    private readonly logger: RecoveryStreamLogger | undefined,
    notice?: string,
    private readonly onUsage?: (usage: UpstreamUsage) => void,
    private readonly onCredit?: (credit: number) => void,
  ) {
    this.buffer = gate === undefined ? undefined : new DsmlStreamBuffer(gate)
    this.notice = notice
  }

  private flushNotice(): void {
    const notice = this.notice
    if (notice === undefined) return
    this.notice = undefined
    if (!this.sink.writable) return
    const chunk: Record<string, unknown> = { choices: [{ index: 0, delta: {}, finish_reason: '' }] }
    const choiceRecord: Record<string, unknown> = { index: 0, delta: {}, finish_reason: '' }
    this.windowOpened = true
    this.emitFrame(contentFrame(chunk, choiceRecord, notice))
  }

  /** True when a call or real prose has reached the client. */
  get delivered(): boolean {
    return this.wroteContent
  }

  /** True when the held bytes contain markup the gates refused. */
  get residueSeen(): boolean {
    return this.sawResidue
  }

  private emitFrame(frame: string): void {
    if (frame.endsWith('\n\n')) {
      this.sink.write(frame)
      return
    }
    this.sink.write(frame.endsWith('\n') ? `${frame}\n` : `${frame}\n\n`)
  }

  private noteResidue(seen: boolean): void {
    this.sawResidue ||= seen
  }

  /** Drain one upstream body into the sink. */
  async consume(body: ReadableStream<Uint8Array> | null): Promise<void> {
    if (body === null) return
    const source = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0])
    try {
      for await (const chunk of source) {
        this.push(this.decoder.decode(chunk as Buffer, { stream: true }))
      }
    } catch (error: unknown) {
      const aborted = error instanceof Error
        && (error.name === 'AbortError' || (error as { code?: unknown }).code === 'ABORT_ERR' || /aborted|cancelled/i.test(error.message))
      if (!aborted) this.logger?.warn('qoder-connect-workbuddy: upstream stream failed mid-flight', error)
    }
    const tail = this.carry
    this.carry = ''
    if (tail !== '') {
      const lineTerminated = tail.endsWith('\n')
      this.handleFrame(lineTerminated ? `${tail}\n` : `${tail}\n\n`)
    }
    this.decoder.decode()
  }

  /** Close the response: flush the unfinished block, everything held, then [DONE]. */
  finish(): void {
    const flushed = this.buffer?.flush()
    if (flushed !== undefined) {
      this.emitFlushedCalls(flushed)
      if (flushed.text !== '') {
        this.noteResidue(!flushed.prose)
        this.emitContent(flushed.text)
      }
    }
    this.closeWindow()
    if (!this.sawDone && this.sink.writable) this.emitFrame('data: [DONE]\n\n')
    if (this.sink.writable) this.sink.end()
  }

  /** Drop held bytes without writing them (used when a retry replaced them). */
  discard(): void {
    this.held = []
    this.windowClosed = true
  }

  private push(text: string): void {
    this.carry += text
    let start = 0
    for (;;) {
      const newline = this.carry.indexOf('\n', start)
      if (newline === -1) break
      const line = this.carry.slice(start, newline)
      if (line.trim() === '') {
        const frame = this.carry.slice(0, newline + 1)
        this.carry = this.carry.slice(newline + 1)
        start = 0
        this.handleFrame(frame)
        continue
      }
      start = newline + 1
    }
  }

  private noteUsage(chunk: Record<string, unknown>): void {
    if ((this.usageReported || this.onUsage === undefined) && (this.creditReported || this.onCredit === undefined)) return
    const usage = usageOfChunk(chunk)
    if (usage === undefined) return
    if (!this.creditReported && this.onCredit !== undefined && usage.credit !== undefined) {
      this.creditReported = true
      this.onCredit(usage.credit)
    }
    if (this.usageReported || this.onUsage === undefined) return
    this.usageReported = true
    try {
      this.onUsage(usage)
    } catch (error: unknown) {
      this.logger?.warn('qoder-connect-workbuddy: usage report failed', error)
    }
  }

  private handleFrame(frame: string): void {
    const payload = dataPayload(frame)
    if (payload === undefined) {
      this.send(frame, false)
      return
    }
    if (payload === '[DONE]') {
      this.sawDone = true
      this.send(frame, false)
      return
    }

    let chunk: Record<string, unknown>
    try {
      chunk = JSON.parse(payload) as Record<string, unknown>
    } catch {
      this.send(frame, false)
      return
    }

    const choices = chunk['choices']
    this.noteUsage(chunk)
    const choice = Array.isArray(choices) ? choices[0] : undefined
    if (typeof choice !== 'object' || choice === null || Array.isArray(choice)) {
      this.send(frame, false)
      return
    }
    const choiceRecord = choice as Record<string, unknown>
    const deltaValue = choiceRecord['delta']
    const delta = typeof deltaValue === 'object' && deltaValue !== null && !Array.isArray(deltaValue)
      ? deltaValue as Record<string, unknown>
      : undefined
    if (delta === undefined) {
      this.send(frame, false)
      return
    }

    const nativeCalls = delta['tool_calls']
    if (Array.isArray(nativeCalls) && nativeCalls.length > 0) {
      this.nativeCallsSeen = true
      this.buffer?.standDown()
      this.windowOpened = true
      this.flushNotice()
      this.send(frame, false)
      this.wroteContent = true
      this.closeWindow()
      return
    }

    const content = delta['content']
    if (typeof content !== 'string' || content === '') {
      const reason = finishReasonOf(choiceRecord)
      if (reason !== '') this.drainBuffer()
      this.send(frame, reason !== '')
      return
    }

    if (this.buffer === undefined) {
      this.windowOpened = true
      this.flushNotice()
      this.closeWindow()
      this.emitFrame(frame)
      this.wroteContent = true
      return
    }

    this.windowOpened = true
    this.lastChunk = chunk
    this.lastChoice = choiceRecord
    const outcome = this.buffer.add(content)
    if (outcome.calls !== undefined && outcome.calls.length > 0) {
      this.flushNotice()
      this.send(callsFrame(chunk, choiceRecord, outcome.calls), false)
      this.wroteContent = true
      this.closeWindow()
      if (outcome.text !== '') this.emitFrame(contentFrame(chunk, choiceRecord, outcome.text))
      return
    }

    this.noteResidue(!outcome.prose && outcome.text !== '')
    if (outcome.text === '') {
      this.send(contentFrame(chunk, choiceRecord, ''), false)
      return
    }
    if (outcome.prose) {
      this.flushNotice()
      this.send(contentFrame(chunk, choiceRecord, outcome.text), false)
      this.wroteContent = true
      this.closeWindow()
      return
    }
    this.send(contentFrame(chunk, choiceRecord, outcome.text), false)
  }

  private drainBuffer(): void {
    const flushed = this.buffer?.flush()
    if (flushed === undefined) return
    this.emitFlushedCalls(flushed)
    if (flushed.text === '') return
    this.noteResidue(!flushed.prose)
    this.emitContent(flushed.text)
  }

  private emitFlushedCalls(flushed: BufferOutcome): void {
    if (flushed.calls === undefined || flushed.calls.length === 0) return
    const chunk = this.lastChunk
    const choice = this.lastChoice
    if (chunk === undefined || choice === undefined) {
      this.logger?.warn('qoder-connect-workbuddy: recovered a call with no frame template to send it in')
      return
    }
    this.flushNotice()
    this.send(callsFrame(chunk, choice, flushed.calls), false)
    this.wroteContent = true
    this.closeWindow()
  }

  private emitContent(text: string): void {
    const chunk: Record<string, unknown> = { choices: [{ index: 0, delta: {}, finish_reason: '' }] }
    const choiceRecord: Record<string, unknown> = { index: 0, delta: {}, finish_reason: '' }
    this.windowOpened = true
    const frame = contentFrame(chunk, choiceRecord, text)
    if (text.trim() !== '') {
      this.flushNotice()
      this.send(frame, false)
      this.wroteContent = true
      this.closeWindow()
      return
    }
    this.send(frame, false)
  }

  /** Queue a frame while the window is open, or write it once it has closed. */
  private send(frame: string, final: boolean): void {
    if (this.windowClosed || !this.windowOpened) {
      this.emitFrame(frame)
      return
    }
    const entry = { frame, final }
    if (!final) {
      const at = this.held.findIndex(item => item.final)
      if (at !== -1) {
        this.held.splice(at, 0, entry)
        return
      }
    }
    this.held.push(entry)
  }

  private closeWindow(): void {
    this.windowClosed = true
    const pending = this.held
    this.held = []
    for (const entry of pending) this.emitFrame(entry.frame)
  }
}

/** Build the RecoveryGate for a prepared request body, or undefined when no tools were declared. */
export function gateForBody(bodyJson: string): RecoveryGate | undefined {
  const declared = declaredTools(bodyJson)
  if (declared === undefined) return undefined
  return {
    declaredNames: declared.names,
    requiredParameters: declared.requiredParameters,
    acceptedParameters: declared.acceptedParameters,
    inferFromSchema: true,
    repairNearMissName: true,
    bareMarkup: true,
    ...declared.pinnedToolName === undefined ? {} : { pinnedToolName: declared.pinnedToolName },
  }
}
