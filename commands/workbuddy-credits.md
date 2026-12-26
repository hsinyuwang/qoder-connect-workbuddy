---
description: 查看本机 WorkBuddy 账号的剩余积分与每日签到状态（只读）
argument-hint: [cn|global]
---

# /workbuddy-credits

## 目标

只读展示每个已登录 WorkBuddy 账号的剩余积分与今日签到状态，不执行任何写操作。

## 输入

$ARGUMENTS

## 步骤

1. 调用 `workbuddy_credits`（参数含 `cn` / `global` 时带 `region`），读取每个账号的剩余积分总计、3 天内到期积分与套餐明细（`packages` 中 `remain > 0` 的项）。
2. 调用 `workbuddy_checkin`（同样带区域，**不要**传 `claim`），补充今日是否已签到、连签天数与每日奖励；企业账号提示无个人签到时如实说明。

## 输出格式

- 按区域分组列出：账号名称、剩余积分、3 天内到期积分、签到状态（今日已签/未签、连签天数）、主要套餐剩余。
- 没有账号或积分字段不可读时如实说明原因。

## 错误处理

- 不要调用 `claim=true`，除非用户明确要求领取。
- 无账号或未登录时，提示打开插件设置面板「账号」tab 点击「+ 登录多账号（浏览器 OAuth）」，或运行 `qoder-connect-workbuddy login --region cn|global`。
