/**
 * WorkBuddy 设置面板服务端（Qoder App Plugin / MCP Apps UI）——公共门面。
 *
 * 实现按职责拆分在 `src/panel/`：
 *   - `types.ts`    面板上下文 / 动作结果类型与资源常量
 *   - `utils.ts`    纯函数（探测合并、Key 掩码、配置修订号）
 *   - `snapshot.ts` buildSnapshot：配置 / 账号 / 积分 / 模型 / 统计快照
 *   - `set.ts`      applyPanelSet：白名单 + revision 保护的配置保存
 *   - `actions.ts`  runPanelAction：签到 / 兑换 / 点亮 / 探测 / 刷新 / 登录 / 更新
 *
 * 本文件只保留对外重新导出，调用方仍从 `./panel.ts` 导入。
 *
 * @module qoder-connect-workbuddy/panel
 */

import { readAllCredits } from './ops.ts'
import { WorkBuddyNoAccountError } from './stack.ts'

export {
  PANEL_MIME,
  PANEL_RESOURCE_URI,
  type PanelActionResult,
  type PanelContext,
} from './panel/types.ts'
export { configRevision, isRecord, maskApiKey, mergeProbes } from './panel/utils.ts'
export { buildSnapshot } from './panel/snapshot.ts'
export { applyPanelSet } from './panel/set.ts'
export { runPanelAction } from './panel/actions.ts'

export { WorkBuddyNoAccountError, readAllCredits }
