/**
 * Shared panel contract types and resource identifiers.
 * @module qoder-connect-workbuddy/panel/types
 */

import type { QoderWorkBuddyConfig } from '../config.ts'
import type { Stacks } from '../ops.ts'
import type { StackLogger } from '../stack.ts'

export const PANEL_RESOURCE_URI = 'ui://workbuddy/panel.html'
export const PANEL_MIME = 'text/html;profile=mcp-app'

export interface PanelContext {
  config: QoderWorkBuddyConfig
  stacks: Stacks
  logger?: StackLogger
}

export interface PanelActionResult {
  ok: boolean
  action: string
  entries?: unknown[]
  login?: Record<string, unknown>
  check?: Record<string, unknown>
  update?: Record<string, unknown>
  gatewayCleared?: boolean
  error?: string
  code?: string
  snapshot?: Record<string, unknown>
}
