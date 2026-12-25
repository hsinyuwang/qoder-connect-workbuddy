import { createInterface } from 'node:readline';
import { generateLocalApiKey, loadConfig, saveConfig } from './config.js';
import { PLUGIN_NAME, WORKBUDDY_CONNECT_VERSION } from './version.js';
import { ensureGateway, gatewayBaseUrl } from './daemon.js';
import { OpError, REGIONS, ask, benefits, checkin, createStacks, generateImage, generateVideo, normalizeRegion, pickStack as _unusedPickStack, readAllCredits, stripRegionPrefix as _unusedStripRegionPrefix, webSearch } from './ops.js';
import { PANEL_MIME, PANEL_RESOURCE_URI, applyPanelSet, buildSnapshot, runPanelAction } from './panel.js';
import { readFile } from 'node:fs/promises';
const SERVER_PROTOCOL_VERSION = '2025-06-18';
function log(message) {
    process.stderr.write(`[${PLUGIN_NAME}] ${message}\n`);
}
function send(message) {
    process.stdout.write(`${JSON.stringify(message)}\n`);
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function requireString(args, key) {
    const value = args[key];
    if (typeof value !== 'string' || value.trim() === '') throw new OpError(`${key} is required`, 'invalid_args', 400);
    return value;
}
function optionalString(args, key) {
    const value = args[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') throw new OpError(`${key} must be a string`, 'invalid_args', 400);
    return value;
}
function optionalNumber(args, key) {
    const value = args[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new OpError(`${key} must be a number`, 'invalid_args', 400);
    return value;
}
function optionalBoolean(args, key) {
    const value = args[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'boolean') throw new OpError(`${key} must be a boolean`, 'invalid_args', 400);
    return value;
}
const stringArray = (value, key)=>{
    if (value === undefined || value === null) return undefined;
    if (!Array.isArray(value) || value.some((item)=>typeof item !== 'string')) throw new OpError(`${key} must be an array of strings`, 'invalid_args', 400);
    return value;
};
export const PANEL_TOOL_NAMES = [
    'workbuddy_panel_global',
    'workbuddy_panel_thread',
    'workbuddy_panel_settings',
    'workbuddy_panel_refresh',
    'workbuddy_panel_set',
    'workbuddy_panel_action',
    'workbuddy_panel_key'
];
function panelSnapshotResult(snapshot) {
    return {
        content: [
            {
                type: 'text',
                text: `WorkBuddy 设置面板已就绪（${PLUGIN_NAME} v${WORKBUDDY_CONNECT_VERSION}）：账号池、模型、能力、诊断与统计。`
            }
        ],
        structuredContent: snapshot
    };
}
function buildPanelTools(config, stacks, logger) {
    const ctx = {
        config,
        stacks,
        logger
    };
    const entry = (name, title, entryType, description)=>({
            name,
            title,
            description,
            inputSchema: {
                type: 'object',
                properties: {},
                additionalProperties: false
            },
            annotations: {
                readOnlyHint: true
            },
            passthrough: true,
            _meta: {
                ui: {
                    resourceUri: PANEL_RESOURCE_URI,
                    visibility: [
                        'app'
                    ]
                },
                'qoder/ui': {
                    entrypoints: [
                        {
                            type: entryType
                        }
                    ]
                }
            },
            async handler () {
                return panelSnapshotResult(await buildSnapshot(ctx));
            }
        });
    return [
        entry('workbuddy_panel_global', 'WorkBuddy 设置', 'global', '在 Qoder 左侧应用入口打开 WorkBuddy 设置面板：账号池、每日签到、模型开关、网关能力、诊断与统计。只读入口，不会改配置、不消耗积分。'),
        entry('workbuddy_panel_thread', 'WorkBuddy', 'thread', '在会话右侧工作台打开 WorkBuddy 设置面板：账号池、模型开关、网关能力、诊断与统计。只读入口。'),
        entry('workbuddy_panel_settings', 'WorkBuddy 设置', 'settings', '在 Qoder 设置的配置按钮中打开 WorkBuddy 设置面板。只读入口。'),
        {
            name: 'workbuddy_panel_refresh',
            description: '重新读取 WorkBuddy 设置面板的快照（配置、账号、积分、模型目录与统计）。只读。',
            inputSchema: {
                type: 'object',
                properties: {},
                additionalProperties: false
            },
            annotations: {
                readOnlyHint: true
            },
            passthrough: true,
            _meta: {
                ui: {
                    visibility: [
                        'app'
                    ]
                }
            },
            async handler () {
                return {
                    content: [
                        {
                            type: 'text',
                            text: 'snapshot'
                        }
                    ],
                    structuredContent: await buildSnapshot(ctx)
                };
            }
        },
        {
            name: 'workbuddy_panel_set',
            description: '保存设置面板里修改的配置项（白名单键路径，带 revision 并发保护）。',
            inputSchema: {
                type: 'object',
                properties: {
                    set: {
                        type: 'object',
                        description: 'Object of { "config.path": value } entries, e.g. {"pool.enabled": true}.'
                    },
                    expectedRevision: {
                        type: 'string',
                        description: 'Snapshot revision the edit is based on.'
                    }
                },
                required: [
                    'set'
                ],
                additionalProperties: false
            },
            passthrough: true,
            _meta: {
                ui: {
                    visibility: [
                        'app'
                    ]
                }
            },
            async handler (args) {
                const revision = typeof args['expectedRevision'] === 'string' ? args['expectedRevision'] : undefined;
                const result = await applyPanelSet(ctx, args['set'], revision);
                return {
                    content: [
                        {
                            type: 'text',
                            text: `已保存 ${result.changed.length} 项设置${result.needsRestart.length === 0 ? '' : `（重启网关后生效：${result.needsRestart.join(', ')}）`}`
                        }
                    ],
                    structuredContent: result
                };
            }
        },
        {
            name: 'workbuddy_panel_action',
            description: '执行设置面板上的操作：签到 / 兑换成长奖励 / 点亮今日活跃 / 测试账号 / 刷新模型目录 / 重新检测账号 / 移除账号 / 清除冷却 / 浏览器登录 / 检查更新 / 一键更新插件。',
            inputSchema: {
                type: 'object',
                properties: {
                    action: {
                        type: 'string',
                        enum: [
                            'checkin',
                            'redeem-growth',
                            'activate-today',
                            'probe',
                            'refresh-catalog',
                            'rescan-accounts',
                            'remove-account',
                            'clear-cooldowns',
                            'login-start',
                            'login-poll',
                            'check-update',
                            'apply-update'
                        ]
                    },
                    params: {
                        type: 'object',
                        description: 'Action parameters: region, accountIds, accountId, loginId.'
                    }
                },
                required: [
                    'action'
                ],
                additionalProperties: false
            },
            passthrough: true,
            _meta: {
                ui: {
                    visibility: [
                        'app'
                    ]
                }
            },
            async handler (args) {
                const result = await runPanelAction(ctx, args['action'], args['params'] ?? {});
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                ok: result.ok,
                                action: result.action,
                                ...result.error === undefined ? {} : {
                                    error: result.error
                                }
                            })
                        }
                    ],
                    structuredContent: result,
                    ...result.ok === false && result.error !== undefined ? {
                        isError: true
                    } : {}
                };
            }
        },
        {
            name: 'workbuddy_panel_key',
            description: '把本地网关 API Key 交给设置面板，用于「显示 API Key / 复制 API Key」（仅本机设置面板在用户点击时调用；不会出现在模型工具与快照里）。',
            inputSchema: {
                type: 'object',
                properties: {},
                additionalProperties: false
            },
            passthrough: true,
            _meta: {
                ui: {
                    visibility: [
                        'app'
                    ]
                }
            },
            async handler () {
                if (config.gateway.apiKey === '') {
                    config.gateway.apiKey = generateLocalApiKey();
                    await saveConfig(config);
                }
                return {
                    content: [
                        {
                            type: 'text',
                            text: '本地网关 API Key（仅本机设置面板可见，请只粘贴到 Qoder 自定义模型的 API Key 栏）'
                        }
                    ],
                    structuredContent: {
                        apiKey: config.gateway.apiKey,
                        baseUrl: gatewayBaseUrl(config)
                    }
                };
            }
        }
    ];
}
function buildTools(config, stacks, logger, includeUi = false) {
    const regionSchema = {
        type: 'string',
        enum: [
            'cn',
            'global',
            'auto'
        ],
        description: 'WorkBuddy region: cn (国内版), global (国际版), or auto (first region with a signed-in account).'
    };
    const base = [
        {
            name: 'workbuddy_list_models',
            description: 'List WorkBuddy models available through the signed-in WorkBuddy account(s), with the credit multiplier (积分倍率), context window, image input and tool-call support. Read-only; spends no credits.',
            inputSchema: {
                type: 'object',
                properties: {
                    region: regionSchema,
                    refresh: {
                        type: 'boolean',
                        description: 'Force a fresh read of the upstream model catalog.'
                    }
                },
                additionalProperties: false
            },
            async handler (args) {
                const only = normalizeRegion(optionalString(args, 'region'));
                const refresh = optionalBoolean(args, 'refresh') === true;
                const out = [];
                for (const region of REGIONS){
                    if (only !== undefined && region !== only) continue;
                    if (config.regions[region].enabled === false) continue;
                    let accounts = 0;
                    try {
                        accounts = (await stacks[region].accounts()).length;
                    } catch  {
                        accounts = 0;
                    }
                    if (accounts === 0) continue;
                    const models = await stacks[region].modelsFresh(refresh);
                    for (const model of models){
                        out.push({
                            id: model.region === 'global' ? `global/${model.id}` : model.id,
                            upstream_id: model.id,
                            region: model.region,
                            name: model.name,
                            display_name: model.displayName,
                            credit_multiplier: model.creditMultiplier ?? null,
                            context_window: model.contextWindow,
                            max_output_tokens: model.maxTokens,
                            supports_images: model.supportsImages,
                            supports_tools: model.supportsToolCall,
                            reasoning: model.reasoning ?? null
                        });
                    }
                }
                return {
                    models: out,
                    live: REGIONS.map((region)=>({
                            region,
                            live: stacks[region].catalogIsLive(),
                            error: stacks[region].catalogLastError() ?? null
                        }))
                };
            }
        },
        {
            name: 'workbuddy_ask',
            description: 'Ask ONE WorkBuddy model (CN or global) a single prompt and return its answer. Consumes WorkBuddy credits (积分) according to the model\'s multiplier; free models cost 0. Use this to delegate a self-contained sub-question to another model or to spend WorkBuddy quota instead of the current model. For agentic work inside Qoder, configure the local OpenAI-compatible gateway as a Qoder custom model instead (see the plugin README).',
            inputSchema: {
                type: 'object',
                properties: {
                    prompt: {
                        type: 'string',
                        description: 'The user prompt to send.'
                    },
                    model: {
                        type: 'string',
                        description: 'Model id from workbuddy_list_models (e.g. "deepseek-v4.1-flash" or "global/gpt-5.6-sol"). Defaults to the region\'s recommended free/first model.'
                    },
                    region: regionSchema,
                    system: {
                        type: 'string',
                        description: 'Optional system prompt.'
                    },
                    images: {
                        type: 'array',
                        items: {
                            type: 'string'
                        },
                        description: 'Optional image inputs: http(s) URL, data URL, or local file path.'
                    },
                    max_tokens: {
                        type: 'number',
                        description: 'Optional max output tokens.'
                    },
                    temperature: {
                        type: 'number'
                    },
                    reasoning_effort: {
                        type: 'string',
                        description: 'Optional thinking effort (e.g. low, medium, high, max) when the model supports it.'
                    },
                    timeout_ms: {
                        type: 'number',
                        description: 'Timeout in milliseconds (default 180000).'
                    }
                },
                required: [
                    'prompt'
                ],
                additionalProperties: false
            },
            async handler (args) {
                const params = {
                    prompt: requireString(args, 'prompt')
                };
                const model = optionalString(args, 'model');
                if (model !== undefined) params.model = model;
                const region = optionalString(args, 'region');
                if (region !== undefined) params.region = region;
                const system = optionalString(args, 'system');
                if (system !== undefined) params.system = system;
                const images = stringArray(args['images'], 'images');
                if (images !== undefined) params.images = images;
                const maxTokens = optionalNumber(args, 'max_tokens');
                if (maxTokens !== undefined) params.max_tokens = maxTokens;
                const temperature = optionalNumber(args, 'temperature');
                if (temperature !== undefined) params.temperature = temperature;
                const effort = optionalString(args, 'reasoning_effort');
                if (effort !== undefined) params.reasoning_effort = effort;
                const timeout = optionalNumber(args, 'timeout_ms');
                if (timeout !== undefined) params.timeout_ms = timeout;
                return ask(config, stacks, logger, params);
            }
        },
        {
            name: 'workbuddy_web_search',
            description: 'Search the web using the signed-in WorkBuddy account. mode=fast (default) returns structured snippets in about a second; mode=agentic returns a synthesized, cited answer (10-60 s, consumes credits).',
            inputSchema: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string'
                    },
                    max_results: {
                        type: 'number',
                        description: 'Maximum number of sources.'
                    },
                    mode: {
                        type: 'string',
                        enum: [
                            'fast',
                            'agentic'
                        ]
                    },
                    region: regionSchema
                },
                required: [
                    'query'
                ],
                additionalProperties: false
            },
            async handler (args) {
                const params = {
                    query: requireString(args, 'query')
                };
                const maxResults = optionalNumber(args, 'max_results');
                if (maxResults !== undefined) params.max_results = maxResults;
                const mode = optionalString(args, 'mode');
                if (mode === 'fast' || mode === 'agentic') params.mode = mode;
                const region = optionalString(args, 'region');
                if (region !== undefined) params.region = region;
                return webSearch(config, stacks, logger, params);
            }
        },
        {
            name: 'workbuddy_credits',
            description: 'Read remaining WorkBuddy credits (积分) for every signed-in account, read-only and free. Shows total remaining, credits expiring within 3 days, and the package breakdown.',
            inputSchema: {
                type: 'object',
                properties: {
                    region: regionSchema
                },
                additionalProperties: false
            },
            async handler (args) {
                return {
                    accounts: await readAllCredits(config, stacks, optionalString(args, 'region'))
                };
            }
        },
        {
            name: 'workbuddy_accounts',
            description: 'List the local WorkBuddy accounts the plugin can use (token-free): id, display name, region/domain, credential owner, whether selected, and credential expiry.',
            inputSchema: {
                type: 'object',
                properties: {
                    region: regionSchema
                },
                additionalProperties: false
            },
            async handler (args) {
                const only = normalizeRegion(optionalString(args, 'region'));
                const out = [];
                for (const region of REGIONS){
                    if (only !== undefined && region !== only) continue;
                    if (config.regions[region].enabled === false) continue;
                    let accounts;
                    try {
                        accounts = await stacks[region].accounts();
                    } catch (error) {
                        out.push({
                            region,
                            error: error instanceof Error ? error.message : String(error)
                        });
                        continue;
                    }
                    for (const account of accounts){
                        out.push({
                            region,
                            id: account.id,
                            name: account.name,
                            source: account.source,
                            owner: account.owner ?? null,
                            domain: account.domain,
                            enterprise: account.enterprise,
                            selected: account.selected,
                            expires_at: new Date(account.expiresAtMs).toISOString()
                        });
                    }
                }
                return {
                    accounts: out
                };
            }
        },
        {
            name: 'workbuddy_use_account',
            description: 'Choose which WorkBuddy account is used first for a region. Persists the choice in the plugin config. Pass account_id from workbuddy_accounts; omit it (or pass "auto") to return to automatic/pool selection.',
            inputSchema: {
                type: 'object',
                properties: {
                    account_id: {
                        type: 'string',
                        description: 'Account id, or a unique prefix of it; "auto" clears the explicit selection.'
                    },
                    region: regionSchema
                },
                required: [
                    'account_id'
                ],
                additionalProperties: false
            },
            async handler (args) {
                const requested = requireString(args, 'account_id');
                const only = normalizeRegion(optionalString(args, 'region'));
                const regionsToTry = only === undefined ? REGIONS : [
                    only
                ];
                for (const region of regionsToTry){
                    if (config.regions[region].enabled === false) continue;
                    const accounts = await stacks[region].accounts();
                    if (requested === 'auto' || requested === '') {
                        if (only === undefined && region !== regionsToTry[regionsToTry.length - 1]) continue;
                        stacks[region].selectAccount(undefined);
                        const { accountId: _drop, ...rest } = config.regions[region];
                        config.regions[region] = rest;
                        await saveConfigSafe(config);
                        return {
                            region,
                            selected: null
                        };
                    }
                    const matches = accounts.filter((account)=>account.id === requested || account.id.startsWith(requested));
                    if (matches.length === 1) {
                        const match = matches[0];
                        stacks[region].selectAccount(match.id);
                        config.regions[region] = {
                            ...config.regions[region],
                            accountId: match.id
                        };
                        await saveConfigSafe(config);
                        return {
                            region,
                            selected: {
                                id: match.id,
                                name: match.name
                            }
                        };
                    }
                    if (matches.length > 1) {
                        throw new OpError(`account_id prefix "${requested}" matches ${matches.length} accounts; pass more characters`, 'ambiguous_account', 400);
                    }
                }
                throw new OpError(`no account matches "${requested}"`, 'account_not_found', 404);
            }
        },
        {
            name: 'workbuddy_generate_image',
            description: 'Generate an image (or edit an image when images are provided) with a WorkBuddy media model. Returns a 24-hour signed URL and the credits actually charged. Consumes WorkBuddy credits.',
            inputSchema: {
                type: 'object',
                properties: {
                    prompt: {
                        type: 'string'
                    },
                    model: {
                        type: 'string',
                        description: 'Optional image model id (e.g. hunyuan-image-alpha / hy-image-3.5). Defaults to the region\'s first suitable model.'
                    },
                    size: {
                        type: 'string',
                        description: 'Optional WxH, e.g. "1024x1024".'
                    },
                    images: {
                        type: 'array',
                        items: {
                            type: 'string'
                        },
                        description: 'Optional reference images (file paths, data URLs, or URLs) for image-to-image.'
                    },
                    input_fidelity: {
                        type: 'string'
                    },
                    region: regionSchema
                },
                required: [
                    'prompt'
                ],
                additionalProperties: false
            },
            async handler (args) {
                const params = {
                    prompt: requireString(args, 'prompt')
                };
                const model = optionalString(args, 'model');
                if (model !== undefined) params.model = model;
                const size = optionalString(args, 'size');
                if (size !== undefined) params.size = size;
                const images = stringArray(args['images'], 'images');
                if (images !== undefined) params.images = images;
                const fidelity = optionalString(args, 'input_fidelity');
                if (fidelity !== undefined) params.input_fidelity = fidelity;
                const region = optionalString(args, 'region');
                if (region !== undefined) params.region = region;
                return generateImage(config, stacks, params);
            }
        },
        {
            name: 'workbuddy_generate_video',
            description: 'Generate a video with a WorkBuddy media model and wait for it to finish (can take minutes). Returns download URLs and the credits charged. Consumes WorkBuddy credits. Read the WorkBuddy model list for available video ids; omit model to use the first suitable one.',
            inputSchema: {
                type: 'object',
                properties: {
                    prompt: {
                        type: 'string'
                    },
                    model: {
                        type: 'string'
                    },
                    seconds: {
                        type: 'number'
                    },
                    image: {
                        type: 'string',
                        description: 'Optional first-frame image (path / data URL / URL) for image-to-video.'
                    },
                    last_image: {
                        type: 'string',
                        description: 'Optional last-frame image.'
                    },
                    reference_images: {
                        type: 'array',
                        items: {
                            type: 'string'
                        }
                    },
                    resolution: {
                        type: 'string'
                    },
                    aspect_ratio: {
                        type: 'string'
                    },
                    negative_prompt: {
                        type: 'string'
                    },
                    enable_audio: {
                        type: 'boolean'
                    },
                    timeout_ms: {
                        type: 'number',
                        description: 'Overall wait limit, default 900000 (15 min).'
                    },
                    region: regionSchema
                },
                required: [
                    'prompt'
                ],
                additionalProperties: false
            },
            async handler (args) {
                const params = {
                    prompt: requireString(args, 'prompt')
                };
                const model = optionalString(args, 'model');
                if (model !== undefined) params.model = model;
                const seconds = optionalNumber(args, 'seconds');
                if (seconds !== undefined) params.seconds = seconds;
                const image = optionalString(args, 'image');
                if (image !== undefined) params.image = image;
                const lastImage = optionalString(args, 'last_image');
                if (lastImage !== undefined) params.last_image = lastImage;
                const refs = stringArray(args['reference_images'], 'reference_images');
                if (refs !== undefined) params.reference_images = refs;
                const resolution = optionalString(args, 'resolution');
                if (resolution !== undefined) params.resolution = resolution;
                const aspect = optionalString(args, 'aspect_ratio');
                if (aspect !== undefined) params.aspect_ratio = aspect;
                const negative = optionalString(args, 'negative_prompt');
                if (negative !== undefined) params.negative_prompt = negative;
                const audio = optionalBoolean(args, 'enable_audio');
                if (audio !== undefined) params.enable_audio = audio;
                const timeout = optionalNumber(args, 'timeout_ms');
                if (timeout !== undefined) params.timeout_ms = timeout;
                const region = optionalString(args, 'region');
                if (region !== undefined) params.region = region;
                return generateVideo(config, stacks, params);
            }
        },
        {
            name: 'workbuddy_checkin',
            description: 'Read the daily check-in (每日签到) status of each signed-in account; with claim=true, claim today\'s reward when not yet claimed. Claiming is a write and adds credits; read-only by default.',
            inputSchema: {
                type: 'object',
                properties: {
                    region: regionSchema,
                    account_id: {
                        type: 'string',
                        description: 'Limit to one account id (or unique prefix).'
                    },
                    claim: {
                        type: 'boolean',
                        description: 'Claim today\'s check-in reward where available. Default false (read only).'
                    }
                },
                additionalProperties: false
            },
            async handler (args) {
                const options = {};
                const region = optionalString(args, 'region');
                if (region !== undefined) options.region = region;
                const accountId = optionalString(args, 'account_id');
                if (accountId !== undefined) options.account_id = accountId;
                const claim = optionalBoolean(args, 'claim');
                if (claim !== undefined) options.claim = claim;
                return {
                    accounts: await checkin(config, stacks, options)
                };
            }
        },
        {
            name: 'workbuddy_benefits',
            description: 'Read promotional benefits (福利活动) each signed-in account can still claim; with claim=true, claim every active unclaimed benefit one by one. Read-only by default.',
            inputSchema: {
                type: 'object',
                properties: {
                    region: regionSchema,
                    claim: {
                        type: 'boolean'
                    }
                },
                additionalProperties: false
            },
            async handler (args) {
                const options = {};
                const region = optionalString(args, 'region');
                if (region !== undefined) options.region = region;
                const claim = optionalBoolean(args, 'claim');
                if (claim !== undefined) options.claim = claim;
                return {
                    accounts: await benefits(config, stacks, options)
                };
            }
        }
    ];
    return includeUi ? [
        ...base,
        ...buildPanelTools(config, stacks, logger)
    ] : base;
}
async function saveConfigSafe(config) {
    await saveConfig(config);
}
export function createMcpCore(options) {
    const emit = options?.emit ?? send;
    const logFn = options?.log ?? log;
    let uiSupported = false;
    const logger = {
        info: (message)=>logFn(message),
        warn: (message)=>logFn(message),
        error: (message)=>logFn(message)
    };
    async function handleMessage(message) {
        const id = message['id'];
        const method = typeof message['method'] === 'string' ? message['method'] : '';
        const params = isRecord(message['params']) ? message['params'] : {};
        const isNotification = id === undefined;
        if (method === 'initialize') {
            const caps = isRecord(params['capabilities']) ? params['capabilities'] : {};
            const extensions = isRecord(caps['extensions']) ? caps['extensions'] : isRecord(caps['experimental']) ? caps['experimental'] : {};
            const uiCapability = isRecord(extensions['io.modelcontextprotocol/ui']) ? extensions['io.modelcontextprotocol/ui'] : undefined;
            const mimeTypes = uiCapability !== undefined && Array.isArray(uiCapability['mimeTypes']) ? uiCapability['mimeTypes'] : [];
            uiSupported = mimeTypes.includes(PANEL_MIME);
            emit({
                jsonrpc: '2.0',
                id,
                result: {
                    protocolVersion: typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : SERVER_PROTOCOL_VERSION,
                    capabilities: {
                        tools: {
                            listChanged: false
                        },
                        resources: {
                            listChanged: false
                        }
                    },
                    serverInfo: {
                        name: PLUGIN_NAME,
                        version: WORKBUDDY_CONNECT_VERSION
                    },
                    instructions: 'WorkBuddy (CN & global) tools: workbuddy_list_models, workbuddy_ask, workbuddy_credits, workbuddy_web_search, workbuddy_accounts, workbuddy_use_account, workbuddy_generate_image, workbuddy_generate_video, workbuddy_checkin, workbuddy_benefits. Model calls consume WorkBuddy credits. When the host supports MCP Apps UI, the WorkBuddy settings panel (账号/模型/能力/诊断/统计) is also available as app-only tools.'
                }
            });
            return;
        }
        if (isNotification || method.startsWith('notifications/')) return;
        if (method === 'ping') {
            emit({
                jsonrpc: '2.0',
                id,
                result: {}
            });
            return;
        }
        if (method === 'tools/list') {
            const config = await loadConfig({
                ensureApiKey: false
            });
            const stacks = createStacks(config, logger);
            const tools = buildTools(config, stacks, logger, uiSupported);
            emit({
                jsonrpc: '2.0',
                id,
                result: {
                    tools: tools.map((tool)=>({
                            name: tool.name,
                            ...tool.title === undefined ? {} : {
                                title: tool.title
                            },
                            description: tool.description,
                            inputSchema: tool.inputSchema,
                            ...tool.annotations === undefined ? {} : {
                                annotations: tool.annotations
                            },
                            ...tool._meta === undefined ? {} : {
                                _meta: tool._meta
                            }
                        }))
                }
            });
            return;
        }
        if (method === 'tools/call') {
            const name = typeof params['name'] === 'string' ? params['name'] : '';
            const args = isRecord(params['arguments']) ? params['arguments'] : {};
            try {
                const config = await loadConfig({
                    ensureApiKey: false
                });
                const stacks = createStacks(config, logger);
                const tools = buildTools(config, stacks, logger, uiSupported);
                const tool = tools.find((item)=>item.name === name);
                if (tool === undefined) {
                    emit({
                        jsonrpc: '2.0',
                        id,
                        result: {
                            content: [
                                {
                                    type: 'text',
                                    text: `unknown tool: ${name}`
                                }
                            ],
                            isError: true
                        }
                    });
                    return;
                }
                const output = await tool.handler(args);
                emit({
                    jsonrpc: '2.0',
                    id,
                    result: tool.passthrough === true ? output : {
                        content: [
                            {
                                type: 'text',
                                text: JSON.stringify(output)
                            }
                        ]
                    }
                });
            } catch (error) {
                const messageText = error instanceof Error ? error.message : String(error);
                logFn(`tool ${name} failed: ${messageText}`);
                emit({
                    jsonrpc: '2.0',
                    id,
                    result: {
                        content: [
                            {
                                type: 'text',
                                text: JSON.stringify({
                                    error: messageText,
                                    code: error instanceof OpError ? error.code : 'internal_error'
                                })
                            }
                        ],
                        isError: true
                    }
                });
            }
            return;
        }
        if (method === 'resources/list') {
            emit({
                jsonrpc: '2.0',
                id,
                result: {
                    resources: uiSupported ? [
                        {
                            uri: PANEL_RESOURCE_URI,
                            name: 'workbuddy-panel',
                            title: 'WorkBuddy 设置',
                            description: 'WorkBuddy 设置面板（账号池 / 模型 / 能力 / 诊断 / 统计）',
                            mimeType: PANEL_MIME
                        }
                    ] : []
                }
            });
            return;
        }
        if (method === 'resources/read') {
            const uri = typeof params['uri'] === 'string' ? params['uri'] : '';
            if (!uiSupported || uri !== PANEL_RESOURCE_URI) {
                emit({
                    jsonrpc: '2.0',
                    id,
                    error: {
                        code: -32002,
                        message: `resource not found: ${uri}`
                    }
                });
                return;
            }
            try {
                const html = await readFile(new URL('../templates/panel.html', import.meta.url), 'utf8');
                emit({
                    jsonrpc: '2.0',
                    id,
                    result: {
                        contents: [
                            {
                                uri: PANEL_RESOURCE_URI,
                                mimeType: PANEL_MIME,
                                text: html,
                                _meta: {
                                    'qoder/ui': {
                                        availableDisplayModes: [
                                            'fullscreen'
                                        ],
                                        preferredDisplayMode: 'fullscreen'
                                    }
                                }
                            }
                        ]
                    }
                });
            } catch (error) {
                emit({
                    jsonrpc: '2.0',
                    id,
                    error: {
                        code: -32603,
                        message: `could not read panel resource: ${error instanceof Error ? error.message : String(error)}`
                    }
                });
            }
            return;
        }
        if (method === 'prompts/list') {
            emit({
                jsonrpc: '2.0',
                id,
                result: {
                    prompts: []
                }
            });
            return;
        }
        if (!isNotification) {
            emit({
                jsonrpc: '2.0',
                id,
                error: {
                    code: -32601,
                    message: `method not found: ${method}`
                }
            });
        }
    }
    function handleLine(line) {
        const trimmed = line.trim();
        if (trimmed === '') return;
        let message;
        try {
            message = JSON.parse(trimmed);
        } catch  {
            emit({
                jsonrpc: '2.0',
                id: null,
                error: {
                    code: -32700,
                    message: 'parse error'
                }
            });
            return;
        }
        if (!isRecord(message)) {
            emit({
                jsonrpc: '2.0',
                id: null,
                error: {
                    code: -32600,
                    message: 'invalid request'
                }
            });
            return;
        }
        void handleMessage(message).catch((error)=>{
            logFn(`message handler crashed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
        });
    }
    return {
        handleMessage,
        handleLine
    };
}
export function startMcpServer(options) {
    const core = createMcpCore(options);
    if (options?.manual === true) return;
    const rl = createInterface({
        input: process.stdin,
        crlfDelay: Infinity
    });
    rl.on('line', (line)=>core.handleLine(line));
    rl.on('close', ()=>{
        process.exitCode = 0;
    });
    if (options?.noGatewayStart !== true && process.env['QODER_WORKBUDDY_NO_AUTOSTART'] !== '1') {
        void (async ()=>{
            try {
                const config = await loadConfig({
                    ensureApiKey: true
                });
                if (config.gateway.autoStart !== true) return;
                const result = await ensureGateway(config);
                if (result.started) (options?.log ?? log)(`local gateway started at ${result.baseUrl}`);
                else if (!result.running && result.message !== undefined) (options?.log ?? log)(result.message);
            } catch (error) {
                (options?.log ?? log)(`gateway auto-start skipped: ${error instanceof Error ? error.message : String(error)}`);
            }
        })();
    }
}
const invokedDirectly = (()=>{
    try {
        const entry = process.argv[1] ?? '';
        return /(?:^|[\\/])mcp\.(?:ts|js|mjs)$/u.test(entry);
    } catch  {
        return false;
    }
})();
if (invokedDirectly) startMcpServer();


//# sourceURL=mcp.ts