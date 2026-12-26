---
name: workbuddy
version: 0.3.0
description: Use WorkBuddy (CN / global) models, credits and media tools through the workbuddy MCP tools — list models and credit multipliers, ask a model, read credits, web search, generate images/videos, daily check-in, switch accounts — and explain how to route Qoder custom models through the local gateway.
description_zh: 通过 workbuddy MCP 工具使用 WorkBuddy（国内版/国际版）模型、积分与媒体能力：查看模型和积分倍率、让模型回答、查询积分、联网搜索、生图/生视频、每日签到、切换账号；并说明如何把 WorkBuddy 配成 Qoder 的主模型。
user-invocable: true
argument-hint: <想交给 WorkBuddy 的任务，或 积分 / 模型 / 签到>
---

# WorkBuddy（Qoder Connect WorkBuddy）

## 定位

本插件把本机通过插件登录的 WorkBuddy 账号接入 Qoder，提供两条路径：

1. **主模型路径**：本机 OpenAI 兼容网关 `http://127.0.0.1:17890/v1`。在 Qoder **设置 → 模型 → 添加模型 → 自定义（Custom）** 选择 **OpenAI Compatible + Chat Completions API**，填入插件设置面板「接入」tab 中的 Base URL、API Key 与 Model ID。
2. **工具路径**：在 Qoder 会话里通过下列 `workbuddy_*` MCP 工具把任务交给 WorkBuddy 模型或账号能力。

## 工具与消耗

| 工具 | 用途 | 消耗 |
| --- | --- | --- |
| `workbuddy_list_models` | 列出模型：网关 id、上游 id、显示名、积分倍率、上下文、图片/工具支持、思考档位 | 只读，不消耗 |
| `workbuddy_ask` | 用一个 WorkBuddy 模型回答单个自包含提示（可带图片、system、reasoning_effort） | 按模型倍率消耗；倍率 0 免费 |
| `workbuddy_credits` | 每账号剩余积分、3 天内到期积分、套餐明细 | 只读，不消耗 |
| `workbuddy_accounts` | 本机插件登录账号（区域、id、名称、企业标记、有效期，不含令牌） | 只读，不消耗 |
| `workbuddy_use_account` | 指定某区域优先使用的账号；`auto` 恢复自动/账号池 | 仅写配置 |
| `workbuddy_web_search` | 联网搜索：`fast` 秒回摘要；`agentic` 带引用综述 | `fast` 免费；`agentic` 消耗 |
| `workbuddy_generate_image` | 文生图；传 `images` 即图生图，返回 24 小时签名 URL | 消耗 |
| `workbuddy_generate_video` | 文生视频 / 图生视频，等待完成，默认最长 15 分钟 | 消耗 |
| `workbuddy_checkin` | 每日签到状态；`claim=true` 领取今日奖励 | 读免费；领取会增加积分 |
| `workbuddy_benefits` | 福利活动状态；`claim=true` 逐个领取 | 读免费；领取会增加积分 |

## 使用规则

1. **先查模型再调用**：调用 `workbuddy_ask` 前先调用 `workbuddy_list_models`，确认模型 id、`credit_multiplier` 与能力；简单任务优先 `credit_multiplier=0` 的免费模型或倍率最低的模型；需要图片或思考档位时按 `supports_images` / `reasoning.supportedEfforts` 选择。
2. **模型 id 与区域**：国内版模型直接写上游 id（如 `deepseek-v4.1-flash`）；国际版统一带 `global/` 前缀（如 `global/gpt-5.6-sol`）。`region` 缺省为 `auto`（第一个有账号且识别该模型的区域）。
3. **一次问清楚**：`workbuddy_ask` 是无工具单轮问答，必须把所有必要上下文、输入与期望输出格式写进 `prompt`；需要读写本地文件或执行命令的任务应通过网关由 Qoder 自己完成。
4. **花钱与写操作先确认**：`workbuddy_ask`、`workbuddy_generate_image`、`workbuddy_generate_video`、`workbuddy_web_search(mode=agentic)` 会消耗积分；`workbuddy_checkin(claim=true)`、`workbuddy_benefits(claim=true)` 是账号写操作。只有用户明确要求时才调用；长耗时任务先说明预计时间与消耗。
5. **如实转述结果**：`workbuddy_ask` 返回 `content`、可选 `reasoning_content`、`usage`、`credits_consumed`、`account`；向用户汇报时注明所用模型与消耗（若返回了该字段）。
6. **安全边界**：不得输出令牌、Cookie 或完整 API Key；网关 API Key 只应填入 Qoder 自定义模型配置；不要伪造任何结果。

## 错误处理

| 错误码 | 含义 | 建议 |
| --- | --- | --- |
| `not_signed_in` | 没有已登录的 WorkBuddy 账号 | 引导用户在插件设置面板「账号」tab 点击「+ 登录多账号（浏览器 OAuth）」，或运行 `qoder-connect-workbuddy login --region cn\|global` |
| `pool_exhausted` | 账号冷却中 / 额度或凭据不可用 | 稍后重试，或用 `workbuddy_credits` 检查积分与账号状态 |
| `model_busy` | 模型繁忙 | 换一个模型重试，不要反复换账号 |
| `model_tier` | 当前账号套餐不含该模型 | 换模型或提示升级套餐 |
| `channel_reject` | 上游渠道校验拒绝 | 换模型，或让用户在 WorkBuddy 官方客户端继续 |

## 标准工作流

- **查积分** → `workbuddy_credits`（可加 `workbuddy_checkin` 只读状态）。
- **让某模型回答** → `workbuddy_list_models` → `workbuddy_ask(model, prompt)` → 转述 `content`。
- **联网搜索** → `workbuddy_web_search(query, mode="fast")`；需要引用综述时显式说明后用 `mode="agentic"`。
- **生图 / 生视频** → `workbuddy_generate_image` / `workbuddy_generate_video`，先确认消耗与耗时，返回 URL 说明有效期。
- **签到 / 福利** → 先只读查看；用户明确要求领取时才传 `claim=true`。
- **切换账号** → `workbuddy_accounts` → `workbuddy_use_account(region, account_id)`；`account_id="auto"` 恢复自动。
