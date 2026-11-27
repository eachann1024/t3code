# T3 Code Fork Guide (Orca Bot Collaboration + Antigravity Quota)

本仓库是基于 [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) 的个人 Fork，所有自定义逻辑都尽量隔离在独立目录中，上游文件仅保留极小接入点，方便持续同步上游更新。

## 1. 远端与一键同步上游

- `upstream`: `https://github.com/pingdotgg/t3code.git`
- `origin`: `https://github.com/eachann1024/t3code.git`
- 开发分支：`main`

一条命令同步上游最新代码（默认使用 `rebase`，也支持 `--merge` 和 `--push`）：

```bash
./fork/sync-upstream.sh
# 或使用 merge：
./fork/sync-upstream.sh --merge
# 同步后顺便推送到 origin：
./fork/sync-upstream.sh --push
```

## 2. 新增独立模块目录

- `apps/server/src/bot-collab/`：Bot 协作核心引擎（SQLite 状态机与事件持久化、任务依赖图、git worktree 自动派生、跨 provider/model 派单、看门狗超时检测、MCP 工具注入、HTTP + SSE 接口）
- `apps/web/src/bot-collab/`：Web 端 Bot 协作侧滑面板（实时任务列表、工人状态、提问回复、决策关卡批准/驳回）
- `apps/server/src/fork/antigravityQuota.ts`：恢复的 Antigravity（`agy`）剩余额度读取与缓存包装器
- `fork/sync-upstream.sh`：一键同步上游脚本

## 3. 上游原文件接入点（共 4 处，均仅 1–6 行）

同步上游如遇冲突，只需留意以下 4 个最小接入点：

1. `apps/server/src/server.ts`：在 `layerMakeRoutes` 挂载 Bot 协作 HTTP/SSE 路由，并在 `layerMakeServer` 提供 `BotCollabServer.layer`。
2. `apps/server/src/mcp/McpHttpServer.ts`：在 `layerTools` 中注册 `BotCollabMcp.BotCollabToolkit` / `BotCollabMcp.handlersLayer`。
3. `apps/web/src/components/sidebar/SidebarChrome.tsx`：在 `SidebarUtilityMenu` 中放置 `<BotCollabLauncher />` 入口按钮与面板。
4. `apps/server/src/provider/Drivers/AntigravityDriver.ts`：在 `AntigravityDriver.create` 返回前通过 `withAntigravityQuota(...)` 挂载 `agy` 额度探测。

## 4. Bot 协作协议工具（MCP）

所有协议工具均通过 T3 Code 既有 MCP 服务暴露（含 `tool_search` / `tool_call` 与直接 MCP 调用）：

- `bot_dispatch`：队长派单，支持 `dependsOn` 任务依赖、`gateId` 关卡绑定、跨 `providerInstanceId`/`driverKind`/`model`、自动为每个工人创建独立 git worktree 并唤醒执行。
- `bot_ask`：工人向队长/用户提问，仅将当前工人置为 `waiting_reply` 并暂停，通知队长线程与 Web 面板。
- `bot_reply`：队长或用户回复提问，持久化回答并将工人切回 `running`、自动唤醒工人继续。
- `bot_worker_done`：工人提交完工报告（结果、摘要、改动文件），每个 dispatch 仅可提交一次；提交后自动推进下游无阻塞依赖任务并通知队长。
- `bot_gate`：创建或审批/驳回决策关卡；未批准前绑定该关卡的下游任务保持 `waiting_gate` 不执行。
- `bot_status`：查看当前 run/task/question/gate 全量状态。

状态持久化保存在服务器现有的 `statev2.sqlite`（新增 `bot_collab_*` 独立表），重启后自动恢复；看门狗会在工人长时间无新事件时自动标为 `stuck` 并提醒队长（可通过环境变量 `T3_FORK_BOT_WATCHDOG_MS` 调整阈值，默认 5 分钟）。

## 5. Antigravity（`agy`）剩余额度恢复说明

- 上游于 `96423cb5e2`（PR #43026）移除了读取 Google 内部接口 `cloudcode-pa.googleapis.com`（`retrieveUserQuotaSummary` / `fetchAvailableModels`）的逻辑，原因是 Google 告知外部客户端仅支持 ACP，直接调用内部接口可能导致账号被风控标记（而非接口不可用）。
- 本 Fork 将该读取逻辑完整恢复并隔离在 `apps/server/src/fork/antigravityQuota.ts`，且去除了对 `@napi-rs/keyring` 的强依赖（优先读取 `acp_token.json` / `antigravity-oauth-token`，macOS 回退 `security find-generic-password`）。
- 为降低风控风险，默认对成功读取做 60 秒内存缓存；如需关闭，可设置环境变量 `T3_FORK_AGY_QUOTA=0`。
