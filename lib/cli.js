import { writeFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, saveConfig, configPath } from './config.js';
import { PLUGIN_NAME, WORKBUDDY_CONNECT_VERSION } from './version.js';
import { ensureGateway, stopGateway, checkGateway, gatewayBaseUrl, gatewayPidPath } from './daemon.js';
import { OpError, REGIONS, ask, benefits, checkin, createStacks, normalizeRegion, readAllCredits, webSearch } from './ops.js';
import { startGateway } from './gateway.js';
import { oauthStart, oauthPoll } from './oauth.js';
import { formatContextWindow } from './token-format.js';
import { checkForUpdate, runUpdate } from './updater.js';
const VERSION = WORKBUDDY_CONNECT_VERSION;
function parseArgs(argv) {
    const positional = [];
    const flags = new Map();
    for(let i = 0; i < argv.length; i += 1){
        const arg = argv[i];
        if (arg === '--') {
            positional.push(...argv.slice(i + 1));
            break;
        }
        if (arg.startsWith('--')) {
            const body = arg.slice(2);
            const eq = body.indexOf('=');
            if (eq !== -1) {
                flags.set(body.slice(0, eq), body.slice(eq + 1));
                continue;
            }
            const next = argv[i + 1];
            if (next !== undefined && !next.startsWith('--')) {
                flags.set(body, next);
                i += 1;
            } else {
                flags.set(body, true);
            }
            continue;
        }
        positional.push(arg);
    }
    return {
        positional,
        flags
    };
}
function flagString(flags, key) {
    const value = flags.get(key);
    return typeof value === 'string' ? value : undefined;
}
function flagBool(flags, key) {
    return flags.get(key) === true;
}
function print(message) {
    process.stdout.write(`${message}\n`);
}
function printJson(value) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
function table(rows) {
    if (rows.length === 0) return '';
    const widths = [];
    for (const row of rows){
        row.forEach((cell, index)=>{
            widths[index] = Math.max(widths[index] ?? 0, cell.length);
        });
    }
    return rows.map((row)=>row.map((cell, index)=>index === row.length - 1 ? cell : cell.padEnd(widths[index] ?? 0)).join('  ')).join('\n');
}
function star(secret) {
    if (secret.length <= 10) return secret;
    return `${secret.slice(0, 6)}…${secret.slice(-4)}`;
}
function loggerFor(quiet) {
    return {
        info: (message)=>{
            if (!quiet) process.stderr.write(`[${PLUGIN_NAME}] ${message}\n`);
        },
        warn: (message)=>{
            if (!quiet) process.stderr.write(`[${PLUGIN_NAME}] ${message}\n`);
        },
        error: (message)=>process.stderr.write(`[${PLUGIN_NAME}] ${message}\n`)
    };
}
function regionOfFlag(flags) {
    return normalizeRegion(flagString(flags, 'region'));
}
async function selectAccountCommand(filtered, regionFilter, requested) {
    const stacks = createStacks(filtered, loggerFor(true));
    for (const region of regionFilter === undefined ? REGIONS : [
        regionFilter
    ]){
        if (filtered.regions[region].enabled === false) continue;
        const accounts = await stacks[region].accounts();
        if (requested === 'auto' || requested === '') {
            if (regionFilter === undefined && region !== REGIONS[REGIONS.length - 1]) continue;
            const { accountId: _drop, ...rest } = filtered.regions[region];
            filtered.regions[region] = rest;
            await saveConfig(filtered);
            return {
                region,
                selected: null
            };
        }
        const matches = accounts.filter((account)=>account.id === requested || account.id.startsWith(requested));
        if (matches.length === 1) {
            const match = matches[0];
            filtered.regions[region] = {
                ...filtered.regions[region],
                accountId: match.id
            };
            await saveConfig(filtered);
            return {
                region,
                selected: {
                    id: match.id,
                    name: match.name
                }
            };
        }
        if (matches.length > 1) throw new OpError(`account id prefix "${requested}" matches ${matches.length} accounts; pass more characters`, 'ambiguous_account', 400);
    }
    throw new OpError(`no account matches "${requested}"`, 'account_not_found', 404);
}
function setupBlock(config, modelIds) {
    const baseUrl = gatewayBaseUrl(config);
    const examples = modelIds.slice(0, 4);
    return [
        `Qoder 自定义模型设置（设置 → 模型 → 添加模型 → 自定义 / Custom）：`,
        `  供应商        : OpenAI Compatible`,
        `  API 类型      : Chat Completions API`,
        `  Base URL      : ${baseUrl}`,
        `  API Key       : ${config.gateway.apiKey}`,
        `  Model ID 示例 : ${examples.length === 0 ? '(先在 WorkBuddy 登录后运行 qoder-connect-workbuddy models)' : examples.join(' , ')}`,
        ``,
        `  说明：模型清单以 \`qoder-connect-workbuddy models\` 或 GET ${baseUrl}/models 为准；`,
        `  国际版模型在网关里统一带 \`global/\` 前缀（如 global/gpt-5.6-sol），国内版直接写上游模型 id。`,
        `  每个 Model ID 在 Qoder 里单独添加一条；上下文窗口/视觉/思考强度按 models 输出填写。`
    ].join('\n');
}
async function cmdServe(flags, quiet) {
    const config = await loadConfig({
        ensureApiKey: true
    });
    const portOverride = flagString(flags, 'port');
    if (portOverride !== undefined) {
        const parsed = Number(portOverride);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
            process.stderr.write(`invalid --port: ${portOverride}\n`);
            return 2;
        }
        config.gateway.port = parsed;
    }
    const hostOverride = flagString(flags, 'host');
    if (hostOverride !== undefined) config.gateway.host = hostOverride;
    const logger = loggerFor(quiet);
    const stacks = createStacks(config, logger);
    const gateway = await startGateway({
        config,
        stacks,
        logger
    });
    await writeFile(gatewayPidPath(), `${process.pid}\n`, {
        mode: 0o600
    }).catch(()=>undefined);
    const modelIds = [];
    for (const region of REGIONS){
        if (config.regions[region].enabled === false) continue;
        let accounts = 0;
        try {
            accounts = (await stacks[region].accounts()).length;
        } catch  {
            accounts = 0;
        }
        if (accounts === 0) continue;
        for (const model of (await stacks[region].modelsFresh())){
            modelIds.push(region === 'global' ? `global/${model.id}` : model.id);
        }
    }
    if (!quiet) {
        print(`${PLUGIN_NAME} v${VERSION} — local WorkBuddy gateway is listening`);
        print(`  Base URL : ${gateway.baseUrl}`);
        print(`  API Key  : ${config.gateway.apiKey}`);
        print(`  Models   : ${modelIds.length === 0 ? '(none — sign in to WorkBuddy first)' : modelIds.slice(0, 12).join(', ') + (modelIds.length > 12 ? ` … (+${modelIds.length - 12})` : '')}`);
        print(`  Config   : ${configPath()}`);
        print('');
        print(setupBlock(config, modelIds));
        print('');
        print('Press Ctrl+C to stop. For background mode use: qoder-connect-workbuddy start');
    }
    await new Promise((resolve)=>{
        let closing = false;
        const shutdown = ()=>{
            if (closing) return;
            closing = true;
            void gateway.close().finally(()=>{
                void rm(gatewayPidPath(), {
                    force: true
                }).catch(()=>undefined).finally(()=>resolve());
            });
        };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
    });
    return 0;
}
async function copyToClipboard(text) {
    const candidates = process.platform === 'win32' ? [
        [
            'clip',
            []
        ]
    ] : process.platform === 'darwin' ? [
        [
            'pbcopy',
            []
        ]
    ] : [
        [
            'wl-copy',
            []
        ],
        [
            'xclip',
            [
                '-selection',
                'clipboard'
            ]
        ],
        [
            'xsel',
            [
                '--clipboard',
                '--input'
            ]
        ]
    ];
    for (const [cmd, args] of candidates){
        try {
            await new Promise((resolve, reject)=>{
                const child = spawn(cmd, args, {
                    stdio: [
                        'pipe',
                        'ignore',
                        'ignore'
                    ],
                    windowsHide: true
                });
                child.on('error', reject);
                child.on('close', (code)=>{
                    if (code === 0) resolve();
                    else reject(new Error(`exit ${code}`));
                });
                child.stdin.end(text);
            });
            return true;
        } catch  {}
    }
    if (process.platform === 'win32') {
        const file = join(tmpdir(), `qoder-wb-clip-${process.pid}-${Date.now()}.txt`);
        try {
            await writeFile(file, text, {
                mode: 0o600
            });
            const escaped = file.replace(/'/g, "''");
            await new Promise((resolve, reject)=>{
                const child = spawn('powershell.exe', [
                    '-NoProfile',
                    '-NonInteractive',
                    '-Command',
                    `$c = Get-Content -Raw -LiteralPath '${escaped}'; Set-Clipboard -Value $c; Remove-Item -LiteralPath '${escaped}' -Force`
                ], {
                    stdio: 'ignore',
                    windowsHide: true
                });
                child.on('error', reject);
                child.on('close', (code)=>{
                    if (code === 0) resolve();
                    else reject(new Error(`powershell exit ${code}`));
                });
            });
            return true;
        } catch  {
            await rm(file, {
                force: true
            }).catch(()=>undefined);
        }
    }
    return false;
}
async function cmdCopyKey(config) {
    if (config.gateway.apiKey === '') {
        process.stderr.write('本地网关 API Key 尚未生成；先运行一次 start 或 setup。\n');
        return 1;
    }
    const ok = await copyToClipboard(config.gateway.apiKey);
    if (ok) {
        print(`已把本地网关 API Key（${star(config.gateway.apiKey)}）复制到剪贴板，可直接粘贴到 Qoder 自定义模型的 API Key 栏。`);
        return 0;
    }
    process.stderr.write('无法写入系统剪贴板；请运行 qoder-connect-workbuddy setup 查看完整 API Key。\n');
    return 1;
}
async function cmdModels(config, flags, logger) {
    const only = normalizeRegion(flagString(flags, 'region'));
    const stacks = createStacks(config, logger);
    const json = flagBool(flags, 'json');
    if (flagBool(flags, 'ids')) {
        for (const region of REGIONS){
            if (only !== undefined && region !== only) continue;
            if (config.regions[region].enabled === false) continue;
            let accounts;
            try {
                accounts = await stacks[region].accounts();
            } catch  {
                accounts = [];
            }
            if (accounts.length === 0) continue;
            await stacks[region].ensureCatalog(flagBool(flags, 'refresh'));
            for (const model of stacks[region].models()){
                print(region === 'global' ? `global/${model.id}` : model.id);
            }
        }
        return 0;
    }
    const out = [];
    for (const region of REGIONS){
        if (only !== undefined && region !== only) continue;
        let accounts;
        try {
            accounts = await stacks[region].accounts();
        } catch  {
            accounts = [];
        }
        if (accounts.length === 0) {
            if (!json) print(`[${region}] 没有已登录的账号（请运行 qoder-connect-workbuddy login --region ${region}，或在 WorkBuddy 设置面板「账号」中点击「+ 登录多账号」）`);
            continue;
        }
        await stacks[region].ensureCatalog(flagBool(flags, 'refresh'));
        const models = stacks[region].models();
        if (json) {
            for (const model of models)out.push({
                ...model,
                gatewayId: region === 'global' ? `global/${model.id}` : model.id
            });
            continue;
        }
        print(`[${region}] ${accounts.length} 个账号 · ${models.length} 个模型 · 目录${stacks[region].catalogIsLive() ? '实时' : '回退静态快照'}`);
        const rows = [
            [
                'Model ID',
                '显示名称',
                '倍率',
                '上下文',
                '图片',
                '工具'
            ]
        ];
        for (const model of models){
            rows.push([
                region === 'global' ? `global/${model.id}` : model.id,
                model.name,
                model.creditMultiplier === undefined ? '-' : `x${model.creditMultiplier}`,
                formatContextWindow(model.contextWindow),
                model.supportsImages ? 'yes' : 'no',
                model.supportsToolCall ? 'yes' : 'no'
            ]);
        }
        print(table(rows));
        print('');
    }
    if (json) printJson({
        models: out
    });
    return 0;
}
async function cmdCredits(config, flags, logger) {
    const rows = await readAllCredits(config, createStacks(config, logger), flagString(flags, 'region'));
    if (flagBool(flags, 'json')) {
        printJson({
            accounts: rows
        });
        return 0;
    }
    if (rows.length === 0) {
        print('没有已登录的 WorkBuddy 账号。');
        return 0;
    }
    const lines = [
        [
            '区域',
            '账号',
            '剩余积分',
            '3天内到期',
            '套餐数',
            '备注'
        ]
    ];
    for (const row of rows){
        lines.push([
            row.region,
            row.name || row.accountId.slice(0, 8),
            row.credits === undefined ? '-' : String(Math.round(row.credits.total * 100) / 100),
            row.credits === undefined ? '-' : String(Math.round(row.credits.expiringSoon * 100) / 100),
            row.credits === undefined ? '-' : String(row.credits.packages.length),
            row.error ?? (row.selected ? '当前使用' : '')
        ]);
    }
    print(table(lines));
    return 0;
}
async function cmdAccounts(config, flags, logger) {
    const only = normalizeRegion(flagString(flags, 'region'));
    const stacks = createStacks(config, logger);
    const out = [];
    let found = 0;
    for (const region of REGIONS){
        if (only !== undefined && region !== only) continue;
        let accounts;
        try {
            accounts = await stacks[region].accounts();
        } catch  {
            accounts = [];
        }
        found += accounts.length;
        for (const account of accounts){
            out.push({
                region,
                ...account,
                expiresAt: new Date(account.expiresAtMs).toISOString()
            });
        }
    }
    if (flagBool(flags, 'json')) {
        printJson({
            accounts: out
        });
        return 0;
    }
    if (out.length === 0) {
        print('没有已登录的 WorkBuddy 账号。');
        return 0;
    }
    const lines = [
        [
            '区域',
            '账号 ID',
            '名称',
            '来源',
            '归属',
            '域名',
            '企业',
            '选中'
        ]
    ];
    for (const row of out){
        lines.push([
            row.region,
            row.id,
            row.name || '-',
            row.owner === 'plugin' ? '插件登录' : '插件',
            row.owner ?? '-',
            row.domain,
            row.enterprise === true ? 'yes' : 'no',
            row.selected === true ? 'yes' : 'no'
        ]);
    }
    print(table(lines));
    return 0;
}
async function cmdLogin(flags) {
    const region = regionOfFlag(flags) ?? 'cn';
    const started = await oauthStart(region);
    if ('error' in started) {
        process.stderr.write(`could not start WorkBuddy sign-in: ${started.error}\n`);
        return 1;
    }
    print(`请在浏览器打开以下地址，用 WorkBuddy 账号完成登录（二维码/确认）：`);
    print(`  ${started.verificationUri}`);
    print(`等待确认中…（最多 ${Math.round(started.expiresIn / 60)} 分钟，Ctrl+C 取消）`);
    const deadline = Date.now() + started.expiresIn * 1000;
    while(Date.now() < deadline){
        const poll = await oauthPoll(started.loginId, region);
        if (poll.done) {
            if ('error' in poll) {
                process.stderr.write(`sign-in failed: ${poll.error}\n`);
                return 1;
            }
            const config = await loadConfig({
                ensureApiKey: true
            });
            const stacks = createStacks(config, loggerFor(true));
            const account = poll.account;
            const id = await stacks[region].store.addOAuthAccount({
                accessToken: account.accessToken,
                refreshToken: account.refreshToken,
                expiresAtMs: account.expiresAtMs,
                ...account.refreshExpiresAtMs === undefined ? {} : {
                    refreshExpiresAtMs: account.refreshExpiresAtMs
                },
                domain: account.domain,
                uid: account.uid,
                ...account.nickname === undefined ? {} : {
                    nickname: account.nickname
                },
                ...account.uin === undefined ? {} : {
                    uin: account.uin
                },
                ...account.enterpriseId === undefined ? {} : {
                    enterpriseId: account.enterpriseId
                },
                owner: 'plugin'
            }, 'plugin');
            config.regions[region] = {
                ...config.regions[region],
                accountId: id
            };
            await saveConfig(config);
            print(`登录成功：${account.nickname ?? account.uid}（账号 ${id.slice(0, 8)}…，区域 ${region}）`);
            print('提示：如网关正在运行，新账号会由网关自动重新读取配置生效。');
            return 0;
        }
        await new Promise((resolve)=>setTimeout(resolve, 2000));
    }
    process.stderr.write('sign-in timed out\n');
    return 1;
}
async function cmdLogout(config, flags) {
    const only = regionOfFlag(flags);
    const stacks = createStacks(config, loggerFor(true));
    for (const region of only === undefined ? REGIONS : [
        only
    ]){
        await stacks[region].store.logout();
        print(`已清除 ${region} 区域插件保存的登录凭据。`);
    }
    return 0;
}
async function cmdAsk(config, flags, positional, logger) {
    const prompt = positional.join(' ').trim();
    if (prompt === '') {
        process.stderr.write('usage: qoder-connect-workbuddy ask <prompt...> [--model id] [--region cn|global] [--system text]\n');
        return 2;
    }
    const params = {
        prompt
    };
    const model = flagString(flags, 'model');
    if (model !== undefined) params.model = model;
    const region = flagString(flags, 'region');
    if (region !== undefined) params.region = region;
    const system = flagString(flags, 'system');
    if (system !== undefined) params.system = system;
    const image = flagString(flags, 'image');
    if (image !== undefined) params.images = [
        image
    ];
    const effort = flagString(flags, 'effort');
    if (effort !== undefined) params.reasoning_effort = effort;
    const result = await ask(config, createStacks(config, logger), logger, params);
    if (flagBool(flags, 'json')) {
        printJson(result);
    } else {
        print(result.content);
        print('');
        print(`— ${result.region} · ${result.model} · ${result.account.name}${result.credits_consumed === undefined ? '' : ` · 消耗 ${result.credits_consumed} 积分`}`);
    }
    return 0;
}
async function cmdDoctor(config, flags, logger) {
    const stacks = createStacks(config, logger);
    const health = await checkGateway(config);
    const report = {
        version: VERSION,
        node: process.version,
        platform: process.platform,
        configPath: configPath(),
        gateway: {
            url: gatewayBaseUrl(config),
            running: health.running,
            pidFile: gatewayPidPath(),
            configured: {
                host: config.gateway.host,
                port: config.gateway.port,
                autoStart: config.gateway.autoStart
            }
        },
        config: {
            defaultRegion: config.defaultRegion,
            regions: {
                cn: {
                    enabled: config.regions.cn.enabled,
                    accountId: config.regions.cn.accountId ?? null
                },
                global: {
                    enabled: config.regions.global.enabled,
                    accountId: config.regions.global.accountId ?? null
                }
            },
            pool: config.pool,
            request: config.request
        },
        stacks: {
            cn: await stacks.cn.diagnose(),
            global: await stacks.global.diagnose()
        }
    };
    if (flagBool(flags, 'json')) {
        printJson(report);
    } else {
        print(`${PLUGIN_NAME} v${VERSION} · node ${process.version} · ${process.platform}`);
        print(`config      : ${configPath()}`);
        print(`gateway     : ${gatewayBaseUrl(config)} · ${health.running ? '运行中' : '未运行'}`);
        for (const region of REGIONS){
            const info = report.stacks[region];
            print(`[${region}] enabled=${String(info.enabled)} accounts=${info.accounts.length} models=${info.catalog.models} live=${String(info.catalog.live)}${info.catalog.lastError === null ? '' : ` lastError=${info.catalog.lastError}`}`);
        }
        print('');
        print('提示：以上报告不含任何令牌/密钥；`--json` 可输出完整结构用于排查。');
    }
    return 0;
}
async function cmdStatus(config, flags, logger) {
    const stacks = createStacks(config, logger);
    const health = await checkGateway(config);
    const report = {
        version: VERSION,
        gateway: {
            origin: gatewayBaseUrl(config).replace(/\/v1$/u, ''),
            baseUrl: gatewayBaseUrl(config),
            apiKey: flagBool(flags, 'show-key') ? config.gateway.apiKey : star(config.gateway.apiKey),
            running: health.running
        },
        regions: {}
    };
    for (const region of REGIONS){
        let accounts = [];
        try {
            accounts = await stacks[region].accounts();
        } catch  {
            accounts = [];
        }
        ;
        report['regions'][region] = {
            enabled: config.regions[region].enabled,
            selectedAccountId: config.regions[region].accountId ?? null,
            accounts: accounts.length
        };
    }
    if (flagBool(flags, 'json')) {
        printJson(report);
    } else {
        print(`${PLUGIN_NAME} v${VERSION}`);
        print(`网关    : ${gatewayBaseUrl(config)} · ${health.running ? '运行中' : '未运行'}`);
        print(`API Key : ${report['gateway'].apiKey}   (--show-key 显示完整密钥)`);
        const regions = report['regions'];
        for (const region of REGIONS){
            print(`[${region}] ${regions[region].enabled ? '已启用' : '已停用'} · ${regions[region].accounts} 个账号${regions[region].selectedAccountId === null ? '' : ` · 指定账号 ${regions[region].selectedAccountId.slice(0, 8)}…`}`);
        }
        print('');
        print('下一步：qoder-connect-workbuddy setup   # 打印粘贴到 Qoder 的自定义模型配置');
    }
    return 0;
}
async function cmdSetup(config, flags, logger) {
    const stacks = createStacks(config, logger);
    const modelIds = [];
    for (const region of REGIONS){
        if (config.regions[region].enabled === false) continue;
        try {
            if ((await stacks[region].accounts()).length === 0) continue;
        } catch  {
            continue;
        }
        await stacks[region].ensureCatalog();
        for (const model of stacks[region].models()){
            modelIds.push(region === 'global' ? `global/${model.id}` : model.id);
        }
    }
    if (flagBool(flags, 'json')) {
        printJson({
            provider: 'OpenAI Compatible',
            apiType: 'Chat Completions API',
            baseUrl: gatewayBaseUrl(config),
            apiKey: config.gateway.apiKey,
            modelIds
        });
    } else {
        print(setupBlock(config, modelIds));
    }
    return 0;
}
async function main(argv) {
    const homeIndex = argv.indexOf('--home');
    if (homeIndex !== -1 && argv[homeIndex + 1] !== undefined) {
        process.env['QODER_WORKBUDDY_HOME'] = argv[homeIndex + 1];
        argv = [
            ...argv.slice(0, homeIndex),
            ...argv.slice(homeIndex + 2)
        ];
    }
    const { positional, flags } = parseArgs(argv);
    const command = positional[0] ?? (flagBool(flags, 'version') || flagBool(flags, 'v') ? 'version' : flagBool(flags, 'help') || flagBool(flags, 'h') ? 'help' : '');
    const quiet = flagBool(flags, 'quiet') || flagBool(flags, 'q');
    const logger = loggerFor(quiet);
    const config = await loadConfig({
        ensureApiKey: command !== 'help' && command !== 'version'
    });
    switch(command){
        case 'version':
            {
                print(VERSION);
                return 0;
            }
        case 'help':
        case '':
            print([
                `${PLUGIN_NAME} v${VERSION} — use WorkBuddy (CN & global) models and credits from Qoder`,
                '',
                'Usage: qoder-connect-workbuddy <command> [options]',
                '',
                'Gateway',
                '  serve [--port N] [--quiet]         Run the local OpenAI-compatible gateway (foreground)',
                '  start                              Start the gateway in the background',
                '  stop                               Stop the background gateway',
                '  status [--json] [--show-key]       Overview: gateway, accounts, API key',
                '  setup [--json]                     Print the Qoder custom-model setup block',
                '  copy-key                           Copy the local gateway API key to the clipboard (masked confirmation only)',
                '',
                'WorkBuddy',
                '  accounts [--region cn|global] [--json]',
                '  use-account <id|auto> [--region cn|global]',
                '  login [--region cn|global]         Browser sign-in (OAuth), stored in the plugin vault',
                '  logout [--region cn|global]        Remove plugin-saved login credentials',
                '  models [--region cn|global] [--refresh] [--json] [--ids]',
                '  credits [--region cn|global] [--json]',
                '  ask <prompt...> [--model id] [--region r] [--system text] [--image path] [--effort high] [--json]',
                '  search <query...> [--mode fast|agentic] [--region r] [--json]',
                '  checkin [--region r] [--claim]',
                '  benefits [--region r] [--claim]',
                '  doctor [--json]',
                '  update [--check] [--force] [--dir <plugin dir>]  Check/install the latest GitHub Release in place',
                '',
                'Options: --home <dir>  override the plugin home (default ~/.qoder-connect-workbuddy)'
            ].join('\n'));
            return 0;
        case 'serve':
            return cmdServe(flags, quiet);
        case 'start':
            {
                const result = await ensureGateway(config, {
                    force: true,
                    waitMs: 20_000
                });
                if (result.running) {
                    print(`本地网关${result.started ? '已启动' : '已在运行'}：${result.baseUrl}`);
                    print(`API Key：${config.gateway.apiKey}`);
                    print('在 Qoder 中按 OpenAI Compatible / Chat Completions API 添加自定义模型；`qoder-connect-workbuddy setup` 可打印完整配置。');
                    return 0;
                }
                process.stderr.write(`${result.message ?? 'failed to start gateway'}\n`);
                return 1;
            }
        case 'ensure-gateway':
            {
                const result = await ensureGateway(config);
                if (!quiet) {
                    if (result.running) print(`本地网关${result.started ? '已启动' : '已在运行'}：${result.baseUrl}`);
                    else if (result.message !== undefined) process.stderr.write(`${result.message}\n`);
                }
                return 0;
            }
        case 'stop':
            {
                const result = await stopGateway(config);
                print(result.message);
                return result.stopped ? 0 : 1;
            }
        case 'status':
            return cmdStatus(config, flags, logger);
        case 'setup':
            return cmdSetup(config, flags, logger);
        case 'copy-key':
            return cmdCopyKey(config);
        case 'models':
            {
                return cmdModels(config, flags, logger);
            }
        case 'credits':
            return cmdCredits(config, flags, logger);
        case 'accounts':
            return cmdAccounts(config, flags, logger);
        case 'use-account':
            {
                const requested = positional[1];
                if (requested === undefined) {
                    process.stderr.write('usage: qoder-connect-workbuddy use-account <account-id|auto> [--region cn|global]\n');
                    return 2;
                }
                const result = await selectAccountCommand(config, regionOfFlag(flags), requested);
                print(result.selected === null ? `已清除 ${result.region} 区域的指定账号（恢复自动/账号池选择）。` : `已指定 ${result.region} 区域使用账号 ${result.selected.name || result.selected.id.slice(0, 8)}（${result.selected.id.slice(0, 8)}…）。`);
                return 0;
            }
        case 'login':
            return cmdLogin(flags);
        case 'logout':
            return cmdLogout(config, flags);
        case 'ask':
            return cmdAsk(config, flags, positional.slice(1), logger);
        case 'search':
            {
                const query = positional.slice(1).join(' ').trim();
                if (query === '') {
                    process.stderr.write('usage: qoder-connect-workbuddy search <query...> [--mode fast|agentic]\n');
                    return 2;
                }
                const modeFlag = flagString(flags, 'mode');
                const result = await webSearch(config, createStacks(config, logger), logger, {
                    query,
                    ...modeFlag === 'agentic' || modeFlag === 'fast' ? {
                        mode: modeFlag
                    } : {},
                    ...flagString(flags, 'region') === undefined ? {} : {
                        region: flagString(flags, 'region')
                    },
                    ...flagString(flags, 'max-results') === undefined ? {} : {
                        max_results: Number(flagString(flags, 'max-results'))
                    }
                });
                if (flagBool(flags, 'json')) {
                    printJson(result);
                } else {
                    if (result.content !== undefined) print(result.content);
                    for (const source of result.sources)print(`- ${source.title ?? ''} ${source.url}`);
                    if (result.content === undefined && result.sources.length === 0) print('(no results)');
                }
                return 0;
            }
        case 'checkin':
            {
                const rows = await checkin(config, createStacks(config, logger), {
                    ...regionOfFlag(flags) === undefined ? {} : {
                        region: regionOfFlag(flags)
                    },
                    ...flagBool(flags, 'claim') ? {
                        claim: true
                    } : {}
                });
                if (flagBool(flags, 'json')) {
                    printJson({
                        accounts: rows
                    });
                } else if (rows.length === 0) {
                    print('没有已登录的 WorkBuddy 账号。');
                } else {
                    for (const row of rows){
                        if (row.error !== undefined) {
                            print(`[${row.region}] ${row.name || row.accountId.slice(0, 8)}: ${row.error}`);
                            continue;
                        }
                        const status = row.status;
                        const claim = row.claim;
                        print(`[${row.region}] ${row.name || row.accountId.slice(0, 8)}: 今日${status?.todayCheckedIn === true ? '已签到' : '未签到'} · 连续 ${status?.streakDays ?? '-'} 天 · 每日 ${status?.dailyCredit ?? '-'} 积分${claim === undefined ? '' : ` · 已领取 ${claim.credit ?? '?'} 积分`}`);
                    }
                }
                return 0;
            }
        case 'benefits':
            {
                const rows = await benefits(config, createStacks(config, logger), {
                    ...regionOfFlag(flags) === undefined ? {} : {
                        region: regionOfFlag(flags)
                    },
                    ...flagBool(flags, 'claim') ? {
                        claim: true
                    } : {}
                });
                if (flagBool(flags, 'json')) {
                    printJson({
                        accounts: rows
                    });
                } else {
                    const list = rows;
                    for (const row of list){
                        if (row.error !== undefined) {
                            print(`[${row.region}] ${row.name || '?'}: ${row.error}`);
                            continue;
                        }
                        const items = (row.benefits ?? []).map((item)=>`${item.kind}${item.active && !item.claimed ? ' 可领取' : item.claimed ? ' 已领取' : ' 未开放'} (${item.creditNum} 积分)`);
                        print(`[${row.region}] ${row.name || '?'}: ${items.join('; ') || '无活动'}${row.claimed === undefined ? '' : ` · 已领取: ${row.claimed.join(', ')}`}`);
                    }
                }
                return 0;
            }
        case 'doctor':
            return cmdDoctor(config, flags, logger);
        case 'update':
            {
                const dirFlag = flags.get('dir');
                const targetDir = typeof dirFlag === 'string' && dirFlag !== '' ? dirFlag : undefined;
                if (flagBool(flags, 'check')) {
                    const check = await checkForUpdate({});
                    if (flagBool(flags, 'json')) {
                        printJson(check);
                        return check.ok ? 0 : 1;
                    }
                    if (!check.ok) {
                        print(`检查更新失败：${check.error ?? '未知错误'}`);
                        return 1;
                    }
                    print(check.hasUpdate ? `当前 v${check.currentVersion}，发现新版本 v${check.latestVersion}${check.releaseUrl === undefined ? '' : `（${check.releaseUrl}）`}` : `当前已是最新版本 v${check.currentVersion}`);
                    return 0;
                }
                const result = await runUpdate({
                    force: flagBool(flags, 'force'),
                    ...targetDir === undefined ? {} : {
                        targetDir
                    },
                    config
                });
                if (flagBool(flags, 'json')) {
                    printJson(result);
                    return result.ok ? 0 : 1;
                }
                print(result.message);
                if (result.updated) {
                    print('提示：请完全退出并重新打开 Qoder CN，让 MCP 服务器与设置面板加载新版本。');
                }
                return result.ok ? 0 : 1;
            }
        case 'mcp':
            return await runMcpCommand();
        default:
            process.stderr.write(`unknown command: ${command}\nRun: qoder-connect-workbuddy help\n`);
            return 2;
    }
}
async function runMcpCommand() {
    const { startMcpServer } = await import('./mcp.js');
    startMcpServer();
    return await new Promise(()=>undefined);
}
main(process.argv.slice(2)).then((code)=>{
    process.exitCode = code;
}, (error)=>{
    if (error instanceof OpError) {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
        return;
    }
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
});


//# sourceURL=cli.ts