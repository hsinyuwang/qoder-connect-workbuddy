/**
 * Built-in plugin updater (方案 2).
 *
 * Without publishing to the Qoder marketplace and without manual ZIP imports:
 *   1. ask GitHub Releases for the latest tag;
 *   2. download `qoder-connect-workbuddy-<version>.zip` + `SHA256SUMS`;
 *   3. verify SHA256 and the ZIP structure;
 *   4. back up the current install dir, unpack over it (keeping the host's
 *      registered `.qoder-plugin/plugin.json`), roll back on failure;
 *   5. restart the local gateway and ask the user to restart Qoder CN.
 *
 * Zero runtime dependencies: a minimal ZIP reader (stored + deflate) lives here.
 *
 * @module qoder-connect-workbuddy/updater
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { loadConfig, type QoderWorkBuddyConfig } from './config.ts'
import { UPDATE } from './constants.ts'
import { ensureGateway, packageRoot, stopGateway } from './daemon.ts'
import { resolveWorkBuddyHome } from './host-peers.ts'
import { PLUGIN_NAME, WORKBUDDY_CONNECT_VERSION } from './version.ts'

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export const DEFAULT_UPDATE_REPO = UPDATE.DEFAULT_REPO
export const UPDATE_REPO_ENV = UPDATE.REPO_ENV
export const UPDATE_DIR_ENV = UPDATE.DIR_ENV

export function updateRepo(): string {
  const fromEnv = (process.env[UPDATE_REPO_ENV] ?? '').trim()
  return fromEnv !== '' ? fromEnv : DEFAULT_UPDATE_REPO
}

/** Numeric semver comparison (`0.2.15` > `0.2.14`); prerelease suffix ignored. */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string): number[] => {
    const core = value.trim().replace(/^v/i, '').split('-')[0] ?? ''
    return core.split('.').map(part => {
      const n = Number.parseInt(part, 10)
      return Number.isFinite(n) ? n : 0
    })
  }
  const a = parse(left)
  const b = parse(right)
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i += 1) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

export interface UpdateCheckResult {
  ok: boolean
  currentVersion: string
  latestVersion?: string
  hasUpdate: boolean
  releaseUrl?: string
  publishedAt?: string
  notes?: string
  zipUrl?: string
  zipAssetName?: string
  sumsUrl?: string
  error?: string
}

export async function checkForUpdate(options?: {
  currentVersion?: string
  fetchImpl?: FetchLike
  timeoutMs?: number
  repo?: string
}): Promise<UpdateCheckResult> {
  const currentVersion = options?.currentVersion ?? WORKBUDDY_CONNECT_VERSION
  const fetchImpl = options?.fetchImpl ?? fetch
  const repo = options?.repo ?? updateRepo()
  const timeoutMs = options?.timeoutMs ?? UPDATE.API_TIMEOUT_MS
  const fail = (error: string): UpdateCheckResult => ({ ok: false, currentVersion, hasUpdate: false, error })
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `${PLUGIN_NAME}/${currentVersion}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return fail(`GitHub Releases API 返回 HTTP ${response.status}`)
    const data = await response.json() as Record<string, unknown>
    const tag = typeof data['tag_name'] === 'string' ? data['tag_name'].trim() : ''
    const latestVersion = tag.replace(/^v/i, '')
    if (!/^\d+(\.\d+)*/.test(latestVersion)) return fail('GitHub Release 缺少有效的 tag_name')
    const assets = Array.isArray(data['assets']) ? data['assets'] as Array<Record<string, unknown>> : []
    const nameOf = (asset: Record<string, unknown>): string => typeof asset['name'] === 'string' ? asset['name'] : ''
    const urlOf = (asset: Record<string, unknown>): string => typeof asset['browser_download_url'] === 'string' ? asset['browser_download_url'] : ''
    const zip = assets.find(asset => nameOf(asset) === `qoder-connect-workbuddy-${latestVersion}.zip`)
      ?? assets.find(asset => nameOf(asset).endsWith('.zip'))
    const sums = assets.find(asset => nameOf(asset) === 'SHA256SUMS')
    return {
      ok: true,
      currentVersion,
      latestVersion,
      hasUpdate: compareVersions(latestVersion, currentVersion) > 0,
      ...typeof data['html_url'] === 'string' ? { releaseUrl: data['html_url'] } : {},
      ...typeof data['published_at'] === 'string' ? { publishedAt: data['published_at'] } : {},
      ...typeof data['body'] === 'string' ? { notes: data['body'].slice(0, 4000) } : {},
      ...zip === undefined ? {} : { zipUrl: urlOf(zip), zipAssetName: nameOf(zip) },
      ...sums === undefined ? {} : { sumsUrl: urlOf(sums) },
    }
  } catch (error: unknown) {
    return fail(`检查更新失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Extract `<sha256>  <filename>` for one file from a SHA256SUMS document. */
export function hashFromSums(text: string, fileName: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line)
    if (match === null) continue
    const candidate = (match[2] ?? '').split(/[\\/]/).pop() ?? ''
    if (candidate === fileName) return (match[1] ?? '').toLowerCase()
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Minimal ZIP reader (central directory + stored/deflate entries)
// ---------------------------------------------------------------------------

export interface ZipEntry {
  name: string
  data: Buffer
}

function isSafeZipPath(name: string): boolean {
  if (name === '' || name.includes('\0')) return false
  if (name.startsWith('/') || name.startsWith('\\')) return false
  if (/^[a-zA-Z]:/.test(name)) return false
  return !name.split(/[\\/]/).some(segment => segment === '..')
}

export function readZipEntries(buffer: Buffer): ZipEntry[] {
  const MAX_ENTRY_BYTES = 64 * 1024 * 1024
  const MAX_TOTAL_BYTES = 256 * 1024 * 1024
  let totalUncompressed = 0
  let eocd = -1
  const scanStart = Math.max(0, buffer.length - 22 - 65535)
  for (let i = buffer.length - 22; i >= scanStart; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('更新包不是有效的 ZIP（找不到中央目录）')
  const total = buffer.readUInt16LE(eocd + 10)
  const cdOffset = buffer.readUInt32LE(eocd + 16)
  if (cdOffset === 0xffffffff || total === 0xffff) throw new Error('不支持 ZIP64 更新包')
  const entries: ZipEntry[] = []
  let offset = cdOffset
  for (let i = 0; i < total; i += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('ZIP 中央目录损坏')
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const uncompressedSize = buffer.readUInt32LE(offset + 24)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const rawName = buffer.toString('utf8', offset + 46, offset + 46 + nameLength)
    offset += 46 + nameLength + extraLength + commentLength
    if (rawName.endsWith('/')) continue
    const name = rawName.replace(/\\/g, '/')
    if (!isSafeZipPath(name)) throw new Error(`ZIP 包含不安全的路径：${rawName}`)
    if (uncompressedSize > MAX_ENTRY_BYTES) throw new Error(`ZIP 条目过大：${name}`)
    totalUncompressed += uncompressedSize
    if (totalUncompressed > MAX_TOTAL_BYTES) throw new Error('ZIP 解压后体积超出限制')
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`ZIP 本地头损坏：${name}`)
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > buffer.length) throw new Error(`ZIP 数据越界：${name}`)
    const compressed = buffer.subarray(dataStart, dataEnd)
    let data: Buffer
    if (method === 0) data = Buffer.from(compressed)
    else if (method === 8) data = inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES })
    else throw new Error(`不支持的 ZIP 压缩方式 ${method}（${name}）`)
    entries.push({ name, data })
  }
  return entries
}

export function verifyZipHash(buffer: Buffer, expectedHex: string): boolean {
  const actual = createHash('sha256').update(buffer).digest('hex')
  return actual === expectedHex.toLowerCase()
}

// ---------------------------------------------------------------------------
// Target dir + apply
// ---------------------------------------------------------------------------

async function readQoderInstallPaths(): Promise<string[]> {
  const home = homedir()
  const manifests = [
    join(home, '.qoder-cn', 'plugins', 'installed_plugins_v2.json'),
    join(home, '.qoder-cn', 'plugins', 'installed_plugins.json'),
    join(home, '.qoder', 'plugins', 'installed_plugins_v2.json'),
    join(home, '.qoder', 'plugins', 'installed_plugins.json'),
  ]
  const paths: string[] = []
  for (const manifest of manifests) {
    try {
      const data = JSON.parse(await readFile(manifest, 'utf8')) as { plugins?: Record<string, { installPath?: unknown }> }
      const plugins = data.plugins ?? {}
      for (const [key, value] of Object.entries(plugins)) {
        if (!key.startsWith(`${PLUGIN_NAME}@`)) continue
        if (typeof value.installPath === 'string' && value.installPath !== '') paths.push(value.installPath)
      }
    } catch {
      // manifest absent or unreadable — try the next one
    }
  }
  return paths
}

/**
 * Resolve the plugin directory to update:
 * explicit option/env → Qoder registry installPath → current package root
 * (refuses a git checkout unless --dir is given).
 */
export async function resolveInstallTarget(options?: { targetDir?: string }): Promise<string> {
  const explicit = options?.targetDir ?? process.env[UPDATE_DIR_ENV] ?? ''
  if (explicit.trim() !== '') return resolve(explicit.trim())
  for (const candidate of await readQoderInstallPaths()) {
    if (existsSync(join(candidate, '.qoder-plugin', 'plugin.json')) || existsSync(join(candidate, 'templates', 'panel.html'))) {
      return resolve(candidate)
    }
  }
  const root = resolve(packageRoot())
  if (!existsSync(join(root, '.git'))) return root
  throw new Error('找不到 Qoder 插件安装目录；请传 --dir <插件目录> 或设置 QODER_WORKBUDDY_UPDATE_DIR')
}

export interface ApplyUpdateResult {
  targetDir: string
  backupPath?: string
  filesWritten: number
  preservedManifest: boolean
}

const REQUIRED_ENTRIES = ['.qoder-plugin/plugin.json', 'lib/cli.js', 'lib/version.js']

/**
 * Unpack a verified plugin ZIP over the install dir. The currently registered
 * `.qoder-plugin/plugin.json` is kept so Qoder's own installed-version bookkeeping
 * stays unchanged; the running code (lib/, templates/, …) becomes the new one.
 */
export async function applyUpdatePackage(
  zip: Buffer,
  options: { targetDir: string; version: string; keepManifest?: boolean; nowMs?: number },
): Promise<ApplyUpdateResult> {
  const entries = readZipEntries(zip)
  const names = new Set(entries.map(entry => entry.name))
  for (const required of REQUIRED_ENTRIES) {
    if (!names.has(required)) throw new Error(`更新包缺少 ${required}，不是有效的 qoder-connect-workbuddy 插件包`)
  }
  const targetDir = resolve(options.targetDir)
  const stamp = new Date(options.nowMs ?? Date.now()).toISOString().replace(/[:.]/g, '-')
  const home = resolveWorkBuddyHome()
  await mkdir(home, { recursive: true })

  const backupsDir = join(home, 'backups')
  let backupPath: string | undefined
  const hasExisting = existsSync(join(targetDir, '.qoder-plugin')) || existsSync(join(targetDir, 'templates'))
  if (hasExisting) {
    await mkdir(backupsDir, { recursive: true })
    backupPath = join(backupsDir, `plugin-${options.version}-${stamp}`)
    await cp(targetDir, backupPath, { recursive: true })
  }

  const stageDir = join(home, 'updates', `plugin-${options.version}-${stamp}`)
  await rm(stageDir, { recursive: true, force: true })
  await mkdir(stageDir, { recursive: true })
  for (const entry of entries) {
    const destination = join(stageDir, ...entry.name.split('/'))
    await mkdir(dirname(destination), { recursive: true })
    await writeFile(destination, entry.data)
  }

  const preserveManifest = options.keepManifest !== false && existsSync(join(targetDir, '.qoder-plugin', 'plugin.json'))
  let filesWritten = 0
  try {
    await mkdir(targetDir, { recursive: true })
    for (const entry of entries) {
      if (preserveManifest && entry.name === '.qoder-plugin/plugin.json') continue
      const destination = join(targetDir, ...entry.name.split('/'))
      await mkdir(dirname(destination), { recursive: true })
      await writeFile(destination, entry.data)
      filesWritten += 1
    }
  } catch (error: unknown) {
    if (backupPath !== undefined) {
      try {
        await rm(targetDir, { recursive: true, force: true })
        await cp(backupPath, targetDir, { recursive: true })
      } catch {
        // best-effort rollback
      }
    }
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined)
    throw new Error(`更新写入失败，已尝试回滚：${error instanceof Error ? error.message : String(error)}`)
  }
  await rm(stageDir, { recursive: true, force: true }).catch(() => undefined)
  // Keep only the 3 newest backups.
  try {
    const backups = (await readdir(backupsDir)).filter(name => name.startsWith('plugin-')).sort()
    while (backups.length > 3) {
      const oldest = backups.shift()
      if (oldest !== undefined) await rm(join(backupsDir, oldest), { recursive: true, force: true })
    }
  } catch {
    // ignore cleanup problems
  }
  return {
    targetDir,
    ...backupPath === undefined ? {} : { backupPath },
    filesWritten,
    preservedManifest: preserveManifest,
  }
}

async function downloadReleaseZip(check: UpdateCheckResult, fetchImpl: FetchLike, timeoutMs: number): Promise<Buffer> {
  const zipUrl = check.zipUrl
  const zipName = check.zipAssetName ?? `qoder-connect-workbuddy-${check.latestVersion ?? ''}.zip`
  if (zipUrl === undefined || zipUrl === '') throw new Error('Release 缺少插件 ZIP 附件')
  if (check.sumsUrl === undefined || check.sumsUrl === '') throw new Error('Release 缺少 SHA256SUMS，拒绝安装（无法校验完整性）')
  const sumsResponse = await fetchImpl(check.sumsUrl, {
    headers: { 'User-Agent': `${PLUGIN_NAME}/${check.currentVersion}` },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!sumsResponse.ok) throw new Error(`下载 SHA256SUMS 失败：HTTP ${sumsResponse.status}`)
  const expected = hashFromSums(await sumsResponse.text(), zipName)
  if (expected === undefined) throw new Error(`SHA256SUMS 中没有 ${zipName} 的记录，拒绝安装`)
  const zipResponse = await fetchImpl(zipUrl, {
    headers: { 'User-Agent': `${PLUGIN_NAME}/${check.currentVersion}` },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!zipResponse.ok) throw new Error(`下载插件 ZIP 失败：HTTP ${zipResponse.status}`)
  const buffer = Buffer.from(await zipResponse.arrayBuffer())
  if (!verifyZipHash(buffer, expected)) {
    throw new Error('插件 ZIP 的 SHA256 校验失败，已中止更新')
  }
  return buffer
}

export interface GatewayRestartResult {
  restarted: boolean
  message: string
}

/** Best-effort restart of the detached gateway after lib/ was replaced. */
export async function restartGatewayAfterUpdate(config?: QoderWorkBuddyConfig): Promise<GatewayRestartResult> {
  try {
    const cfg = config ?? await loadConfig({ ensureApiKey: false })
    const stop = await stopGateway(cfg)
    const start = await ensureGateway(cfg, { force: true, waitMs: 10_000 })
    if (start.running) {
      return { restarted: true, message: start.started ? `网关已重启${stop.stopped ? '' : ''}（pid 已更新）` : '网关已在运行' }
    }
    return { restarted: false, message: `网关未能自动重启：${start.message ?? stop.message}` }
  } catch (error: unknown) {
    return { restarted: false, message: `网关重启失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

export interface UpdateRunResult {
  ok: boolean
  updated: boolean
  check: UpdateCheckResult
  targetDir?: string
  backupPath?: string
  filesWritten?: number
  gateway?: GatewayRestartResult
  message: string
  error?: string
}

/**
 * Full update flow used by the CLI (`update`) and the panel action
 * (`apply-update`). Never throws for network/verification problems; inspect
 * `ok` + `error`/`message`.
 */
export async function runUpdate(options?: {
  check?: boolean
  force?: boolean
  targetDir?: string
  fetchImpl?: FetchLike
  timeoutMs?: number
  currentVersion?: string
  repo?: string
  config?: QoderWorkBuddyConfig
  restartGateway?: boolean
}): Promise<UpdateRunResult> {
  const currentVersion = options?.currentVersion ?? WORKBUDDY_CONNECT_VERSION
  const check = await checkForUpdate({
    currentVersion,
    ...options?.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl },
    ...options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
    ...options?.repo === undefined ? {} : { repo: options.repo },
  })
  if (!check.ok) {
    return { ok: false, updated: false, check, message: check.error ?? '检查更新失败', ...check.error === undefined ? {} : { error: check.error } }
  }
  if (!check.hasUpdate && options?.force !== true) {
    return { ok: true, updated: false, check, message: `已是最新版本 v${currentVersion}` }
  }
  if (options?.check === true) {
    return { ok: true, updated: false, check, message: `发现新版本 v${check.latestVersion ?? ''}（当前 v${currentVersion}）` }
  }
  try {
    const targetDir = await resolveInstallTarget(options?.targetDir === undefined ? undefined : { targetDir: options.targetDir })
    const zip = await downloadReleaseZip(check, options?.fetchImpl ?? fetch, options?.timeoutMs ?? UPDATE.DOWNLOAD_TIMEOUT_MS)
    const applied = await applyUpdatePackage(zip, {
      targetDir,
      version: check.latestVersion ?? currentVersion,
      keepManifest: true,
    })
    const gateway = options?.restartGateway === false
      ? undefined
      : await restartGatewayAfterUpdate(options?.config)
    const gatewayText = gateway === undefined
      ? ''
      : gateway.restarted ? '网关已重启。' : `网关：${gateway.message}`
    return {
      ok: true,
      updated: true,
      check,
      targetDir: applied.targetDir,
      ...applied.backupPath === undefined ? {} : { backupPath: applied.backupPath },
      filesWritten: applied.filesWritten,
      ...gateway === undefined ? {} : { gateway },
      message: `已更新到 v${check.latestVersion ?? ''}${applied.backupPath === undefined ? '' : `（旧版本备份于 ${applied.backupPath}）`}。${gatewayText}请完全退出并重新打开 Qoder CN 以加载新版本。`,
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, updated: false, check, message: `更新失败：${message}`, error: message }
  }
}
