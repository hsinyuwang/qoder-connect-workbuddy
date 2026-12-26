import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import * as panel from '../src/panel.ts'
import { PANEL_PROMPTS, REGION_PROMPT, SERVER_INSTRUCTIONS, TOOL_PROMPTS } from '../src/prompts.ts'
import { OpError, errorPayload } from '../src/errors.ts'

const root = (path: string): string => fileURLToPath(new URL(`../${path}`, import.meta.url))

test('tool prompts follow the unified Purpose / Cost / Returns / Notes format', () => {
  const expected = [
    'workbuddy_list_models', 'workbuddy_ask', 'workbuddy_web_search', 'workbuddy_credits',
    'workbuddy_accounts', 'workbuddy_use_account', 'workbuddy_generate_image',
    'workbuddy_generate_video', 'workbuddy_checkin', 'workbuddy_benefits',
  ]
  assert.deepEqual(Object.keys(TOOL_PROMPTS).sort(), [...expected].sort())
  for (const name of expected) {
    const text = TOOL_PROMPTS[name]!
    const lines = text.split('\n')
    assert.ok(lines[0]!.length > 20, `${name} summary`)
    assert.ok(lines.includes('Cost: ') || lines.some(line => line.startsWith('Cost: ')), `${name} Cost`)
    assert.ok(lines.some(line => line.startsWith('Returns: ')), `${name} Returns`)
    assert.ok(lines.some(line => line.startsWith('Notes: ')), `${name} Notes`)
  }
  assert.ok(REGION_PROMPT.includes('cn') && REGION_PROMPT.includes('global'))
  assert.ok(SERVER_INSTRUCTIONS.includes('workbuddy_ask'))
})

test('panel prompts and facade exports follow the unified contract', () => {
  for (const key of ['entryGlobal', 'entryThread', 'entrySettings', 'refresh', 'set', 'action', 'key'] as const) {
    const text = PANEL_PROMPTS[key] as string
    assert.ok(text.includes('消耗：'), `${key} 消耗`)
    assert.ok(text.includes('返回：'), `${key} 返回`)
    assert.ok(text.includes('说明：'), `${key} 说明`)
  }
  assert.match(PANEL_PROMPTS.snapshotReady('v0.3.0'), /账号 \/ 接入 \/ 能力 \/ 诊断 \/ 统计 \/ 更新/)
  for (const exported of ['buildSnapshot', 'applyPanelSet', 'runPanelAction', 'mergeProbes', 'maskApiKey', 'configRevision', 'PANEL_MIME', 'PANEL_RESOURCE_URI']) {
    assert.ok(exported in panel, `panel facade exports ${exported}`)
  }
  const error = new OpError('bad input', 'invalid_args', 400)
  assert.deepEqual(errorPayload(error), { error: 'bad input', code: 'invalid_args' })
  assert.equal(errorPayload(new Error('boom')).code, 'internal_error')
})

test('skill and slash commands follow the unified instruction structure', async () => {
  const skill = await readFile(root('skills/workbuddy/SKILL.md'), 'utf8')
  for (const marker of ['name: workbuddy', 'version:', 'description:', 'description_zh:', 'user-invocable: true', 'argument-hint:']) {
    assert.ok(skill.includes(marker), `SKILL frontmatter ${marker}`)
  }
  for (const heading of ['## 定位', '## 工具与消耗', '## 使用规则', '## 错误处理', '## 标准工作流']) {
    assert.ok(skill.includes(heading), `SKILL heading ${heading}`)
  }
  for (const tool of ['workbuddy_list_models', 'workbuddy_ask', 'workbuddy_checkin', 'workbuddy_benefits', 'workbuddy_use_account']) {
    assert.ok(skill.includes(tool), `SKILL mentions ${tool}`)
  }
  for (const [file, title] of [
    ['commands/workbuddy.md', '/workbuddy'],
    ['commands/workbuddy-credits.md', '/workbuddy-credits'],
    ['commands/workbuddy-models.md', '/workbuddy-models'],
  ] as const) {
    const text = await readFile(root(file), 'utf8')
    assert.ok(text.startsWith('---\n'), `${file} frontmatter`)
    assert.ok(text.includes('description:') && text.includes('argument-hint:'), `${file} frontmatter fields`)
    assert.ok(text.includes(title), `${file} title`)
    assert.ok(text.includes('$ARGUMENTS'), `${file} arguments`)
    for (const heading of ['## 目标', '## 输入', '## 步骤', '## 输出格式', '## 错误处理']) {
      assert.ok(text.includes(heading), `${file} heading ${heading}`)
    }
  }
})
