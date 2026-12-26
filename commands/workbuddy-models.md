---
description: 列出 WorkBuddy 可用模型及其积分倍率
argument-hint: [cn|global]
---

# /workbuddy-models

## 目标

列出当前 WorkBuddy 账号可用的模型清单、积分倍率与能力，供选择 `workbuddy_ask` 模型或配置 Qoder 自定义模型。

## 输入

$ARGUMENTS

## 步骤

1. 调用 `workbuddy_list_models`（参数含 `cn` / `global` 时带 `region`）。
2. 整理返回结果，按区域分组，不省略任何模型。

## 输出格式

表格列：网关模型 id（国际版带 `global/` 前缀）、上游 id、显示名称、积分倍率（`null` = 未公布，`0` = 免费）、上下文窗口、最大输出、图片输入（`supports_images`）、工具调用（`supports_tools`）、思考档位（`reasoning.supportedEfforts` / `defaultEffort`）。可按“免费 / 低倍率优先”排序。

## 错误处理

- 某区域无已登录账号或没有模型时，说明该区域暂无模型并提示登录方式：插件设置面板「账号」tab「+ 登录多账号（浏览器 OAuth）」，或 `qoder-connect-workbuddy login --region cn|global`。
