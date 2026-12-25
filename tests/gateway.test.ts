import test from 'node:test'
import assert from 'node:assert/strict'
import { isolateEnv } from './helpers.ts'
const cleanupIsolation = await isolateEnv()
test.after(() => cleanupIsolation())
import { canonicalModelId, CompletionCollector, resolveModelTarget, startGateway, tokenMatches } from '../src/gateway.ts'
import { createStacks, type Stacks } from '../src/ops.ts'
import { defaultConfig } from '../src/config.ts'
import { FakeClient, FakeStore, catalogOf, fakeChoice, fakeCredential, failureResult, makeConfig, okSse, sseChunk, finalChunk, sseResult } from './helpers.ts'
import type { WorkBuddyChatResult } from '../src/upstream.ts'
import { FULLWIDTH_BAR, MARKUP_TOKEN } from '../src/dsml-recovery.ts'

const KEY = 'test-local-key'
const AUTH = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }

interface TestGateway {
  baseUrl: string
  origin: string
  close: () => Promise<void>
  client: FakeClient
  store: FakeStore
  stacks: Stacks
}

async function gatewayWith(options?: {
  chatHandler?: (credential: { uid: string }, bodyJson: string) => WorkBuddyChatResult
  accounts?: string[]
  credits?: number
  poolOrder?: string[]
  poolEnabled?: boolean
  defaultRegion?: 'auto' | 'cn' | 'global'
  enabledModelIds?: string[]
  imageModelIds?: string[]
}): Promise<TestGateway> {
  const accounts = options?.accounts ?? ['acc1']
  const config = makeConfig()
  config.gateway.apiKey = KEY
  config.regions.cn = {
    ...config.regions.cn,
    pool: {
      ...config.regions.cn.pool,
      enabled: options?.poolEnabled !== false,
      ...options?.poolOrder === undefined ? {} : { order: options.poolOrder },
    },
  }
  config.defaultRegion = options?.defaultRegion ?? 'auto'
  if (options?.enabledModelIds !== undefined) config.regions.cn = { ...config.regions.cn, enabledModelIds: options.enabledModelIds }
  if (options?.imageModelIds !== undefined) config.regions.cn = { ...config.regions.cn, imageModelIds: options.imageModelIds }
  const entries = accounts.map((id, index) => ({
    choice: fakeChoice(id, { selected: index === 0 }),
    credential: fakeCredential(id),
  }))
  const store = new FakeStore(entries)
  const client = new FakeClient({
    ...options?.chatHandler === undefined ? {} : { chatHandler: (credential, bodyJson) => options.chatHandler!(credential as { uid: string }, bodyJson) },
    ...options?.credits === undefined ? {} : { credits: options.credits },
  })
  const stacks = createStacks(config, { warn: () => undefined, error: () => undefined }, {
    cn: { store: store as never, client: client as never, catalog: catalogOf('cn'), failoverGapMs: 5 },
    global: { store: new FakeStore([]) as never, client: new FakeClient() as never, catalog: catalogOf('global'), failoverGapMs: 5 },
  })
  const gateway = await startGateway({ config, stacks, port: 0, host: '127.0.0.1' })
  return {
    baseUrl: gateway.baseUrl,
    origin: gateway.baseUrl.replace(/\/v1$/u, ''),
    close: () => gateway.close(),
    client,
    store,
    stacks,
  }
}

test('resolveModelTarget maps canonical, prefixed and bare ids', () => {
  const config = { ...defaultConfig(), gateway: { ...defaultConfig().gateway, apiKey: 'k' } }
  const cnModels = new Set(['fast-model', 'glm-5.3'])
  const globalModels = new Set(['glm-5.3', 'gpt-5.6-sol'])
  const ctx = {
    config,
    regionHasAccounts: { cn: true, global: true },
    modelIdsInRegion: (region: 'cn' | 'global', id: string) => (region === 'cn' ? cnModels : globalModels).has(id),
  }
  assert.deepEqual(resolveModelTarget('global/gpt-5.6-sol', ctx), { region: 'global', upstreamModelId: 'gpt-5.6-sol', canonicalId: 'global/gpt-5.6-sol' })
  assert.deepEqual(resolveModelTarget('cn/glm-5.3', ctx), { region: 'cn', upstreamModelId: 'glm-5.3', canonicalId: 'cn/glm-5.3' })
  // Bare id present in both regions resolves to CN first.
  assert.deepEqual(resolveModelTarget('glm-5.3', ctx), { region: 'cn', upstreamModelId: 'glm-5.3', canonicalId: 'glm-5.3' })
  assert.deepEqual(resolveModelTarget('gpt-5.6-sol', ctx), { region: 'global', upstreamModelId: 'gpt-5.6-sol', canonicalId: 'global/gpt-5.6-sol' })
  assert.equal(resolveModelTarget('no-such-model', ctx), undefined)
  // CN unavailable: a bare global-known id falls through to global.
  const cnEmpty = { ...ctx, regionHasAccounts: { cn: false, global: true } }
  assert.equal(resolveModelTarget('glm-5.3', cnEmpty)?.region, 'global')
  // defaultRegion pins the region when it knows the model.
  const pinned = { ...ctx, config: { ...config, defaultRegion: 'global' as const } }
  assert.equal(resolveModelTarget('glm-5.3', pinned)?.region, 'global')
  assert.equal(canonicalModelId('cn', 'x'), 'x')
  assert.equal(canonicalModelId('global', 'x'), 'global/x')
})

test('tokenMatches accepts bearer and raw keys, rejects others', () => {
  assert.equal(tokenMatches(`Bearer ${KEY}`, KEY), true)
  assert.equal(tokenMatches(`bearer ${KEY}`, KEY), true)
  assert.equal(tokenMatches(KEY, KEY), true)
  assert.equal(tokenMatches('Bearer wrong', KEY), false)
  assert.equal(tokenMatches(undefined, KEY), false)
  assert.equal(tokenMatches(`Bearer ${KEY}`, ''), false)
})

test('gateway: /health is open, /v1/models needs the key and lists the region roster', async () => {
  const gw = await gatewayWith()
  try {
    const health = await fetch(`${gw.origin}/health`)
    assert.equal(health.status, 200)
    const healthBody = await health.json() as { ok: boolean; name: string; regions: { cn: { accounts: boolean } } }
    assert.equal(healthBody.ok, true)
    assert.equal(healthBody.name, 'qoder-connect-workbuddy')
    assert.equal(healthBody.regions.cn.accounts, true)

    const noAuth = await fetch(`${gw.baseUrl}/models`)
    assert.equal(noAuth.status, 401)
    const noAuthBody = await noAuth.json() as { error: { code: string } }
    assert.equal(noAuthBody.error.code, 'invalid_api_key')

    const models = await fetch(`${gw.baseUrl}/models`, { headers: AUTH })
    assert.equal(models.status, 200)
    const body = await models.json() as { object: string; data: Array<{ id: string; owned_by: string; credit_multiplier?: number }> }
    assert.equal(body.object, 'list')
    assert.deepEqual(body.data.map(item => item.id), ['fast-model', 'deepseek-v4.1-flash', 'free-model'])
    assert.equal(body.data[0]?.owned_by, 'workbuddy')
    assert.equal(body.data[2]?.credit_multiplier, 0)

    const one = await fetch(`${gw.baseUrl}/models/free-model`, { headers: AUTH })
    assert.equal(one.status, 200)
    assert.equal((await one.json() as { id: string }).id, 'free-model')
  } finally {
    await gw.close()
  }
})

test('gateway: unknown model -> 404, prefixed model without an account -> 401', async () => {
  const gw = await gatewayWith({ accounts: [] })
  try {
    const unknown = await fetch(`${gw.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ model: 'nope', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(unknown.status, 404)
    assert.equal((await unknown.json() as { error: { code: string } }).error.code, 'model_not_found')

    const global = await fetch(`${gw.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ model: 'global/gpt-5.6-sol', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(global.status, 401)
    assert.equal((await global.json() as { error: { type: string } }).error.type, 'not_signed_in')

    const badJson = await fetch(`${gw.baseUrl}/chat/completions`, { method: 'POST', headers: AUTH, body: '{not json' })
    assert.equal(badJson.status, 400)
    const noModel = await fetch(`${gw.baseUrl}/chat/completions`, { method: 'POST', headers: AUTH, body: JSON.stringify({ messages: [] }) })
    assert.equal(noModel.status, 400)
  } finally {
    await gw.close()
  }
})

test('gateway: non-streaming chat returns an OpenAI chat.completion built from the upstream SSE', async () => {
  const gw = await gatewayWith({
    chatHandler: () => sseResult(okSse('你好，世界', {
      reasoning: '想一想',
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, credit: 0.42 },
    })),
  })
  try {
    const response = await fetch(`${gw.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        stream: false,
        messages: [{ role: 'developer', content: 'You are helpful.' }, { role: 'user', content: 'say hi' }],
      }),
    })
    assert.equal(response.status, 200)
    const body = await response.json() as {
      object: string
      choices: Array<{ message: { role: string; content: string; reasoning_content?: string }; finish_reason: string }>
      usage: { credit: number; prompt_tokens: number; completion_tokens: number }
    }
    assert.equal(body.object, 'chat.completion')
    assert.equal(body.choices[0]?.message.role, 'assistant')
    assert.equal(body.choices[0]?.message.content, '你好，世界')
    assert.equal(body.choices[0]?.message.reasoning_content, '想一想')
    assert.equal(body.choices[0]?.finish_reason, 'stop')
    assert.equal(body.usage.credit, 0.42)
    assert.equal(body.usage.prompt_tokens, 10)

    // What actually went upstream: model id, stream forced true, developer role
    // normalized to system, leading system message guaranteed.
    assert.equal(gw.client.calls.length, 1)
    const sent = JSON.parse(gw.client.calls[0]!.bodyJson) as { model: string; stream: boolean; messages: Array<{ role: string }> }
    assert.equal(sent.model, 'deepseek-v4.1-flash')
    assert.equal(sent.stream, true)
    assert.equal(sent.messages[0]?.role, 'system')
    assert.ok(sent.messages.every(message => message.role !== 'developer'))
  } finally {
    await gw.close()
  }
})

test('gateway: streaming chat relays SSE frames including [DONE]', async () => {
  const gw = await gatewayWith({
    chatHandler: () => sseResult(sseChunk({ role: 'assistant', content: '' }) + sseChunk({ content: '流式' }) + sseChunk({ content: '回答' }) + finalChunk({ usage: { total_tokens: 3 } }) + 'data: [DONE]\n\n'),
  })
  try {
    const response = await fetch(`${gw.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ model: 'fast-model', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/u)
    const text = await response.text()
    assert.match(text, /流式/u)
    assert.match(text, /回答/u)
    assert.match(text, /data: \[DONE\]/u)
    const frames = text.split('\n\n').filter(frame => frame.startsWith('data: ') && !frame.includes('[DONE]'))
    const chunks = frames.map(frame => JSON.parse(frame.slice(6)) as { choices: Array<{ delta: { content?: string } }> })
    const content = chunks.map(chunk => chunk.choices[0]?.delta.content ?? '').join('')
    assert.equal(content, '流式回答')
  } finally {
    await gw.close()
  }
})

test('gateway: upstream soft_rate maps to 429 with Retry-After and cools the account down', async () => {
  const gw = await gatewayWith({
    chatHandler: () => failureResult('soft_rate', 429, '{"code":6004,"msg":"rate limited"}', '7'),
  })
  try {
    const response = await fetch(`${gw.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ model: 'fast-model', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(response.status, 429)
    assert.equal(response.headers.get('retry-after'), '7')
    const body = await response.json() as { error: { type: string; message: string } }
    assert.equal(body.error.type, 'soft_rate')
    assert.match(body.error.message, /rate limited/u)

    // The account is now cooling down in the pool: the next request does not
    // even reach the upstream and answers pool_exhausted.
    const second = await fetch(`${gw.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ model: 'fast-model', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(second.status, 503)
    assert.equal((await second.json() as { error: { code: string } }).error.code, 'WORKBUDDY_POOL_EXHAUSTED')
    assert.equal(gw.client.calls.length, 1)
  } finally {
    await gw.close()
  }
})

test('gateway: account pool fails over to the next account and says so in the stream', async () => {
  const gw = await gatewayWith({
    accounts: ['acc1', 'acc2'],
    poolOrder: ['acc1', 'acc2'],
    chatHandler: (credential) => {
      if (credential.uid === 'acc1') return failureResult('soft_rate', 429, '{"code":6004,"msg":"本轮额度已用完"}', '1')
      return sseResult(okSse('第二个账号回答了'))
    },
  })
  try {
    const response = await fetch(`${gw.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ model: 'fast-model', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.match(text, /第二个账号回答了/u)
    assert.match(text, /已改用池中另一个账号回答/u)
    assert.equal(gw.client.calls.length, 2)
    assert.equal(gw.client.calls[0]!.credential.uid, 'acc1')
    assert.equal(gw.client.calls[1]!.credential.uid, 'acc2')
  } finally {
    await gw.close()
  }
})

test('gateway: model_busy does not rotate the pool', async () => {
  const gw = await gatewayWith({
    accounts: ['acc1', 'acc2'],
    poolOrder: ['acc1', 'acc2'],
    chatHandler: () => failureResult('model_busy', 429, '{"code":14003,"msg":"busy"}'),
  })
  try {
    const response = await fetch(`${gw.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ model: 'fast-model', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(response.status, 429)
    assert.equal((await response.json() as { error: { type: string } }).error.type, 'model_busy')
    assert.equal(gw.client.calls.length, 1)
  } finally {
    await gw.close()
  }
})

test('gateway: DSML markup written as text becomes real tool_calls (non-streaming)', async () => {
  const mark = `${FULLWIDTH_BAR}DSML${FULLWIDTH_BAR}`
  const markup = `<${mark}tool_calls><${mark}invoke name="bash"><${mark}parameter name="command">ls -la</${mark}parameter></${mark}invoke></${mark}tool_calls>`
  const gw = await gatewayWith({ chatHandler: () => sseResult(okSse(markup)) })
  try {
    const response = await fetch(`${gw.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({
        model: 'free-model',
        stream: false,
        messages: [{ role: 'user', content: 'list files' }],
        tools: [{
          type: 'function',
          function: {
            name: 'bash',
            description: 'run a shell command',
            parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
          },
        }],
      }),
    })
    assert.equal(response.status, 200)
    const body = await response.json() as { choices: Array<{ message: { content: string | null; tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }> }; finish_reason: string }> }
    const message = body.choices[0]!.message
    assert.equal(message.tool_calls?.length, 1)
    assert.equal(message.tool_calls?.[0]?.type, 'function')
    assert.equal(message.tool_calls?.[0]?.function.name, 'bash')
    assert.deepEqual(JSON.parse(message.tool_calls?.[0]?.function.arguments ?? '{}'), { command: 'ls -la' })
    assert.equal(body.choices[0]?.finish_reason, 'tool_calls')
    assert.ok(message.content === null || message.content === '')
    assert.equal(markup.includes(MARKUP_TOKEN), false) // the single-bar spelling differs from the doubled-bar token
  } finally {
    await gw.close()
  }
})

test('gateway: DSML markup is recovered into tool_calls frames when streaming', async () => {
  const mark = `${FULLWIDTH_BAR}DSML${FULLWIDTH_BAR}`
  const markup = `<${mark}tool_calls><${mark}invoke name="bash"><${mark}parameter name="command">pwd</${mark}parameter></${mark}invoke></${mark}tool_calls>`
  const gw = await gatewayWith({ chatHandler: () => sseResult(okSse(markup)) })
  try {
    const response = await fetch(`${gw.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({
        model: 'free-model',
        stream: true,
        messages: [{ role: 'user', content: 'where am i' }],
        tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } } }],
      }),
    })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.match(text, /"tool_calls"/u)
    assert.match(text, /pwd/u)
    assert.doesNotMatch(text, /DSML/u)
  } finally {
    await gw.close()
  }
})

test('CompletionCollector accumulates streamed tool-call arguments by index', () => {
  const collector = new CompletionCollector()
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'x', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  collector.write(chunk({ role: 'assistant', content: '' }))
  collector.write(chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"com' } }] }))
  collector.write(chunk({ tool_calls: [{ index: 0, function: { arguments: 'mand":"ls"}' } }] }))
  collector.write(chunk({}, 'tool_calls'))
  collector.write('data: [DONE]\n\n')
  collector.end()
  const completion = collector.toCompletion('m') as { choices: Array<{ message: { content: string | null; tool_calls: Array<{ id: string; function: { name: string; arguments: string } }> }; finish_reason: string }> }
  assert.equal(completion.choices[0]?.finish_reason, 'tool_calls')
  assert.equal(completion.choices[0]?.message.content, null)
  assert.equal(completion.choices[0]?.message.tool_calls[0]?.id, 'call_1')
  assert.equal(completion.choices[0]?.message.tool_calls[0]?.function.name, 'bash')
  assert.deepEqual(JSON.parse(completion.choices[0]?.message.tool_calls[0]?.function.arguments ?? '{}'), { command: 'ls' })
})

test('gateway: models tab selections filter /v1/models and per-model image switch blocks image input', async () => {
  const gw = await gatewayWith({
    enabledModelIds: ['free-model'],
    imageModelIds: ['free-model'],
    chatHandler: () => sseResult(okSse('ok')),
  })
  try {
    const models = await fetch(`${gw.baseUrl}/models`, { headers: AUTH })
    const listed = await models.json() as { data: Array<{ id: string }> }
    assert.deepEqual(listed.data.map(item => item.id), ['free-model'])

    const withImage = (model: string) => JSON.stringify({
      model,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'look at this' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      }],
    })

    // fast-model is image-capable upstream but its image checkbox is off → blocked locally.
    const blocked = await fetch(`${gw.baseUrl}/chat/completions`, { method: 'POST', headers: AUTH, body: withImage('fast-model') })
    assert.equal(blocked.status, 400)
    const blockedBody = await blocked.json() as { error: { code: string } }
    assert.equal(blockedBody.error.code, 'image_input_disabled')
    assert.equal(gw.client.calls.length, 0)

    // free-model has its image checkbox on → passes through to the upstream.
    const allowed = await fetch(`${gw.baseUrl}/chat/completions`, { method: 'POST', headers: AUTH, body: withImage('free-model') })
    assert.equal(allowed.status, 200)
    assert.equal(gw.client.calls.length, 1)
    assert.equal(JSON.parse(gw.client.calls[0]!.bodyJson).model, 'free-model')
  } finally {
    await gw.close()
  }
})

test('gateway: pool.selected restricts which accounts may serve', async () => {
  const gw = await gatewayWith({
    accounts: ['acc1', 'acc2'],
    poolOrder: ['acc1', 'acc2'],
    chatHandler: (credential) => sseResult(okSse('answered by ' + credential.uid)),
  })
  try {
  const all = await fetch(`${gw.baseUrl}/chat/completions`, {
    method: 'POST', headers: AUTH,
    body: JSON.stringify({ model: 'fast-model', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(all.status, 200)
  assert.equal(gw.client.calls[0]!.credential.uid, 'acc1')
  gw.stacks.cn.applyPoolConfig({ enabled: true, creditFloor: 0, mode: 'manual', order: ['acc1', 'acc2'], selected: ['acc2'] })
  const selected = await fetch(`${gw.baseUrl}/chat/completions`, {
    method: 'POST', headers: AUTH,
    body: JSON.stringify({ model: 'fast-model', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(selected.status, 200)
  assert.equal(gw.client.calls[1]!.credential.uid, 'acc2')
  gw.stacks.cn.applyPoolConfig({ enabled: true, creditFloor: 0, mode: 'auto', selected: ['__none__'] })
  const none = await fetch(`${gw.baseUrl}/chat/completions`, {
    method: 'POST', headers: AUTH,
    body: JSON.stringify({ model: 'fast-model', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(none.status, 503)
  assert.equal((await none.json() as { error: { code: string } }).error.code, 'WORKBUDDY_POOL_EXHAUSTED')
  } finally {
    await gw.close()
  }
})

test('gateway: /stats requires the local key and reports per-region request counters', async () => {
  const gw = await gatewayWith({
    chatHandler: () => sseResult(okSse('hi', { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, credit: 0.5 } })),
  })
  try {
    const noAuth = await fetch(`${gw.origin}/stats`)
    assert.equal(noAuth.status, 401)
    const chat = await fetch(`${gw.baseUrl}/chat/completions`, {
      method: 'POST', headers: AUTH,
      body: JSON.stringify({ model: 'fast-model', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(chat.status, 200)
    await chat.json()
    const stats = await fetch(`${gw.origin}/stats`, { headers: AUTH })
    assert.equal(stats.status, 200)
    const body = await stats.json() as { name: string; regions: { cn: { stats: { requests: number; successes: number; credits: number; byModel: Array<{ modelId: string; requests: number; credits: number }> }; probes: unknown[] }; global: { stats: { requests: number } } } }
    assert.equal(body.name, 'qoder-connect-workbuddy')
    assert.equal(body.regions.cn.stats.requests, 1)
    assert.equal(body.regions.cn.stats.successes, 1)
    assert.equal(body.regions.cn.stats.credits, 0.5)
    assert.equal(body.regions.cn.stats.byModel[0]?.modelId, 'fast-model')
    assert.ok(Array.isArray(body.regions.cn.probes))
    assert.equal(body.regions.global.stats.requests, 0)
  } finally {
    await gw.close()
  }
})
