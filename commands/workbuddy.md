---
description: 把任务交给 WorkBuddy（国内版/国际版）模型处理并消耗 WorkBuddy 积分
argument-hint: <要交给 WorkBuddy 的任务>
---

用户希望用 WorkBuddy（本机已登录账号）完成下面的请求：

$ARGUMENTS

请按 `workbuddy` 技能执行：

1. 先调用 `workbuddy_list_models` 查看当前可用模型与积分倍率（credit_multiplier）。
2. 从用户请求的语气判断任务难度：简单任务选免费（倍率 0）或最低倍率模型；复杂推理选更强模型。
   如果用户点名了模型（如 GLM-5.3、DeepSeek、GPT），按名称匹配对应的模型 id。
3. 调用 `workbuddy_ask`，把必要的上下文与期望输出格式完整写入 `prompt`（如用户提供了图片路径，
   放进 `images`）。一次调用即可；不要在无工具的单轮问答里要求它执行命令或改文件。
4. 把返回的 `content` 整理后回复用户，并注明所用模型；如果返回了 `credits_consumed` 或
   `usage.credit`，一并说明消耗的积分。
5. 若工具返回错误（未登录、额度不足、模型忙碌、套餐不支持等），如实告知原因与建议操作，
   不要编造结果。
