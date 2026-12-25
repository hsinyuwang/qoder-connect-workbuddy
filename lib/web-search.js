import { credentialOwnerOf } from './auth.js';
import { isRenewableCredentialOwner } from './credential-owner.js';
import { globalBase, regionOf } from './upstream.js';
export const WORKBUDDY_SEARCH_PROVIDER_ID = 'dsh-connect-workbuddy-search';
export const WORKBUDDY_SEARCH_PROVIDER_TITLE = 'WorkBuddy（本插件登录态）';
const SEARCH_PATH = '/agenttool/v1/search';
const AGENTIC_SEARCH_PATH = '/agenttool/v1/agentic_search';
const CN_BASE = 'https://copilot.tencent.com';
const AGENTIC_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_CONTENT_CHARS = 30_000;
const DEFAULT_MAX_SOURCES = 10;
export class WorkBuddyWebSearchError extends Error {
    code;
    status;
    constructor(message, code, status){
        super(message);
        this.name = 'WorkBuddyWebSearchError';
        this.code = code;
        if (status !== undefined) this.status = status;
    }
}
function baseFor(credential, cnBase) {
    if (regionOf(credential.domain) === 'global') return globalBase(credential.domain);
    return cnBase === undefined || cnBase === '' ? CN_BASE : cnBase;
}
function requestHeaders(credential) {
    return {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${credential.accessToken}`,
        Accept: 'application/json'
    };
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function sessionDead(status, body) {
    return status === 401 || body.includes('Offline user session not found') || body.includes('12153');
}
function brief(body, limit = 300) {
    let text = body.replace(/\s+/gu, ' ').trim();
    text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, '<email>').replace(/(?:[A-Za-z]:)?[\\/]Users[\\/][^\s'"]+/giu, '<path>').replace(/\d{6,}/gu, '<id>');
    return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}
async function withFreshCredential(deps, llmProvider, signal, run) {
    let credential = await deps.resolveCredential(llmProvider);
    const cnBase = deps.cnBase?.();
    const fetcher = deps.fetcher ?? fetch;
    try {
        return await run({
            credential,
            base: baseFor(credential, cnBase),
            fetcher
        });
    } catch (error) {
        if (!(error instanceof WorkBuddyWebSearchError) || error.code !== 'WB_SEARCH_SESSION_DEAD') throw error;
        if (deps.refreshToken === undefined) throw error;
        const refreshed = await deps.refreshToken(credential);
        if (refreshed.accessToken === credential.accessToken) throw error;
        credential = refreshed;
        deps.logger?.warn('dsh-connect-workbuddy: web search credential refreshed after a session-dead response; retrying once');
        return await run({
            credential,
            base: baseFor(credential, cnBase),
            fetcher
        });
    }
}
function readEnvelope(text, status) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch  {
        throw new WorkBuddyWebSearchError(`WorkBuddy search returned non-JSON response: ${brief(text)}`, 'WB_SEARCH_UPSTREAM_ERROR', status);
    }
    if (!isRecord(parsed)) {
        throw new WorkBuddyWebSearchError('WorkBuddy search returned a non-object response', 'WB_SEARCH_UPSTREAM_ERROR', status);
    }
    if (parsed['code'] !== undefined && parsed['code'] !== 0) {
        const msg = typeof parsed['msg'] === 'string' ? parsed['msg'] : '';
        const dead = sessionDead(status, msg);
        throw new WorkBuddyWebSearchError(`WorkBuddy search failed (code ${String(parsed['code'])}): ${brief(msg)}`, dead ? 'WB_SEARCH_SESSION_DEAD' : 'WB_SEARCH_UPSTREAM_ERROR', status);
    }
    return parsed;
}
const BARE_URL = /https?:\/\/[^\s<>()[\]{}"'`\u2018\u2019\u201C\u201D\u2026\u2013\u2014\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]+/gu;
const MD_LINK = /\[([^\]\n]{0,200})\]\(\s*(https?:\/\/[^()\s]+(?:\)[^()\s]+)?)/gu;
const SELECTED_REFS_OPEN = /<selected-refs\b[^>]*>/giu;
const SELECTED_REFS_BODY = /^[\s\S]*?<\/selected-refs\s*>/iu;
const SELECTED_REFS_ANY = /<\/?selected-refs\b[^>]*>/giu;
function trimUrl(value) {
    const trailing = /[.,;:'"`*~|_\]）、。，；：！？【】《》「」『』“”‘’…—·>]+$/u;
    let out = value.trim().replace(trailing, '');
    while(out.endsWith(')') && (out.match(/\)/gu) ?? []).length > (out.match(/\(/gu) ?? []).length){
        out = out.slice(0, -1).replace(trailing, '');
    }
    return out;
}
export function cleanSynthesis(content) {
    const parts = content.split(SELECTED_REFS_OPEN);
    let out = parts[0] ?? '';
    for(let i = 1; i < parts.length; i += 1){
        const segment = parts[i] ?? '';
        out += segment.replace(SELECTED_REFS_BODY, '');
    }
    return out.replace(SELECTED_REFS_ANY, '').trim();
}
export function extractSources(content, max = DEFAULT_MAX_SOURCES) {
    const seen = new Set();
    const candidates = [];
    const consider = (raw, title)=>{
        const url = trimUrl(raw);
        if (!/^https?:\/\//iu.test(url) || seen.has(url)) return;
        seen.add(url);
        candidates.push(title === undefined ? {
            url
        } : {
            url,
            title
        });
    };
    const links = [
        ...content.matchAll(MD_LINK)
    ];
    const spans = links.map((match)=>[
            match.index,
            match.index + match[0].length
        ]);
    for (const match of links)consider(match[2] ?? '', match[1]);
    for (const match of content.matchAll(BARE_URL)){
        if (spans.some(([from, to])=>match.index >= from && match.index < to)) continue;
        consider(match[0]);
    }
    const capped = candidates.length > max;
    return {
        sources: capped ? candidates.slice(0, max) : candidates,
        capped
    };
}
function findFrameSeparator(buffer) {
    let best;
    const consider = (index, length)=>{
        if (index < 0) return;
        if (best === undefined || index < best.index) best = {
            index,
            length
        };
    };
    consider(buffer.indexOf('\n\n'), 2);
    consider(buffer.indexOf('\r\n\r\n'), 4);
    consider(buffer.indexOf('\r\r'), 2);
    consider(buffer.indexOf('\n\r\n'), 3);
    consider(buffer.indexOf('\r\n\n'), 3);
    return best;
}
function parseSseFrame(frame) {
    let event = '';
    let data = '';
    for (const raw of frame.split(/\r\n|\r|\n/u)){
        if (raw.startsWith('event:')) event = raw.slice(6).trim();
        else if (raw.startsWith('data:')) data += raw.slice(5).replace(/^ /u, '');
    }
    return {
        event,
        data
    };
}
async function callAgentic(ctx, query, signal, maxContentChars) {
    if (signal?.aborted) throw new WorkBuddyWebSearchError('WorkBuddy search aborted', 'WEB_ABORTED');
    const controller = new AbortController();
    const timer = setTimeout(()=>controller.abort(new Error('agentic search timeout')), AGENTIC_TIMEOUT_MS);
    const onAbort = ()=>controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, {
        once: true
    });
    let response;
    try {
        response = await ctx.fetcher(`${ctx.base}${AGENTIC_SEARCH_PATH}`, {
            method: 'POST',
            headers: {
                ...requestHeaders(ctx.credential),
                Accept: 'text/event-stream'
            },
            body: JSON.stringify({
                query,
                search_mode: 2,
                stream: true,
                biz_via: ctx.credential.enterpriseId === undefined ? 'public' : 'internal'
            }),
            signal: controller.signal
        });
    } catch (error) {
        if (signal?.aborted) throw new WorkBuddyWebSearchError('WorkBuddy search aborted', 'WEB_ABORTED');
        throw new WorkBuddyWebSearchError(`WorkBuddy agentic search transport failed: ${String(error)}`, 'WB_SEARCH_TRANSPORT_ERROR');
    } finally{
        clearTimeout(timer);
        if (response === undefined) signal?.removeEventListener('abort', onAbort);
    }
    if (!response.ok) {
        signal?.removeEventListener('abort', onAbort);
        const body = await response.text().catch(()=>'');
        if (sessionDead(response.status, body)) {
            throw new WorkBuddyWebSearchError('WorkBuddy search session dead', 'WB_SEARCH_SESSION_DEAD', response.status);
        }
        throw new WorkBuddyWebSearchError(`WorkBuddy agentic search failed: HTTP ${response.status} ${brief(body)}`, 'WB_SEARCH_UPSTREAM_ERROR', response.status);
    }
    const reader = response.body?.getReader();
    if (reader === undefined) {
        signal?.removeEventListener('abort', onAbort);
        throw new WorkBuddyWebSearchError('WorkBuddy agentic search has no body stream', 'WB_SEARCH_UPSTREAM_ERROR');
    }
    const decoder = new TextDecoder();
    let buffer = '';
    let synthesis = '';
    const drainFrames = ()=>{
        for(;;){
            const separator = findFrameSeparator(buffer);
            if (separator === undefined) break;
            const frame = buffer.slice(0, separator.index);
            buffer = buffer.slice(separator.index + separator.length);
            const { event, data } = parseSseFrame(frame);
            if (event === 'error') {
                throw new WorkBuddyWebSearchError(`WorkBuddy agentic search reported an error frame: ${data.slice(0, 200)}`, 'WB_SEARCH_UPSTREAM_ERROR');
            }
            if (event !== 'done' || data === '') continue;
            let content;
            try {
                content = JSON.parse(data)?.synthesis?.content;
            } catch  {
                continue;
            }
            if (typeof content === 'string') synthesis = content;
        }
    };
    try {
        for(;;){
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, {
                stream: true
            });
            drainFrames();
        }
        buffer += decoder.decode();
        if (buffer.trim() !== '') {
            if (findFrameSeparator(buffer) === undefined) {
                const { event, data } = parseSseFrame(buffer);
                if (event === 'error') {
                    throw new WorkBuddyWebSearchError(`WorkBuddy agentic search reported an error frame: ${data.slice(0, 200)}`, 'WB_SEARCH_UPSTREAM_ERROR');
                }
                if (event === 'done' && data !== '') {
                    try {
                        const content = JSON.parse(data)?.synthesis?.content;
                        if (typeof content === 'string') synthesis = content;
                    } catch  {}
                }
            } else {
                drainFrames();
            }
        }
    } catch (error) {
        if (error instanceof WorkBuddyWebSearchError) throw error;
        if (signal?.aborted) throw new WorkBuddyWebSearchError('WorkBuddy search aborted', 'WEB_ABORTED');
        throw new WorkBuddyWebSearchError(`WorkBuddy agentic stream failed: ${String(error)}`, 'WB_SEARCH_TRANSPORT_ERROR');
    } finally{
        signal?.removeEventListener('abort', onAbort);
        await reader.cancel().catch(()=>{});
    }
    if (signal?.aborted) throw new WorkBuddyWebSearchError('WorkBuddy search aborted', 'WEB_ABORTED');
    if (synthesis === '') {
        throw new WorkBuddyWebSearchError('WorkBuddy agentic search ended without synthesis content', 'WB_SEARCH_EMPTY_RESULT');
    }
    const cleaned = cleanSynthesis(synthesis);
    const bounded = maxContentChars > 0 && cleaned.length > maxContentChars ? cleaned.slice(0, maxContentChars) : cleaned;
    const { sources, capped } = extractSources(cleaned);
    return {
        content: bounded,
        sources,
        truncated: capped
    };
}
async function callSnippet(ctx, query, maxResults, signal) {
    if (signal?.aborted) throw new WorkBuddyWebSearchError('WorkBuddy search aborted', 'WEB_ABORTED');
    let response;
    try {
        response = await ctx.fetcher(`${ctx.base}${SEARCH_PATH}`, {
            method: 'POST',
            headers: requestHeaders(ctx.credential),
            body: JSON.stringify({
                query,
                ...maxResults === undefined ? {} : {
                    max_results: maxResults
                }
            }),
            ...signal === undefined ? {} : {
                signal
            }
        });
    } catch (error) {
        if (signal?.aborted) throw new WorkBuddyWebSearchError('WorkBuddy search aborted', 'WEB_ABORTED');
        throw new WorkBuddyWebSearchError(`WorkBuddy search transport failed: ${String(error)}`, 'WB_SEARCH_TRANSPORT_ERROR');
    }
    const body = await response.text().catch(()=>'');
    if (!response.ok) {
        if (sessionDead(response.status, body)) {
            throw new WorkBuddyWebSearchError('WorkBuddy search session dead', 'WB_SEARCH_SESSION_DEAD', response.status);
        }
        throw new WorkBuddyWebSearchError(`WorkBuddy search failed: HTTP ${response.status} ${brief(body)}`, 'WB_SEARCH_UPSTREAM_ERROR', response.status);
    }
    const envelope = readEnvelope(body, response.status);
    const raw = isRecord(envelope.data) ? envelope.data['results'] : envelope['results'];
    if (!Array.isArray(raw)) {
        throw new WorkBuddyWebSearchError('WorkBuddy search returned no results array', 'WB_SEARCH_UPSTREAM_ERROR');
    }
    const seen = new Set();
    const sources = [];
    for (const item of raw){
        if (!isRecord(item)) continue;
        const url = typeof item['url'] === 'string' ? trimUrl(item['url']) : '';
        if (!/^https?:\/\//iu.test(url) || seen.has(url)) continue;
        seen.add(url);
        const source = {
            url,
            ...typeof item['title'] === 'string' && item['title'].trim() !== '' ? {
                title: item['title'].trim()
            } : {},
            ...typeof item['snippet'] === 'string' && item['snippet'].trim() !== '' ? {
                snippet: item['snippet'].trim()
            } : {},
            ...typeof item['date'] === 'string' && item['date'].trim() !== '' ? {
                publishedAt: item['date'].trim()
            } : {}
        };
        sources.push(source);
        if (maxResults !== undefined && sources.length >= maxResults) break;
    }
    return {
        sources,
        truncated: sources.length < raw.length
    };
}
export function createWorkBuddySearchProvider(deps) {
    return {
        id: WORKBUDDY_SEARCH_PROVIDER_ID,
        title: WORKBUDDY_SEARCH_PROVIDER_TITLE,
        description: 'Search through the WorkBuddy account signed in to this plugin (CN or international). Fast structured snippets by default; enable synthesis in the plugin config for a slower, cited answer.',
        available () {
            return true;
        },
        async search (request, signal) {
            const query = request.query.trim();
            if (query === '') throw new WorkBuddyWebSearchError('query must not be empty', 'WB_SEARCH_BAD_QUERY');
            const agentic = deps.agentic?.() === true;
            const maxChars = deps.maxContentChars?.() ?? DEFAULT_MAX_CONTENT_CHARS;
            return await withFreshCredential(deps, request.llmProvider, signal, async (ctx)=>agentic ? !isRenewableCredentialOwner(credentialOwnerOf(ctx.credential)) ? Promise.reject(new WorkBuddyWebSearchError('WorkBuddy agentic search requires a plugin-owned OAuth credential; desktop/import credentials are read-only', 'WB_SEARCH_READ_ONLY_CREDENTIAL', 409)) : await callAgentic(ctx, query, signal, maxChars) : await callSnippet(ctx, query, request.maxResults, signal));
        }
    };
}


//# sourceURL=web-search.ts