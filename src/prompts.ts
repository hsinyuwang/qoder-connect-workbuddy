/**
 * Single source of truth for every model-facing prompt / tool description.
 *
 * Formatting contract (keep new entries consistent):
 *   - Model tools (English MCP descriptions): `toolPrompt()` →
 *       <one-sentence purpose>
 *       Cost: <free | credits | write>
 *       Returns: <shape>
 *       Notes: <constraints / when not to use>
 *   - Panel tools (Chinese, App-only): `panelPrompt()` uses the same sections
 *     with Chinese labels so the UI-facing contract stays uniform.
 *
 * Skills (`skills/workbuddy/SKILL.md`) and slash commands (`commands/*.md`)
 * mirror these rules; see `docs/PROMPT_STYLE.md`.
 *
 * @module qoder-connect-workbuddy/prompts
 */

export interface ToolPromptSpec {
  summary: string
  cost?: string
  returns?: string
  notes?: string
}

/** Uniform English tool-description template (model-visible tools). */
export function toolPrompt(spec: ToolPromptSpec): string {
  const parts = [spec.summary.trim()]
  if (spec.cost !== undefined) parts.push(`Cost: ${spec.cost}`)
  if (spec.returns !== undefined) parts.push(`Returns: ${spec.returns}`)
  if (spec.notes !== undefined) parts.push(`Notes: ${spec.notes}`)
  return parts.join('\n')
}

/** Uniform Chinese tool-description template (App-only panel tools). */
export function panelPrompt(spec: ToolPromptSpec): string {
  const parts = [spec.summary.trim()]
  if (spec.cost !== undefined) parts.push(`消耗：${spec.cost}`)
  if (spec.returns !== undefined) parts.push(`返回：${spec.returns}`)
  if (spec.notes !== undefined) parts.push(`说明：${spec.notes}`)
  return parts.join('\n')
}

export const REGION_PROMPT = 'WorkBuddy region: cn (国内版), global (国际版), or auto (first region with a signed-in account).'

export const TOOL_PROMPTS: Readonly<Record<string, string>> = {
  workbuddy_list_models: toolPrompt({
    summary: 'List WorkBuddy models available through the signed-in WorkBuddy account(s), including gateway id, credit multiplier (积分倍率), context window, image input, tool-call support and reasoning efforts.',
    cost: 'free (read-only).',
    returns: 'models[] with region, id, upstream id, display name, credit_multiplier, context_window, max_output_tokens, supports_images, supports_tools, reasoning.',
    notes: 'Call this before workbuddy_ask and prefer a 0-multiplier free model or the cheapest suitable one.',
  }),
  workbuddy_ask: toolPrompt({
    summary: 'Ask ONE WorkBuddy model (CN or global) a single self-contained prompt and return its answer. Use it to delegate a self-contained sub-question or spend WorkBuddy quota instead of the current model.',
    cost: 'WorkBuddy credits according to the model multiplier; free models cost 0.',
    returns: 'content, optional reasoning_content, usage, credits_consumed and the serving account.',
    notes: 'Single-turn without tools: include all context and the expected output format in the prompt. For agentic file/command work, configure the local gateway as a Qoder custom model instead.',
  }),
  workbuddy_web_search: toolPrompt({
    summary: 'Search the web using the signed-in WorkBuddy account.',
    cost: 'mode=fast (default) is free; mode=agentic consumes credits.',
    returns: 'fast: structured snippets in about a second; agentic: a synthesized report with citations in 10–60 seconds.',
    notes: 'Use fast first unless the user asks for a cited overview.',
  }),
  workbuddy_credits: toolPrompt({
    summary: 'Read remaining WorkBuddy credits (积分) for every signed-in account.',
    cost: 'free (read-only).',
    returns: 'per-account total remaining, credits expiring within 3 days, and package breakdown (remaining > 0).',
    notes: 'Reads cached values for up to 60 seconds.',
  }),
  workbuddy_accounts: toolPrompt({
    summary: 'List the local WorkBuddy accounts the plugin can use (token-free): id, display name, region/domain, credential owner, selection state and expiry.',
    cost: 'free (read-only).',
    returns: 'accounts[] without access/refresh tokens.',
    notes: 'Use workbuddy_use_account to switch the preferred account for a region.',
  }),
  workbuddy_use_account: toolPrompt({
    summary: 'Choose which WorkBuddy account is preferred first for a region and persist the choice in the plugin config.',
    cost: 'free (config write only).',
    returns: 'the updated selection.',
    notes: 'Pass account_id from workbuddy_accounts (or a unique prefix); pass "auto" / omit to restore automatic pool selection. The gateway re-reads config on the next request.',
  }),
  workbuddy_generate_image: toolPrompt({
    summary: 'Generate an image, or edit an image when images are provided, with a WorkBuddy media model.',
    cost: 'WorkBuddy credits (see returned charge).',
    returns: 'a 24-hour signed URL (or base64 when requested) and the credits actually charged.',
    notes: 'Long-running; confirm with the user before batch generation.',
  }),
  workbuddy_generate_video: toolPrompt({
    summary: 'Generate a video with a WorkBuddy media model and wait for completion (can take minutes).',
    cost: 'WorkBuddy credits (see returned charge).',
    returns: 'download URLs and the credits charged.',
    notes: 'Default wait limit is 15 minutes; confirm expected duration and cost with the user first.',
  }),
  workbuddy_checkin: toolPrompt({
    summary: 'Read the daily check-in (每日签到) status of each signed-in account; with claim=true, claim today reward when not yet claimed.',
    cost: 'free to read; claiming is a write and adds credits.',
    returns: 'per-account status (today checked-in, streak days, daily credit) and claim result.',
    notes: 'Always read first; only pass claim=true when the user explicitly asks to claim. Enterprise accounts have no consumer check-in.',
  }),
  workbuddy_benefits: toolPrompt({
    summary: 'Read promotional benefits (福利活动) each signed-in account can still claim; with claim=true, claim every active unclaimed benefit one by one.',
    cost: 'free to read; claiming writes to the account and adds credits.',
    returns: 'per-account benefit status and claim results.',
    notes: 'Read-only by default; only pass claim=true when the user explicitly asks to claim.',
  }),
}

export const PANEL_PROMPTS = {
  title: 'WorkBuddy 设置',
  entryGlobal: panelPrompt({
    summary: '在 Qoder 左侧应用入口打开 WorkBuddy 设置面板。',
    cost: '不消耗积分。',
    returns: '只读首屏快照（账号 / 接入 / 能力 / 诊断 / 统计 / 更新）。',
    notes: '只读入口，不会改配置。',
  }),
  entryThread: panelPrompt({
    summary: '在会话右侧工作台打开 WorkBuddy 设置面板。',
    cost: '不消耗积分。',
    returns: '只读首屏快照。',
    notes: '只读入口，不会改配置。',
  }),
  entrySettings: panelPrompt({
    summary: '在 Qoder 设置的配置按钮中打开 WorkBuddy 设置面板。',
    cost: '不消耗积分。',
    returns: '只读首屏快照。',
    notes: '只读入口，取决于宿主是否展示 settings 入口。',
  }),
  refresh: panelPrompt({
    summary: '重新读取 WorkBuddy 设置面板快照（配置、账号、积分、模型目录、统计与探测记录）。',
    cost: '不消耗积分。',
    returns: '完整快照 structuredContent。',
    notes: '只读。',
  }),
  set: panelPrompt({
    summary: '保存设置面板里修改的配置项（白名单键路径，带 revision 并发保护）。',
    cost: '不消耗积分。',
    returns: 'changed / needsRestart / 新快照。',
    notes: '只能修改白名单字段；revision 不一致会返回 revision_conflict。',
  }),
  action: panelPrompt({
    summary: '执行设置面板操作：签到、兑换成长奖励、点亮今日活跃、测试账号、刷新模型目录、重新检测账号、移除账号、清除冷却、浏览器登录、检查更新、一键更新插件。',
    cost: '签到/兑换/点亮可能写账号或消耗少量积分；其余只读或本地操作。',
    returns: '操作结果与最新快照。',
    notes: '仅 App 面板可调用；普通模型工具不可见。',
  }),
  key: panelPrompt({
    summary: '把本地网关 API Key 交给设置面板，用于「显示 API Key / 复制 API Key」。',
    cost: '不消耗积分。',
    returns: '本地网关 apiKey 与 baseUrl。',
    notes: '仅本机设置面板在用户点击时调用；不会出现在模型工具与快照里。',
  }),
  snapshotReady: (version: string): string => `WorkBuddy 设置面板已就绪（${version}）：账号 / 接入 / 能力 / 诊断 / 统计 / 更新。`,
} as const

export const SERVER_INSTRUCTIONS = 'WorkBuddy (CN & global) tools: workbuddy_list_models, workbuddy_ask, workbuddy_credits, workbuddy_accounts, workbuddy_use_account, workbuddy_web_search, workbuddy_generate_image, workbuddy_generate_video, workbuddy_checkin, workbuddy_benefits. Model calls consume WorkBuddy credits. When the host supports MCP Apps UI, the WorkBuddy settings panel (账号 / 接入 / 能力 / 诊断 / 统计 / 更新) is available as app-only tools.'
