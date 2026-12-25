/**
 * Shared test fixtures: a fake credential store + fake upstream client + SSE
 * builders. Nothing here contacts WorkBuddy or reads real credentials.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { normalizeConfig, type QoderWorkBuddyConfig } from '../src/config.ts'
import type { WorkBuddyAccountChoice, WorkBuddyCredential } from '../src/auth.ts'
import type { WorkBuddyChatResult, WorkBuddyRegion } from '../src/upstream.ts'
import type { WorkBuddyModelInfo } from '../src/catalog.ts'

export const SAMPLE_MODELS: readonly WorkBuddyModelInfo[] = [
  { id: 'fast-model', name: 'Fast', contextWindow: 300_000, maxTokens: 48_000, creditMultiplier: 0.15, supportsImages: true, supportsToolCall: true },
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', contextWindow: 1_000_000, maxTokens: 128_000, creditMultiplier: 0.11, supportsImages: true, supportsToolCall: true },
  { id: 'free-model', name: 'Free', contextWindow: 960_000, maxTokens: 64_000, creditMultiplier: 0, supportsImages: true, supportsToolCall: true },
]

export function fakeCredential(uid: string, overrides: Partial<WorkBuddyCredential> = {}): WorkBuddyCredential {
  return {
    accessToken: `access-${uid}`,
    refreshToken: `refresh-${uid}`,
    expiresAtMs: Date.now() + 24 * 3600_000,
    domain: 'www.codebuddy.cn',
    uid,
    nickname: `账号${uid}`,
    source: 'dsh',
    owner: 'plugin',
    filePath: `/virtual/${uid}.json`,
    ...overrides,
  }
}

export function fakeChoice(id: string, overrides: Partial<WorkBuddyAccountChoice> = {}): WorkBuddyAccountChoice {
  return {
    id,
    accountName: `账号${id}`,
    domain: 'www.codebuddy.cn',
    source: 'dsh',
    credentialOwner: 'plugin',
    tokenExpiresAtMs: Date.now() + 24 * 3600_000,
    filePath: `/virtual/${id}.json`,
    selected: false,
    ...overrides,
  }
}

/** Minimal stand-in for WorkBuddyCredentialStore. */
export class FakeStore {
  choices: WorkBuddyAccountChoice[]
  credentials: Map<string, WorkBuddyCredential>
  selectedId: string | undefined

  constructor(entries: Array<{ choice: WorkBuddyAccountChoice; credential: WorkBuddyCredential }>) {
    this.choices = entries.map(entry => ({ ...entry.choice }))
    this.credentials = new Map(entries.map(entry => [entry.choice.id, entry.credential]))
    this.selectedId = entries.find(entry => entry.choice.selected)?.choice.id
  }

  async accounts(): Promise<WorkBuddyAccountChoice[]> {
    return this.choices.map(choice => ({ ...choice, selected: choice.id === this.selectedId }))
  }

  selectAccount(accountId: string | undefined): void {
    this.selectedId = accountId
  }

  async credentialFor(accountId: string): Promise<WorkBuddyCredential | undefined> {
    return this.credentials.get(accountId)
  }

  async credentialForUse(accountId: string): Promise<WorkBuddyCredential | undefined> {
    return this.credentials.get(accountId)
  }

  async resolve(): Promise<WorkBuddyCredential> {
    const id = this.selectedId ?? this.choices[0]?.id
    const credential = id === undefined ? undefined : this.credentials.get(id)
    if (credential === undefined) throw new Error('no WorkBuddy sign-in found')
    return credential
  }

  async renewCredentialForUse(credential: WorkBuddyCredential): Promise<WorkBuddyCredential> {
    return credential
  }

  async refreshAfterSessionDead(credential: WorkBuddyCredential): Promise<WorkBuddyCredential> {
    return credential
  }

  async diagnose(): Promise<Record<string, unknown>> {
    return { fake: true }
  }

  async clearDismissals(): Promise<boolean> {
    return true
  }

  async removeAccount(accountId: string): Promise<boolean> {
    const index = this.choices.findIndex(choice => choice.id === accountId)
    if (index === -1) return false
    this.choices.splice(index, 1)
    this.credentials.delete(accountId)
    if (this.selectedId === accountId) this.selectedId = this.choices[0]?.id
    return true
  }

  async addOAuthAccount(credential: WorkBuddyCredential & { uid: string }): Promise<string> {
    const id = `oauth-${credential.uid}`
    this.choices.push(fakeChoice(id, { accountName: credential.nickname ?? id, selected: false }))
    this.credentials.set(id, credential)
    return id
  }

  async logout(): Promise<void> {
    this.choices = []
    this.credentials.clear()
  }
}

export type FakeChatHandler = (credential: WorkBuddyCredential, bodyJson: string, signal?: AbortSignal) => Promise<WorkBuddyChatResult> | WorkBuddyChatResult

/** Minimal stand-in for WorkBuddyUpstreamClient. */
export class FakeClient {
  calls: Array<{ credential: WorkBuddyCredential; bodyJson: string }> = []
  chatHandler: FakeChatHandler
  models: readonly WorkBuddyModelInfo[]
  credits: number

  constructor(options?: { chatHandler?: FakeChatHandler; models?: readonly WorkBuddyModelInfo[]; credits?: number }) {
    this.chatHandler = options?.chatHandler ?? (() => sseResult(okSse('hello from fake upstream')))
    this.models = options?.models ?? SAMPLE_MODELS
    this.credits = options?.credits ?? 1234.5
  }

  async chatStream(credential: WorkBuddyCredential, bodyJson: string, signal?: AbortSignal): Promise<WorkBuddyChatResult> {
    this.calls.push({ credential, bodyJson })
    return this.chatHandler(credential, bodyJson, signal)
  }

  async fetchModels(): Promise<{ models: readonly WorkBuddyModelInfo[] }> {
    return { models: this.models }
  }

  async fetchCredits(): Promise<{ total: number; packages: never[]; expiringSoon: number }> {
    return { total: this.credits, packages: [], expiringSoon: 0 }
  }

  async refreshToken(): Promise<{ accessToken: string }> {
    return { accessToken: 'refreshed' }
  }

  async fetchCheckinStatus(): Promise<Record<string, unknown>> {
    return { active: true, todayCheckedIn: false, streakDays: 3, dailyCredit: 10, todayCredit: 10, isStreakDay: false, nextStreakDay: 4, streakBonusDays: 7, streakBonusCredit: 50 }
  }

  async claimDailyCheckin(): Promise<Record<string, unknown>> {
    return { credit: 10, streakDays: 4, isStreakDay: false }
  }

  async fetchGrowthStreak(): Promise<Record<string, unknown>> {
    return { days: 3, monthTotalDays: 3, monthConsumedDays: 0, nextTierRemaining: 4, availableTiers: [], makeupCardBalance: 0 }
  }

  async fetchGrowthToday(): Promise<Record<string, unknown>> {
    return { date: '2026-12-25', isActive: true, score: 1 }
  }

  async redeemGrowthTier(_credential: unknown, tier: string): Promise<Record<string, unknown>> {
    return { tier, credit: 5 }
  }
}

export function sseChunk(delta: Record<string, unknown>, extra?: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ id: 'chatcmpl-test', model: 'test-model', created: 1700000000, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: '' }], ...extra })}\n\n`
}

export function finalChunk(usage?: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ id: 'chatcmpl-test', model: 'test-model', created: 1700000000, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...usage === undefined ? {} : { usage } })}\n\n`
}

/** The common happy-path SSE body: optional reasoning, content, usage, [DONE]. */
export function okSse(content = 'hello', options?: { reasoning?: string; usage?: Record<string, unknown>; toolCalls?: unknown[] }): string {
  let out = sseChunk({ role: 'assistant', content: '' })
  if (options?.reasoning !== undefined) out += sseChunk({ content: '', reasoning_content: options.reasoning })
  if (options?.toolCalls !== undefined) out += sseChunk({ tool_calls: options.toolCalls })
  else if (content !== '') out += sseChunk({ content })
  out += finalChunk(options?.usage)
  out += 'data: [DONE]\n\n'
  return out
}

export function sseResult(text: string, status = 200): WorkBuddyChatResult {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
  return { ok: true, response: new Response(stream, { status, headers: { 'Content-Type': 'text/event-stream' } }) }
}

export function failureResult(kind: string, status: number, message: string, retryAfter?: string): WorkBuddyChatResult {
  return { ok: false, status, kind, message, ...retryAfter === undefined ? {} : { retryAfter } } as unknown as WorkBuddyChatResult
}

export function makeConfig(overrides?: Partial<QoderWorkBuddyConfig>): QoderWorkBuddyConfig {
  const base = normalizeConfig({
    gateway: { host: '127.0.0.1', port: 0, apiKey: 'test-local-key', autoStart: false },
    pool: { enabled: true, creditFloor: 0 },
  })
  return { ...base, ...overrides }
}

export function catalogOf(region: WorkBuddyRegion = 'cn'): WorkBuddyCatalog {
  const catalog = new WorkBuddyCatalog(region)
  catalog.set(SAMPLE_MODELS, 'upstream')
  return catalog
}

/** Create a throwaway QODER_WORKBUDDY_HOME and return a cleanup. */
export async function withTempHome(): Promise<{ dir: string; cleanup: () => Promise<void>; restore: () => void }> {
  const dir = await mkdtemp(join(tmpdir(), 'qoder-workbuddy-test-'))
  const previous = process.env['QODER_WORKBUDDY_HOME']
  process.env['QODER_WORKBUDDY_HOME'] = dir
  return {
    dir,
    cleanup: async () => { await rm(dir, { recursive: true, force: true }) },
    restore: () => {
      if (previous === undefined) delete process.env['QODER_WORKBUDDY_HOME']
      else process.env['QODER_WORKBUDDY_HOME'] = previous
    },
  }
}

/**
 * Point the plugin home AND every desktop-credential lookup location at an
 * empty temp directory, so a test never reads or copies a real WorkBuddy
 * sign-in from the machine running it. Call once at the top of a test file:
 *
 *   const cleanupIsolation = await isolateEnv()
 *   test.after(() => cleanupIsolation())
 */
export async function isolateEnv(): Promise<() => Promise<void>> {
  const dir = await mkdtemp(join(tmpdir(), 'qoder-workbuddy-iso-'))
  await mkdir(join(dir, 'la'), { recursive: true })
  await mkdir(join(dir, 'ad'), { recursive: true })
  const env = process.env
  env['QODER_WORKBUDDY_HOME'] = join(dir, 'home')
  env['WORKBUDDY_AUTH_FILE'] = join(dir, 'noauth', 'workbuddy-desktop.info')
  env['LOCALAPPDATA'] = join(dir, 'la')
  env['APPDATA'] = join(dir, 'ad')
  env['USERPROFILE'] = dir
  env['HOME'] = dir
  return () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
