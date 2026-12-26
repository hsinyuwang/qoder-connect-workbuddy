import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { isolateEnv } from './helpers.ts'
const cleanupIsolation = await isolateEnv()
test.after(() => cleanupIsolation())
import { loadConfig, saveConfig } from '../src/config.ts'
import { createStacks } from '../src/ops.ts'
import { OpError } from '../src/ops.ts'
import {
  PANEL_MIME,
  PANEL_RESOURCE_URI,
  applyPanelSet,
  buildSnapshot,
  configRevision,
  maskApiKey,
  mergeProbes,
  runPanelAction,
  type PanelContext,
} from '../src/panel.ts'
import { accountProbesPath, readAccountProbes, recordAccountProbe } from '../src/probe-store.ts'
import { FakeClient, FakeStore, catalogOf, fakeChoice, fakeCredential, makeConfig, withTempHome } from './helpers.ts'

const logger = { warn: () => undefined, error: () => undefined }

async function panelFixture(options?: { accounts?: string[]; credits?: number }) {
  const home = await withTempHome()
  const config = makeConfig()
  config.gateway.apiKey = 'wbw-secret-local-key-0123456789abcdef'
  await saveConfig(config)
  const ids = options?.accounts ?? ['acc1', 'acc2']
  const entries = ids.map((id, index) => ({ choice: fakeChoice(id, { selected: index === 0 }), credential: fakeCredential(id) }))
  const store = new FakeStore(entries)
  const client = new FakeClient({ ...options?.credits === undefined ? {} : { credits: options.credits }, credits: options?.credits ?? 1234.5 })
  const stacks = createStacks(config, logger, {
    cn: { store: store as never, client: client as never, catalog: catalogOf('cn'), failoverGapMs: 5 },
    global: { store: new FakeStore([]) as never, client: new FakeClient() as never, catalog: catalogOf('global'), failoverGapMs: 5 },
  })
  const ctx: PanelContext = { config, stacks, logger }
  return { home, config, stacks, store, client, ctx }
}

test('maskApiKey never reveals the middle of the key', () => {
  const key = 'wbw-secret-local-key-0123456789abcdef'
  const masked = maskApiKey(key)
  assert.equal(masked, 'wbw-s…cdef')
  assert.equal(masked.includes('secret'), false)
  assert.equal(maskApiKey(''), '(not generated yet)')
})

test('buildSnapshot returns config/accounts/credits/models/stats with no secrets', async () => {
  const fx = await panelFixture()
  try {
    const snap = await buildSnapshot(fx.ctx)
    const text = JSON.stringify(snap)
    assert.equal(text.includes(fx.config.gateway.apiKey), false)
    assert.equal(text.includes('access-acc1'), false)
    assert.equal(text.includes('refresh-acc1'), false)
    assert.equal((snap['gateway'] as { apiKeyMasked: string }).apiKeyMasked, 'wbw-s…cdef')
    assert.equal((snap['gateway'] as { baseUrl: string }).baseUrl, 'http://127.0.0.1:17890/v1')
    assert.equal(snap['revision'], configRevision(fx.config))
    const cn = (snap['regions'] as Record<string, Record<string, unknown>>)['cn']!
    const accounts = cn['accounts'] as Array<Record<string, unknown>>
    assert.equal(accounts.length, 2)
    assert.equal(accounts[0]!['name'], '账号acc1')
    assert.equal(accounts[0]!['selected'], true)
    assert.equal((accounts[0]!['credits'] as { total: number }).total, 1234.5)
    const models = cn['models'] as Array<Record<string, unknown>>
    assert.deepEqual(models.map(model => model['id']), ['fast-model', 'deepseek-v4.1-flash', 'free-model'])
    assert.equal(models[0]!['enabled'], true)
    assert.equal(models[0]!['imageEnabled'], true)
    assert.equal(models[0]!['gatewayId'], 'fast-model')
    assert.equal(cn['selectedName'], '账号acc1')
    assert.equal(cn['catalog'] && (cn['catalog'] as { live: boolean }).live, true)
  } finally {
    fx.home.restore()
    await fx.home.cleanup()
  }
})

test('applyPanelSet validates, persists, hot-applies and guards revisions', async () => {
  const fx = await panelFixture()
  try {
    const snap0 = await buildSnapshot(fx.ctx)
    const revision = snap0['revision'] as string
    const result = await applyPanelSet(fx.ctx, {
      'regions.cn.pool.enabled': true,
      'regions.cn.pool.creditFloor': 5,
      'regions.cn.pool.mode': 'manual',
      'regions.cn.pool.order': ['acc2', 'acc1'],
      'regions.cn.pool.selected': ['acc2'],
      'regions.cn.autoCheckin': true,
      'regions.cn.growthRedeem': true,
      'regions.cn.growthActivity': true,
      'regions.cn.refreshCredentials': false,
      'regions.cn.enabledModelIds': ['fast-model'],
      'regions.cn.imageModelIds': ['fast-model'],
      'regions.cn.contextBudgets': { 'fast-model': 200000 },
      'request.keepPromptLast': true,
      'gateway.autoStart': false,
    }, revision)
    assert.equal(result.changed.length, 14)
    assert.deepEqual(result.needsRestart, ['request.keepPromptLast'])

    // In-memory config + stacks hot-applied:
    assert.equal(fx.config.regions.cn.pool.creditFloor, 5)
    assert.equal(fx.config.regions.cn.pool.mode, 'manual')
    assert.deepEqual(fx.config.regions.cn.pool.selected, ['acc2'])
    assert.equal(fx.config.regions.cn.autoCheckin, true)
    assert.equal(fx.config.regions.cn.growthRedeem, true)
    assert.equal(fx.config.regions.cn.growthActivity, true)
    assert.equal(fx.config.regions.cn.refreshCredentials, false)
    // 国内版 changes must NOT leak into 国际版: the other region keeps its own values.
    assert.equal(fx.config.regions.global.pool.creditFloor, 0)
    assert.equal(fx.config.regions.global.pool.mode, 'auto')
    assert.equal(fx.config.regions.global.autoCheckin, false)
    assert.equal(fx.config.regions.global.growthRedeem, false)
    assert.equal(fx.config.regions.global.growthActivity, false)
    assert.equal(fx.config.regions.global.refreshCredentials, true)
    // Changing 国际版 does not touch 国内版 either.
    const globalSet = await applyPanelSet(fx.ctx, { 'regions.global.pool.creditFloor': 9, 'regions.global.growthRedeem': true }, result.snapshot['revision'] as string)
    assert.equal(fx.config.regions.global.pool.creditFloor, 9)
    assert.equal(fx.config.regions.global.growthRedeem, true)
    assert.equal(fx.config.regions.cn.pool.creditFloor, 5)
    assert.equal(fx.config.regions.cn.growthRedeem, true)
    const snapAfterGlobal = globalSet.snapshot
    assert.deepEqual(fx.stacks.cn.models().map(model => model.id), ['fast-model'])
    assert.equal(fx.stacks.cn.imageInputAllowed('fast-model'), true)
    assert.equal(fx.stacks.cn.imageInputAllowed('deepseek-v4.1-flash'), false)
    assert.equal(fx.stacks.cn.imageInputAllowed('free-model'), false)

    // Persisted to disk and reloadable:
    const onDisk = await loadConfig({ ensureApiKey: false })
    assert.equal(onDisk.regions.cn.pool.enabled, true)
    assert.equal(onDisk.regions.cn.pool.creditFloor, 5)
    assert.equal(onDisk.regions.cn.pool.mode, 'manual')
    assert.deepEqual(onDisk.regions.cn.pool.selected, ['acc2'])
    assert.equal(onDisk.regions.cn.autoCheckin, true)
    assert.equal(onDisk.regions.global.pool.creditFloor, 9)
    assert.equal(onDisk.regions.global.growthRedeem, true)
    assert.equal(onDisk.regions.global.autoCheckin, false)
    assert.equal(onDisk.request.keepPromptLast, true)
    assert.equal(onDisk.gateway.autoStart, false)
    assert.deepEqual(onDisk.regions.cn.enabledModelIds, ['fast-model'])
    assert.deepEqual(onDisk.regions.cn.imageModelIds, ['fast-model'])
    assert.deepEqual(onDisk.regions.cn.contextBudgets, { 'fast-model': 200000 })
    assert.equal(onDisk.gateway.apiKey, fx.config.gateway.apiKey)

    // New snapshot carries a new revision; stale revision is rejected.
    const snap1 = snapAfterGlobal
    assert.notEqual(snap1['revision'], revision)
    await assert.rejects(
      () => applyPanelSet(fx.ctx, { 'regions.cn.autoCheckin': false }, revision),
      (error: unknown) => error instanceof OpError && error.code === 'revision_conflict' && error.status === 409,
    )

    // Clearing optional fields with null.
    const cleared = await applyPanelSet(fx.ctx, {
      'regions.cn.enabledModelIds': null,
      'regions.cn.imageModelIds': null,
      'regions.cn.contextBudgets': null,
      'regions.cn.pool.order': null,
      'regions.cn.pool.selected': null,
    }, snap1['revision'] as string)
    assert.deepEqual(fx.stacks.cn.models().map(model => model.id), ['fast-model', 'deepseek-v4.1-flash', 'free-model'])
    assert.equal(fx.stacks.cn.imageInputAllowed('free-model'), true)
    assert.equal(fx.config.regions.cn.pool.order, undefined)
    assert.equal(fx.config.regions.cn.pool.selected, undefined)
    assert.equal(cleared.needsRestart.length, 0)

    // Rejections:
    const current = (await buildSnapshot(fx.ctx))['revision'] as string
    await assert.rejects(() => applyPanelSet(fx.ctx, { 'gateway.port': 9999 }, current), (error: unknown) => error instanceof OpError && error.code === 'invalid_args')
    await assert.rejects(() => applyPanelSet(fx.ctx, { 'regions.cn.pool.creditFloor': -1 }, current), (error: unknown) => error instanceof OpError && error.code === 'invalid_args')
    await assert.rejects(() => applyPanelSet(fx.ctx, { 'regions.cn.pool.mode': 'random' }, current), (error: unknown) => error instanceof OpError && error.code === 'invalid_args')
    await assert.rejects(() => applyPanelSet(fx.ctx, { 'regions.global.autoCheckin': 'yes' }, current), (error: unknown) => error instanceof OpError && error.code === 'invalid_args')
    await assert.rejects(() => applyPanelSet(fx.ctx, { 'pool.enabled': false }, current), (error: unknown) => error instanceof OpError && error.code === 'invalid_args')
    await assert.rejects(() => applyPanelSet(fx.ctx, { 'request.channelPerturbation': 'maybe' }, current), (error: unknown) => error instanceof OpError && error.code === 'invalid_args')
    await assert.rejects(() => applyPanelSet(fx.ctx, { 'regions.mars.enabled': true }, current), (error: unknown) => error instanceof OpError && error.code === 'invalid_args')
    await assert.rejects(() => applyPanelSet(fx.ctx, 'not-an-object', current), (error: unknown) => error instanceof OpError && error.code === 'invalid_args')
    // A rejected call must not have written anything.
    assert.equal((await loadConfig({ ensureApiKey: false })).regions.cn.pool.creditFloor, 5)
  } finally {
    fx.home.restore()
    await fx.home.cleanup()
  }
})

test('runPanelAction: probe, checkin, redeem, activate, refresh-catalog, rescan, remove-account', async () => {
  const fx = await panelFixture()
  try {
    const probe = await runPanelAction(fx.ctx, 'probe', { region: 'cn', accountIds: ['acc1'] })
    assert.equal(probe.ok, true)
    assert.equal(probe.entries?.length, 1)
    const probeEntry = probe.entries?.[0] as Record<string, unknown>
    assert.equal(probeEntry['ok'], true)
    assert.equal(probeEntry['credits'], 1234.5)
    const probeCn = (probe.snapshot?.['regions'] as Record<string, Record<string, unknown>>)['cn']!
    const probeAccount = (probeCn['accounts'] as Array<Record<string, unknown>>).find(account => account['id'] === 'acc1')!
    assert.equal((probeAccount['probe'] as Record<string, unknown>)['status'], 'not-checked-in')
    assert.ok(probe.snapshot !== undefined)

    const checkin = await runPanelAction(fx.ctx, 'checkin', { region: 'cn', accountIds: ['acc1'] })
    assert.equal(checkin.ok, true)
    assert.equal((checkin.entries?.[0] as Record<string, unknown>)['status'], 'claimed')
    assert.equal((checkin.entries?.[0] as Record<string, unknown>)['credit'], 10)
    // 签到成功后立即写回今日签到状态，面板「今日 x/y 已签」随之更新（不依赖手动测试/重新检测）。
    const checkinCn = (checkin.snapshot?.['regions'] as Record<string, Record<string, unknown>>)['cn']!
    const checkinAccount = (checkinCn['accounts'] as Array<Record<string, unknown>>).find(account => account['id'] === 'acc1')!
    const checkinProbe = checkinAccount['probe'] as Record<string, unknown>
    assert.equal(checkinProbe['status'], 'checked-in')
    assert.equal(
      new Date(checkinProbe['statusAtMs'] as number).toDateString(),
      new Date(checkin.snapshot?.['nowMs'] as number).toDateString(),
    )
    assert.ok((checkinProbe['atMs'] as number) > 0)

    const redeem = await runPanelAction(fx.ctx, 'redeem-growth', { region: 'cn', accountIds: ['acc1'] })
    assert.equal(redeem.ok, true)
    assert.equal((redeem.entries?.[0] as Record<string, unknown>)['status'], 'none-available')

    const activate = await runPanelAction(fx.ctx, 'activate-today', { region: 'cn', accountIds: ['acc1'] })
    assert.equal(activate.ok, true)
    assert.equal((activate.entries?.[0] as Record<string, unknown>)['status'], 'already-active')

    const catalog = await runPanelAction(fx.ctx, 'refresh-catalog', { region: 'cn' })
    assert.equal(catalog.ok, true)
    assert.equal((catalog.snapshot?.['regions'] as Record<string, Record<string, unknown>>)['cn']!['catalog'] !== undefined, true)

    const rescan = await runPanelAction(fx.ctx, 'rescan-accounts', { region: 'cn' })
    assert.equal(rescan.ok, true)
    // 重新检测会立即探测全部账号（不再是“仅清除忽略”），账号行不再停在“未测试”。
    assert.equal(rescan.entries?.length, 2)
    assert.equal((rescan.entries?.[0] as Record<string, unknown>)['ok'], true)
    const rescanAccounts = ((rescan.snapshot?.['regions'] as Record<string, Record<string, unknown>>)['cn']!['accounts'] as Array<Record<string, unknown>>)
    assert.equal((rescanAccounts[0]!['probe'] as Record<string, unknown>)['outcome'], 'ok')

    const clear = await runPanelAction(fx.ctx, 'clear-cooldowns', { region: 'cn' })
    assert.equal(clear.ok, true)
    assert.equal(((clear.snapshot?.['regions'] as Record<string, Record<string, unknown>>)['cn']!['probes'] as unknown[]).length, 0)

    const removed = await runPanelAction(fx.ctx, 'remove-account', { region: 'cn', accountId: 'acc2' })
    assert.equal(removed.ok, true)
    assert.equal(((removed.snapshot?.['regions'] as Record<string, Record<string, unknown>>)['cn']!['accounts'] as unknown[]).length, 1)

    await assert.rejects(() => runPanelAction(fx.ctx, 'remove-account', { region: 'cn', accountId: 'missing' }), (error: unknown) => error instanceof OpError && error.code === 'account_not_found')
    await assert.rejects(() => runPanelAction(fx.ctx, 'no-such-action', {}), (error: unknown) => error instanceof OpError && error.code === 'invalid_args')
    await assert.rejects(() => runPanelAction(fx.ctx, 'login-poll', { region: 'cn' }), (error: unknown) => error instanceof OpError && error.code === 'invalid_args')
  } finally {
    fx.home.restore()
    await fx.home.cleanup()
  }
})

test('probing one account keeps other accounts tested after a fresh MCP-style stacks rebuild', async () => {
  const fx = await panelFixture()
  const freshCtx = (): PanelContext => {
    const stacks = createStacks(fx.config, logger, {
      cn: { store: fx.store as never, client: fx.client as never, catalog: catalogOf('cn'), failoverGapMs: 5 },
      global: { store: new FakeStore([]) as never, client: new FakeClient() as never, catalog: catalogOf('global'), failoverGapMs: 5 },
    })
    return { config: fx.config, stacks, logger }
  }
  try {
    // Each MCP tools/call runs with freshly created stacks, like the panel actions.
    const first = await runPanelAction(freshCtx(), 'probe', { region: 'cn', accountIds: ['acc2'] })
    assert.equal(first.ok, true)
    const second = await runPanelAction(freshCtx(), 'probe', { region: 'cn', accountIds: ['acc1'] })
    assert.equal(second.ok, true)

    const cn = (second.snapshot?.['regions'] as Record<string, Record<string, unknown>>)['cn']!
    const accounts = cn['accounts'] as Array<Record<string, unknown>>
    const acc1 = accounts.find(account => account['id'] === 'acc1')!
    const acc2 = accounts.find(account => account['id'] === 'acc2')!
    assert.equal((acc1['probe'] as Record<string, unknown>)['outcome'], 'ok')
    assert.equal((acc2['probe'] as Record<string, unknown>)['outcome'], 'ok')
    assert.equal((acc2['probe'] as Record<string, unknown>)['status'], 'not-checked-in')

    // A read-only refresh in another fresh stack still shows both tested statuses.
    const refreshed = await buildSnapshot(freshCtx())
    const refreshedAccounts = ((refreshed['regions'] as Record<string, Record<string, unknown>>)['cn']!)['accounts'] as Array<Record<string, unknown>>
    for (const account of refreshedAccounts) assert.ok(account['probe'] !== null)

    // 清除冷却 clears persisted probes too, so they do not come back later.
    const cleared = await runPanelAction(freshCtx(), 'clear-cooldowns', { region: 'cn' })
    assert.equal(cleared.ok, true)
    assert.equal((((cleared.snapshot?.['regions'] as Record<string, Record<string, unknown>>)['cn']!)['probes'] as unknown[]).length, 0)
    const after = await buildSnapshot(freshCtx())
    assert.equal((((after['regions'] as Record<string, Record<string, unknown>>)['cn']!)['probes'] as unknown[]).length, 0)
  } finally {
    fx.home.restore()
    await fx.home.cleanup()
  }
})

test('probe-store persists concurrent upserts and tolerates a corrupt file', async () => {
  const home = await withTempHome()
  try {
    assert.equal(await readAccountProbes(), undefined)
    await Promise.all([
      recordAccountProbe('cn', { accountId: 'acc1', outcome: 'ok', atMs: 1000, status: 'checked-in' }),
      recordAccountProbe('cn', { accountId: 'acc2', outcome: 'failed', atMs: 2000, message: 'boom' }),
      recordAccountProbe('global', { accountId: 'gacc', outcome: 'ok', atMs: 3000 }),
    ])
    const stored = await readAccountProbes()
    assert.ok(stored !== undefined)
    assert.deepEqual(stored.regions.cn.map(probe => probe.accountId).sort(), ['acc1', 'acc2'])
    assert.equal(stored.regions.global.length, 1)

    await recordAccountProbe('cn', { accountId: 'acc1', outcome: 'rate-limited', atMs: 4000 })
    const updated = await readAccountProbes()
    assert.equal(updated?.regions.cn.length, 2)
    assert.equal(updated?.regions.cn.find(probe => probe.accountId === 'acc1')?.outcome, 'rate-limited')
    // An older out-of-order result must not replace the newer one.
    await recordAccountProbe('cn', { accountId: 'acc1', outcome: 'failed', atMs: 500, message: 'stale' })
    const afterStale = await readAccountProbes()
    assert.equal(afterStale?.regions.cn.find(probe => probe.accountId === 'acc1')?.outcome, 'rate-limited')

    await mkdir(dirname(accountProbesPath()), { recursive: true })
    await writeFile(accountProbesPath(), '{broken json')
    assert.equal(await readAccountProbes(), undefined)
  } finally {
    home.restore()
    await home.cleanup()
  }
})

test('panel template exists, is self-contained HTML and carries the expected sections', async () => {
  const html = await readFile(fileURLToPath(new URL('../templates/panel.html', import.meta.url)), 'utf8')
  assert.ok(html.includes('<!doctype html>'))
  assert.equal(html.includes('http://'), false) // no remote assets/CDN
  for (const marker of [
    'ui/initialize', 'ui/notifications/initialized', 'ui/notifications/tool-result',
    'workbuddy_panel_refresh', 'workbuddy_panel_set', 'workbuddy_panel_action',
    '账号池', '每天自动签到', '本池包含的账号', '签到勾选的账号', '兑换勾选的账号',
    '点亮勾选的账号', '测试勾选的账号', '重新检测账号', '能力', '诊断', '统计', '接入',
    // Toggle switches are <button> elements: they must be handled on click, not change.
    "closest('[data-toggle]')", "closest('[data-toggle-cap]')",
    // 接入 tab: reveal / copy the local gateway key and pick Model IDs in-page.
    'workbuddy_panel_key', '显示 API Key', 'copy-api-key', 'copy-picked-ids', 'data-setup-model',
  ]) {
    assert.ok(html.includes(marker), `panel.html should contain: ${marker}`)
  }
  assert.ok(Buffer.byteLength(html, 'utf8') < 20_000_000)
  assert.equal(PANEL_MIME, 'text/html;profile=mcp-app')
  assert.equal(PANEL_RESOURCE_URI, 'ui://workbuddy/panel.html')
})

/** Extract one top-level JS function body from panel.html. */
function functionBody(html: string, name: string): string {
  const start = html.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `function ${name} not found`)
  const next = html.indexOf('\nfunction ', start + 1)
  const end = next === -1 ? undefined : next
  return html.slice(start, end)
}

test('panel tabs do not duplicate the same settings (each control has one home)', async () => {
  const html = await readFile(fileURLToPath(new URL('../templates/panel.html', import.meta.url)), 'utf8')
  const accounts = functionBody(html, 'viewAccounts')
  const capabilities = functionBody(html, 'viewCapabilities')
  const diagnostics = functionBody(html, 'viewDiagnostics')
  const ensureCapDraft = functionBody(html, 'ensureCapDraft')
  const buildCapPatch = functionBody(html, 'buildCapPatch')

  // 账号池开关 / 排序模式 / 自动任务 / 积分安全线 are per-region and belong to the 账号 tab only.
  for (const key of ['.pool.enabled', 'pool.mode', '.autoCheckin', '.refreshCredentials', '.growthRedeem', '.growthActivity', 'pool.creditFloor']) {
    assert.ok(accounts.includes(key), `账号 tab should own ${key}`)
    assert.equal(capabilities.includes(key), false, `能力 tab must not duplicate ${key}`)
    assert.equal(ensureCapDraft.includes(key), false, `能力 draft must not carry ${key}`)
    assert.equal(buildCapPatch.includes(key), false, `能力 patch must not carry ${key}`)
  }
  // 能力 tab still owns its own fields.
  for (const key of ['gateway.autoStart', 'defaultRegion', 'regions.cn.enabled', 'regions.global.enabled', 'request.keepPromptLast', 'request.channelPerturbation', 'request.wireProfile', 'request.usageIdentity', 'request.sessionTitleModel']) {
    assert.ok(capabilities.includes(key), `能力 tab should own ${key}`)
  }
  // Daily check-in is a mainland-only feature; its switch/button only render for region === 'cn'.
  assert.ok(accounts.includes("region === 'cn'"))
  // Pool membership / manual order are read & written per region as well.
  assert.ok(functionBody(html, 'selectedAccountIds').includes('regionCfg.pool'))
  assert.ok(html.includes("['regions.' + S.region + '.pool.selected']"))
  assert.ok(html.includes("['regions.' + S.region + '.pool.mode']"))
  assert.ok(html.includes("['regions.' + region + '.pool.creditFloor']"))
  // Base URL / API Key / JSON copy live in the 接入 tab only.
  assert.equal(capabilities.includes('Base URL</dt>'), false)
  assert.equal(capabilities.includes('API Key</dt>'), false)
  assert.equal(capabilities.includes('copy-setup'), false)
  // The tab bar is 账号 / 能力 / 诊断 / 统计 / 接入; model listing lives in 接入.
  assert.equal(html.includes('function viewModels('), false)
  const tabsStart = html.indexOf('const TABS = [')
  const tabs = html.slice(tabsStart, html.indexOf('\n]', tabsStart))
  assert.equal(tabs.includes('模型'), false)
  assert.equal(tabs.includes("'setup'"), true)
  assert.equal(tabs.includes("'capabilities'"), true)
  assert.equal(tabs.includes("'update'"), true)
  // The updater lives in its own 更新 tab, not inside 接入.
  const updateView = functionBody(html, 'viewUpdate')
  assert.ok(updateView.includes('data-action="check-update"'))
  assert.ok(updateView.includes('data-action="apply-update"'))
  assert.equal(functionBody(html, 'viewSetup').includes('check-update'), false)
  assert.equal(functionBody(html, 'viewSetup').includes('apply-update'), false)
  // 诊断 is read-only and no longer repeats the editable auto-task switches.
  assert.equal(diagnostics.includes('accounts.auto'), false)
  assert.equal(diagnostics.includes('cfg.pool'), false)
  assert.equal(diagnostics.includes('cfg.accounts'), false)

  // 接入 tab model picker starts with nothing selected; the user ticks what to copy.
  const setupSelection = functionBody(html, 'setupSelectionFor')
  assert.ok(setupSelection.includes('new Set()'))
  assert.equal(setupSelection.includes('visible.has'), false)

  // 接入 tab 的 Model ID 列表随快照联动：登录成功后自动刷新模型目录，快照更新时清理失效勾选。
  const setup = functionBody(html, 'viewSetup')
  assert.ok(setup.includes('data-action="refresh-catalog"'))
  assert.ok(functionBody(html, 'applySnapshot').includes('picked.delete(id)'))
  assert.ok(functionBody(html, 'pollLogin').includes('refreshCatalogSilently'))
  assert.ok(functionBody(html, 'refreshCatalogSilently').includes("action: 'refresh-catalog'"))
})

test('panel inline script parses as valid JavaScript', async () => {
  const html = await readFile(fileURLToPath(new URL('../templates/panel.html', import.meta.url)), 'utf8')
  const start = html.indexOf('<script>')
  const end = html.lastIndexOf('</script>')
  assert.ok(start > 0 && end > start)
  const script = html.slice(start + '<script>'.length, end)
  assert.doesNotThrow(() => new vm.Script(script, { filename: 'panel-inline.js' }))
})

test('probe results persist across fresh snapshots / region switches; clear-cooldowns clears them', async () => {
  const fx = await panelFixture()
  try {
    const probe = await runPanelAction(fx.ctx, 'probe', { region: 'cn', accountIds: ['acc1'] })
    assert.equal(probe.ok, true)
    // Next tool call builds brand-new stacks (as the MCP server does); the probe
    // result must still be present for 国内版 and must not leak into 国际版.
    const freshStacks = createStacks(fx.config, logger, {
      cn: { store: new FakeStore([{ choice: fakeChoice('acc1', { selected: true }), credential: fakeCredential('acc1') }]) as never, client: new FakeClient() as never, catalog: catalogOf('cn') },
      global: { store: new FakeStore([]) as never, client: new FakeClient() as never, catalog: catalogOf('global') },
    })
    const snap = await buildSnapshot({ config: fx.config, stacks: freshStacks })
    const regions = snap['regions'] as Record<string, Record<string, unknown>>
    const cnAccount = (regions['cn']!['accounts'] as Array<Record<string, unknown>>).find(account => account['id'] === 'acc1')!
    const cnProbe = cnAccount['probe'] as Record<string, unknown>
    assert.equal(cnProbe['outcome'], 'ok')
    assert.equal(cnProbe['status'], 'not-checked-in')
    assert.equal((regions['global']!['probes'] as unknown[]).length, 0)

    // 清除冷却 also clears the persisted panel probe records.
    const cleared = await runPanelAction(fx.ctx, 'clear-cooldowns', { region: 'cn' })
    assert.equal(cleared.ok, true)
    const after = await buildSnapshot({ config: fx.config, stacks: freshStacks })
    const regionsAfter = after['regions'] as Record<string, Record<string, unknown>>
    const cnAccountAfter = (regionsAfter['cn']!['accounts'] as Array<Record<string, unknown>>).find(account => account['id'] === 'acc1')!
    assert.equal(cnAccountAfter['probe'], null)
  } finally {
    fx.home.restore()
    await fx.home.cleanup()
  }
})

test('context window column uses compact K/M formatting', async () => {
  const html = await readFile(fileURLToPath(new URL('../templates/panel.html', import.meta.url)), 'utf8')
  const body = functionBody(html, 'fmtTokens')
  const fmtTokens = new Function(`${body}; return fmtTokens`)() as (value: unknown) => string
  assert.equal(fmtTokens(960000), '960K')
  assert.equal(fmtTokens(1000000), '1M')
  assert.equal(fmtTokens(128000), '128K')
  assert.equal(fmtTokens(1500000), '1.5M')
  assert.equal(fmtTokens(2000000), '2M')
  assert.equal(fmtTokens(2048), '2K')
  assert.equal(fmtTokens(512), '512')
  assert.equal(fmtTokens(undefined), '-')
  // 接入 tab 模型表格用格式化后的值（原始 token 数放在 title 提示里）。
  assert.ok(functionBody(html, 'viewSetup').includes('fmtTokens(m.contextWindow)'))
  const { formatContextWindow } = await import('../src/token-format.ts')
  assert.equal(formatContextWindow(960000), '960K')
  assert.equal(formatContextWindow(1000000), '1M')
  assert.equal(formatContextWindow(1500000), '1.5M')
})

test('mergeProbes keeps check-in status when a newer status-less gateway probe arrives', () => {
  const persisted = [{ accountId: 'a', outcome: 'ok', atMs: 1000, status: 'checked-in', statusAtMs: 1000 }]
  const gateway = [{ accountId: 'a', outcome: 'ok', atMs: 2000, modelId: 'deepseek-v4.1-flash' }]
  const merged = mergeProbes(persisted, gateway)
  assert.equal(merged.length, 1)
  assert.equal(merged[0]?.['outcome'], 'ok')
  assert.equal(merged[0]?.['atMs'], 2000)
  assert.equal(merged[0]?.['modelId'], 'deepseek-v4.1-flash')
  assert.equal(merged[0]?.['status'], 'checked-in')
  assert.equal(merged[0]?.['statusAtMs'], 1000)

  // A newer probe with its own status replaces both fields.
  const fresh = mergeProbes(persisted, [{ accountId: 'a', outcome: 'ok', atMs: 3000, status: 'not-checked-in', statusAtMs: 3000 }])
  assert.equal(fresh[0]?.['status'], 'not-checked-in')
  assert.equal(fresh[0]?.['statusAtMs'], 3000)

  // Older list arriving last still hands its status to the newer probe.
  const reversed = mergeProbes([{ accountId: 'a', outcome: 'ok', atMs: 4000 }], persisted)
  assert.equal(reversed[0]?.['atMs'], 4000)
  assert.equal(reversed[0]?.['status'], 'checked-in')
  assert.equal(reversed[0]?.['statusAtMs'], 1000)
})

test('today-checked counter ignores status-less probes and yesterday\'s check-in status', async () => {
  const html = await readFile(fileURLToPath(new URL('../templates/panel.html', import.meta.url)), 'utf8')
  const body = functionBody(html, 'countTodayChecked')
  const count = new Function(`${body}; return countTodayChecked`)() as (accounts: unknown[], nowMs: number) => number
  const now = new Date(2026, 11, 25, 17, 0, 0).getTime()
  const yesterday = new Date(2026, 11, 24, 17, 0, 0).getTime()
  assert.equal(count([
    { probe: { outcome: 'ok', atMs: now, status: 'checked-in', statusAtMs: now } },
    { probe: { outcome: 'ok', atMs: now, status: 'checked-in', statusAtMs: now } },
    { probe: { outcome: 'ok', atMs: now, modelId: 'deepseek-v4.1-flash' } },
  ], now), 2)
  assert.equal(count([
    { probe: null },
    { probe: { outcome: 'ok', atMs: yesterday, status: 'checked-in', statusAtMs: yesterday } },
  ], now), 0)
  assert.equal(count([{ probe: { outcome: 'ok', atMs: now, status: 'checked-in' } }], now), 1)
})
