# 提示词与指令格式规范

所有面向模型/用户的提示词、工具描述、技能与斜杠命令遵循统一样式。

## 1. MCP 工具描述

- **模型可见工具（英文）**：由 `src/prompts.ts` 的 `toolPrompt()` 生成，固定四段：
  ```text
  <一句话用途>
  Cost: <free | 积分消耗规则 | write>
  Returns: <返回字段/结构>
  Notes: <使用前置条件、禁止事项>
  ```
- **App-only 面板工具（中文）**：由 `panelPrompt()` 生成，对应四段：用途 / 消耗 / 返回 / 说明。
- 新增工具必须把描述放进 `TOOL_PROMPTS` 或 `PANEL_PROMPTS`，不得在 `mcp.ts` 内写裸字符串。
- 工具描述必须写明：是否消耗积分/是否写账号、返回字段、与其它工具的先后顺序（如先 `workbuddy_list_models` 再 `workbuddy_ask`）。

## 2. 技能（`skills/workbuddy/SKILL.md`）

固定 frontmatter：`name` / `version` / `description` / `description_zh` / `user-invocable` / `argument-hint`。

固定正文结构：

1. `## 定位`
2. `## 工具与消耗`（表格：工具 / 用途 / 消耗）
3. `## 使用规则`（编号规则）
4. `## 错误处理`（错误码 → 含义 → 建议）
5. `## 标准工作流`（“用户意图 → 工具调用链”）

## 3. 斜杠命令（`commands/*.md`）

固定 frontmatter：`description` / `argument-hint`，正文包含 `$ARGUMENTS`。

固定正文结构：`## 目标` → `## 输入` → `## 步骤` → `## 输出格式` → `## 错误处理`。

## 4. 统一术语与错误码

- 区域：`cn`（国内版）/ `global`（国际版）；国际版模型 id 统一带 `global/` 前缀。
- 统一错误码：`invalid_args`(400)、`not_signed_in`(401)、`pool_exhausted`(503)、`model_busy`、`model_tier`、`channel_reject`、`account_not_found`(404)、`no_model`、`search_failed`。
- 费用说明统一写：只读不消耗积分 / 按倍率消耗 / 写操作（领取会增加积分）。
- 状态词统一：`checked-in`、`not-checked-in`、`skipped-enterprise`、`claimed`、`already-checked-in`、`already-active`、`none-available`。

## 5. 校验

`tests/prompts.test.ts` 校验工具描述模板、技能/命令结构与必需的章节标题；新增或修改提示词后运行 `node scripts/run-tests.mjs`。
