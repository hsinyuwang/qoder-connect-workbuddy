---
name: workbuddy
version: 0.1.0
description: Use WorkBuddy (国内版 / 国际版) models, credits and media tools through the workbuddy MCP tools - list models and credit multipliers, ask a WorkBuddy model, read remaining credits, web search, generate images or videos, daily check-in, switch accounts. Also explains how to make WorkBuddy the main model in Qoder through the local OpenAI-compatible gateway.
description_zh: 通过 workbuddy MCP 工具使用 WorkBuddy（国内版/国际版）模型、积分与媒体能力：查看模型和积分倍率、让 WorkBuddy 模型回答问题、查询剩余积分、联网搜索、生图/生视频、每日签到、切换账号；并说明如何把 WorkBuddy 配成 Qoder 的主模型。
user-invocable: true
argument-hint: <想交给 WorkBuddy 的任务，或 积分 / 模型 / 签到>
---

# WorkBuddy（Qoder Connect WorkBuddy）

本插件把本机已登录的 WorkBuddy 模型接入 Qoder。两条使用路径：

1. **让 WorkBuddy 成为 Qoder 的主模型（消耗 WorkBuddy 积分）**：本机 OpenAI 兼容网关
   `http://127.0.0.1:17890/v1`。在 Qoder 的 **设置 → 模型 → 添加模型 → 自定义（Custom）**
   选择 **OpenAI Compatible** + **Chat Completions API**，Base URL 填上面的地址，API Key 与
   Model ID 用 `qoder-connect-workbuddy setup`（或 `qoder-connect-workbuddy models`）输出
   的值。网关默认由插件 MCP 服务器和 SessionStart Hook 自动启动；若未启动，运行
   `qoder-connect-workbuddy start`。
2. **在 Qoder 会话里把某件事交给 WorkBuddy 模型做**：使用下面的 `workbuddy_*` MCP 工具。

## 可用的 MCP 工具

| 工具 | 作用 | 是否消耗积分 |
| --- | --- | --- |
| `workbuddy_list_models` | 列出可用模型、积分倍率、上下文、图片/工具支持 | 否（只读） |
| `workbuddy_ask` | 让一个 WorkBuddy 模型回答一个自包含提示 | 是（倍率为 0 的免费模型不扣） |
| `workbuddy_credits` | 查看每个账号剩余积分、3 天内到期积分与套餐明细 | 否（只读） |
| `workbuddy_accounts` | 列出本机可用的 WorkBuddy 账号 | 否（只读） |
| `workbuddy_use_account` | 指定某区域优先使用的账号（`auto` 恢复自动） | 否 |
| `workbuddy_web_search` | WorkBuddy 登录态联网搜索：`fast` 秒回摘要，`agentic` 综述（带引用、较慢） | `fast` 否 / `agentic` 是 |
| `workbuddy_generate_image` | 文生图 / 图生图（返回 24 小时签名 URL） | 是 |
| `workbuddy_generate_video` | 文生视频 / 图生视频（等待完成，可能数分钟） | 是 |
| `workbuddy_checkin` | 每日签到状态；`claim=true` 时领取今日奖励 | 领取会增加积分 |
| `workbuddy_benefits` | 福利活动状态；`claim=true` 时逐个领取 | 领取会增加积分 |

## 使用规则（重要，务必遵守）

1. **先看模型，再选模型。** 调用 `workbuddy_ask` 前先 `workbuddy_list_models`：确认模型 id
   存在、看 `credit_multiplier`（积分倍率）与能力。简单任务优先选 `credit_multiplier` 为 0
   的免费模型或倍率最低的模型；需要视觉输入时选 `supports_images=true` 的模型；需要思考强度
   时按 `reasoning` 的 `supportedEfforts` 填 `reasoning_effort`。
2. **模型 id 与区域。** 国内版模型直接写上游 id（如 `deepseek-v4.1-flash`）；国际版模型在
   工具与网关里统一带 `global/` 前缀（如 `global/gpt-5.6-sol`）。`region` 省略时为 `auto`
   （第一个已登录且有该模型的区域）。不传 `model` 时默认使用该区域的推荐模型。
3. **一次问清楚。** `workbuddy_ask` 是无工具的单轮问答：把必要的上下文、输入、期望的输出格式
   都写进 `prompt`；不要把需要读写本机文件/执行命令的 agent 任务丢给它——那类任务应通过
   网关把 WorkBuddy 配成主模型后由 Qoder 自己完成。
4. **花钱操作先确认。** `workbuddy_ask`、`workbuddy_generate_image`、
   `workbuddy_generate_video`、`workbuddy_web_search(mode=agentic)` 会消耗 WorkBuddy 积分，
   `workbuddy_checkin(claim=true)` / `workbuddy_benefits(claim=true)` 会实际领取权益。
   只有用户明确要求时才调用；长视频/批量生图前先告诉用户预计耗时。
5. **结果如实转述。** `workbuddy_ask` 返回 `content`、可选 `reasoning_content` 与
   `usage` / `credits_consumed`；向用户汇报时附上所用模型与消耗积分（若返回了该字段）。
6. **错误处理。** 返回 `not_signed_in` / `no signed-in WorkBuddy account`：让用户在 Qoder 的
   WorkBuddy 设置面板「账号」中点击「+ 登录多账号（浏览器 OAuth）」，或运行
   `qoder-connect-workbuddy login --region cn|global`。
   返回 `pool_exhausted`：账号都在冷却或额度/凭据不可用——等一会或检查
   `workbuddy_credits`。返回 `model_busy`：换一个模型重试，不要反复换账号。
   返回 `model_tier`：当前账号套餐不含该模型。返回 `channel_reject`：换一个模型或让用户
   在 WorkBuddy 官方客户端里继续。任何错误都不要伪造结果。
7. **不要展示密钥/令牌。** `workbuddy_accounts`、`workbuddy_credits` 只返回不含令牌的信息；
   本地网关的 API Key 只应贴到 Qoder 的模型配置里，不要写进代码或提交到仓库。

## 常见工作流

- **“帮我看看还有多少积分”** → `workbuddy_credits`：按区域与账号列出剩余积分、即将到期积分；
  需要更细的套餐分布时读返回的 `packages`。
- **“让 GLM-5.3 写一段 XXX”** → 先 `workbuddy_list_models` 找到 GLM-5.3 的当前 id 与倍率，
  再 `workbuddy_ask(model=..., prompt=...)`，把 `content` 转述给用户。
- **“用 WorkBuddy 搜一下 XXX”** → `workbuddy_web_search(query=..., mode='fast')`（默认）；
  需要带引用的综述时用 `mode='agentic'` 并说明会消耗积分、需要更久。
- **“画一张/做个视频”** → 先用 `workbuddy_list_models` 或直接调用
  `workbuddy_generate_image`（可传 `images` 做参考图/改图）；视频用
  `workbuddy_generate_video(prompt=..., seconds=..., model=...)`，并说明返回的下载 URL
  有效期有限。
- **“今天签到 / 有哪些福利”** → `workbuddy_checkin`（`claim=true` 仅在用户要求领取时）；
  `workbuddy_benefits` 同理。
- **“切换账号”** → `workbuddy_accounts` 列出账号（区域 + id 前缀），再
  `workbuddy_use_account(region=..., account_id=...)`；`account_id='auto'` 恢复自动/账号池。
