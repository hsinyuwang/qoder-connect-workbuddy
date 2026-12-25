import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { configPath, defaultConfig, loadConfig, normalizeConfig, saveConfig, generateLocalApiKey, LOCAL_KEY_PREFIX } from '../src/config.ts'
import { withTempHome } from './helpers.ts'

test('normalizeConfig fills defaults and rejects bad fields instead of throwing', () => {
  const config = normalizeConfig({
    gateway: { port: 'not-a-port', apiKey: 42, autoStart: 'yes' },
    defaultRegion: 'mars',
    regions: { cn: { enabled: false, accountId: 7 }, global: null },
    pool: { enabled: 'x', creditFloor: -5, order: [1, 'a', ''] },
    request: { channelPerturbation: 'sometimes', wireProfile: 'weird' },
    catalog: { ttlMs: 1 },
  })
  assert.equal(config.gateway.port, defaultConfig().gateway.port)
  assert.equal(config.gateway.apiKey, '')
  assert.equal(config.gateway.autoStart, true)
  assert.equal(config.defaultRegion, 'auto')
  assert.equal(config.regions.cn.enabled, false)
  assert.equal(config.regions.cn.accountId, undefined)
  assert.equal(config.regions.global.enabled, true)
  assert.equal(config.pool.enabled, true)
  assert.equal(config.pool.creditFloor, 0)
  assert.deepEqual(config.pool.order, ['a'])
  assert.equal(config.request.channelPerturbation, 'failure')
  assert.equal(config.request.wireProfile, undefined)
  assert.equal(config.catalog.ttlMs, 15_000)
})

test('generateLocalApiKey has entropy and the local prefix', () => {
  const a = generateLocalApiKey()
  const b = generateLocalApiKey()
  assert.ok(a.startsWith(LOCAL_KEY_PREFIX))
  assert.notEqual(a, b)
  assert.ok(a.length > 30)
})

test('loadConfig generates and persists a stable API key, saveConfig round-trips', async () => {
  const home = await withTempHome()
  try {
    const first = await loadConfig()
    assert.ok(first.gateway.apiKey.startsWith(LOCAL_KEY_PREFIX))
    assert.equal(configPath(), join(home.dir, 'config.json'))
    const raw = JSON.parse(await readFile(configPath(), 'utf8')) as { gateway: { apiKey: string } }
    assert.equal(raw.gateway.apiKey, first.gateway.apiKey)
    // A second load keeps the same key instead of rotating it.
    const second = await loadConfig()
    assert.equal(second.gateway.apiKey, first.gateway.apiKey)
    // Edits round-trip.
    second.regions.cn = { enabled: true, accountId: 'abc123', disabledModels: ['x'] }
    second.defaultRegion = 'global'
    await saveConfig(second)
    const third = await loadConfig()
    assert.equal(third.regions.cn.accountId, 'abc123')
    assert.deepEqual(third.regions.cn.disabledModels, ['x'])
    assert.equal(third.defaultRegion, 'global')
    assert.equal(third.gateway.apiKey, first.gateway.apiKey)
  } finally {
    home.restore()
    await home.cleanup()
  }
})

test('loadConfig without ensureApiKey never writes or invents a key', async () => {
  const home = await withTempHome()
  try {
    const config = await loadConfig({ ensureApiKey: false })
    assert.equal(config.gateway.apiKey, '')
    await assert.rejects(readFile(configPath(), 'utf8'))
  } finally {
    home.restore()
    await home.cleanup()
  }
})
