import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { catalogCachePath, readCatalogCache, saveCatalogCache } from '../src/catalog-store.ts'
import { createStacks } from '../src/ops.ts'
import { FakeClient, FakeStore, fakeChoice, fakeCredential, makeConfig, SAMPLE_MODELS, withTempHome } from './helpers.ts'

const logger = { warn: () => undefined, error: () => undefined }

test('live model catalog persists across fresh stacks, region switches and corrupt cache files', async () => {
  const home = await withTempHome()
  try {
    const config = makeConfig()
    const liveModels = [
      ...SAMPLE_MODELS,
      { id: 'live-only-model', name: 'Live Only', contextWindow: 512_000, maxTokens: 32_000, creditMultiplier: 0, supportsImages: false, supportsToolCall: true },
    ]
    const makeStack = (client: FakeClient) => createStacks(config, logger, {
      cn: {
        store: new FakeStore([{ choice: fakeChoice('acc1', { selected: true }), credential: fakeCredential('acc1') }]) as never,
        client: client as never,
      },
      global: { store: new FakeStore([]) as never, client: new FakeClient() as never },
    }).cn

    const first = makeStack(new FakeClient({ models: liveModels }))
    assert.equal(first.catalogIsLive(), false)
    await first.ensureCatalog(true)
    assert.equal(first.catalogIsLive(), true)
    assert.ok(first.models().some(model => model.id === 'live-only-model'))
    const fetchedAt = first.catalogFetchedAt()
    assert.ok(fetchedAt !== undefined && fetchedAt > 0)

    // File written, with the live roster.
    const cache = await readCatalogCache('cn')
    assert.ok(cache !== undefined)
    assert.ok(cache.models.some(model => model.id === 'live-only-model'))
    assert.equal(cache.fetchedAtMs, fetchedAt)

    // A brand-new stack (next MCP tool call / gateway restart) starts live from
    // the cache — no network fetch needed for the catalog to stay intact.
    const second = makeStack(new FakeClient({ models: [] }))
    assert.equal(second.catalogIsLive(), true)
    assert.ok(second.models().some(model => model.id === 'live-only-model'))
    assert.equal(second.catalogFetchedAt(), fetchedAt)

    // Region isolation: global cache stays absent/static.
    assert.equal(await readCatalogCache('global'), undefined)

    // Saving a region only touches that region.
    await saveCatalogCache('global', { fetchedAtMs: 12345, models: [liveModels[0]!] })
    const after = await readCatalogCache('cn')
    assert.ok(after?.models.some(model => model.id === 'live-only-model'))
    assert.equal((await readCatalogCache('global'))?.fetchedAtMs, 12345)

    // A corrupt cache file degrades gracefully to the static snapshot.
    await mkdir(dirname(catalogCachePath()), { recursive: true })
    await writeFile(catalogCachePath(), '{broken json')
    const third = makeStack(new FakeClient({ models: [] }))
    assert.equal(third.catalogIsLive(), false)
    assert.equal(await readCatalogCache('cn'), undefined)
  } finally {
    home.restore()
    await home.cleanup()
  }
})
