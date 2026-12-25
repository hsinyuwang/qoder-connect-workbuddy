export const CN_GATEWAY_DEFAULT = 'https://copilot.tencent.com';
export const WORKBUDDY_CN_BASE_ENV = 'WORKBUDDY_CN_BASE';
const ALLOWED_CN_DOMAINS = [
    'copilot.tencent.com',
    'tencentbuddy.com',
    'workbuddy.cn',
    'codebuddy.cn'
];
export const CN_GATEWAY_HOSTS = [
    'copilot.tencent.com',
    'wb.tencentbuddy.com',
    'www.workbuddy.cn',
    'www.codebuddy.cn'
];
export function isKnownCnHost(hostname) {
    const lowered = hostname.trim().toLowerCase();
    if (lowered === '') return false;
    return ALLOWED_CN_DOMAINS.some((domain)=>lowered === domain || lowered.endsWith(`.${domain}`));
}
export function resolveCnGateway(value) {
    const raw = typeof value === 'string' ? value.trim() : '';
    if (raw === '') {
        return {
            ok: true,
            base: CN_GATEWAY_DEFAULT,
            host: 'copilot.tencent.com',
            overridden: false
        };
    }
    let parsed;
    try {
        parsed = new URL(raw);
    } catch  {
        return {
            ok: false,
            reason: 'malformed',
            value: raw
        };
    }
    if (parsed.protocol !== 'https:') return {
        ok: false,
        reason: 'insecure',
        value: raw
    };
    if (!isKnownCnHost(parsed.hostname)) return {
        ok: false,
        reason: 'unknown-host',
        value: raw
    };
    return {
        ok: true,
        base: `https://${parsed.hostname.toLowerCase()}`,
        host: parsed.hostname.toLowerCase(),
        overridden: true
    };
}


//# sourceURL=cn-gateway.ts