import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { loadConfig, saveConfig } from '../src/config.ts'
import { createStacks } from '../src/ops.ts'
import { buildSnapshot } from '../src/panel.ts'
import { bumpUsageStats, emptyRegionUsage, hasUsage, readUsageStats, usageStatsPath } from '../src/stats-store.ts'
import { FakeClient, FakeStore, catalogOf, fakeChoice, fakeCredential, makeConfig, isolateEnv, withTempHome } from './helpers.ts'

const cleanupIsolation = await isolateEnv()
test.after(() => cleanupIsolation())

test('bumpUsageStats persists per-region and per-model counters; corrupt file reads as undefined', async () => {
  const home = await withTempHome()
  try {
    assert.equal(await readUsageStats(), undefined)
    await bumpUsageStats('cn', { requests: 2, successes: 1, failures: 1, failovers: 1, credits: 0.75, modelId: 'fast-model', modelRequests: 2, modelCredits: 0.75 })
    await bumpUsageStats('cn', { requests: 1, successes: 1, credits: 0.25, modelId: 'free-model', modelRequests: 1, modelCredits: 0.25 })
    await bumpUsageStats('global', { requests: 1, successes: 1, credits: 2, modelId: 'gpt-5.6-sol', modelRequests: 1, modelCredits: 2 })
    const stats = await readUsageStats()
    assert.ok(stats !== undefined)
    assert.equal(stats.regions.cn.requests, 3)
    assert.equal(stats.regions.cn.successes, 2)
    assert.equal(stats.regions.cn.failures, 1)
    assert.equal(stats.regions.cn.failovers, 1)
    assert.equal(stats.regions.cn.credits, 1)
    assert.deepEqual(stats.regions.cn.byModel['fast-model'], { requests: 2, credits: 0.75 })
    assert.deepEqual(stats.regions.cn.byModel['free-model'], { requests: 1, credits: 0.25 })
    assert.equal(stats.regions.global.requests, 1)
    assert.equal(stats.regions.global.credits, 2)
    assert.equal(hasUsage(stats.regions.cn), true)
    assert.equal(hasUsage(emptyRegionUsage()), false)
    // Concurrent bumps are serialised by the lock — no lost updates.
    await Promise.all(Array.from({ length: 6 }, () => bumpUsageStats('cn', { requests: 1, modelId: 'fast-model', modelRequests: 1 })))
    const after = await readUsageStats()
    assert.equal(after?.regions.cn.requests, 9)
    assert.equal(after?.regions.cn.byModel['fast-model']?.requests, 8)

    await mkdir(dirname(usageStatsPath()), { recursive: true })
    await writeFile(usageStatsPath(), '{broken json')
    assert.equal(await readUsageStats(), undefined)
  } finally {
    home.restore()
    await home.cleanup()
  }
})

test('stack.chat + noteCredit write the shared usage file and buildSnapshot reads it', async () => {
  const config = makeConfig()
  config.gateway.apiKey = 'k'
  const home = await withTempHome()
  try {
    await saveConfig(config)
    const store = new FakeStore([{ choice: fakeChoice('acc1', { selected: true }), credential: fakeCredential('acc1') }])
    const client = new FakeClient({
      chatHandler: () => {
        const body = new Response('', { status: 200 })
        void body
        return { ok: true, response: new Response('data: {}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } }) } as never
      },
    })
    const stacks = createStacks(config, { warn: () => undefined, error: () => undefined }, {
      cn: { store: store as never, client: client as never, catalog: catalogOf('cn'), failoverGapMs: 5 },
      global: { store: new FakeStore([]) as never, client: new FakeClient() as never, catalog: catalogOf('global'), failoverGapMs: 5 },
    })
    const outcome = await stacks.cn.chat(JSON.stringify({ model: 'fast-model', messages: [{ role: 'user', content: 'hi' }] }), 'fast-model', new AbortController().signal)
    assert.equal(outcome.ok, true)
    stacks.cn.noteCredit('fast-model', 0.5)
    await new Promise(resolve => setTimeout(resolve, 200))

    const persisted = await readUsageStats()
    assert.equal(persisted?.regions.cn.requests, 1)
    assert.equal(persisted?.regions.cn.successes, 1)
    assert.equal(persisted?.regions.cn.credits, 0.5)
    assert.deepEqual(persisted?.regions.cn.byModel['fast-model'], { requests: 1, credits: 0.5 })

    const snapshot = await buildSnapshot({ config, stacks, logger: { warn: () => undefined, error: () => undefined } })
    const cn = (snapshot['regions'] as Record<string, Record<string, unknown>>)['cn']!
    const stats = cn['stats'] as { requests: number; successes: number; credits: number; byModel: Array<{ modelId: string; requests: number; credits: number }> }
    assert.equal(stats.requests, 1)
    assert.equal(stats.successes, 1)
    assert.equal(stats.credits, 0.5)
    assert.deepEqual(stats.byModel, [{ modelId: 'fast-model', requests: 1, credits: 0.5 }])
    // A fresh stacks object (like every new MCP tool call) still sees the persisted numbers.
    const configAgain = await loadConfig({ ensureApiKey: false })
    const freshStacks = createStacks(configAgain, { warn: () => undefined, error: () => undefined }, {
      cn: { store: new FakeStore([]) as never, client: new FakeClient() as never, catalog: catalogOf('cn') },
      global: { store: new FakeStore([]) as never, client: new FakeClient() as never, catalog: catalogOf('global') },
    })
    const snapshot2 = await buildSnapshot({ config: configAgain, stacks: freshStacks })
    const cn2 = (snapshot2['regions'] as Record<string, Record<string, unknown>>)['cn']!
    assert.equal((cn2['stats'] as { requests: number }).requests, 1)
  } finally {
    home.restore()
    await home.cleanup()
  }
})
