import { randomUUID } from 'node:crypto';
import { regionOf } from './upstream.js';
const CN_BILLING_BASE = 'https://www.codebuddy.cn';
const GLOBAL_BILLING_BASE = 'https://www.workbuddy.ai';
const API_PREFIX = '/v2/plugin';
export const OAUTH_LOGIN_TIMEOUT_SECONDS = 600;
const sessions = new Map();
export function oauthBillingBase(region, explicitBase) {
    if (region === 'cn') return CN_BILLING_BASE;
    const trimmed = explicitBase?.trim();
    if (trimmed !== undefined && trimmed !== '') return normalizeBase(trimmed);
    return GLOBAL_BILLING_BASE;
}
function normalizeBase(base) {
    return base.trim().replace(/\/+$/, '');
}
export async function oauthStart(region, options) {
    const base = normalizeBase(oauthBillingBase(region, options?.base));
    const doFetch = options?.fetchImpl ?? fetch;
    let response;
    try {
        response = await doFetch(`${base}${API_PREFIX}/auth/state?platform=workbuddy`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            },
            body: '{}',
            signal: AbortSignal.timeout(30_000)
        });
    } catch (error) {
        return {
            error: `could not reach ${base} to start the sign-in (${messageOf(error)})`
        };
    }
    const document = await readJson(response);
    if (document === undefined) {
        return {
            error: `the sign-in service answered with a non-JSON body (http ${response.status})`
        };
    }
    const data = envelopeData(document);
    const state = firstString(data, [
        'state',
        'State'
    ]);
    if (state === '') {
        return {
            error: `the sign-in service did not issue a state (http ${response.status})`
        };
    }
    const authUrl = firstString(data, [
        'authUrl',
        'auth_url',
        'url',
        'Url'
    ]) || `${base}/login?state=${encodeURIComponent(state)}`;
    const loginId = `wbo_${randomUUID().replaceAll('-', '')}`;
    sessions.set(loginId, {
        region,
        base,
        state,
        expiresAtMs: Date.now() + OAUTH_LOGIN_TIMEOUT_SECONDS * 1000,
        done: false
    });
    return {
        loginId,
        verificationUri: authUrl,
        expiresIn: OAUTH_LOGIN_TIMEOUT_SECONDS
    };
}
export async function oauthPoll(loginId, region, options) {
    const session = sessions.get(loginId);
    if (session === undefined) return {
        done: true,
        error: 'sign-in session not found; start a new one'
    };
    if (session.region !== region) return {
        done: true,
        error: 'sign-in session belongs to another region tab'
    };
    if (session.done) return terminalOf(session);
    if (Date.now() > session.expiresAtMs) {
        session.done = true;
        session.error = 'the sign-in timed out; start again';
        sessions.delete(loginId);
        return {
            done: true,
            error: session.error
        };
    }
    const doFetch = options?.fetchImpl ?? fetch;
    let response;
    try {
        response = await doFetch(`${session.base}${API_PREFIX}/auth/token?state=${encodeURIComponent(session.state)}`, {
            method: 'GET',
            headers: {
                'Accept': 'application/json'
            },
            signal: AbortSignal.timeout(30_000)
        });
    } catch  {
        return {
            done: false
        };
    }
    const document = await readJson(response);
    if (document === undefined) return {
        done: false
    };
    const code = typeof document['code'] === 'number' ? document['code'] : -1;
    if (code !== 0 && code !== 200) return {
        done: false
    };
    const data = envelopeData(document);
    const accessToken = firstString(data, [
        'accessToken',
        'access_token',
        'AccessToken'
    ]);
    if (accessToken === '') return {
        done: false
    };
    session.done = true;
    try {
        const account = await collectAccount(session, accessToken, data, doFetch);
        sessions.delete(loginId);
        return {
            done: true,
            account
        };
    } catch (error) {
        session.error = messageOf(error);
        sessions.delete(loginId);
        return {
            done: true,
            error: session.error
        };
    }
}
function terminalOf(session) {
    if (session.result !== undefined) return {
        done: true,
        account: session.result
    };
    return {
        done: true,
        error: session.error ?? 'the sign-in ended without a result'
    };
}
export function jwtIdentityOf(token) {
    const empty = {
        sub: '',
        nickname: '',
        uin: '',
        preferredUsername: ''
    };
    if (typeof token !== 'string') return empty;
    const parts = token.split('.');
    if (parts.length < 2) return empty;
    let decoded;
    try {
        decoded = Buffer.from(parts[1] ?? '', 'base64url').toString('utf8');
    } catch  {
        return empty;
    }
    let parsed;
    try {
        parsed = JSON.parse(decoded);
    } catch  {
        return empty;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return empty;
    const payload = parsed;
    return {
        sub: firstString(payload, [
            'sub',
            'Sub'
        ]),
        nickname: firstString(payload, [
            'nickname',
            'NickName'
        ]),
        uin: firstString(payload, [
            'uin',
            'Uin'
        ]),
        preferredUsername: firstString(payload, [
            'preferred_username',
            'preferredUsername',
            'PreferredUsername'
        ])
    };
}
function hasIdentity(profile) {
    return firstString(profile, [
        'uid',
        'Uid',
        'userId',
        'UserID'
    ]) !== '';
}
async function collectAccount(session, accessToken, tokenData, doFetch) {
    const headers = {
        'Authorization': `Bearer ${accessToken}`,
        'Accept': 'application/json'
    };
    const domain = firstString(tokenData, [
        'domain',
        'Domain'
    ]);
    if (domain !== '') headers['X-Domain'] = domain;
    let profile = {};
    for (const profilePath of [
        `${API_PREFIX}/account`,
        `${API_PREFIX}/login/account`
    ]){
        try {
            const response = await doFetch(`${session.base}${profilePath}`, {
                method: 'GET',
                headers,
                signal: AbortSignal.timeout(30_000)
            });
            const document = await readJson(response);
            if (document === undefined) continue;
            const candidate = envelopeData(document);
            if (!hasIdentity(candidate)) continue;
            profile = candidate;
            break;
        } catch  {}
    }
    const jwt = jwtIdentityOf(accessToken);
    const uid = firstString(profile, [
        'uid',
        'Uid',
        'userId',
        'UserID'
    ]) || jwt.sub;
    if (uid === '') {
        throw new Error('无法识别这个账号：上游没有返回账号资料，登录令牌里也没有可用的身份信息。' + '这通常是上游资料接口临时异常，请稍后重新登录；如果一直这样，说明这种登录方式不再提供身份信息。');
    }
    const nickname = optionalString(profile, [
        'nickname',
        'NickName',
        'ScreenName'
    ]) ?? optionalString(jwt, [
        'nickname'
    ]) ?? optionalString(jwt, [
        'preferredUsername'
    ]);
    const uin = optionalString(profile, [
        'uin',
        'Uin'
    ]) ?? optionalString(jwt, [
        'uin'
    ]);
    const enterpriseId = optionalString(profile, [
        'enterpriseId',
        'EnterpriseId'
    ]);
    const expiresAtMs = expiryMs(tokenData, [
        'expiresAt',
        'expires_at'
    ], [
        'expiresIn',
        'expires_in'
    ]) ?? 0;
    const refreshExpiresAtMs = expiryMs(tokenData, [
        'refreshExpiresAt',
        'refresh_expires_at'
    ], [
        'refreshExpiresIn',
        'refresh_expires_in'
    ]);
    const refresh = firstString(tokenData, [
        'refreshToken',
        'refresh_token',
        'RefreshToken'
    ]);
    return {
        accessToken,
        refreshToken: refresh,
        expiresAtMs,
        ...refreshExpiresAtMs === undefined ? {} : {
            refreshExpiresAtMs
        },
        domain: domain !== '' ? domain : firstString(profile, [
            'domain',
            'Domain'
        ]),
        uid,
        ...nickname === undefined ? {} : {
            nickname
        },
        ...uin === undefined ? {} : {
            uin
        },
        ...enterpriseId === undefined ? {} : {
            enterpriseId
        }
    };
}
export function regionOfOAuthAccount(account) {
    return regionOf(account.domain);
}
async function readJson(response) {
    try {
        const text = await response.text();
        const parsed = JSON.parse(text);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            return parsed;
        }
    } catch  {}
    return undefined;
}
function envelopeData(document) {
    const data = document['data'];
    return typeof data === 'object' && data !== null && !Array.isArray(data) ? data : {};
}
function firstString(source, keys) {
    for (const key of keys){
        const value = source[key];
        if (typeof value === 'string' && value.trim() !== '') return value.trim();
        if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    }
    return '';
}
function optionalString(source, keys) {
    const value = firstString(source, keys);
    return value === '' ? undefined : value;
}
function expiryMs(source, absoluteKeys, ttlKeys) {
    for (const key of absoluteKeys){
        const value = source[key];
        if (typeof value === 'number' && value > 0) {
            return value > 1e12 ? value : value * 1000;
        }
        if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
            const parsed = Number(value);
            return parsed > 1e12 ? parsed : parsed * 1000;
        }
    }
    for (const key of ttlKeys){
        const value = source[key];
        if (typeof value === 'number' && value > 0) return Date.now() + value * 1000;
    }
    return undefined;
}
function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}


//# sourceURL=oauth.ts