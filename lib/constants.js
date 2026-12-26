export const AUTOMATION = {
    GAP_MS: 400,
    FIRST_RUN_MS: 8_000,
    INTERVAL_MS: 20 * 60_000
};
export const CREDENTIAL = {
    REFRESH_MARGIN_MS: 5 * 24 * 60 * 60_000,
    REFRESH_MARGIN_RATIO: 0.25
};
export const CREDITS_TTL_MS = 60_000;
export const CATALOG_TTL_DEFAULT_MS = 10 * 60_000;
export const UPDATE = {
    DEFAULT_REPO: 'hsinyuwang/qoder-connect-workbuddy',
    REPO_ENV: 'QODER_WORKBUDDY_UPDATE_REPO',
    DIR_ENV: 'QODER_WORKBUDDY_UPDATE_DIR',
    API_TIMEOUT_MS: 8_000,
    DOWNLOAD_TIMEOUT_MS: 30_000
};
export const GATEWAY_DEFAULTS = {
    HOST: '127.0.0.1',
    PORT: 17890
};


//# sourceURL=constants.ts