# qoder-connect-workbuddy

<p><b>把本机登录的 WorkBuddy 模型（国内版与国际版）接入 Qoder：用 WorkBuddy 的积分消耗 Qoder 里的模型调用。</b></p>

一个 Qoder 原生插件（`.qoder-plugin/plugin.json` + MCP + Skills + Commands + Hooks），参考
[`dsh-connect-workbuddy`](https://github.com/dingminhua/dsh-connect-workbuddy) 移植并适配：

- **本地 OpenAI 兼容网关**（`http://127.0.0.1:17890/v1`）：在 Qoder 的「设置 → 模型 → 自定义（OpenAI Compatible / Chat Completions API）」里把 WorkBuddy 模型添加为自定义模型后，**Qoder 内的对话/Agent 任务直接由 WorkBuddy 模型完成，账单走 WorkBuddy 积分**（倍率 0 的免费模型不扣积分）。
- **设置面板（应用型插件 UI）**：与 dsh 版设置卡同款的页面配置——顶部 6 个分区：**账号 / 接入 / 能力 / 诊断 / 统计 / 更新**，分「国内版 / 国际版」两个 tab；账号池与自动任务开关（两区各自独立：启用账号池 / 排序模式 / 积分安全线 / 每天自动签到（国内版）/ 自动刷新登录 / 自动兑换成长奖励 / 自动点亮「今日活跃」）、逐账号勾选/积分/有效期进度条/测试/删除/设为当前、浏览器 OAuth 加账号、复制 Base URL / API Key / 模型 Model ID、模型清单与积分倍率/上下文/图片/思考档位、能力配置（网关、区域、请求行为）、只读诊断、积分与请求统计。
- **MCP 工具**（10 个）与 **6 个面板专用工具**：让 Qoder Agent 在对话中按需调用 WorkBuddy 模型/积分/搜索/生图/生视频/签到/福利/账号切换；面板页面通过同一 MCP Server 读写配置。
- **斜杠命令**：`/workbuddy`、`/workbuddy-credits`、`/workbuddy-models`。
- **技能**：`workbuddy`（教 Agent 何时用哪个工具、成本与错误处理）。
- **命令行**：`qoder-connect-workbuddy`（网关启停、模型清单与倍率、积分概览、账号管理、OAuth 登录、诊断）。
- **SessionStart Hook**：Qoder 任务开始时自动确保本地网关在运行。

> ⚠️ 非官方接口：通过插件登录的 WorkBuddy 账号凭据转发请求，存在账号或功能受限、**账号封禁**等风险；详见文末「风险提示与免责声明」。

---

## 工作原理

```text
Qoder（桌面端 / CLI）
  │  自定义模型：OpenAI Compatible · Chat Completions API
  ▼
本地 OpenAI 兼容网关  http://127.0.0.1:17890/v1   （仅 127.0.0.1，Bearer 本地密钥）
  │  prepareChatBody：developer→system、system 头、工具 schema 规整、stream:true…
  │  账号池 rankPool → 选账号（冷却感知）→ 失败换号（6004/额度/会话失效/5xx…）
  │  频道门控 11128 → 四档救援阶梯
  ▼
WorkBuddyUpstreamClient（移植自 dsh-connect-workbuddy）
  ├─ 国内版  https://copilot.tencent.com/v2/chat/completions
  └─ 国际版  https://www.workbuddy.ai 或 codebuddy.ai/v2/chat/completions
  ▼ 上游 SSE（OpenAI chat.completion.chunk 形状）
RecoveryStream：SSE 转发 + DSML 标记 → 真实 delta.tool_calls + 仅标记时重试一次
  ▼
Qoder 客户端（流式直接透传；stream:false 时聚合成 chat.completion JSON）
```

另有 MCP 服务（stdio JSON-RPC，`lib/mcp.js`）直接复用同一套 `WorkBuddyStack` 提供工具；
SessionStart Hook 与 MCP 启动时都会通过健康检查确保网关在运行（`ensureGateway`，detached 后台进程）。

---

## 安装

**前置条件**

1. 通过插件登录一个或多个 WorkBuddy 账号（国内版 / 国际版）：在设置面板「账号」点击 **+ 登录多账号（浏览器 OAuth）**，
   或运行 `qoder-connect-workbuddy login --region cn|global` 完成浏览器登录。登录凭据保存在插件自己的 vault
   （`~/.qoder-connect-workbuddy/workbuddy-vault/`），自动续期；可重复运行以登录多个账号。
2. Node.js **≥ 20.3**（推荐 22+）。Qoder 通过插件里的 `${QODER_NODE_RUNTIME}` 启动 MCP 服务器；命令行脚本用你本机 `node`。
3. 插件包已随仓库提供构建产物 `lib/`（零依赖，纯 ESM JavaScript，不需要 `npm install`）。

**方式 A：Qoder 桌面端（Qoder CN / Qoder）导入插件**

1. 从 [Releases](https://github.com/hsinyuwang/qoder-connect-workbuddy/releases) 下载最新版本的 `qoder-connect-workbuddy-<version>.zip`（同一 Release 附有 `SHA256SUMS` 可校验），无需自己打包。
2. 打开 Qoder → **扩展 → 插件 → 添加插件 → 导入插件**，选择下载的 ZIP，启用 `Qoder Connect WorkBuddy`。
3. 插件会在 Qoder 启动任务时启动 MCP 服务器（并尝试自动拉起本地网关）。
4. 打开插件设置页：Qoder CN **扩展 → 插件**，在「本地 Plugin」下点击 **Qoder Connect WorkBuddy**（也可从会话右侧栏的 **WorkBuddy** 工作台或左下角 **更多** 入口打开，取决于宿主展示）。

**方式 B：Qoder CLI / Qoder CLI CN**

```bash
qodercn plugins validate <本目录>          # 可选：校验插件清单
qodercn plugins install --scope user <本目录>
qodercn plugins list                       # 确认已启用
```

安装完成后，命令行入口可以用任一种方式调用：

```bash
node bin/qoder-connect-workbuddy.mjs <command>   # 在插件目录内
# 或 npm link 后：qoder-connect-workbuddy <command>
```

> 插件内 MCP 由 Qoder 用宿主 Node 启动 `${QODER_PLUGIN_ROOT}/lib/mcp.js`；
> CLI 命令由本机 Node 运行 `lib/cli.js`（同一份代码）。

---

## 快速开始（把 WorkBuddy 配成 Qoder 的主模型）

全程在 **WorkBuddy 设置面板**里完成，不需要命令行：

1. **登录账号**：打开插件设置页（Qoder CN **扩展 → 插件 → Qoder Connect WorkBuddy**）。在「账号」tab 顶部选择 **国内版 / 国际版**，点击 **+ 登录多账号（浏览器 OAuth）**，在浏览器中完成 WorkBuddy 账号登录/确认。可重复操作登录多个账号；登录成功后会自动刷新该区域的模型目录，账号行会显示剩余积分、有效期与签到状态。
2. **复制接入参数与 Model ID**：切到 **接入** tab：
   - 「一、接入参数」：**Base URL**（默认 `http://127.0.0.1:17890/v1`）点 **复制**；点 **显示 API Key** 查看明文或 **复制 API Key** 直接复制到剪贴板（API Key 默认打码；它是本地网关密钥，不是 WorkBuddy 账号令牌）。
   - 「二、选择模型并复制 Model ID」：确认模型目录显示 **实时**（否则点 **↻ 刷新模型目录**）；勾选要添加到 Qoder 的模型（默认全不选），点 **复制勾选的 Model ID**（每行一个）或逐行 **复制**。表格同时列出名称·倍率、上下文窗口、视觉开关、思考档位，供下一步填写模型能力。
3. **在 Qoder 添加自定义模型**：打开 **Qoder CN → 设置 → 模型 → 添加模型 → 供应商选「自定义」→ OpenAI Compatible**：
   - API 类型：**Chat Completions API**
   - Base URL：粘贴第 2 步复制的 Base URL
   - API Key：粘贴第 2 步复制的本地 API Key
   - Model ID：逐个粘贴第 2 步复制的 Model ID（同一个自定义接口可添加多个 Model ID，每个 Model ID 单独一条模型）
4. **填写模型能力**（按接入 tab 表格或 `models` 输出）：
   - 显示名称任意（如 `WorkBuddy DeepSeek-V4.1-Flash`）
   - 支持的上下文窗口：`context_window`（如 `1000000`）
   - 视觉：`supports_images=true` 时开启
   - 思考模式：按 `reasoning.supportedEfforts` 选档（`defaultEffort` 为默认档；`canDisableThinking=true` 可关闭）
   - 最大输出 Token：`max_output_tokens`（如 `128000`，按界面范围填写）
5. 在 Qoder 选择该模型开始对话/任务 → 请求经本地网关发往 WorkBuddy，消耗你的 WorkBuddy 积分；面板「统计」可看请求数与消耗的积分。

> 网关默认由插件 MCP 服务器 / SessionStart 钩子自动启动（`127.0.0.1:17890`）。若面板顶部显示「网关 未运行」，在插件目录运行 `node bin/qoder-connect-workbuddy.mjs start` 即可（或在「能力」tab 确认「允许自动启动网关」已开启）。网关只监听 `127.0.0.1`，且所有 `/v1/*` 路由都校验本地 API Key；不要修改 `gateway.host` 为 `0.0.0.0`，也不要把 API Key 分享给他人。

> 可选命令行等价物：`node bin/qoder-connect-workbuddy.mjs setup`（打印同一份接入参数）、`copy-key`（复制 API Key）、`models --ids`（每行一个 Model ID）。

**模型 ID 与区域规则**

- `GET /v1/models` 列出的规范 id：国内版 = 上游模型 id（如 `deepseek-v4.1-flash`）；国际版 = `global/<id>`（如 `global/gpt-5.6-sol`）。
- 网关同时接受 `cn/<id>`、`global/<id>` 显式前缀；不带前缀的 id 按「仅一个区域有账号且认识该模型 → 该区域；两区都有 → 国内版优先（或 `defaultRegion` 指定的区域）」解析。
- 只有**已启用且有已登录账号**的区域才会出现在 `/v1/models` 中；没有账号时返回空列表。

**验证**

```bash
curl -H "Authorization: Bearer <API Key>" http://127.0.0.1:17890/v1/models
curl http://127.0.0.1:17890/health
```

---

## 升级（不经过插件市场，无需手动导入）

- **面板**：打开插件设置页 → **更新** tab → 点 **检查更新**；发现新版本后点 **一键更新到 vX**。
- **命令行**：
  ```bash
  node bin/qoder-connect-workbuddy.mjs update --check   # 只检查最新 Release
  node bin/qoder-connect-workbuddy.mjs update           # 下载、校验并原地更新
  # 可选：--force 重装同版本；--dir <插件目录> 指定安装目录；--json 输出 JSON
  ```
- 流程：读取 GitHub Releases 最新 tag → 下载 `qoder-connect-workbuddy-<version>.zip` 与 `SHA256SUMS` → 校验 SHA256 与包结构 → 旧版本备份到 `~/.qoder-connect-workbuddy/backups/plugin-<version>-<时间>/`（最多保留 3 份）→ 覆盖当前 Qoder 插件安装目录（保留 Qoder 注册的 `.qoder-plugin/plugin.json` 版本）→ 自动重启本地网关 → **完全退出并重新打开 Qoder CN** 加载新的 MCP 服务与面板。
- 安全：只信任 GitHub Releases 附件；`SHA256SUMS` 缺失/不匹配或 ZIP 结构异常会中止，写入中途失败自动回滚。可用 `QODER_WORKBUDDY_UPDATE_REPO=<owner/repo>` 覆盖更新源、`QODER_WORKBUDDY_UPDATE_DIR=<dir>` 指定安装目录（测试/多环境用）。
- 升级不会动 `~/.qoder-connect-workbuddy/` 下的配置、登录 vault 与统计。

## 设置面板（应用型插件 UI，与 dsh 版设置卡同款）

面板是 Qoder **应用型插件（MCP Apps `2026-01-26`）**：单文件 `templates/panel.html`（内联 CSS/JS，零外部资源），通过 MCP 服务器 `resources/read` 提供、`tools/call` 读写，数据全部落在 `config.json` 与插件 vault（不使用页面 localStorage 当持久层）。

**入口**（Qoder Desktop；`global` / `thread` / `settings` 三个入口已声明）：

- **扩展 → 插件 → Qoder Connect WorkBuddy**（本地 Plugin 分组，插件设置页）
- 左下角 **更多 → WorkBuddy 设置**（全局主视图）
- 对话右侧栏的 **WorkBuddy** 工作台（`thread`）
- 设置里的既有配置按钮（`settings` 入口，取决于宿主是否展示）

**面板内容**（顶部可切换 国内版 / 国际版，移动端宽度自动换行）：

| 分区 | 内容 |
| --- | --- |
| 账号 | **账号池与自动任务开关的唯一编辑处（按区域独立、即时生效）**：启用账号池 / 每天自动签到（国内版与国际版均支持，奖励积分以账号实际签到结果为准）/ 自动刷新即将过期的登录 / 自动兑换成长奖励 / 自动点亮「今日活跃」、积分安全线（creditFloor）、当前使用；「本池包含的账号」：全选/全不选、自动排序/手动排序、签到勾选的账号 / 兑换勾选的账号 / 点亮勾选的账号 / 测试勾选的账号、+ 登录多账号（浏览器 OAuth）、重新检测账号、清除冷却；每行账号：勾选框、可用状态/最近测试、剩余天数进度条与续期日、剩余积分、设为当前/取消当前、测试、删除（二次确认）。国内版与国际版各存各的开关，互不影响 |
| 接入 | 直接显示并一键复制 Qoder 自定义模型所需全部参数（无需命令行）：**Base URL**、「复制」按钮；**API Key** 默认打码，点「显示 API Key / 复制 API Key」才从插件读取明文（仅本机网关密钥）；**模型选择表格**（默认全不选；「↻ 刷新模型目录」+ 目录状态/最近错误提示；勾选模型 → 「复制勾选的 Model ID」/逐行「复制」，并列出名称·倍率、上下文窗口、视觉开关、思考档位供填写模型能力）；复制接入参数 JSON、MCP 工具表、命令行速查 |
| 能力 | 网关状态/监听地址/自动启动（Base URL 与 API Key 在「接入」tab）、默认区域与区域开关、请求行为（keepPromptLast、频道扰动策略、wireProfile、usageIdentity、sessionTitleModel）——草稿保存；账号池（开关/排序/积分安全线/账号勾选）与自动任务按区域在「账号」tab |
| 诊断 | 只读事实表（版本、家目录、区域、上游域名、账号数/当前使用、账号池、目录状态与最近错误、请求统计、网关）＋账号冷却/探测记录＋配置原文（不含 API Key）＋一键复制诊断信息 |
| 统计 | 剩余积分合计/3天内到期、请求/成功/失败/换号/已计积分（持久化，网关自定义模型请求与 MCP 调用均计入）、各账号剩余积分与套餐明细（剩余>0、月度/到期/重置时间）、按模型统计 |
| 更新 | 检查更新 / 一键更新到最新 GitHub Release（显示当前版本、最新版本、更新说明；下载校验 SHA256、备份、覆盖当前安装目录、重启网关，保留 Qoder 注册的插件清单版本；失败回滚） |

**面板专用 MCP 工具**（App-only：`visibility: ["app"]`，模型不可直接调用；仅当 MCP 客户端在 `initialize` 声明 `io.modelcontextprotocol/ui` + `text/html;profile=mcp-app` 时才在 `tools/list` 出现，普通 CLI 客户端自动降级为没有面板）：

| 工具 | 说明 |
| --- | --- |
| `workbuddy_panel_global` / `workbuddy_panel_thread` / `workbuddy_panel_settings` | 只读入口工具（`annotations.readOnlyHint: true`），返回首屏快照 `structuredContent` |
| `workbuddy_panel_refresh` | 只读刷新快照（配置、账号、积分、模型目录、统计） |
| `workbuddy_panel_set` | 白名单键路径的配置保存（带 `expectedRevision` 并发保护：修订号不一致返回 `revision_conflict`，不会覆盖别处的修改）；写入后热加载区域/账号池设置 |
| `workbuddy_panel_action` | `checkin` / `redeem-growth` / `activate-today` / `probe` / `refresh-catalog` / `rescan-accounts` / `remove-account` / `clear-cooldowns` / `login-start` / `login-poll` / `check-update` / `apply-update` |
| `workbuddy_panel_key` | 仅在面板里用户点击「显示 / 复制 API Key」时返回本地网关 API Key（App-only；快照与模型工具永不包含明文 Key） |

> 安全：完整本地网关 API Key 默认**不进入页面**——快照只带打码 Key（如 `wbw-s…cdef`）；只有在面板里点击「显示 API Key / 复制 API Key」时，页面才通过 App-only 的 `workbuddy_panel_key` 读取明文（只属于本机回环网关，不是 WorkBuddy 账号令牌；面板关闭即清空，不写入日志或模型上下文）。配置保存只接受白名单字段并逐项校验类型；页面动态文本全部转义输出。

**在没有 MCP Apps 的环境**（Qoder Web / CLI / 其他 MCP 客户端）面板不会渲染，所有能力仍可通过 CLI 与 10 个模型可见的 MCP 工具完成（见下文）。

## MCP 工具（`workbuddy` 服务器）

| 工具 | 说明 | 消耗积分 |
| --- | --- | --- |
| `workbuddy_list_models` | 列出模型：网关 id、上游 id、显示名、积分倍率、上下文、图片、工具、思考档位 | 否 |
| `workbuddy_ask` | 向一个 WorkBuddy 模型发一条自包含提示并返回回答；支持 `images`（本地路径/URL/data URL）、`system`、`max_tokens`、`temperature`、`reasoning_effort`；返回 `content`、`reasoning_content`、`usage`、`credits_consumed`、`account` | 是（免费模型 0） |
| `workbuddy_credits` | 每个账号剩余积分、3 天内到期积分、套餐明细（`remain>0`） | 否 |
| `workbuddy_accounts` | 账号列表：区域、id、名称、归属（插件登录）、域名、企业、选中状态、有效期 | 否 |
| `workbuddy_use_account` | 指定某区域优先使用的账号；`auto` 恢复自动/账号池；网关进程会自动重读配置生效 | 否 |
| `workbuddy_web_search` | 用 WorkBuddy 登录态联网搜索：`fast` 结构化摘要（约 1 秒）；`agentic` 综述（带引用，10–60 秒） | `fast` 否 / `agentic` 是 |
| `workbuddy_generate_image` | 文生图 / 传 `images` 即图生图；返回 24 小时签名 URL 或 b64 与实际扣费 | 是 |
| `workbuddy_generate_video` | 文生视频 / `image` / `last_image` / `reference_images` 图生视频；轮询至完成，默认最长等 15 分钟 | 是 |
| `workbuddy_checkin` | 每日签到状态（只读）；`claim=true` 时领取今日奖励 | 领取增加积分 |
| `workbuddy_benefits` | 福利活动状态（只读）；`claim=true` 时逐个领取可领权益 | 领取增加积分 |

MCP 服务器启动时会按配置自动拉起本地网关（`gateway.autoStart`，默认 `true`）；
设置环境变量 `QODER_WORKBUDDY_NO_AUTOSTART=1` 可禁用自动启动。所有日志只写 stderr，stdout 仅走 JSON-RPC。

## 斜杠命令与技能

- `/workbuddy <任务>` — 让 Agent 按 `workbuddy` 技能把任务交给合适的 WorkBuddy 模型（`workbuddy_ask`），并汇报所用模型与积分消耗。
- `/workbuddy-credits` — 只读查看各账号剩余积分与签到状态。
- `/workbuddy-models` — 列出当前可用模型与积分倍率。
- 技能 `workbuddy` — 包含模型选择/花费确认/错误处理等工作流规则，Qoder 会在相关任务中自动建议，也可用 `/workbuddy` 显式调用。

## 命令行（`node bin/qoder-connect-workbuddy.mjs` / `lib/cli.js`）

```text
Gateway
  serve [--port N] [--quiet]          前台运行本地 OpenAI 兼容网关
  start                               后台启动网关（若已在运行则复用）
  stop                                停止后台网关
  status [--json] [--show-key]        概览：网关状态、API Key（默认打码）、账号数
  setup [--json]                      打印粘贴到 Qoder 的自定义模型配置块
  copy-key                            把本地网关 API Key 复制到系统剪贴板（只打印打码确认）
WorkBuddy
  accounts [--region cn|global] [--json]
  use-account <id|auto> [--region cn|global]
  login [--region cn|global]          浏览器 OAuth 登录，凭据存入插件 vault
  logout [--region cn|global]         清除插件保存的登录凭据
  models [--region cn|global] [--refresh] [--json] [--ids]    --ids 每行输出一个 Model ID
  credits [--region cn|global] [--json]
  ask <prompt...> [--model id] [--region r] [--system text] [--image path] [--effort high] [--json]
  search <query...> [--mode fast|agentic] [--region r] [--json]
  checkin [--region r] [--claim]
  benefits [--region r] [--claim]
  doctor [--json]                     无令牌诊断报告（网关、配置、账号、目录状态、账号池冷却）
  update [--check] [--force] [--dir <dir>] [--json]   检查并从 GitHub Releases 原地更新（SHA256 校验 + 备份 + 重启网关）
  mcp                                 （内部）启动 MCP stdio 服务器
选项：--home <dir>                     覆盖插件家目录（默认 ~/.qoder-connect-workbuddy）
```

## 配置（`~/.qoder-connect-workbuddy/config.json`）

首次加载自动创建（缺省字段会用默认值补齐，非法字段回退默认而不是报错）：

```jsonc
{
  "version": 2,
  "gateway": {
    "host": "127.0.0.1",          // 仅回环；改动需重启网关
    "port": 17890,                 // 改动需重启网关并同步修改 Qoder Base URL
    "apiKey": "wbw-…",            // 首次自动生成，保持稳定
    "autoStart": true              // MCP / SessionStart 钩子自动拉起网关
  },
  "defaultRegion": "auto",         // auto | cn | global（无前缀模型 id 的优先区域）
  "regions": {
    "cn": {
      "enabled": true,
      "accountId": "…",
      "enabledModelIds": [],      // 启用模型白名单；缺省/空 = 全部（派生时若全部失效回退完整目录）
      "imageModelIds": [],        // 图片输入开关；缺省 = 信任上游 supportsImages
      "contextBudgets": {},       // 每模型上下文预算覆盖 { modelId: tokens }
      "disabledModels": [],
      "pool": {                   // 本区域账号池（国内版 / 国际版各自独立）
        "enabled": true,          // 启用账号池自动换号
        "creditFloor": 0,         // 低于此积分的账号不参与排队（0 = 不设门槛）
        "mode": "auto",           // auto（自动排序）| manual（按 order 手动排序）
        "order": ["…"],           // 可选：手动账号顺序
        "selected": ["…"]         // 可选：勾选参与池轮换/批量操作的账号；缺省 = 全部；["__none__"] = 全不选
      },
      "autoCheckin": false,       // 每天自动签到（国内版与国际版均支持，奖励金额以上游实际返回为准）
      "growthRedeem": false,      // 自动兑换成长奖励（两区各自独立）
      "growthActivity": false,    // 自动点亮「今日活跃」（两区各自独立，会消耗少量积分）
      "refreshCredentials": true  // 自动刷新即将过期的可续期登录（两区各自独立）
    },
    "global": { "enabled": true } // 国际版同样拥有自己的 pool / autoCheckin / growthRedeem / growthActivity / refreshCredentials
  },
  "request": {
    "keepPromptLast": false,       // 把尾部注入块移到真实输入之前（用量页「请求」列对齐）
    "channelPerturbation": "failure", // off | failure | always（11128 频道的扰动策略）
    "usageIdentity": false,        // chat 请求携带官方客户端身份头
    "wireProfile": "balanced",     // balanced | conservative（缺省 balanced）
    "sessionTitleModel": false     // 把会话标题请求改写到隐藏轻量模型（0 积分）
  },
  "catalog": { "ttlMs": 600000 }   // 模型目录缓存时长
}
```

> 配置 Schema v2（v0.3.0 起）：账号池与自动任务开关全部位于 `regions.<cn|global>` 下（`pool` / `autoCheckin` / `growthRedeem` / `growthActivity` / `refreshCredentials`），两区各自独立；不再读取旧版顶层 `pool` / `accounts` 字段。

配置热生效：`gateway.apiKey`、`defaultRegion`、`regions.*`（开关/指定账号/启用模型/图片开关/上下文预算/区域账号池与自动任务）在网关下一次请求或轮询即生效；
`gateway.port/host` 需修改 config.json 并 `stop` 后 `start`；`request.*` 在面板保存后标注「重启网关后生效」。

## 数据位置与隐私

| 路径（默认 `~/.qoder-connect-workbuddy/`，可用 `QODER_WORKBUDDY_HOME` 覆盖） | 内容 |
| --- | --- |
| `config.json` | 上述配置（含本地网关 API Key，权限 0600） |
| `workbuddy-vault/<region>/<accountId>.json` | 插件登录的凭据（浏览器 OAuth 登录后写入，自动续期），0600 |
| `.workbuddy-device.json` / `.workbuddy-device-profiles.json` | 设备身份盐与逐账号身份覆盖（用于上游出站头派生） |
| `gateway.pid` | 后台网关进程号 |
| `usage-stats.json` | 请求/积分统计计数（网关与 MCP 进程共享，重启保留；不含任何令牌） |
| `catalog-cache.json` | 各区域最近一次成功读取的实时模型目录缓存（跨工具调用、切换区域与重启保留刷新结果；不含令牌） |
| `account-probes.json` | 面板账号测试结果（按区域保存，单账号测试不会清空其他账号的测试状态；不含任何令牌） |
| `backups/plugin-<version>-<时间>/` | 「一键更新 / update」前的旧版本插件备份（最多保留 3 份，只含插件代码，不含配置与凭据） |

- 只有通过本插件完成登录的账号才会出现在账号列表与账号池中，凭据仅保存在插件自己的 vault（0600）；
- 网关仅绑定 `127.0.0.1` 并要求本地 API Key；`/health` 只返回计数类信息，不含任何凭据；
- `doctor`、`accounts`、`credits`、日志均不输出 access/refresh token；
- 仓库与发布包由 `node scripts/check-pii.mjs` 扫描手机号、邮箱、个人路径、账号数字、长令牌，提交前必须通过。

## 已知限制

- **非官方接口**：上游协议/端点可能随时变化；上游拒绝（`channel_reject`、`account_restricted`、`policy_reject` 等）时插件会如实返回错误，不会伪造回答。
- 网关的 OpenAI 兼容面是 **Chat Completions API**（`/v1/chat/completions` 流式与非流式 + `/v1/models`）。Qoder「自定义接口」请选择 **OpenAI Compatible + Chat Completions API**；未实现 Responses API、Anthropic Messages、`/v1/embeddings` 等。
- Qoder 自己的辅助请求（会话标题、Repo Wiki 等）若由 Qoder 用其他模型处理，仍按 Qoder 规则计费；本插件只承接被选中的自定义模型请求。
- 网关进程内的账号冷却/探测状态是**内存态**（重启后清空）；请求/积分统计持久化到 `usage-stats.json`（网关与 MCP 调用均计入，重启保留），面板「测试 / 重新检测」的结果持久化到 `account-probes.json`（重启保留）；账号池排序依赖每次读取的积分（缓存 60 秒）。
- 未包含 dsh 版本的：输入框下方积分读数（Qoder 自身 UI 不开放该位置；`usage.credit` 已原样带回）、CodeBuddy CLI 桥接（`codebuddy_ask`）、凭据导入导出文件、批量账号可用性探测的独立批量接口（面板的「测试勾选的账号」用积分/签到只读请求替代）。
- **设置面板依赖 Qoder Desktop 的 MCP Apps 宿主能力**（`io.modelcontextprotocol/ui`）。本仓库通过协议层测试（UI 能力协商、工具/资源元数据、入口工具与 `resources/read`、面板工具调用、配置保存与修订冲突、模板内容检查）与 Qoder 插件校验器验证；**未在真实 Qoder Desktop 窗口里做界面实机验收**。若页面未出现，请核对：Qoder Desktop 版本支持应用型插件、插件已重新导入最新 Release 的 ZIP、`/plugins` 或扩展页无加载错误、`qoder-connect-workbuddy doctor` 正常；面板不可用时全部能力仍可用 CLI 与 MCP 工具完成。
- 面板顶部为 6 个分区：账号 / 接入 / 能力 / 诊断 / 统计 / 更新；请求与积分统计持久化在 `usage-stats.json`（网关与 MCP 调用均计入）。
- `workbuddy_ask` / `workbuddy_generate_video` 可能运行较久（默认 180 秒 / 15 分钟上限，可用 `timeout_ms` 调整）；视频生成实际耗时取决于上游队列。
- MCP 服务器与 SessionStart Hook 依赖 Qoder 对 `${QODER_PLUGIN_ROOT}` / `${QODER_NODE_RUNTIME}` 的展开（Qoder 插件规范支持）；若你的宿主版本不支持 Hook 变量，可手动 `start` 网关或依赖 MCP 自动启动。

## 风险提示与免责声明

- 本项目**仅供个人学习和研究使用**。通过本机登录态调用 WorkBuddy 属于第三方非官方接入，存在账号或功能受限、**账号封禁**、积分损失等风险；能够正常调用、正常扣费不代表获得官方授权。因使用本项目产生的后果由使用者自行承担。
- 本项目与腾讯、WorkBuddy、CodeBuddy、阿里巴巴、Qoder 均无关联，未获其授权或认可。
- 请遵守你所在组织的使用规定与 WorkBuddy/Qoder 的服务条款；不要在共享机器或不可信网络暴露本地网关端口/密钥。

## 开发

```bash
node scripts/build.mjs          # src/*.ts → lib/*.js（零依赖：Node 内置 stripTypeScriptTypes）
node scripts/build.mjs --check  # 校验 lib/ 与 src/ 同步
node scripts/run-tests.mjs      # 59 个测试（config / gateway / MCP / panel / ops / plugin-login / usage-stats / updater / catalog-cache / prompts；全部使用假上游且与真实凭据隔离）
node scripts/check-pii.mjs      # 隐私扫描（发布门禁）
```

- 构建产物 `lib/` 随仓库提交（插件安装后无需安装依赖或构建）。
- 测试在 `tests/*.test.ts`，使用 `node:test`；假凭据库/假上游客户端在 `tests/helpers.ts`。
- 目录结构：
  ```text
  .qoder-plugin/plugin.json   插件清单（skills / commands / mcpServers / hooks）
  .mcp.json                   MCP stdio 服务器声明（${QODER_NODE_RUNTIME} + ${QODER_PLUGIN_ROOT}）
  skills/workbuddy/SKILL.md   技能说明与工具使用规则
  commands/                   /workbuddy、/workbuddy-credits、/workbuddy-models
  hooks/hooks.json            SessionStart → session-start.mjs（确保网关在运行）
  bin/                        qoder-connect-workbuddy.mjs 启动器
  templates/panel.html        设置面板页面（应用型插件 UI，内联 CSS/JS，零外部资源）
  src/                        TypeScript 源码（分层模块；panel/ 为面板子模块）
  docs/                       架构说明（ARCHITECTURE.md）与提示词规范（PROMPT_STYLE.md）
  lib/                        构建产物（ESM JS，零外部依赖）
  tests/                      测试
  scripts/                    构建 / 测试 / 隐私扫描
  ```

## 常见问题：登录后会自动把模型加进 Qoder 的模型选择器吗？

**不能自动注册**（这是与 dsh 版最大的流程差异）。dsh 版通过 DSH 的 provider 注册接口把模型直接注入 DSH 的模型选择器；Qoder 的插件能力（MCP Apps / Skills / Commands / Hooks / `qoder/settings`）**没有开放「注册自定义模型」的宿主接口**，Qoder 官方文档也写明自定义模型要通过 **设置 → 模型 → 添加模型 → 自定义 → OpenAI Compatible + Chat Completions API** 手动填写 Base URL、API Key 和至少一个 Model ID。因此登录后 WorkBuddy 模型不会自动出现在 Qoder 的模型选择器里。

**登录后自动可用的部分**：

- **MCP 路径完全不需要注册模型**：登录/添加账号后，`/workbuddy`、`/workbuddy-models`、`/workbuddy-credits` 与 10 个 `workbuddy_*` MCP 工具立即可用，Agent 会通过 `workbuddy_list_models` 自动看到上游模型目录与积分倍率。
- **模型目录自动同步**：网关每次读取上游 `/v3/config`（缓存 10 分钟，面板/命令可强制刷新），`/v1/models` 与 MCP 清单实时反映当前可用模型、倍率、思考档位与图片/工具能力；上游新增/下线模型无需改插件。
- Qoder 里已添加的 Model ID 保持稳定（国内版 `fast-model`、`deepseek-v4.1-flash`…；国际版 `global/<id>`），倍率变化不需要在 Qoder 改任何配置。

**最省事的方式（全部在设置面板里完成，无需命令行）**：

- 打开设置面板 → 「接入」tab：「一、接入参数」直接显示 Base URL，点 **复制**；点 **显示 API Key** 查看明文或 **复制 API Key** 直接复制到剪贴板。
- 「二、选择模型并复制 Model ID」：在表格里勾选要添加到 Qoder 的模型，点 **复制勾选的 Model ID**（每行一个），或点每行 **复制**；表格同时列出名称·倍率、上下文窗口、视觉开关、思考档位，照着填 Qoder 的模型能力即可。
- 命令行等价物（可选）：`qoder-connect-workbuddy copy-key`、`models --ids [--region cn|global]`、`setup`。

**命令行的辅助（可选）**：

- `qoder-connect-workbuddy copy-key`：把本地网关 API Key 直接复制到系统剪贴板（终端只显示打码确认，不打印明文）。
- `qoder-connect-workbuddy models --ids [--region cn|global]`：一行一个网关 Model ID，整段复制即可。
- 设置面板「接入」tab 提供模型勾选复制（「复制勾选的 Model ID」与逐行「复制」）与「复制接入参数（JSON）」按钮。
- 提示：首次只需添加你常用的几个模型（例如 `deepseek-v4.1-flash`、`glm-5.3`），其余保持 MCP 方式按需调用即可。

## 自动发布（GitHub Actions）

仓库内置两个工作流（`.github/workflows/`）：

- **CI**（`ci.yml`）：push 到 `main` / PR 时跑 `build --check`、59 个测试、隐私扫描与插件校验。
- **Release**（`release.yml`）：
  - 推送 `v*` tag → 校验三处版本号一致且 tag 等于 `v<version>`，构建、测试、打包
    `qoder-connect-workbuddy-<version>.zip` 与 `SHA256SUMS`，用 `CHANGELOG.md` 对应版本段落
    作为 Release 说明，创建 GitHub Release 并上传 ZIP 与校验和。
  - Actions 页面手动 `Run workflow` → 只做同样的校验、打包并上传 workflow artifact，不创建 Release（便于试跑）。

发版步骤：

```bash
# 1) 同步修改三处版本号 + CHANGELOG.md 增加 ## <version> 段落，并提交
#    package.json / .qoder-plugin/plugin.json / src/version.ts
git add -A && git commit -m "chore: 版本升级至 <version>"
git tag v<version>
git push origin main --tags
```

## 致谢

- 核心 WorkBuddy 接入模块移植自 [`dsh-connect-workbuddy`](https://github.com/dingminhua/dsh-connect-workbuddy)（MIT，Copyright (c) 2026 LaoDing）及其声明的上游来源（`dsh-workbuddy-connect`、`workbuddy2api`、`dsh-connect-trae` 等）；详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- Qoder 插件规范参考 Qoder 官方文档与内置 `qoder-create-plugin` 技能。

## 许可证

[MIT](LICENSE)
