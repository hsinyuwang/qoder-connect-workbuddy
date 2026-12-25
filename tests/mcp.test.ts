import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMcpCore } from '../src/mcp.ts'
import { WORKBUDDY_CONNECT_VERSION } from '../src/version.ts'

interface RpcResponse {
  jsonrpc: string
  id?: number | string | null
  result?: unknown
  error?: { code: number; message: string }
}

function textOf(response: RpcResponse): { text: string; isError?: boolean } {
  const result = response.result as { content: Array<{ type: string; text: string }>; isError?: boolean }
  return { text: result.content[0]?.text ?? '', isError: result.isError }
}

/** Isolate the plugin home + credential scan from the real machine. */
async function isolatedHome(): Promise<{ dir: string; restore: () => void; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'qoder-wb-mcp-'))
  await mkdir(join(dir, 'localappdata'), { recursive: true })
  await mkdir(join(dir, 'appdata'), { recursive: true })
  await writeFile(join(dir, 'config.json'), JSON.stringify({ gateway: { port: 0 } }))
  const env = process.env
  const saved: Record<string, string | undefined> = {}
  const next: Record<string, string> = {
    QODER_WORKBUDDY_HOME: dir,
    QODER_WORKBUDDY_NO_AUTOSTART: '1',
    WORKBUDDY_AUTH_FILE: join(dir, 'no-such-dir', 'workbuddy-desktop.info'),
    LOCALAPPDATA: join(dir, 'localappdata'),
    APPDATA: join(dir, 'appdata'),
    USERPROFILE: dir,
    HOME: dir,
  }
  for (const [key, value] of Object.entries(next)) {
    saved[key] = env[key]
    env[key] = value
  }
  return {
    dir,
    restore: () => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete env[key]
        else env[key] = value
      }
    },
    cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}

test('MCP core: initialize, tools/list, ping, resources and notifications', async () => {
  const home = await isolatedHome()
  const outgoing: Array<Record<string, unknown>> = []
  const logs: string[] = []
  const core = createMcpCore({ emit: message => outgoing.push(message as Record<string, unknown>), log: message => logs.push(message) })
  try {
    await core.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
    const init = outgoing.at(-1)!
    assert.equal(init['id'], 1)
    const initResult = init['result'] as { protocolVersion: string; serverInfo: { name: string; version: string }; capabilities: { tools: unknown } }
    assert.equal(initResult.protocolVersion, '2025-03-26')
    assert.equal(initResult.serverInfo.name, 'qoder-connect-workbuddy')
    assert.equal(initResult.serverInfo.version, WORKBUDDY_CONNECT_VERSION)
    assert.ok(initResult.capabilities.tools !== undefined)

    // A notification gets no response.
    const before = outgoing.length
    await core.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })
    assert.equal(outgoing.length, before)

    await core.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const tools = (outgoing.at(-1)!['result'] as { tools: Array<{ name: string; description: string; inputSchema: { type: string } }> }).tools
    assert.deepEqual(tools.map(tool => tool.name).sort(), [
      'workbuddy_accounts',
      'workbuddy_ask',
      'workbuddy_benefits',
      'workbuddy_checkin',
      'workbuddy_credits',
      'workbuddy_generate_image',
      'workbuddy_generate_video',
      'workbuddy_list_models',
      'workbuddy_use_account',
      'workbuddy_web_search',
    ])
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, 'object')
      assert.ok(tool.description.length > 20)
    }

    await core.handleMessage({ jsonrpc: '2.0', id: 3, method: 'ping' })
    assert.deepEqual(outgoing.at(-1)!['result'], {})

    await core.handleMessage({ jsonrpc: '2.0', id: 4, method: 'resources/list' })
    assert.deepEqual(outgoing.at(-1)!['result'], { resources: [] })
    await core.handleMessage({ jsonrpc: '2.0', id: 5, method: 'prompts/list' })
    assert.deepEqual(outgoing.at(-1)!['result'], { prompts: [] })

    await core.handleMessage({ jsonrpc: '2.0', id: 6, method: 'does/not/exist' })
    assert.equal((outgoing.at(-1)!['error'] as { code: number }).code, -32601)
  } finally {
    home.restore()
    await home.cleanup()
  }
})

test('MCP core: tool calls on an empty machine answer structured results / errors', async () => {
  const home = await isolatedHome()
  const outgoing: Array<Record<string, unknown>> = []
  const core = createMcpCore({ emit: message => outgoing.push(message as Record<string, unknown>), log: () => undefined })
  try {
    await core.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbuddy_accounts', arguments: {} } })
    const accountsResponse = outgoing.at(-1)! as unknown as RpcResponse
    assert.equal(accountsResponse.error, undefined)
    const accounts = textOf(accountsResponse)
    assert.equal(accounts.isError, undefined)
    assert.deepEqual(JSON.parse(accounts.text), { accounts: [] })

    await core.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'workbuddy_ask', arguments: { prompt: 'hi' } } })
    const ask = textOf(outgoing.at(-1)! as unknown as RpcResponse)
    assert.equal(ask.isError, true)
    const askError = JSON.parse(ask.text) as { error: string; code: string }
    assert.match(askError.error, /WorkBuddy/iu)

    await core.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'workbuddy_ask', arguments: {} } })
    const badArgs = textOf(outgoing.at(-1)! as unknown as RpcResponse)
    assert.equal(badArgs.isError, true)
    assert.equal((JSON.parse(badArgs.text) as { code: string }).code, 'invalid_args')

    await core.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } })
    const unknownTool = textOf(outgoing.at(-1)! as unknown as RpcResponse)
    assert.equal(unknownTool.isError, true)
    assert.match(unknownTool.text, /unknown tool/u)

    // handleLine: malformed JSON and non-object messages produce JSON-RPC errors,
    // never a crash and never a non-JSON line on stdout.
    core.handleLine('{not json')
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal((outgoing.at(-1)!['error'] as { code: number }).code, -32700)
    core.handleLine('[1,2,3]')
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal((outgoing.at(-1)!['error'] as { code: number }).code, -32600)
  } finally {
    home.restore()
    await home.cleanup()
  }
})

test('MCP core with MCP Apps UI capability: panel tools, ui resource and panel calls', async () => {
  const home = await isolatedHome()
  const outgoing: Array<Record<string, unknown>> = []
  const logs: string[] = []
  const core = createMcpCore({ emit: message => outgoing.push(message as Record<string, unknown>), log: message => logs.push(message) })
  const last = () => outgoing.at(-1)! as unknown as RpcResponse
  try {
    await core.handleMessage({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } }, clientInfo: { name: 'qoder', version: '1' } },
    })
    assert.equal(last().error, undefined)

    await core.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const tools = (last().result as { tools: Array<{ name: string; title?: string; annotations?: { readOnlyHint?: boolean }; _meta?: Record<string, unknown> }> }).tools
    const names = tools.map(tool => tool.name)
    for (const expected of ['workbuddy_list_models', 'workbuddy_ask', 'workbuddy_panel_global', 'workbuddy_panel_thread', 'workbuddy_panel_settings', 'workbuddy_panel_refresh', 'workbuddy_panel_set', 'workbuddy_panel_action', 'workbuddy_panel_key']) {
      assert.ok(names.includes(expected), `missing tool ${expected}`)
    }
    const keyTool = tools.find(tool => tool.name === 'workbuddy_panel_key')!
    assert.deepEqual((keyTool._meta as { ui: { visibility: string[] } }).ui.visibility, ['app'])
    const globalTool = tools.find(tool => tool.name === 'workbuddy_panel_global')!
    assert.equal(globalTool.title, 'WorkBuddy 设置')
    assert.equal(globalTool.annotations?.readOnlyHint, true)
    const meta = globalTool._meta as { ui: { resourceUri: string; visibility: string[] }; 'qoder/ui': { entrypoints: Array<{ type: string }> } }
    assert.equal(meta.ui.resourceUri, 'ui://workbuddy/panel.html')
    assert.deepEqual(meta.ui.visibility, ['app'])
    assert.deepEqual(meta['qoder/ui'].entrypoints, [{ type: 'global' }])
    assert.deepEqual((tools.find(tool => tool.name === 'workbuddy_panel_thread')!._meta as { 'qoder/ui': { entrypoints: Array<{ type: string }> } })['qoder/ui'].entrypoints, [{ type: 'thread' }])
    assert.deepEqual((tools.find(tool => tool.name === 'workbuddy_panel_settings')!._meta as { 'qoder/ui': { entrypoints: Array<{ type: string }> } })['qoder/ui'].entrypoints, [{ type: 'settings' }])
    const setTool = tools.find(tool => tool.name === 'workbuddy_panel_set')!
    assert.deepEqual((setTool._meta as { ui: { visibility: string[] } }).ui.visibility, ['app'])
    assert.equal(setTool.annotations, undefined) // not a read-only tool

    await core.handleMessage({ jsonrpc: '2.0', id: 3, method: 'resources/list' })
    const resources = (last().result as { resources: Array<{ uri: string; mimeType: string }> }).resources
    assert.equal(resources.length, 1)
    assert.equal(resources[0]!.uri, 'ui://workbuddy/panel.html')
    assert.equal(resources[0]!.mimeType, 'text/html;profile=mcp-app')

    await core.handleMessage({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'ui://workbuddy/panel.html' } })
    const contents = (last().result as { contents: Array<{ uri: string; mimeType: string; text: string; _meta: Record<string, unknown> }> }).contents
    assert.equal(contents[0]!.mimeType, 'text/html;profile=mcp-app')
    assert.ok(contents[0]!.text.includes('WorkBuddy 设置'))
    assert.deepEqual(contents[0]!._meta, { 'qoder/ui': { availableDisplayModes: ['fullscreen'], preferredDisplayMode: 'fullscreen' } })

    await core.handleMessage({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'ui://workbuddy/other.html' } })
    assert.equal(last().error?.code, -32002)

    await core.handleMessage({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'workbuddy_panel_global', arguments: {} } })
    const entryResult = last().result as { structuredContent: Record<string, unknown>; content: Array<{ text: string }> }
    assert.ok(entryResult.structuredContent['regions'] !== undefined)
    assert.ok(entryResult.content[0]!.text.includes('WorkBuddy'))
    const rev = entryResult.structuredContent['revision'] as string
    assert.equal(JSON.stringify(entryResult).includes('wbw-'), false)

    // The full local gateway key is only returned to the panel on an explicit
    // reveal/copy click through the app-only tool — never in the snapshot.
    await core.handleMessage({ jsonrpc: '2.0', id: 60, method: 'tools/call', params: { name: 'workbuddy_panel_key', arguments: {} } })
    const keyResult = last().result as { structuredContent: { apiKey: string; baseUrl: string } }
    assert.match(keyResult.structuredContent.apiKey, /^wbw-[0-9a-f]{20,}$/u)
    assert.equal(keyResult.structuredContent.baseUrl, 'http://127.0.0.1:17890/v1')

    await core.handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'workbuddy_panel_set', arguments: { set: { 'regions.cn.autoCheckin': true, 'regions.cn.pool.mode': 'manual' }, expectedRevision: rev } } })
    const setResult = last().result as { structuredContent: { changed: string[]; needsRestart: string[]; snapshot: { config: { regions: { cn: { autoCheckin: boolean; pool: { mode: string } }; global: { autoCheckin: boolean; pool: { mode: string } } } } } } }
    assert.deepEqual(setResult.structuredContent.changed.sort(), ['regions.cn.autoCheckin', 'regions.cn.pool.mode'])
    assert.equal(setResult.structuredContent.snapshot.config.regions.cn.autoCheckin, true)
    assert.equal(setResult.structuredContent.snapshot.config.regions.cn.pool.mode, 'manual')
    assert.equal(setResult.structuredContent.snapshot.config.regions.global.pool.mode, 'auto')
    assert.equal(setResult.structuredContent.snapshot.config.regions.global.autoCheckin, false)

    await core.handleMessage({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'workbuddy_panel_set', arguments: { set: { 'regions.cn.autoCheckin': false }, expectedRevision: rev } } })
    const conflict = last().result as { isError: boolean; content: Array<{ text: string }> }
    assert.equal(conflict.isError, true)
    assert.match(conflict.content[0]!.text, /revision_conflict/u)

    await core.handleMessage({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'workbuddy_panel_action', arguments: { action: 'clear-cooldowns', params: {} } } })
    const actionResult = last().result as { structuredContent: { ok: boolean; action: string; snapshot: unknown } }
    assert.equal(actionResult.structuredContent.ok, true)
    assert.equal(actionResult.structuredContent.action, 'clear-cooldowns')
    assert.ok(actionResult.structuredContent.snapshot !== undefined)
  } finally {
    home.restore()
    await home.cleanup()
  }
})

test('MCP core without UI capability hides panel tools and resources', async () => {
  const home = await isolatedHome()
  const outgoing: Array<Record<string, unknown>> = []
  const core = createMcpCore({ emit: message => outgoing.push(message as Record<string, unknown>), log: () => undefined })
  try {
    await core.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cli', version: '1' } } })
    await core.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const tools = (outgoing.at(-1)!['result'] as { tools: Array<{ name: string }> }).tools
    assert.equal(tools.length, 10)
    assert.equal(tools.some(tool => tool.name.startsWith('workbuddy_panel_')), false)
    await core.handleMessage({ jsonrpc: '2.0', id: 3, method: 'resources/list' })
    assert.deepEqual(outgoing.at(-1)!['result'], { resources: [] })
    await core.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'workbuddy_panel_global', arguments: {} } })
    const result = outgoing.at(-1)!['result'] as { isError?: boolean; content: Array<{ text: string }> }
    assert.equal(result.isError, true)
    assert.match(result.content[0]!.text, /unknown tool/u)
  } finally {
    home.restore()
    await home.cleanup()
  }
})
