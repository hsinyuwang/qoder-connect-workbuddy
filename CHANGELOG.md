# 更新日志

## 0.4.3

- 底层模块 CN 单路径彻底清理（无残留 global 分支与注释）：
  - 删除源码中 80 行提及 global / 国际版 / 国内版 的注释；
  - `auth.ts`：移除 region 匹配分支、global 凭据候选路径、区域标签/参数文案；
  - `oauth.ts`：删除国际版计费域名与 global 分支，登录始终指向 CN 网关；
  - `probe-store.ts` / `stats-store.ts` / `catalog-store.ts`：持久化结构仅保留 `cn`；
  - `catalog.ts`：删除 region 参数（`fallbackModelsFor()` / `WorkBuddyCatalog()` 无参）；
  - `upstream.ts`：删除未使用的 `APP_CHANNEL_UA` / `CATALOG_CLI_UA`，`GLOBAL_CONFIG_PATH` 更名 `CONFIG_PATH`；
  - `web-search.ts` 描述移除 CN/international 文案；`gateway.ts` 移除 `global/` 前缀特判；
  - 仅保留宿主协议必需的入口键（`workbuddy_panel_global` / entrypoint `global`）与 JS 内置 `globalThis`；测试 59 个全部通过。

## 0.4.2

- 专项清理（CN 单路径化底层模块）：
  - `upstream.ts`：`WorkBuddyRegion` 收敛为 `'cn'`；`regionOf` 固定返回 CN；`knownRegionOf` 仅识别 CN 域名；删除 `globalBase()`；
    `chatBase / billingBase / originReferer / 语言头 / 媒体 UA` 移除 global 分支；`fetchModels` 删除不可达的国际版双文档读取分支（仅保留 CN `/v3/config` + fallback）；
  - `web-search.ts`：移除 `globalBase` 依赖与 global 分支；
  - 保留 CN 覆盖网关（cnBase）与全部现有能力；测试 59 个全部通过。

## 0.4.1

- 死代码清理（CN 单区域）：
  - 删除无入口的 `src/catalog-sync.ts`、`src/default-effort.ts` 及对应 `lib/` 产物；
  - 删除 `catalog.ts` 中未使用的国际版静态模型列表（`FALLBACK_WORKBUDDY_MODELS_GLOBAL`），`fallbackModelsFor()` 固定返回 CN 目录；
  - 删除面板门面中未使用的 `panelContextFromDisk` 及其依赖导入；
  - 构建产物精简为 55 个文件；测试 59 个全部通过。

## 0.4.0

### 破坏性变更
- **仅保留 WorkBuddy 网关（CN），移除国际版（global）**：
  - 配置升级为 Schema **v3**：删除 `defaultRegion` 与 `regions.global`，仅保留 `regions.cn`（`pool` / `autoCheckin` / `growthRedeem` / `growthActivity` / `refreshCredentials`）；
  - 网关 `/v1/models`、`/v1/chat/completions`、`/health`、`/stats` 只服务单一区域；模型 id 不再带 `global/` 前缀；拒收 `global/...` 模型（404）；
  - MCP 工具/CLI/面板移除区域切换与 `--region` 参数说明，登录/账号/签到/兑换/点亮/探测/配置保存全部固定为单一区域；
  - 面板移除顶部 国内版/国际版 切换与能力 tab 的区域设置，所有文案不再体现国内版/国际版；
  - 技能、斜杠命令、提示词、README、架构/提示词规范文档同步为单区域表述；
  - 测试同步为单区域断言（59 个测试通过）。
## 0.3.0

### 破坏性变更
- 配置升级为 Schema **v2**：移除旧版顶层 `pool` / `accounts` 字段与迁移逻辑；账号池与自动任务开关仅保留在 `regions.<cn|global>` 下（两区各自独立）。

### 重构（工程规范）
- **分层与抽象**：新增 `src/errors.ts`（统一 `OpError` + `errorPayload`）、`src/constants.ts`（自动化间隔、凭据续期阈值、缓存 TTL、更新器默认值、网关默认端口全部集中）、`src/prompts.ts`（所有模型可见/App-only 工具描述与服务器指令的唯一来源）。
- **面板模块化**：`src/panel.ts` 拆分为公共门面 + `src/panel/{types,utils,snapshot,set,actions}.ts`，调用方仍从 `src/panel.ts` 导入。
- **提示词规范统一**：MCP 工具描述统一 `用途 / Cost / Returns / Notes` 模板（中文面板工具为 `用途 / 消耗 / 返回 / 说明`）；`skills/workbuddy/SKILL.md` 与 `commands/*.md` 统一 frontmatter、章节结构、术语与错误码表。
- **文档与测试**：新增 `docs/ARCHITECTURE.md`、`docs/PROMPT_STYLE.md`；新增 `tests/prompts.test.ts` 校验提示词模板、技能/命令结构与面板门面导出（共 59 个测试）。
## 0.2.23

- 同类状态一致性修复（全面审查）：
  - CLI / MCP `checkin`（只读与 `claim`）现在也会写回今日签到状态（`checked-in` / `not-checked-in` + `statusAtMs`），面板「今日已签」立即同步；
  - 自动刷新即将过期的登录补上真正的后台轮次：调度器每次 tick（启动后 8 秒，之后每 20 分钟）对开启 `refreshCredentials` 的区域遍历账号执行 `credentialForUse(..., "background")`，凭据进入提前续期窗口或已过期时续期；仅开这一项也会执行；
  - 企业账号不计入「今日 x/y 已签」分母并单独说明；探测时企业账号写入 `skipped-enterprise` 状态，不再一直显示「未测试」；
  - 删除账号时同时清除该账号的内存与持久化探测记录（`forgetProbe` / `removeAccountProbe`）；
  - 补充测试断言：CLI/MCP 签到状态写回。
## 0.2.22

- 修复点击「签到勾选的账号」或后台自动签到成功后，面板「今日：x / y 个账号已签」仍不更新（显示 0 / 3）的问题：
  - 新增 `stack.recordCheckinStatus()`：签到成功（`claimed` / `already-checked-in`）后写回该账号的 `status=checked-in` 与 `statusAtMs`，保留原有冷却 outcome；
  - 手动批量签到（`runSweep`）与网关自动签到任务共用该路径，签到后今日计数立即正确；
  - 新增断言覆盖签到后快照中的签到状态与观察时间。
## 0.2.21

- 修复「今日 x/y 个账号已签」少算：网关的聊天探测记录（无 `status`）比面板签到探测更新时，合并会丢掉 `status`（例如 `o.O` 被算作未签）。
  - 探测记录新增 `statusAtMs` 记录签到状态观察时间；`mergeProbes` 在较新记录无 `status` 时保留旧记录的状态与 `statusAtMs`；
  - 「今日已签」计数只统计 `statusAtMs` 为今天的记录，避免跨天沿用昨天的 `checked-in`；
  - 新增测试覆盖状态保留与今日计数（共 56 个测试）。
## 0.2.20

- 修复点击「刷新模型目录」后，切换区域或任何后续面板操作会把该区域实时模型目录回退成静态快照的问题：
  - 新增 `src/catalog-store.ts`：每个区域最近一次成功读取的实时目录（模型列表 / 刷新时间 / degraded）持久化到 `~/.qoder-connect-workbuddy/catalog-cache.json`（跨进程文件锁 + 原子写）；
  - 新建 stack（每次 MCP 工具调用 / 网关重启）时自动载入缓存作为实时目录，TTL 内不再重复请求上游；刷新失败时保留上次实时目录并显示最近错误；
  - 国内版 / 国际版缓存互不影响；缓存文件损坏或缺失时回退静态快照；
  - 新增 `tests/catalog-cache.test.ts`（共 54 个测试）。
## 0.2.19

- 代码审查修复：
  - `probe-store` 拒绝用更旧 `atMs` 的结果覆盖已有较新探测记录（并发乱序保护，含测试）；
  - 网关 `POST /cooldowns/clear` 现在 await 本地/持久化探测清理完成后再返回；面板动作结果类型补充 `gatewayCleared`；
  - 更新器 ZIP 读取增加解压体积上限（单条 64MB / 总计 256MB，deflate 输出限额），防止异常压缩包占用内存；
  - 修正 README CI 说明中的测试数量（53）。
## 0.2.18

- 合并协作者提交：账号测试结果持久化沿用 `account-probes.json`（`src/probe-store.ts`），探测结果跨工具调用、区域切换与重启保留；面板快照按账号取 `atMs` 最新（不会用旧网关记录覆盖刚测试的结果）。
- 「清除冷却」除清除本地与持久化探测记录外，额外调用网关新增的 `POST /cooldowns/clear`（需本地 API Key）清空网关进程内存里的实际冷却；网关未运行/不可达时 toast 提示。
- 测试合计 53 个（含探测结果持久化、区域隔离与清除冷却）。

## 0.2.17

- 修复设置面板单个账号「测试」后其他账号状态退回「未测试」：MCP 每次工具调用都会重建 `stacks`，只存在内存里的测试结果随之丢失。
  - 新增 `src/probe-store.ts`：面板测试结果按区域持久化到 `~/.qoder-connect-workbuddy/account-probes.json`（跨进程文件锁 + 原子写），重启/跨进程保留；
  - `buildSnapshot` 按账号合并「持久化结果 + 当前进程结果 + 网关实时探测」，同一账号取 `atMs` 最新；「清除冷却」同时清除持久化记录；
- **恢复国际版每日签到支持**：实测国际版账号同样支持每日签到（`checkin-activity-status` 返回 `active=true`，签到奖励金额以上游实际返回为准），此前按原项目假设「仅国内版有签到」是错误的。
  - 账号 tab：国内版 / 国际版都显示「每天自动签到」开关、「签到勾选的账号」按钮与今日已签统计；
  - 自动任务：`regions.<cn|global>.autoCheckin` 均生效（仍按区域独立开关）；
  - 面板「测试 / 重新检测」：两区都读取签到状态与今日是否已签；
  - CLI / MCP `checkin`：国际版账号恢复读取/领取（`checkin --region global --claim` 可补领当日签到奖励）。

## 0.2.16

- 设置面板将「插件更新」从「接入」tab 拆出为独立的 **更新** tab（分区顺序：账号 / 接入 / 能力 / 诊断 / 统计 / 更新），功能不变：检查更新 / 一键更新到最新 GitHub Release / 查看 Release / 更新说明与流程提示。

## 0.2.15

- 内置自动更新（不经过 Qoder 插件市场、无需手动导入 ZIP）：
  - 面板「接入」tab 新增 **五、插件更新**：检查更新 → 发现新版本后一键更新到 vX；
  - CLI 新增 `update [--check] [--force] [--dir <dir>] [--json]`；
  - 读取 GitHub Releases 最新 tag → 下载 `qoder-connect-workbuddy-<version>.zip` 与 `SHA256SUMS` → 校验 SHA256 与包结构 → 备份旧版本到 `~/.qoder-connect-workbuddy/backups/`（最多 3 份）→ 覆盖当前 Qoder 插件安装目录（保留 Qoder 注册的 `.qoder-plugin/plugin.json` 版本）→ 自动重启本地网关；失败自动回滚；完成后提示完全退出并重开 Qoder CN。
  - 目标目录解析顺序：显式 `--dir` / `QODER_WORKBUDDY_UPDATE_DIR` → Qoder 注册表 `installed_plugins_(v2).json` 的 installPath → 当前包根（git 工作区默认拒绝）。
  - `stopGateway` 在 pid 文件缺失/过期时通过系统监听端口查找网关进程并停止（便于更新后可靠重启网关）。
  - 新增 `tests/updater.test.ts`（6 个用例：版本比较/ZIP 解析、检查更新、应用更新与保留清单、缺文件拒绝、端到端校验与篡改/缺 SHA256SUMS 拒绝、安装目录解析）。

## 0.2.14

- 上下文窗口列改为紧凑格式：`960000` → `960K`、`1000000` → `1M`、`1500000` → `1.5M`（鼠标悬停显示原始 token 数）；`models` 命令行表格同步使用同一规则。
- 新增 `formatContextWindow`（`src/token-format.ts`）与对应测试。

## 0.2.13

- 对照原项目：**账号池与自动任务开关改为按区域（国内版 / 国际版）各自独立**，修改国内版不再连带修改国际版：
  - `regions.<cn|global>.pool`：`enabled`（启用账号池）、`creditFloor`（积分安全线）、`mode`（自动/手动排序）、`order`（手动顺序）、`selected`（本池勾选的账号）
  - `regions.<cn|global>.autoCheckin`（每天自动签到，仅国内版显示并执行）、`growthRedeem`（自动兑换成长奖励）、`growthActivity`（自动点亮「今日活跃」）、`refreshCredentials`（自动刷新即将过期的登录）
  - 旧配置顶层单份 `pool` / `accounts` 字段自动作为两区初始值迁移，之后互不影响；网关热加载与面板「设置」保存均按区域生效
  - 面板：账号 tab 的账号池开关/自动任务/积分安全线（从能力 tab 移入）/全选/排序/单个勾选全部读写当前区域；国际版隐藏国内版专属的「每天自动签到」与「签到勾选的账号」；诊断页展示当前区域账号池；能力 tab 不再包含积分安全线
- 国际版没有每日签到：CLI/MCP `checkin` 对国际版账号直接返回说明、不会调用签到接口；面板「测试 / 重新检测」对国际版账号改为校验凭据并读取积分（不再依赖签到状态接口）
- 新增/更新测试：`regions.cn` 与 `regions.global` 开关互不影响、旧配置迁移、面板保存与 MCP `workbuddy_panel_set` 区域路径校验。

## 0.2.12

- 请求/积分统计改为**持久化共享计数**（`~/.qoder-connect-workbuddy/usage-stats.json`，跨进程文件锁保护）：
  网关的自定义模型请求与 MCP 工具/`/workbuddy` 调用（`workbuddy_ask` 等）都计入，重启 Qoder/网关后保留；
  修复面板在仅使用 MCP 路径或网关重启后「本区已计价 0 次请求，共 0 积分」的问题。
- 面板快照优先读取持久化计数；无持久化记录时回退到网关 `/stats` 内存计数；网关仍提供实时账号探测记录合并。
- 面板统计/诊断/账号摘要文案更新（去掉「内存统计，重启清零」）；README 数据位置补充 `usage-stats.json`。
- 测试新增 usage-stats（并发累加、损坏文件、网关 `chat` + `noteCredit` 持久化与面板快照读取）。

## 0.2.11

- 「重新检测账号」现在会在重新扫描账号后立即逐个探测（可用性 / 剩余积分 / 今日签到状态），
  探测结果写入账号行并弹出每个账号的结果摘要；不再只清除忽略列表、让账号停在“未测试”。

## 0.2.10

- 面板「统计」/「诊断」现在合并网关进程的实时统计（请求数/成功/失败/换号/已计积分/按模型、账号冷却探测记录）：
  网关新增需本地 Key 鉴权的 `GET /stats`，面板快照在网关可达时自动合并（网关未运行时回退本地快照）。
- 「测试」结果现在记录今日签到状态（`checked-in` / `not-checked-in`），「账号」tab 的「今日 x/y 个账号已签」按最近测试/探测结果显示。
- CLI / MCP 的 `checkin`、`benefits` 改用可续期凭据（`credentialForUse`），快到期/过期凭据会先续期再调用。
- 自动点亮「今日活跃」仅在 `hy4.1-flash` 为免费（倍率 0）时选用，否则选其它免费模型或跳过，避免误扣积分。
- 「接入」tab 模型清单上方显示目录状态（实时/静态快照、刷新时间、最近错误）；模型目录刷新失败时不再误报“已刷新”。
- 测试新增 `/stats` 鉴权与计数、探测签到状态、面板内联脚本语法校验等断言（共 39 个）。

## 0.2.9

- 设置面板分区顺序调整为：账号 / 接入 / 能力 / 诊断 / 统计（「接入」移到第二项）。

## 0.2.7

- 登录成功后自动刷新该区域的模型目录；「接入」tab 的「选择模型并复制 Model ID」表格随最新快照联动更新。
- 「接入」tab 模型卡片新增「↻ 刷新模型目录」按钮；快照更新时自动清理已不存在的勾选 id（其余已勾选项保留）。
- 勾选仍默认全不选。

## 0.2.6

- 「接入」tab 的「选择模型并复制 Model ID」表格默认全不选（此前默认勾选当前启用的模型）；由用户按需勾选后再点「复制勾选的 Model ID」。

## 0.2.5

面板分区去重，每个可编辑项只有一个归属（补充自动化测试防止回退）：

- 账号池与自动任务开关（`pool.enabled`、`accounts.{autoCheckin,earlyRefresh,autoRedeemGrowth,autoActivateToday}`）只保留在「账号」tab；
  「能力」tab 移除重复的账号池开关、排序模式下拉与整块「自动任务」，只保留积分安全线（`pool.creditFloor`）并提示其余项在「账号」tab。
- 「能力」tab 移除与「接入」tab 重复的 Base URL / API Key 展示与「复制接入参数（JSON）」按钮，改为跳转按钮。
- 「模型」tab 移除与「接入」tab 重复的「复制 Model ID」按钮（保留逐模型能力配置与草稿）。
- 「诊断」tab 移除只读重复的「自动任务」行；诊断/统计/接入保持只读或复制用途，不提供编辑。
- 版本 0.2.5。

## 0.2.4

- 账号来源统一为插件登录（浏览器 OAuth）：设置面板「账号 → + 登录多账号」或命令行 `login [--region cn|global]`；
  账号列表/账号池/积分概览只使用插件登录的账号。面板与命令行中的登录提示同步更新。

## 0.2.3

- 设置面板「接入」tab 重做，Qoder 自定义模型所需参数全部在面板内显示/复制，不再依赖命令行：
  - 「一、接入参数」：Base URL + 复制按钮；API Key 默认打码，新增「显示 API Key / 复制 API Key / 隐藏」，
    通过 App-only 工具 `workbuddy_panel_key` 在用户点击时读取本地网关密钥（快照与模型工具仍不含明文）。
  - 「二、选择模型并复制 Model ID」：模型表格（勾选框、Model ID、名称·倍率、上下文窗口、视觉、思考档位），
    支持全选/全不选、「复制勾选的 Model ID」（每行一个）与逐行「复制」。
- 新增 App-only MCP 工具 `workbuddy_panel_key`；模板与测试同步更新（35 个测试）。

## 0.2.2

- 修复设置面板的开关按钮（每天自动签到 / 自动兑换成长奖励 / 自动点亮「今日活跃」/ 能力 tab 的开关）
  点击无反应：开关是 `<button>`，此前错误地绑定在 `change` 事件上，现改为 `click` 事件（立即保存）。
- 面板「测试」/ 自动任务 / 积分读取改用 `credentialForUse`（可续期凭据会先按需续期）；
  测试遇到边缘 401（gateway auth rejection）时自动强制续期并重试一次，仍失败时给出中文提示。

## 0.2.1

- 新增 `copy-key` 命令：把本地网关 API Key 复制到系统剪贴板（只显示打码确认，不打印明文）。
- 新增 `models --ids [--region cn|global]`：每行输出一个网关 Model ID，便于整段粘贴到 Qoder 自定义模型的
  Model ID 栏。
- 设置面板「模型」tab 与「接入」tab 新增「复制全部 Model ID」按钮；接入指南注明「Qoder 自定义模型由客户端
  管理，插件无法代为注册，登录后不会自动出现在模型选择器；MCP 工具与 /workbuddy 命令无需配置即可用」。
- README 新增「登录后会自动把模型加进 Qoder 的模型选择器吗？」FAQ。

## 0.2.0

新增**应用型插件（MCP Apps `2026-01-26`）设置面板**，对齐 dsh-connect-workbuddy 的页面配置：

- 页面 `templates/panel.html`（单文件、内联 CSS/JS、明暗主题、响应式）：顶部切换 国内版 / 国际版，6 个分区
  **账号 / 模型 / 能力 / 诊断 / 统计 / 接入**。
  - 账号：账号池 5 个开关、当前使用、勾选/全选/全不选、自动/手动排序、批量签到/兑换/点亮/测试、
    重新检测账号、清除冷却、浏览器 OAuth 登录多账号、逐账号剩余积分/到期进度条/测试/删除/设为当前。
  - 模型：勾选启用、图片输入开关、上下文预算、积分倍率与思考档位、刷新模型目录、草稿保存/放弃。
  - 能力：网关状态与自动启动、默认区域与区域开关、账号池策略、自动任务、请求行为（keepPromptLast、
    channelPerturbation、wireProfile、usageIdentity、sessionTitleModel）。
  - 诊断（只读事实表 + 冷却记录 + 配置原文，不含密钥）、统计（积分/套餐/请求计数）、接入指南。
- MCP 新增 6 个 App-only 工具：`workbuddy_panel_global` / `workbuddy_panel_thread` /
  `workbuddy_panel_settings` / `workbuddy_panel_refresh` / `workbuddy_panel_set` / `workbuddy_panel_action`；
  `resources/list` / `resources/read` 提供 `ui://workbuddy/panel.html`；仅在客户端声明
  `io.modelcontextprotocol/ui` + `text/html;profile=mcp-app` 时公布 UI 入口（CLI 自动降级为纯工具）。
- 配置新增：`pool.mode`、`pool.selected`、`accounts.{autoCheckin,autoRedeemGrowth,autoActivateToday,earlyRefresh}`、
  `regions.*.{enabledModelIds,imageModelIds}`；全部支持热加载（`request.*` 需重启网关）。
- 网关：按模型图片开关拦截图片输入（`image_input_disabled`）、模型勾选过滤 `/v1/models`、账号池勾选过滤；
  后台自动任务调度器（每日签到 / 成长奖励兑换 / 点亮今日活跃，每天每账号每种动作一次，状态写
  `automation-state.json`）；内存请求/积分统计。
- 测试：35 个（新增 panel 5 个、MCP UI 协议、网关图片开关与账号池勾选），并让测试环境与真实 WorkBuddy
  凭据彻底隔离（`isolateEnv()`）。

## 0.1.0

首个版本：把 qoder-connect-workbuddy 作为 Qoder 原生插件发布。

- 本地 OpenAI 兼容网关（`http://127.0.0.1:17890/v1`）：`/v1/models`、`/v1/chat/completions`
  （流式 SSE 透传 + 非流式 JSON 聚合），支持工具调用、图片输入、`reasoning_effort`、
  DSML 工具调用恢复、频道门控四档兜底、账号池冷却与自动换号、failover 提示。
- 国内版 / 国际版双区域；模型目录读取 `/v3/config` 并给出积分倍率、上下文、能力。
- 账号登录统一通过浏览器 OAuth 完成（`login` 命令或设置面板「+ 登录多账号」），凭据保存在插件 vault 并自动续期；国内版 / 国际版均可登录多个账号，账号池、积分概览与模型目录基于这些账号。
- MCP 服务器（stdio）：`workbuddy_list_models` / `workbuddy_ask` / `workbuddy_credits` /
  `workbuddy_accounts` / `workbuddy_use_account` / `workbuddy_web_search` /
  `workbuddy_generate_image` / `workbuddy_generate_video` / `workbuddy_checkin` / `workbuddy_benefits`。
- 斜杠命令：`/workbuddy`、`/workbuddy-credits`、`/workbuddy-models`；技能 `workbuddy`。
- SessionStart Hook 自动确保网关在运行；CLI `serve/start/stop/status/setup/models/credits/accounts/
  use-account/login/logout/ask/search/checkin/benefits/doctor`。
- 构建：Node 内置 `stripTypeScriptTypes`（零依赖）；测试：`node:test`（26 个用例，假上游不触网）；
  隐私扫描 `scripts/check-pii.mjs`。
