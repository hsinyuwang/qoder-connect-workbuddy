---
description: 把任务交给 WorkBuddy（国内版/国际版）模型处理并消耗 WorkBuddy 积分
argument-hint: <要交给 WorkBuddy 的任务>
---

# /workbuddy

## 目标

把用户请求交给本机已登录的 WorkBuddy 模型完成一次自包含问答，并如实转述结果与消耗。

## 输入

$ARGUMENTS

## 步骤

1. 调用 `workbuddy_list_models`，确认可用模型、`credit_multiplier` 与能力。
2. 根据任务难度选模型：简单任务用免费（倍率 0）或最低倍率模型；复杂推理选更强模型；用户点名模型时按名称匹配 id。
3. 调用 `workbuddy_ask`，把上下文与期望输出格式完整写进 `prompt`；用户提供图片路径时放入 `images`。
4. 整理返回的 `content` 回复用户，注明所用模型；如返回 `credits_consumed` 或 `usage.credit` 一并说明。

## 输出格式

- 直接给出任务结果；末尾用一行注明：`模型：<name or id> · 消耗：<credits_consumed> 积分`（字段缺失时省略消耗）。

## 错误处理

- 遇到 `not_signed_in` / `pool_exhausted` / `model_busy` / `model_tier` / `channel_reject`，按 `workbuddy` 技能的错误处理表如实告知原因与建议，不编造结果。
- 不要在无工具的单轮问答里要求模型执行命令或读写本地文件。
