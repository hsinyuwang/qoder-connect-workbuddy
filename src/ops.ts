/**
 * Higher-level WorkBuddy operations shared by the MCP server and the CLI:
 * ask a model, search the web, generate images/videos, read credits, daily
 * check-in and benefits.
 *
 * @module qoder-connect-workbuddy/ops
 */

import { readFile } from 'node:fs/promises'
import { extname, isAbsolute, resolve as resolvePath } from 'node:path'
import type { QoderWorkBuddyConfig } from './config.ts'
import {
  WorkBuddyNoAccountError,
  WorkBuddyPoolExhaustedError,
  WorkBuddyStack,
  type StackLogger,
} from './stack.ts'
import { CompletionCollector, openAiErrorBody } from './gateway.ts'
import { RecoveryStream, gateForBody } from './recovery-stream.ts'
import { createWorkBuddySearchProvider, type WebSearchResultLike } from './web-search.ts'
import {
  IMAGE_TAG_IMAGE_TO_IMAGE,
  IMAGE_TAG_TEXT_TO_IMAGE,
  VIDEO_TAG_IMAGE_TO_VIDEO,
  VIDEO_TAG_TEXT_TO_VIDEO,
  pickMediaModel,
} from './image-gen.ts'
import { preferredAccountName } from './auth.ts'
import {
  prepareChatBody,
  type WorkBuddyCredential,
  type WorkBuddyRegion,
} from './upstream.ts'

/** A structured operation error that the MCP/CLI layer can render. */
export class OpError extends Error {
  readonly code: string
  readonly status: number
  constructor(message: string, code: string, status = 500) {
    super(message)
    this.name = 'OpError'
    this.code = code
    this.status = status
  }
}

/** Construct the per-region stacks from a loaded config. */
export function createStacks(
  config: QoderWorkBuddyConfig,
  logger: StackLogger,
  overrides?: Partial<Record<WorkBuddyRegion, Partial<ConstructorParameters<typeof WorkBuddyStack>[0]>>>,
): Record<WorkBuddyRegion, WorkBuddyStack> {
  const make = (region: WorkBuddyRegion): WorkBuddyStack => new WorkBuddyStack({
    region,
    logger,
    request: config.request,
    earlyRefreshEnabled: () => config.regions[region].refreshCredentials !== false,
    regionConfig: config.regions[region],
    catalogTtlMs: config.catalog.ttlMs,
    ...overrides?.[region],
  })
  return { cn: make('cn'), global: make('global') }
}

/** Side table: which config document produced a stacks object. */
const configByStacks = new WeakMap<object, QoderWorkBuddyConfig>()

/** Regions in the order the CLI / MCP tools inspect them. */
export const REGIONS: readonly WorkBuddyRegion[] = ['cn', 'global']

export type Stacks = Record<WorkBuddyRegion, WorkBuddyStack>

function logSink(logger?: StackLogger): StackLogger {
  return logger ?? { warn: () => undefined, error: () => undefined }
}

/**
 * Pick the region stack for a call with an optional explicit region.
 * `auto`: first enabled region that has an account (CN first), or the caller's
 * model-prefix override.
 */
export async function pickStack(
  config: QoderWorkBuddyConfig,
  stacks: Stacks,
  region?: string,
  model?: string,
): Promise<WorkBuddyStack> {
  const forced = normalizeRegion(region)
  if (forced !== undefined) {
    if (config.regions[forced].enabled === false) throw new OpError(`region ${forced} is disabled in the plugin config`, 'region_disabled', 400)
    return stacks[forced]
  }
  if (model !== undefined && model.startsWith('global/')) return stacks.global
  if (model !== undefined && model.startsWith('cn/')) return stacks.cn
  if (config.defaultRegion !== 'auto') {
    if (config.regions[config.defaultRegion].enabled !== false) return stacks[config.defaultRegion]
  }
  for (const candidate of REGIONS) {
    if (config.regions[candidate].enabled === false) continue
    try {
      if ((await stacks[candidate].accounts()).length > 0) return stacks[candidate]
    } catch {
      // try the next region
    }
  }
  throw new OpError('no signed-in WorkBuddy account is available in any region', 'not_signed_in', 401)
}

export function normalizeRegion(region: string | undefined): WorkBuddyRegion | undefined {
  if (region === undefined) return undefined
  const value = region.trim().toLowerCase()
  if (value === 'cn' || value === 'china' || value === '国内' || value === '国内版') return 'cn'
  if (value === 'global' || value === 'intl' || value === 'international' || value === '国际' || value === '国际版') return 'global'
  if (value === '' || value === 'auto') return undefined
  throw new OpError(`unknown region "${region}" (expected cn | global | auto)`, 'invalid_args', 400)
}

/** Strip an optional region prefix from a model id. */
export function stripRegionPrefix(model: string): { region?: WorkBuddyRegion; upstreamId: string } {
  if (model.startsWith('global/')) return { region: 'global', upstreamId: model.slice('global/'.length) }
  if (model.startsWith('cn/')) return { region: 'cn', upstreamId: model.slice('cn/'.length) }
  return { upstreamId: model }
}

// ---------------------------------------------------------------------------
// Images -> data URLs
// ---------------------------------------------------------------------------

const MIME_BY_EXT: Readonly<Record<string, string>> = {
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
  '.m4a': 'audio/mp4',
}

/** Turn a URL / data URL / local file path into a data URL (or pass URLs through). */
export async function toDataUrl(input: string): Promise<string> {
  const value = input.trim()
  if (/^https?:\/\//iu.test(value) || value.startsWith('data:')) return value
  const path = isAbsolute(value) ? value : resolvePath(process.cwd(), value)
  const mime = MIME_BY_EXT[extname(path).toLowerCase()] ?? 'application/octet-stream'
  const bytes = await readFile(path)
  return `data:${mime};base64,${bytes.toString('base64')}`
}

// ---------------------------------------------------------------------------
// Model selection helpers
// ---------------------------------------------------------------------------

/** Default model for a region: a free one when present, else the first live model. */
export function defaultModelFor(stack: WorkBuddyStack): string | undefined {
  const models = stack.models()
  if (models.length === 0) return undefined
  const preferredId = 'deepseek-v4.1-flash'
  const preferred = models.find(model => model.id === preferredId)
  if (preferred !== undefined) return preferred.id
  const free = models.filter(model => model.creditMultiplier === 0).sort((a, b) => b.contextWindow - a.contextWindow)[0]
  return (free ?? models[0])?.id
}

// ---------------------------------------------------------------------------
// Ask
// ---------------------------------------------------------------------------

export interface AskParams {
  prompt: string
  model?: string
  region?: string
  system?: string
  /** URLs, data URLs or local file paths. */
  images?: string[]
  max_tokens?: number
  temperature?: number
  reasoning_effort?: string
  /** Milliseconds; defaults to 180 s. */
  timeout_ms?: number
}

export interface AskResult {
  region: WorkBuddyRegion
  model: string
  account: { id: string; name: string }
  content: string
  reasoning_content?: string
  tool_calls?: unknown
  usage?: Record<string, unknown>
  credits_consumed?: number
  finish_reason?: string
}

/** Ask one WorkBuddy model once (no tools), consuming WorkBuddy credits. */
export async function ask(
  config: QoderWorkBuddyConfig,
  stacks: Stacks,
  logger: StackLogger | undefined,
  params: AskParams,
): Promise<AskResult> {
  if (typeof params.prompt !== 'string' || params.prompt.trim() === '') {
    throw new OpError('prompt is required', 'invalid_args', 400)
  }
  const prefix = params.model === undefined ? undefined : stripRegionPrefix(params.model)
  const stack = await pickStack(config, stacks, params.region ?? prefix?.region, params.model)
  await stack.ensureCatalog()
  const requestedId = prefix?.upstreamId
  const modelId = requestedId === undefined || requestedId === ''
    ? defaultModelFor(stack)
    : requestedId
  if (modelId === undefined) {
    throw new OpError(`no WorkBuddy model is available for the ${stack.region} region`, 'no_model', 400)
  }
  if (!stack.models().some(model => model.id === modelId) && requestedId !== undefined) {
    // Allow a model id absent from the roster only when it still looks plausible:
    // the upstream rejects unknown ids itself; we do not gate on the catalog.
  }

  const images = params.images ?? []
  let userContent: unknown = params.prompt
  if (images.length > 0) {
    const parts: unknown[] = [{ type: 'text', text: params.prompt }]
    for (const image of images) {
      parts.push({ type: 'image_url', image_url: { url: await toDataUrl(image) } })
    }
    userContent = parts
  }
  const messages: unknown[] = []
  if (params.system !== undefined && params.system !== '') messages.push({ role: 'system', content: params.system })
  messages.push({ role: 'user', content: userContent })

  const body: Record<string, unknown> = { model: modelId, stream: true, messages }
  if (typeof params.max_tokens === 'number' && params.max_tokens > 0) body['max_tokens'] = params.max_tokens
  if (typeof params.temperature === 'number' && Number.isFinite(params.temperature)) body['temperature'] = params.temperature
  if (typeof params.reasoning_effort === 'string' && params.reasoning_effort !== '') body['reasoning_effort'] = params.reasoning_effort

  const prepared = prepareChatBody(JSON.stringify(body), {})
  const timeoutMs = Math.min(Math.max(params.timeout_ms ?? 180_000, 5_000), 30 * 60_000)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const outcome = await stack.chat(prepared, modelId, controller.signal)
    if (!outcome.ok) {
      const { result } = outcome
      throw new OpError(
        `WorkBuddy upstream failed: ${result.kind} (http ${result.status}): ${result.message.slice(0, 500)}`,
        result.kind,
        result.status === 429 ? 429 : 502,
      )
    }
    const collector = new CompletionCollector()
    const writer = new RecoveryStream(
      collector,
      gateForBody(prepared),
      { warn: message => logger?.warn(`qoder-connect-workbuddy: ${message}`) },
      undefined,
      undefined,
      credit => logger?.info?.(`qoder-connect-workbuddy: credit=${credit}`),
    )
    await writer.consume(outcome.response.body)
    writer.finish()
    const completion = collector.toCompletion(modelId)
    const choice = (completion['choices'] as Array<Record<string, unknown>>)[0] ?? {}
    const message = (choice['message'] as Record<string, unknown>) ?? {}
    const usage = completion['usage'] as Record<string, unknown> | undefined
    const credit = typeof usage?.['credit'] === 'number' ? usage['credit'] as number : undefined
    const content = typeof message['content'] === 'string' ? message['content'] as string : ''
    return {
      region: stack.region,
      model: modelId,
      account: {
        id: outcome.accountId,
        name: preferredAccountName(outcome.credential) || outcome.accountId.slice(0, 8),
      },
      content,
      ...typeof message['reasoning_content'] === 'string' && message['reasoning_content'] !== ''
        ? { reasoning_content: message['reasoning_content'] as string }
        : {},
      ...message['tool_calls'] === undefined ? {} : { tool_calls: message['tool_calls'] },
      ...usage === undefined ? {} : { usage },
      ...credit === undefined ? {} : { credits_consumed: credit },
      ...typeof choice['finish_reason'] === 'string' ? { finish_reason: choice['finish_reason'] as string } : {},
    }
  } finally {
    clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// Web search
// ---------------------------------------------------------------------------

export interface SearchParams {
  query: string
  max_results?: number
  /** fast (structured snippets, ~1 s) or agentic (synthesis with citations, 10-60 s, spends credits). */
  mode?: 'fast' | 'agentic'
  region?: string
}

export interface SearchResult {
  region: WorkBuddyRegion
  query: string
  content?: string
  sources: WebSearchResultLike['sources']
  truncated: boolean
}

export async function webSearch(
  config: QoderWorkBuddyConfig,
  stacks: Stacks,
  logger: StackLogger | undefined,
  params: SearchParams,
): Promise<SearchResult> {
  if (typeof params.query !== 'string' || params.query.trim() === '') {
    throw new OpError('query is required', 'invalid_args', 400)
  }
  const stack = await pickStack(config, stacks, params.region)
  const provider = createWorkBuddySearchProvider({
    resolveCredential: async (): Promise<WorkBuddyCredential> => stack.resolveCredential(),
    refreshToken: async (credential: WorkBuddyCredential): Promise<WorkBuddyCredential> => {
      await stack.store.renewCredentialForUse(credential, 'session-dead')
      return stack.resolveCredential()
    },
    agentic: () => params.mode === 'agentic',
    maxContentChars: () => 30_000,
    logger: logSink(logger),
  })
  let result: WebSearchResultLike
  try {
    result = await provider.search({ query: params.query, maxResults: params.max_results })
  } catch (error: unknown) {
    throw new OpError(error instanceof Error ? error.message : String(error), 'search_failed', 502)
  }
  return {
    region: stack.region,
    query: params.query,
    ...result.content === undefined ? {} : { content: result.content },
    sources: result.sources,
    truncated: result.truncated,
  }
}

// ---------------------------------------------------------------------------
// Image generation
// ---------------------------------------------------------------------------

export interface ImageParams {
  prompt: string
  model?: string
  size?: string
  /** Reference images for editing (local paths / data URLs / URLs). */
  images?: string[]
  input_fidelity?: string
  region?: string
}

export interface ImageResult {
  region: WorkBuddyRegion
  model: string
  url?: string
  b64?: string
  credit?: number
  account: { id: string; name: string }
}

export async function generateImage(
  config: QoderWorkBuddyConfig,
  stacks: Stacks,
  params: ImageParams,
): Promise<ImageResult> {
  if (typeof params.prompt !== 'string' || params.prompt.trim() === '') {
    throw new OpError('prompt is required', 'invalid_args', 400)
  }
  const stack = await pickStack(config, stacks, params.region)
  const credential = await stack.resolveCredential()
  const media = await stack.client.fetchMediaModels(credential).catch(() => {
    throw new OpError('could not read the WorkBuddy media model catalog', 'no_media_catalog', 502)
  })
  const editing = (params.images?.length ?? 0) > 0
  const tag = editing ? IMAGE_TAG_IMAGE_TO_IMAGE : IMAGE_TAG_TEXT_TO_IMAGE
  const model = pickMediaModel(media, params.model, tag)
  try {
    const outcome = editing
      ? await stack.client.editImage(credential, {
        model: model.id,
        prompt: params.prompt,
        ...params.size === undefined ? {} : { size: params.size },
        image: await Promise.all((params.images ?? []).map(toDataUrl)),
        ...params.input_fidelity === undefined ? {} : { inputFidelity: params.input_fidelity },
      })
      : await stack.client.generateImage(credential, {
        model: model.id,
        prompt: params.prompt,
        ...params.size === undefined ? {} : { size: params.size },
      })
    return {
      region: stack.region,
      model: model.id,
      ...outcome.url === undefined ? {} : { url: outcome.url },
      ...outcome.b64 === undefined ? {} : { b64: outcome.b64 },
      ...outcome.credit === undefined ? {} : { credit: outcome.credit },
      account: { id: 'pool', name: preferredAccountName(credential) || 'account' },
    }
  } catch (error: unknown) {
    throw new OpError(error instanceof Error ? error.message : String(error), 'image_failed', 502)
  }
}

// ---------------------------------------------------------------------------
// Video generation
// ---------------------------------------------------------------------------

export interface VideoParams {
  prompt: string
  model?: string
  seconds?: number
  region?: string
  image?: string
  last_image?: string
  reference_images?: string[]
  resolution?: string
  aspect_ratio?: string
  negative_prompt?: string
  enable_audio?: boolean
  timeout_ms?: number
}

export interface VideoResult {
  region: WorkBuddyRegion
  model: string
  task_id: string
  videos: string[]
  credit?: number
  warnings?: string[]
}

export async function generateVideo(
  config: QoderWorkBuddyConfig,
  stacks: Stacks,
  params: VideoParams,
): Promise<VideoResult> {
  if (typeof params.prompt !== 'string' || params.prompt.trim() === '') {
    throw new OpError('prompt is required', 'invalid_args', 400)
  }
  const stack = await pickStack(config, stacks, params.region)
  const credential = await stack.resolveCredential()
  const media = await stack.client.fetchMediaModels(credential).catch(() => {
    throw new OpError('could not read the WorkBuddy media model catalog', 'no_media_catalog', 502)
  })
  const visual = params.image !== undefined || params.last_image !== undefined || (params.reference_images?.length ?? 0) > 0
  const tag = visual ? VIDEO_TAG_IMAGE_TO_VIDEO : VIDEO_TAG_TEXT_TO_VIDEO
  const model = pickMediaModel(media, params.model, tag)
  const controller = new AbortController()
  const timeoutMs = Math.min(Math.max(params.timeout_ms ?? 15 * 60_000, 10_000), 60 * 60_000)
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const submission = await stack.client.submitVideo(credential, {
      model: model.id,
      prompt: params.prompt,
      seconds: params.seconds ?? 5,
      ...params.negative_prompt === undefined ? {} : { negativePrompt: params.negative_prompt },
      ...params.image === undefined ? {} : { image: await toDataUrl(params.image) },
      ...params.last_image === undefined ? {} : { lastImage: await toDataUrl(params.last_image) },
      ...params.reference_images === undefined ? {} : { referenceImages: await Promise.all(params.reference_images.map(toDataUrl)) },
      ...params.resolution === undefined ? {} : { resolution: params.resolution },
      ...params.aspect_ratio === undefined ? {} : { aspectRatio: params.aspect_ratio },
      ...params.enable_audio === undefined ? {} : { enableAudio: params.enable_audio },
    }, controller.signal)
    const outcome = await stack.client.pollVideoTask(credential, submission.taskId, controller.signal)
    return {
      region: stack.region,
      model: model.id,
      task_id: submission.taskId,
      videos: [...outcome.videos],
      ...outcome.credit === undefined ? {} : { credit: outcome.credit },
      ...outcome.warnings === undefined || outcome.warnings.length === 0 ? {} : { warnings: [...outcome.warnings] },
    }
  } catch (error: unknown) {
    throw new OpError(error instanceof Error ? error.message : String(error), 'video_failed', 502)
  } finally {
    clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// Credits / check-in / benefits
// ---------------------------------------------------------------------------

export interface AccountCreditsRow {
  region: WorkBuddyRegion
  accountId: string
  name: string
  selected: boolean
  credits?: {
    total: number
    expiringSoon: number
    resettingSoon?: number
    nearestExpiryMs?: number
    packages: Array<{ name?: string; remain: number; size?: number; monthly: boolean; expiresAtMs?: number; refreshAtMs?: number }>
  }
  error?: string
}

/** Read remaining credits for every enabled region / every listed account. */
export async function readAllCredits(
  config: QoderWorkBuddyConfig,
  stacks: Stacks,
  regionFilter?: string,
): Promise<AccountCreditsRow[]> {
  const only = normalizeRegion(regionFilter)
  const rows: AccountCreditsRow[] = []
  for (const region of REGIONS) {
    if (only !== undefined && region !== only) continue
    if (config.regions[region].enabled === false) continue
    let accounts
    try {
      accounts = await stacks[region].accounts()
    } catch {
      continue
    }
    const results = await Promise.all(accounts.map(async account => {
      const row: AccountCreditsRow = {
        region,
        accountId: account.id,
        name: account.name,
        selected: account.selected,
      }
      try {
        const value = await stacks[region].creditsOf(account.id, true)
        if (value === undefined) {
          row.error = 'credential unavailable'
          return row
        }
        row.credits = {
          total: value.total,
          expiringSoon: value.expiringSoon,
          ...value.resettingSoon === undefined ? {} : { resettingSoon: value.resettingSoon },
          ...value.nearestExpiryMs === undefined ? {} : { nearestExpiryMs: value.nearestExpiryMs },
          packages: value.packages.map(pkg => ({
            ...pkg.packageName === undefined ? {} : { name: pkg.packageName },
            remain: pkg.remain,
            ...pkg.size === undefined ? {} : { size: pkg.size },
            monthly: pkg.monthly,
            ...pkg.expiresAtMs === undefined ? {} : { expiresAtMs: pkg.expiresAtMs },
            ...pkg.refreshAtMs === undefined ? {} : { refreshAtMs: pkg.refreshAtMs },
          })),
        }
      } catch (error: unknown) {
        row.error = error instanceof Error ? error.message : String(error)
      }
      return row
    }))
    rows.push(...results)
  }
  return rows
}

export interface CheckinResult {
  region: WorkBuddyRegion
  accountId: string
  name: string
  enterprise: boolean
  status?: Record<string, unknown>
  claim?: Record<string, unknown>
  error?: string
}

/** Read (and optionally claim) the daily check-in reward for one account. */
export async function checkin(
  config: QoderWorkBuddyConfig,
  stacks: Stacks,
  options?: { region?: string; account_id?: string; claim?: boolean },
): Promise<CheckinResult[]> {
  const only = normalizeRegion(options?.region)
  const out: CheckinResult[] = []
  for (const region of REGIONS) {
    if (only !== undefined && region !== only) continue
    if (config.regions[region].enabled === false) continue
    const accounts = await stacks[region].accounts()
    for (const account of accounts) {
      if (options?.account_id !== undefined && !account.id.startsWith(options.account_id)) continue
      const row: CheckinResult = { region, accountId: account.id, name: account.name, enterprise: account.enterprise }
      if (account.enterprise) {
        row.error = 'enterprise accounts have no consumer daily check-in'
        out.push(row)
        continue
      }
      const credential = await stacks[region].store.credentialForUse(account.id, 'on-demand').catch(() => undefined)
        ?? await stacks[region].credentialFor(account.id)
      if (credential === undefined) {
        row.error = 'credential unavailable'
        out.push(row)
        continue
      }
      try {
        const status = await stacks[region].client.fetchCheckinStatus(credential)
        row.status = { ...status }
        await stacks[region].recordCheckinStatus(account.id, status.todayCheckedIn ? 'checked-in' : 'not-checked-in')
        if (options?.claim === true && !status.todayCheckedIn) {
          const claim = await stacks[region].client.claimDailyCheckin(credential)
          row.claim = { ...claim }
          await stacks[region].recordCheckinStatus(account.id, 'checked-in')
        }
      } catch (error: unknown) {
        row.error = error instanceof Error ? error.message : String(error)
      }
      out.push(row)
    }
  }
  return out
}

/** Read (and optionally claim) promotional benefits for every account. */
export async function benefits(
  config: QoderWorkBuddyConfig,
  stacks: Stacks,
  options?: { region?: string; claim?: boolean },
): Promise<Array<Record<string, unknown>>> {
  const only = normalizeRegion(options?.region)
  const out: Array<Record<string, unknown>> = []
  for (const region of REGIONS) {
    if (only !== undefined && region !== only) continue
    if (config.regions[region].enabled === false) continue
    const accounts = await stacks[region].accounts()
    for (const account of accounts) {
      if (account.enterprise) continue
      const credential = await stacks[region].store.credentialForUse(account.id, 'on-demand').catch(() => undefined)
        ?? await stacks[region].credentialFor(account.id)
      if (credential === undefined) continue
      try {
        const list = await stacks[region].client.fetchBenefits(credential)
        const claimed: string[] = []
        if (options?.claim === true) {
          for (const benefit of list) {
            if (benefit.active && !benefit.claimed) {
              await stacks[region].client.claimBenefit(credential, benefit.kind)
              claimed.push(benefit.kind)
            }
          }
        }
        out.push({
          region,
          accountId: account.id,
          name: account.name,
          benefits: list.map(benefit => ({ ...benefit })),
          ...claimed.length === 0 ? {} : { claimed },
        })
      } catch (error: unknown) {
        out.push({ region, accountId: account.id, name: account.name, error: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  return out
}

export { WorkBuddyNoAccountError, WorkBuddyPoolExhaustedError, openAiErrorBody }
