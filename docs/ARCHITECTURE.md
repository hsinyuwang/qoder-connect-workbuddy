# 架构说明（v0.3.0 重构后）

## 分层

```text
Qoder CN / Qoder Desktop / CLI
        │
        ├── MCP stdio 服务器        src/mcp.ts       （协议协商、工具注册、App-only 面板工具）
        ├── 本地 OpenAI 兼容网关    src/gateway.ts   （/v1/*、/health、/stats、/cooldowns/clear）
        └── 命令行入口              src/cli.ts
                │
                ▼
        ┌─────────────────────────────────────────────┐
        │ 面板门面  src/panel.ts（re-export）           │
        │  ├─ panel/types.ts      类型与资源常量        │
        │  ├─ panel/utils.ts      纯函数（探测合并等）  │
        │  ├─ panel/snapshot.ts   只读快照             │
        │  ├─ panel/set.ts        白名单配置保存       │
        │  └─ panel/actions.ts    面板动作（探测/刷新/登录/更新）│
        └─────────────────────────────────────────────┘
                │
                ▼
        领域服务
        ├─ ops.ts            高层操作（ask / search / credits / checkin / benefits / media）
        ├─ stack.ts          单区域运行栈（账号池排序、故障转移、模型目录、统计探针）
        ├─ auth.ts           插件凭据库（vault、续期、设备身份绑定）
        ├─ upstream.ts       WorkBuddy 上游协议客户端（唯一出网点）
        ├─ catalog.ts       模型目录（静态兜底 + 实时缓存）
        ├─ automation.ts    当日任务（签到 / 成长 / 后台续期）
        ├─ gateway.ts       本地 HTTP 服务 + 账号调度 + 统计接口
        ├─ mcp.ts           MCP 工具定义与调用转发
        ├─ updater.ts       GitHub Releases 原地更新
        └─ cli.ts           终端命令
                │
                ▼
        基础设施（统一约定）
        ├─ errors.ts        OpError + 错误载荷 helpers
        ├─ constants.ts     时间/阈值/默认值集中定义
        ├─ prompts.ts       所有面向模型的提示词/工具描述（唯一来源）
        ├─ probe-store.ts   account-probes.json（探测/签到状态）
        ├─ stats-store.ts   usage-stats.json（请求/积分计数）
        ├─ catalog-store.ts catalog-cache.json（实时目录缓存）
        └─ host-peers.ts    原子写、跨进程文件锁、家目录
```

## 编码约定

- **分层**：传输层（MCP/HTTP/CLI/面板）只负责参数校验与结果渲染；业务逻辑下沉到 `ops` / `stack` / 领域服务；`upstream.ts` 是唯一上游网络出口。
- **错误**：统一抛/返 `OpError(message, code, status)`（`src/errors.ts`）；MCP/HTTP 传输层映射 `code`，不要靠匹配错误消息文本。
- **常量**：新增超时、TTL、间隔等行为常数放到 `src/constants.ts`，禁止散落魔法数。
- **持久化文件**：`~/.qoder-connect-workbuddy/` 下每个文件单一职责（配置、vault、探测、统计、目录缓存、自动化状态），跨进程修改必须用 `withFileLock` + `writeFileAtomic`，绝不写入明文令牌。
- **配置 Schema v2**：`version: 2`，池与自动任务开关全部按区域存放在 `regions.<cn|global>`（`pool`、`autoCheckin`、`growthRedeem`、`growthActivity`、`refreshCredentials`）。旧的顶层 `pool` / `accounts` 字段不再读取，也不再提供迁移。
- **提示词**：所有面向模型的文案集中在 `src/prompts.ts`；技能与斜杠命令遵循 `docs/PROMPT_STYLE.md`。
- **测试**：`tests/*.test.ts`（`node:test`），使用假上游/假凭据库，并在隔离家目录运行；新增行为必须带回归测试。

## 配置（config.json v2）

```json
{
  "version": 2,
  "gateway": { "host": "127.0.0.1", "port": 17890, "apiKey": "wbw-…", "autoStart": true },
  "defaultRegion": "auto",
  "regions": {
    "cn": {
      "enabled": true,
      "pool": { "enabled": true, "creditFloor": 0, "mode": "auto" },
      "autoCheckin": false,
      "growthRedeem": false,
      "growthActivity": false,
      "refreshCredentials": true
    },
    "global": { "enabled": true, "pool": { "enabled": true, "creditFloor": 0, "mode": "auto" }, "autoCheckin": false, "growthRedeem": false, "growthActivity": false, "refreshCredentials": true }
  },
  "request": { "keepPromptLast": false, "channelPerturbation": "failure", "usageIdentity": false, "sessionTitleModel": false },
  "catalog": { "ttlMs": 600000 }
}
```
