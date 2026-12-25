export function resolveAcpEndpoint(link) {
    let value = (link ?? '').trim().replace(/^http:\/\//u, 'https://').replace(/\/+$/u, '');
    if (value === '') return '';
    if (/\/api\/v1\/acp$/u.test(value) || /\/acp$/u.test(value)) return value;
    return `${value}/api/v1/acp`;
}
export function rpcResultFromSse(text, id) {
    for (const line of text.split(/\r?\n/u)){
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        let parsed;
        try {
            parsed = JSON.parse(trimmed.slice(5).trim());
        } catch  {
            continue;
        }
        if (typeof parsed !== 'object' || parsed === null) continue;
        const message = parsed;
        if (message['id'] !== id) continue;
        if (message['error'] !== undefined) {
            throw new Error(`ACP RPC error: ${String(message['error']).slice(0, 200)}`);
        }
        return typeof message['result'] === 'object' && message['result'] !== null ? message['result'] : {};
    }
    return undefined;
}
async function sendAcpSession(options) {
    const doFetch = options.fetch ?? globalThis.fetch;
    const base = options.base.replace(/\/+$/u, '');
    const ua = options.userAgent ?? 'WorkBuddy/5.8.3';
    const jsonHeaders = (token)=>({
            'accept': 'application/json, text/plain, */*',
            'content-type': 'application/json',
            'x-codebuddy-request': '1',
            'x-client-platform': 'web',
            'user-agent': ua,
            'authorization': `Bearer ${token}`,
            'origin': options.origin,
            'referer': `${options.origin.replace(/\/+$/u, '')}/`
        });
    let created;
    let lastError = '';
    for (const withPlugins of [
        true,
        false
    ]){
        const body = {
            prompt: options.prompt ?? '你好',
            model: options.model
        };
        if (withPlugins) body['plugins'] = [];
        try {
            const response = await doFetch(`${base}/console/as/conversations/`, {
                method: 'POST',
                headers: jsonHeaders(options.accessToken),
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(60_000)
            });
            if (response.ok) {
                const parsed = await response.json();
                created = typeof parsed === 'object' && parsed !== null ? parsed : undefined;
                break;
            }
            lastError = `HTTP ${response.status}`;
            if (response.status !== 400 && response.status !== 404) break;
        } catch (error) {
            lastError = String(error);
            break;
        }
    }
    if (created === undefined) throw new Error(`ACP create conversation failed: ${lastError}`);
    const data = typeof created['data'] === 'object' && created['data'] !== null ? created['data'] : created;
    const id = String(data['id'] ?? data['conversationId'] ?? data['info']?.id ?? '');
    if (id === '') throw new Error('ACP create response had no conversation id');
    let session = typeof data['session'] === 'object' && data['session'] !== null ? data['session'] : undefined;
    if (session === undefined || typeof session['link'] !== 'string' || typeof session['token'] !== 'string') {
        const response = await doFetch(`${base}/console/as/conversations/${encodeURIComponent(id)}/session`, {
            method: 'GET',
            headers: jsonHeaders(options.accessToken),
            signal: AbortSignal.timeout(60_000)
        });
        if (!response.ok) throw new Error(`ACP fetch session failed: HTTP ${response.status}`);
        const parsed = await response.json();
        const sdata = typeof parsed === 'object' && parsed !== null ? parsed : {};
        session = typeof sdata['data'] === 'object' && sdata['data'] !== null ? sdata['data'] : sdata;
    }
    const link = resolveAcpEndpoint(String(session?.['link'] ?? session?.['endpoint'] ?? ''));
    const sessionToken = String(session?.['token'] ?? session?.['accessToken'] ?? '');
    const sessionId = String(session?.['sessionId'] ?? session?.['session_id'] ?? '');
    if (link === '' || sessionToken === '' || sessionId === '') {
        throw new Error('ACP session response missing link/token/sessionId');
    }
    const openResponse = await doFetch(link, {
        method: 'GET',
        headers: {
            ...jsonHeaders(sessionToken),
            'accept': 'text/event-stream'
        },
        signal: AbortSignal.timeout(60_000)
    });
    const connectionId = openResponse.headers.get('acp-connection-id') ?? '';
    if (connectionId === '') throw new Error('ACP SSE response missing acp-connection-id');
    const rpc = async (method, params, rpcId)=>{
        const response = await doFetch(link, {
            method: 'POST',
            headers: {
                ...jsonHeaders(sessionToken),
                'accept': 'application/json, text/event-stream',
                'acp-connection-id': connectionId
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: rpcId,
                method,
                params
            }),
            signal: AbortSignal.timeout(60_000)
        });
        if (!response.ok) throw new Error(`ACP RPC ${method} failed: HTTP ${response.status}`);
        const text = await response.text();
        rpcResultFromSse(text, rpcId);
    };
    await rpc('initialize', {
        protocolVersion: 1,
        clientInfo: {
            name: 'dsh-connect-workbuddy',
            version: '1.0'
        },
        clientCapabilities: {
            fs: {
                readTextFile: false,
                writeTextFile: false
            },
            _meta: {
                'codebuddy.ai': {
                    question: false,
                    terminalOutput: false
                }
            }
        }
    }, 1);
    await rpc('session/prompt', {
        sessionId,
        prompt: [
            {
                type: 'text',
                text: options.prompt ?? '你好'
            }
        ]
    }, 2);
    try {
        await doFetch(link, {
            method: 'DELETE',
            headers: {
                ...jsonHeaders(sessionToken),
                'acp-connection-id': connectionId
            },
            signal: AbortSignal.timeout(10_000)
        });
    } catch  {}
    return id;
}
export async function activateGrowth(options) {
    const before = await options.heatmap();
    if (before?.isActive === true) {
        return {
            status: 'already-active',
            score: before.score
        };
    }
    let conversationId;
    try {
        conversationId = await sendAcpSession(options);
    } catch (error) {
        return {
            status: 'failed',
            reason: String(error)
        };
    }
    const sleep = options.sleep ?? (async (ms)=>{
        await new Promise((resolve)=>setTimeout(resolve, ms));
    });
    const attempts = options.verifyAttempts ?? 4;
    const gap = options.verifyIntervalMs ?? 1500;
    for(let i = 0; i < attempts; i += 1){
        if (i > 0) await sleep(gap);
        const now = await options.heatmap();
        if (now?.isActive === true) {
            return {
                status: 'activated',
                score: now.score,
                conversationId
            };
        }
    }
    return {
        status: 'failed',
        conversationId,
        reason: 'ACP session sent but heatmap today.is_active stayed false'
    };
}


//# sourceURL=growth-acp.ts