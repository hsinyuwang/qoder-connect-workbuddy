# 第三方开源声明（Third-Party Notices）

本项目（`qoder-connect-workbuddy`）把 WorkBuddy 接入 Qoder。核心的 WorkBuddy 接入模块
（凭据发现与刷新、上游协议、频道门控兜底、DSML 工具调用恢复、模型目录、账号池排序等）
**移植自 [`dsh-connect-workbuddy`](https://github.com/dingminhua/dsh-connect-workbuddy)**（MIT，
Copyright (c) 2026 LaoDing），并针对 Qoder 场景做了适配：

- `src/host-peers.ts`：家目录与锁文件改为 Qoder 插件自己的 `~/.qoder-connect-workbuddy`
  （可用 `QODER_WORKBUDDY_HOME` 覆盖），并移除了 DSH 宿主包的动态加载；
- `src/recovery-stream.ts`：从参考项目的 `src/shim.ts` 抽取 SSE 转发 / 工具调用恢复流，
  写入目标改为通用的 `SseSink`；
- `src/catalog.ts`、`src/upstream.ts`、`src/auth.ts` 等：基本逐字保留，便于跟随上游修复；
- `src/config.ts`、`src/stack.ts`、`src/gateway.ts`、`src/mcp.ts`、`src/ops.ts`、`src/cli.ts`、
  `src/daemon.ts` 与全部 Qoder 插件文件（`.qoder-plugin/`、`.mcp.json`、`skills/`、`commands/`、
  `hooks/`）为本项目新写。

## 上游项目中声明的参考来源

`dsh-connect-workbuddy` 自身又参考或移植了以下项目，其许可与归属随本声明一并保留：

| 项目 | 仓库 | 参考内容 | 许可证 |
| --- | --- | --- | --- |
| `dsh-connect-workbuddy` | <https://github.com/dingminhua/dsh-connect-workbuddy> | **代码移植来源**：凭据库、上游客户端、模型目录、账号池、频道门控、DSML 恢复、SSE 转发 | **MIT**（Copyright (c) 2026 LaoDing） |
| `dsh-workbuddy-connect` | <https://github.com/corrinehu/dsh-workbuddy-connect> | WorkBuddy 接入的完整参照：凭据发现、上游协议、shim、适配器、CLI（经 `dsh-connect-workbuddy` 转引） | **MIT**（Copyright (c) 2026 Corrine Hu） |
| `workbuddy2api` | <https://github.com/Sliverkiss/workbuddy2api> | WorkBuddy 上游协议（`copilot.tencent.com` 的 wire behavior）的参照实现（经转引） | **MIT** |
| `workbuddy2api`（DSML 解析器） | <https://github.com/hawklithm/workbuddy2api> | DSML 解析器的标签状态机、忽略区域判定与流式缓冲，移植为 `src/dsml-recovery.ts`（经转引） | **MIT**（Copyright (c) 2026 Mayer） |
| `dsh-connect-trae` | <https://github.com/dingminhua/dsh-connect-trae> | 模型目录与管理交互的参照（经转引） | **MIT**（Copyright (c) 2026 LaoDing） |

## 说明

- 本项目的 `src/` 保留上述文件的原始头部注释（包含 `@module dsh-connect-workbuddy/...` 与
  参考来源说明），以确保归属可追溯；`@module` 标签中的旧名不影响运行。
- 本项目与腾讯、WorkBuddy、CodeBuddy、阿里巴巴、Qoder 均无关联，未获其授权或认可。
- 第三方接入存在账号或功能受限、账号封禁等风险，详见 README 的「风险提示与免责声明」。
