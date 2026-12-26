/**
 * Central runtime constants. Keeping timings and defaults in one module makes
 * behavior reviewable and prevents magic numbers drifting between call sites.
 *
 * @module qoder-connect-workbuddy/constants
 */

/** Background automation (daily check-in / growth / credential refresh). */
export const AUTOMATION = {
  /** Pause between two account API calls in one sweep. */
  GAP_MS: 400,
  /** First tick delay after the gateway process starts. */
  FIRST_RUN_MS: 8_000,
  /** Tick interval while the gateway is running. */
  INTERVAL_MS: 20 * 60_000,
} as const

/** Credential renewal policy (plugin-owned login credentials). */
export const CREDENTIAL = {
  /** Fixed early-refresh margin before expiry. */
  REFRESH_MARGIN_MS: 5 * 24 * 60 * 60_000,
  /** Cap the margin at this ratio of the credential's own lifetime. */
  REFRESH_MARGIN_RATIO: 0.25,
} as const

/** Credit read cache TTL. */
export const CREDITS_TTL_MS = 60_000

/** Default model catalog TTL. */
export const CATALOG_TTL_DEFAULT_MS = 10 * 60_000

/** Built-in updater defaults. */
export const UPDATE = {
  DEFAULT_REPO: 'hsinyuwang/qoder-connect-workbuddy',
  REPO_ENV: 'QODER_WORKBUDDY_UPDATE_REPO',
  DIR_ENV: 'QODER_WORKBUDDY_UPDATE_DIR',
  API_TIMEOUT_MS: 8_000,
  DOWNLOAD_TIMEOUT_MS: 30_000,
} as const

/** Local gateway defaults. */
export const GATEWAY_DEFAULTS = {
  HOST: '127.0.0.1',
  PORT: 17890,
} as const
