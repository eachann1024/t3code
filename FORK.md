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

- `bot_dispatch`：队长派单，支持 `dependsOn` 任务依赖图校验、无环检查、`gateId` 关卡绑定、跨 `providerInstanceId`/`driverKind`/`model` 与选项保留、自动继承/限制模式与 `linkOrigin`、自动为每个工人创建独立 git worktree 并唤醒执行。
- `bot_ask`：工人向队长/用户提问，仅将当前工人置为 `waiting_reply` 并暂停，通知队长线程与 Web 面板。
- `bot_reply`：队长或用户回复提问（仅限所属队长或已鉴权用户），持久化回答，等该工人待回答提问全部清空并等待其提问回合落定后合并投递并唤醒继续。
- `bot_worker_done`：工人提交完工报告（结果、摘要、改动文件），每个 dispatch 仅可提交一次且校验身份与状态；提交后自动推进下游无阻塞依赖任务并通知队长。
- `bot_gate`：创建、列表或审批/驳回决策关卡（仅限所属队长或已鉴权用户）；未批准前绑定该关卡的下游任务保持 `waiting_gate` 不执行。
- `bot_status`：查看当前队长线程所属 run/task/question/gate 状态（按调用方线程隔离）。
- `bot_cleanup`：安全回收已完成/失败任务对应的独立 git worktree（保留有未提交改动的 worktree）。

状态持久化与投递队列保存在服务器现有的 `statev2.sqlite`（`bot_collab_*` 独立表，含 `bot_collab_outbox` 与 `bot_collab_checkpoints`），崩溃/重启后可幂等恢复未完成派单、事件游标与待投递消息；看门狗按准备/等待审批/执行阶段区分阈值（默认 5 分钟，可通过环境变量 `T3_FORK_BOT_WATCHDOG_MS` 调整）并在二次核验后才标记 `stuck`；SSE 推送带单调版本去重并在会话失效时自动断开；Web 面板支持按所选环境路由（含 Bearer 与 DPoP 远端鉴权）。

## 5. Antigravity（`agy`）剩余额度恢复说明

- 上游于 `96423cb5e2`（PR #43026）移除了读取 Google 内部接口 `cloudcode-pa.googleapis.com`（`retrieveUserQuotaSummary` / `fetchAvailableModels`）的逻辑，原因是 Google 告知外部客户端仅支持 ACP，直接调用内部接口可能导致账号被风控标记（而非接口不可用）。
- 本 Fork 将该读取逻辑恢复并隔离在 `apps/server/src/fork/antigravityQuota.ts`，仅读取当前 profile 目录内隔离保存的 `acp_token.json` / `antigravity-oauth-token`（禁止回退全局 OS Keyring，避免跨账号串号），在登出或切换账号时递增代数使过期探测失效而不回写旧配额。
- 为降低风控风险，默认对成功读取做 60 秒内存缓存、对并发请求做 single-flight 合并，并在探测失败后启用 30 秒退避（手动刷新可跳过退避）；如需关闭，可在设置 → Antigravity 里关掉「Show remaining quota」开关（对上游 `packages/contracts/src/settings.ts` 新增一个字段，同步冲突时保留该字段即可），或设置环境变量 `T3_FORK_AGY_QUOTA=0`。
