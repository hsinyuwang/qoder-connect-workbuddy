---
description: 列出 WorkBuddy 可用模型及其积分倍率
argument-hint: [cn|global]
---

用户想查看 WorkBuddy 可用的模型清单。参数（如有）：$ARGUMENTS

请调用 `workbuddy_list_models`（如参数给出了区域 cn / global，则带上 `region`），然后把结果整理成表格回复：

- 网关使用的模型 id（国际版带 `global/` 前缀）与上游 id
- 显示名称（display_name）
- 积分倍率 credit_multiplier（null 表示上游未公布；0 表示免费）
- 上下文窗口（context_window）与最大输出（max_output_tokens）
- 是否支持图片输入（supports_images）、工具调用（supports_tools）
- 支持的思考强度（reasoning.supportedEfforts / defaultEffort，如有）

按区域分组；模型很多时可以按“免费 / 低倍率优先”排序，但不要省略任何模型。若某个区域没有已登录账号，
说明该区域暂无模型并提示登录方式（在 WorkBuddy 设置面板「账号」点击「+ 登录多账号」，或运行 `qoder-connect-workbuddy login --region …`）。
