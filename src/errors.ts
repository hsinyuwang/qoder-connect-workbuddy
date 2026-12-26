/**
 * Unified application error type used across CLI / MCP / panel layers.
 *
 * Every user-facing failure carries a stable machine code, a human message and
 * an HTTP-like status so transports can render it consistently without
 * inspecting error message text.
 *
 * @module qoder-connect-workbuddy/errors
 */

export class OpError extends Error {
  readonly code: string
  readonly status: number

  constructor(message: string, code: string, status = 500) {
    super(message)
    this.name = 'OpError'
    this.code = code
    this.status = status
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export function errorCode(error: unknown): string {
  return error instanceof OpError ? error.code : 'internal_error'
}

/** Stable JSON shape for MCP / HTTP error payloads. */
export function errorPayload(error: unknown): { error: string; code: string } {
  return { error: errorMessage(error), code: errorCode(error) }
}
