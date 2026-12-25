import { classifyUpstreamError, isGatewayAuthRejection } from './upstream.js';
export const MODEL_BUSY_COOLDOWN_MS = 2 * 60_000;
export const PROBE_SYSTEM_PROMPT = 'You are a connectivity check. Reply with a single word.';
export const PROBE_MAX_TOKENS = 1;
export const DEFAULT_PROBE_INPUT_TOKENS = 25_000;
export const PROBE_INPUT_TOKEN_CHOICES = [
    10_000,
    20_000,
    30_000,
    50_000,
    100_000
];
export function resolveProbeInputTokens(requested) {
    return requested !== undefined && PROBE_INPUT_TOKEN_CHOICES.includes(requested) ? requested : DEFAULT_PROBE_INPUT_TOKENS;
}
const CHARS_PER_TOKEN = 4.5;
const FILLER_LINE = 'The quick brown fox jumps over the lazy dog. ';
export function probeRequestBody(modelId, inputTokens = DEFAULT_PROBE_INPUT_TOKENS) {
    const targetChars = Math.ceil(resolveProbeInputTokens(inputTokens) * CHARS_PER_TOKEN);
    const filler = FILLER_LINE.repeat(Math.ceil(targetChars / FILLER_LINE.length));
    return JSON.stringify({
        model: modelId,
        messages: [
            {
                role: 'system',
                content: PROBE_SYSTEM_PROMPT
            },
            {
                role: 'user',
                content: `${filler}Reply with a single word.`
            }
        ],
        max_tokens: PROBE_MAX_TOKENS,
        stream: true
    });
}
export function parseRetryAfter(value, nowMs) {
    if (value === null) return undefined;
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    if (/^\d+$/u.test(trimmed)) {
        const seconds = Number(trimmed);
        if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
        return nowMs + seconds * 1_000;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isNaN(parsed)) return undefined;
    if (parsed <= nowMs) return undefined;
    return parsed;
}
const RESET_STAMP = String.raw`(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*UTC\s*([+-])(\d{1,2})(?::?(\d{2}))?`;
const UPSTREAM_RESET_PATTERN_ZH = new RegExp(`将在?\\s*${RESET_STAMP}[\\s\\S]*?重置`, 'u');
const UPSTREAM_RESET_PATTERN_EN = new RegExp(`(?:reset|resets|refresh|refreshes)\\s+(?:at|on)\\s+${RESET_STAMP}`, 'iu');
export function parseUpstreamResetAt(message) {
    const match = UPSTREAM_RESET_PATTERN_ZH.exec(message) ?? UPSTREAM_RESET_PATTERN_EN.exec(message);
    if (match === null) return undefined;
    const [, year, month, day, hour, minute, second, sign, offsetHours, offsetMinutes] = match;
    const offsetTotalMinutes = (sign === '-' ? -1 : 1) * (Number(offsetHours) * 60 + Number(offsetMinutes ?? '0'));
    const utcMs = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
    const parsed = new Date(utcMs);
    if (parsed.getUTCFullYear() !== Number(year) || parsed.getUTCMonth() !== Number(month) - 1 || parsed.getUTCDate() !== Number(day) || parsed.getUTCHours() !== Number(hour) || parsed.getUTCMinutes() !== Number(minute) || parsed.getUTCSeconds() !== Number(second)) {
        return undefined;
    }
    if (Math.abs(offsetTotalMinutes) > 14 * 60) return undefined;
    return utcMs - offsetTotalMinutes * 60_000;
}
export function cooldownOf(input) {
    if (input.outcome === 'ok') return {};
    const fromHeader = parseRetryAfter(input.retryAfter, input.nowMs);
    if (fromHeader !== undefined) return {
        retryAtMs: fromHeader,
        retrySource: 'retry-after'
    };
    const fromBody = input.body === undefined ? undefined : parseUpstreamResetAt(input.body);
    if (fromBody !== undefined) return {
        retryAtMs: fromBody,
        retrySource: 'upstream-message'
    };
    if (input.outcome === 'out-of-credit' && input.quotaRefreshAtMs !== undefined) {
        return {
            retryAtMs: input.quotaRefreshAtMs,
            retrySource: 'quota-refresh'
        };
    }
    if (input.outcome === 'model-busy') {
        return {
            retryAtMs: input.nowMs + MODEL_BUSY_COOLDOWN_MS,
            retrySource: 'upstream-tips'
        };
    }
    return {};
}
export function outcomeOfFailure(status, body) {
    if (status === 401 || status === 403) {
        const kind = classifyUpstreamError(status, body);
        if (kind === 'model_tier') return 'model-tier';
        if (kind === 'policy_reject') return 'policy-rejected';
        if (kind === 'account_restricted') return 'account-restricted';
        if (kind === 'session_dead') return 'credential-rejected';
        if (isGatewayAuthRejection(status, body)) return 'failed';
        return 'credential-rejected';
    }
    switch(classifyUpstreamError(status, body)){
        case 'soft_rate':
            return 'rate-limited';
        case 'model_busy':
            return 'model-busy';
        case 'model_tier':
            return 'model-tier';
        case 'hard_credit':
            return 'out-of-credit';
        case 'session_dead':
            return 'credential-rejected';
        case 'account_restricted':
            return 'account-restricted';
        case 'channel_reject':
            return 'channel-rejected';
        case 'model_not_found':
            return 'model-not-found';
        case 'not_found':
            return 'not-found';
        default:
            return status === 0 || status >= 500 ? 'unavailable' : 'failed';
    }
}
export function creditOfStream(text) {
    const match = /"credit"\s*:\s*(-?[0-9]*\.?[0-9]+)/u.exec(text);
    if (match === null) return undefined;
    const value = Number(match[1]);
    return Number.isFinite(value) ? value : undefined;
}
export function probeSucceeded(outcome) {
    return outcome === 'ok';
}
const PROBE_MESSAGE_LIMIT = 300;
export function redactUpstreamText(text) {
    return text.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, '[redacted token]').replace(/(\b(?:code|token|refresh_token|access_token)=)[^&\s]+/giu, '$1[redacted]').slice(0, PROBE_MESSAGE_LIMIT);
}
export async function probeModel(input) {
    let answer;
    const startedAt = Date.now();
    try {
        answer = await input.client.probeChat(input.credential, probeRequestBody(input.modelId, input.inputTokens), input.signal);
    } catch (error) {
        return {
            modelId: input.modelId,
            outcome: 'unavailable',
            status: 0,
            message: redactUpstreamText(error instanceof Error ? error.message : String(error))
        };
    }
    const elapsedMs = Date.now() - startedAt;
    if (answer.ok) {
        let credit;
        if (answer.response !== undefined) {
            try {
                credit = creditOfStream(await answer.response.text());
            } catch  {}
        }
        return {
            modelId: input.modelId,
            outcome: 'ok',
            elapsedMs: Date.now() - startedAt,
            status: answer.status,
            ...credit === undefined ? {} : {
                message: `credit ${credit}`
            }
        };
    }
    const body = answer.body ?? '';
    const outcome = outcomeOfFailure(answer.status, body);
    return {
        modelId: input.modelId,
        outcome,
        elapsedMs,
        status: answer.status,
        ...body === '' ? {} : {
            message: redactUpstreamText(body)
        },
        ...cooldownOf({
            outcome,
            retryAfter: answer.retryAfter,
            nowMs: input.nowMs,
            body,
            ...input.quotaRefreshAtMs === undefined ? {} : {
                quotaRefreshAtMs: input.quotaRefreshAtMs
            }
        })
    };
}


//# sourceURL=probe.ts