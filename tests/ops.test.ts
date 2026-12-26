import test from 'node:test'
import assert from 'node:assert/strict'
import { isolateEnv } from './helpers.ts'
const cleanupIsolation = await isolateEnv()
test.after(() => cleanupIsolation())
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpError, ask, checkin, createStacks, defaultModelFor, normalizeRegion, readAllCredits, stripRegionPrefix, toDataUrl } from '../src/ops.ts'
import { FakeClient, FakeStore, catalogOf, fakeChoice, fakeCredential, failureResult, makeConfig, okSse, sseResult, withTempHome } from './helpers.ts'
import { readAccountProbes } from '../src/probe-store.ts'

function stacksFor(options?: { chatHandler?: ConstructorParameters<typeof FakeClient>[0] extends infer O ? O extends { chatHandler?: infer H } ? H : never : never; credits?: number }) {
  const config = makeConfig()
  config.gateway.apiKey = 'k'
  const store = new FakeStore([{ choice: fakeChoice('acc1', { selected: true }), credential: fakeCredential('acc1') }])
  const client = new FakeClient({
    ...options?.chatHandler === undefined ? {} : { chatHandler: options.chatHandler },
    ...options?.credits === undefined ? {} : { credits: options.credits },
  })
  const stacks = createStacks(config, { warn: () => undefined, error: () => undefined }, {
    cn: { store: store as never, client: client as never, catalog: catalogOf('cn'), failoverGapMs: 5 },
    global: { store: new FakeStore([]) as never, client: new FakeClient() as never, catalog: catalogOf('global'), failoverGapMs: 5 },
  })
  return { config, stacks, client, store }
}

const logger = { warn: () => undefined, error: () => undefined }

test('defaultModelFor prefers deepseek-v4.1-flash, then a free model, then the first', () => {
  const { stacks } = stacksFor()
  assert.equal(defaultModelFor(stacks.cn), 'deepseek-v4.1-flash')
})

test('checkin supports both regions (global accounts can claim the daily check-in too)', async () => {
  const home = await withTempHome()
  try {
    const config = makeConfig()
    const globalStore = new FakeStore([{ choice: fakeChoice('gacc', { selected: true }), credential: fakeCredential('gacc') }])
    const globalClient = new FakeClient()
    const stacks = createStacks(config, logger, {
      cn: { store: new FakeStore([]) as never, client: new FakeClient() as never, catalog: catalogOf('cn') },
      global: { store: globalStore as never, client: globalClient as never, catalog: catalogOf('global') },
    })
    const readOnly = await checkin(config, stacks, { region: 'global' })
    assert.equal(readOnly.length, 1)
    assert.equal(readOnly[0]?.error, undefined)
    assert.equal((readOnly[0]?.status as { todayCheckedIn?: boolean } | undefined)?.todayCheckedIn, false)
    // Read-only CLI/MCP checkin also writes today's check-in state for the panel.
    const probeAfterRead = (await readAccountProbes())?.regions.global.find(probe => probe.accountId === 'gacc')
    assert.equal(probeAfterRead?.status, 'not-checked-in')
    assert.ok((probeAfterRead?.statusAtMs ?? 0) > 0)
    const claimed = await checkin(config, stacks, { region: 'global', claim: true })
    assert.equal(claimed[0]?.claim?.['credit'], 10)
    assert.equal(claimed[0]?.error, undefined)
    const probeAfterClaim = (await readAccountProbes())?.regions.global.find(probe => probe.accountId === 'gacc')
    assert.equal(probeAfterClaim?.status, 'checked-in')
  } finally {
    home.restore()
    await home.cleanup()
  }
})

test('stripRegionPrefix and normalizeRegion', () => {
  assert.deepEqual(stripRegionPrefix('global/gpt-5.6-sol'), { region: 'global', upstreamId: 'gpt-5.6-sol' })
  assert.deepEqual(stripRegionPrefix('cn/glm-5.3'), { region: 'cn', upstreamId: 'glm-5.3' })
  assert.deepEqual(stripRegionPrefix('glm-5.3'), { upstreamId: 'glm-5.3' })
  assert.equal(normalizeRegion('CN'), 'cn')
  assert.equal(normalizeRegion('global'), 'global')
  assert.equal(normalizeRegion('auto'), undefined)
  assert.throws(() => normalizeRegion('mars'), OpError)
})

test('toDataUrl turns a local file into a base64 data URL and passes URLs through', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qoder-wb-image-'))
  try {
    const file = join(dir, 'pixel.png')
    await writeFile(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const dataUrl = await toDataUrl(file)
    assert.match(dataUrl, /^data:image\/png;base64,/u)
    assert.equal(await toDataUrl('https://example.com/a.png'), 'https://example.com/a.png')
    assert.equal(await toDataUrl('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ask sends one WorkBuddy request and returns content + credits consumed', async () => {
  const { config, stacks, client } = stacksFor({
    chatHandler: () => sseResult(okSse('答案是 42', { reasoning: '思考过程', usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7, credit: 0.25 } })),
  })
  const result = await ask(config, stacks, logger, { prompt: '1+1 等于几？', model: 'free-model', system: '只回答数字' })
  assert.equal(result.region, 'cn')
  assert.equal(result.model, 'free-model')
  assert.equal(result.content, '答案是 42')
  assert.equal(result.reasoning_content, '思考过程')
  assert.equal(result.credits_consumed, 0.25)
  assert.equal(result.usage?.total_tokens, 7)
  assert.equal(result.finish_reason, 'stop')
  assert.equal(result.account.id, 'acc1')

  const sent = JSON.parse(client.calls[0]!.bodyJson) as { model: string; stream: boolean; messages: Array<{ role: string; content: string }> }
  assert.equal(sent.model, 'free-model')
  assert.equal(sent.stream, true)
  assert.deepEqual(sent.messages.slice(-2).map(message => message.role), ['system', 'user'])
})

test('ask uses the default model when none is given', async () => {
  const { config, stacks, client } = stacksFor({ chatHandler: () => sseResult(okSse('ok')) })
  const result = await ask(config, stacks, logger, { prompt: 'hi' })
  assert.equal(result.model, 'deepseek-v4.1-flash')
  assert.equal(JSON.parse(client.calls[0]!.bodyJson).model, 'deepseek-v4.1-flash')
})

test('ask surfaces upstream failures as OpError with the classified kind', async () => {
  const { config, stacks } = stacksFor({ chatHandler: () => failureResult('soft_rate', 429, '{"code":6004,"msg":"limited"}', '5') })
  await assert.rejects(
    () => ask(config, stacks, logger, { prompt: 'hi', model: 'fast-model' }),
    (error: unknown) => error instanceof OpError && error.code === 'soft_rate' && error.status === 429,
  )
})

test('ask validates input and missing accounts', async () => {
  const { config, stacks } = stacksFor()
  await assert.rejects(() => ask(config, stacks, logger, { prompt: '   ' }), (error: unknown) => error instanceof OpError && error.code === 'invalid_args')

  const emptyStore = new FakeStore([])
  const emptyStacks = createStacks(config, logger, {
    cn: { store: emptyStore as never, client: new FakeClient() as never, catalog: catalogOf('cn') },
    global: { store: emptyStore as never, client: new FakeClient() as never, catalog: catalogOf('global') },
  })
  await assert.rejects(() => ask(config, emptyStacks, logger, { prompt: 'hi' }), (error: unknown) => error instanceof OpError && (error.code === 'not_signed_in' || error.code === 'no_account'))
})

test('readAllCredits reads per-account remaining credits', async () => {
  const { config, stacks } = stacksFor({ credits: 777.25 })
  const rows = await readAllCredits(config, stacks)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.region, 'cn')
  assert.equal(rows[0]?.name, '账号acc1')
  assert.equal(rows[0]?.selected, true)
  assert.equal(rows[0]?.credits?.total, 777.25)
  assert.deepEqual(rows[0]?.credits?.packages, [])
})
