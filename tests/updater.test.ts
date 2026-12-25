import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import {
  applyUpdatePackage,
  checkForUpdate,
  compareVersions,
  hashFromSums,
  readZipEntries,
  resolveInstallTarget,
  runUpdate,
  UPDATE_DIR_ENV,
  type FetchLike,
} from '../src/updater.ts'
import { isolateEnv, withTempHome } from './helpers.ts'

const cleanupIsolation = await isolateEnv()
test.after(() => cleanupIsolation())

function makeZip(files: Record<string, string | Buffer>, options?: { deflate?: boolean }): Buffer {
  const chunks: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const nameBuf = Buffer.from(name, 'utf8')
    const method = options?.deflate === true ? 8 : 0
    const body = options?.deflate === true ? deflateRawSync(data) : data
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    chunks.push(local, nameBuf, body)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt32LE(body.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, nameBuf)
    offset += 30 + nameBuf.length + body.length
  }
  const centralBuf = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Object.keys(files).length, 8)
  eocd.writeUInt16LE(Object.keys(files).length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, centralBuf, eocd])
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

function releaseFixture(version: string, zip: Buffer | undefined, sums: string | undefined, options?: { tagPrefix?: string }) {
  const assets: Array<Record<string, unknown>> = []
  if (zip !== undefined) {
    assets.push({ name: `qoder-connect-workbuddy-${version}.zip`, browser_download_url: `https://example.test/plugin-${version}.zip`, size: zip.length })
  }
  if (sums !== undefined) {
    assets.push({ name: 'SHA256SUMS', browser_download_url: 'https://example.test/SHA256SUMS' })
  }
  const json = JSON.stringify({
    tag_name: `${options?.tagPrefix ?? 'v'}${version}`,
    html_url: `https://github.com/hsinyuwang/qoder-connect-workbuddy/releases/tag/v${version}`,
    published_at: '2026-12-25T00:00:00Z',
    body: `notes for ${version}`,
    assets,
  })
  return { json, assets }
}

function fakeFetch(routes: Record<string, { status?: number; text?: string; json?: unknown; bytes?: Buffer }>): FetchLike {
  return async (input) => {
    const url = String(input)
    const route = routes[url]
    if (route === undefined) return new Response('not found', { status: 404 })
    const status = route.status ?? 200
    if (route.bytes !== undefined) return new Response(route.bytes, { status, headers: { 'Content-Type': 'application/zip' } })
    if (route.json !== undefined) return new Response(JSON.stringify(route.json), { status, headers: { 'Content-Type': 'application/json' } })
    return new Response(route.text ?? '', { status })
  }
}

const API_URL = 'https://api.github.com/repos/hsinyuwang/qoder-connect-workbuddy/releases/latest'

test('compareVersions / hashFromSums / readZipEntries handle store + deflate + unsafe paths', () => {
  assert.equal(compareVersions('0.2.15', '0.2.14'), 1)
  assert.equal(compareVersions('v0.2.15', '0.2.15'), 0)
  assert.equal(compareVersions('0.2.9', '0.2.10'), -1)
  assert.equal(compareVersions('1.0.0', '0.99.99'), 1)
  assert.equal(hashFromSums(`${'a'.repeat(64)}  qoder-connect-workbuddy-0.2.15.zip\n`, 'qoder-connect-workbuddy-0.2.15.zip'), 'a'.repeat(64))
  assert.equal(hashFromSums(`x  other.zip\n`, 'qoder-connect-workbuddy-0.2.15.zip'), undefined)

  const files = { 'a.txt': 'hello', '.qoder-plugin/plugin.json': '{"version":"0.2.15"}' }
  for (const deflate of [false, true]) {
    const zip = makeZip(files, { deflate })
    const entries = readZipEntries(zip)
    assert.equal(entries.length, 2)
    const text = entries.find(entry => entry.name === 'a.txt')
    assert.equal(text?.data.toString('utf8'), 'hello')
  }
  const evil = makeZip({ '../escape.txt': 'nope' })
  assert.throws(() => readZipEntries(evil), /不安全/)
})

test('checkForUpdate reports newer / same / API failure', async () => {
  const zip = makeZip({ 'a.txt': 'x' })
  const newer = releaseFixture('0.2.16', zip, `${sha256(zip)}  qoder-connect-workbuddy-0.2.16.zip\n`)
  const up = await checkForUpdate({
    currentVersion: '0.2.15',
    fetchImpl: fakeFetch({ [API_URL]: { json: JSON.parse(newer.json) } }),
  })
  assert.equal(up.ok, true)
  assert.equal(up.hasUpdate, true)
  assert.equal(up.latestVersion, '0.2.16')
  assert.equal(up.zipUrl, 'https://example.test/plugin-0.2.16.zip')
  assert.equal(up.sumsUrl, 'https://example.test/SHA256SUMS')

  const same = releaseFixture('0.2.15', zip, `${sha256(zip)}  qoder-connect-workbuddy-0.2.15.zip\n`)
  const flat = await checkForUpdate({
    currentVersion: '0.2.15',
    fetchImpl: fakeFetch({ [API_URL]: { json: JSON.parse(same.json) } }),
  })
  assert.equal(flat.ok, true)
  assert.equal(flat.hasUpdate, false)

  const broken = await checkForUpdate({
    currentVersion: '0.2.15',
    fetchImpl: fakeFetch({ [API_URL]: { status: 404, text: 'missing' } }),
  })
  assert.equal(broken.ok, false)
  assert.match(broken.error ?? '', /HTTP 404/)
})

test('applyUpdatePackage overwrites code, keeps the registered manifest, and backs up first', async () => {
  const home = await withTempHome()
  try {
    const target = await mkdtemp(join(tmpdir(), 'qoder-workbuddy-target-'))
    try {
      await mkdir(join(target, '.qoder-plugin'), { recursive: true })
      await mkdir(join(target, 'lib'), { recursive: true })
      await writeFile(join(target, '.qoder-plugin', 'plugin.json'), JSON.stringify({ name: 'qoder-connect-workbuddy', version: '0.2.6' }))
      await writeFile(join(target, 'lib', 'version.js'), 'export const WORKBUDDY_CONNECT_VERSION = "0.2.14"')
      await writeFile(join(target, 'old.txt'), 'old')
      const zip = makeZip({
        '.qoder-plugin/plugin.json': JSON.stringify({ name: 'qoder-connect-workbuddy', version: '0.2.15' }),
        'lib/cli.js': '// cli 0.2.15',
        'lib/version.js': 'export const WORKBUDDY_CONNECT_VERSION = "0.2.15"',
        'templates/panel.html': '<html>new panel</html>',
      }, { deflate: true })
      const result = await applyUpdatePackage(zip, { targetDir: target, version: '0.2.15', nowMs: Date.UTC(2026, 11, 25, 4, 0, 0) })
      assert.equal(result.preservedManifest, true)
      assert.ok(result.backupPath !== undefined)
      assert.equal(result.filesWritten, 3)
      // Code replaced…
      assert.equal(await readFile(join(target, 'lib', 'version.js'), 'utf8'), 'export const WORKBUDDY_CONNECT_VERSION = "0.2.15"')
      assert.equal(await readFile(join(target, 'templates', 'panel.html'), 'utf8'), '<html>new panel</html>')
      // …the host-registered manifest version is preserved…
      const manifest = JSON.parse(await readFile(join(target, '.qoder-plugin', 'plugin.json'), 'utf8')) as { version: string }
      assert.equal(manifest.version, '0.2.6')
      // …and the backup holds the old files.
      assert.equal(await readFile(join(result.backupPath!, 'lib', 'version.js'), 'utf8'), 'export const WORKBUDDY_CONNECT_VERSION = "0.2.14"')
      assert.ok((await readdir(join(result.backupPath!))).includes('old.txt'))
    } finally {
      await rm(target, { recursive: true, force: true })
    }
  } finally {
    home.restore()
    await home.cleanup()
  }
})

test('applyUpdatePackage rejects a package missing required files', async () => {
  const target = await mkdtemp(join(tmpdir(), 'qoder-workbuddy-target-'))
  try {
    const zip = makeZip({ 'README.md': 'nothing useful' })
    await assert.rejects(() => applyUpdatePackage(zip, { targetDir: target, version: '0.2.15' }), /缺少 .*plugin\.json/)
  } finally {
    await rm(target, { recursive: true, force: true })
  }
})

test('runUpdate end-to-end: verifies SHA256, applies over target, refuses tampered/missing sums', async () => {
  const home = await withTempHome()
  const target = await mkdtemp(join(tmpdir(), 'qoder-workbuddy-target-'))
  try {
    await mkdir(join(target, '.qoder-plugin'), { recursive: true })
    await mkdir(join(target, 'lib'), { recursive: true })
    await writeFile(join(target, '.qoder-plugin', 'plugin.json'), JSON.stringify({ name: 'qoder-connect-workbuddy', version: '0.2.6' }))
    await writeFile(join(target, 'lib', 'version.js'), '// old version')

    const version = '0.2.16'
    const zip = makeZip({
      '.qoder-plugin/plugin.json': JSON.stringify({ name: 'qoder-connect-workbuddy', version }),
      'lib/cli.js': '// new cli',
      'lib/version.js': `export const WORKBUDDY_CONNECT_VERSION = "${version}"`,
      'templates/panel.html': '<html>panel 0.2.16</html>',
    })
    const sums = `${sha256(zip)}  qoder-connect-workbuddy-${version}.zip\n`
    const release = releaseFixture(version, zip, sums)
    const zipUrl = `https://example.test/plugin-${version}.zip`
    const okFetch = fakeFetch({
      [API_URL]: { json: JSON.parse(release.json) },
      'https://example.test/SHA256SUMS': { text: sums },
      [zipUrl]: { bytes: zip },
    })

    const result = await runUpdate({ currentVersion: '0.2.15', targetDir: target, fetchImpl: okFetch, restartGateway: false })
    assert.equal(result.ok, true)
    assert.equal(result.updated, true)
    assert.equal(result.check.latestVersion, version)
    assert.equal(await readFile(join(target, 'lib', 'version.js'), 'utf8'), `export const WORKBUDDY_CONNECT_VERSION = "${version}"`)
    const manifest = JSON.parse(await readFile(join(target, '.qoder-plugin', 'plugin.json'), 'utf8')) as { version: string }
    assert.equal(manifest.version, '0.2.6')

    // Already latest → no download, no change.
    const noopFetch = fakeFetch({ [API_URL]: { json: JSON.parse(release.json) } })
    const noop = await runUpdate({ currentVersion: version, targetDir: target, fetchImpl: noopFetch, restartGateway: false })
    assert.equal(noop.ok, true)
    assert.equal(noop.updated, false)
    assert.match(noop.message, /已是最新版本/)

    // Tampered ZIP → SHA256 mismatch, target untouched.
    const badFetch = fakeFetch({
      [API_URL]: { json: JSON.parse(release.json) },
      'https://example.test/SHA256SUMS': { text: `${'0'.repeat(64)}  qoder-connect-workbuddy-${version}.zip\n` },
      [zipUrl]: { bytes: zip },
    })
    const bad = await runUpdate({ currentVersion: '0.2.15', targetDir: target, fetchImpl: badFetch, restartGateway: false })
    assert.equal(bad.ok, false)
    assert.equal(bad.updated, false)
    assert.match(bad.error ?? '', /SHA256 校验失败/)
    assert.equal(await readFile(join(target, 'lib', 'version.js'), 'utf8'), `export const WORKBUDDY_CONNECT_VERSION = "${version}"`)

    // Missing SHA256SUMS → refuse.
    const noSums = releaseFixture(version, zip, undefined)
    const refuseFetch = fakeFetch({
      [API_URL]: { json: JSON.parse(noSums.json) },
      [zipUrl]: { bytes: zip },
    })
    const refused = await runUpdate({ currentVersion: '0.2.15', targetDir: target, fetchImpl: refuseFetch, restartGateway: false })
    assert.equal(refused.ok, false)
    assert.match(refused.error ?? '', /SHA256SUMS/)
  } finally {
    await rm(target, { recursive: true, force: true })
    home.restore()
    await home.cleanup()
  }
})

test('resolveInstallTarget honours explicit dir and env override', async () => {
  const previous = process.env[UPDATE_DIR_ENV]
  try {
    process.env[UPDATE_DIR_ENV] = 'C:/custom/plugin-dir'
    assert.match(await resolveInstallTarget(), /custom[\\/]plugin-dir$/)
    const explicit = await resolveInstallTarget({ targetDir: 'C:/explicit/dir' })
    assert.match(explicit, /explicit[\\/]dir$/)
  } finally {
    if (previous === undefined) delete process.env[UPDATE_DIR_ENV]
    else process.env[UPDATE_DIR_ENV] = previous
  }
})
