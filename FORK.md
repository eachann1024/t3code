# T3 Code Fork Guide (Cooool Agent / Orca Bot Collaboration + Antigravity Quota)

本仓库是基于 [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) 的个人 Fork，面向用户的产品展示名称已统一为 **Cooool Agent**。所有自定义逻辑与品牌配置都尽量隔离在独立目录中，上游文件仅保留极小接入点，内部包名、协议名（`t3code://`）、环境变量前缀（`T3CODE_*`）与默认数据目录名（`~/.t3`、`t3code-v2`、`t3code-dev`）均保持不变，方便持续无痛同步上游更新。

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

## 2. 新增独立模块目录与脚本

- `packages/shared/src/fork/brand.ts`：集中定义品牌常量（`FORK_APP_NAME = "Cooool Agent"` 等）、显示名/Electron 名称解析以及运行时英文/多语言文案品牌替换辅助函数（`@t3tools/shared/forkBrand`）。
- `apps/web/src/fork/gtReactBrandShim.tsx`：对 `gt-react`（`useGT`、`useMessages`、`<T>`）做轻薄包装，在运行时将界面展示文案中的 `T3 Code` 替换为 `Cooool Agent`，避免改动上游 50+ 个 UI 组件与 20 个国际化 JSON 文案文件。
- `fork/launch-desktop.sh`：使用独立的 `T3CODE_HOME`（默认 `~/.t3-cooool-agent`）和独立端口（默认从 `14773` 起自动探测空闲端口）启动打包后的 `release/mac-arm64/Cooool Agent.app`，可与官方 T3 Code 并存运行而不冲突。
- `apps/server/src/bot-collab/`：Bot 协作核心引擎（SQLite 状态机与事件持久化、任务依赖图、git worktree 自动派生、跨 provider/model 派单、看门狗超时检测、MCP 工具注入、HTTP + SSE 接口）
- `apps/web/src/bot-collab/`：Web 端 Bot 协作侧滑面板（实时任务列表、工人状态、提问回复、决策关卡批准/驳回）
- `apps/server/src/fork/antigravityQuota.ts`：恢复的 Antigravity（`agy`）剩余额度读取与缓存包装器
- `fork/sync-upstream.sh`：一键同步上游脚本

## 3. 上游原文件接入点

### 3.1 Bot 协作与 Antigravity 额度接入点（共 5 处）

1. `apps/server/src/server.ts`：在 `layerMakeRoutes` 挂载 Bot 协作 HTTP/SSE 路由，并在 `layerMakeServer` 提供 `BotCollabServer.layer`。
2. `apps/server/src/mcp/McpHttpServer.ts`：在 `layerTools` 中注册 `BotCollabMcp.BotCollabToolkit` / `BotCollabMcp.handlersLayer`。
3. `apps/web/src/components/sidebar/SidebarChrome.tsx`：在 `SidebarUtilityMenu` 中放置 `<BotCollabLauncher />` 入口按钮与面板。
4. `apps/server/src/provider/Drivers/AntigravityDriver.ts`：在 `AntigravityDriver.create` 返回前通过 `withAntigravityQuota(...)` 挂载 `agy` 额度探测。
5. `packages/contracts/src/settings.ts`：新增 Antigravity 额度展示开关字段。

### 3.2 「Cooool Agent」品牌展示接入点（共 33 个上游文件，均为最小改动）

同步上游如遇冲突，均只需保留或合并以下最小接入点（未修改任何翻译 JSON 文件与绝大多数文案组件）：

- **集中配置与构建入口（11 处）**：
  1. `packages/shared/package.json`（+4/-0 行）：导出 `./forkBrand`。
  2. `apps/desktop/package.json`（+1/-1 行）：`productName` 设为 `"Cooool Agent"`。
  3. `apps/desktop/src/app/DesktopEnvironment.ts`（+3/-2 行）：`APP_BASE_NAME` 与 `displayName` 接入 `@t3tools/shared/forkBrand`。
  4. `apps/desktop/src/app/DesktopAppIdentity.ts`（+2/-1 行）：Electron `setName` 接入 `resolveForkElectronAppName`。
  5. `apps/desktop/src/app/DesktopUserData.ts`（+9/-0 行）：**仅在显式传入独立 `T3CODE_HOME`（不等于 `~/.t3`）时**，将 Electron `userData`（Chromium 配置与单实例锁）隔离到 `$T3CODE_HOME/electron-userdata`（或 `electron-dev`）；未传时完全保留上游默认目录 `t3code-v2` / `t3code-dev` 不变。保留此改动的唯一原因是：本机同时运行官方 T3 Code 桌面版时，若不随 `T3CODE_HOME` 隔离 `userData`，Fork 版会复用并覆盖官方版的 `~/Library/Application Support/t3code-v2` 目录并触发 Chromium 单实例锁冲突（导致无法并存启动）。
  6. `apps/desktop/scripts/electron-launcher.mjs`（+4/-3 行）：dev/prod macOS launcher 展示名称与权限说明文案。
  7. `scripts/build-desktop-artifact.ts`（+14/-22 行）：打包产品名、安装包产物名、macOS `Info.plist` 权限说明与协议展示名接入 `FORK_APP_NAME`。
  8. `apps/web/vite.config.ts`（+27/-2 行）：HTML 标题插件接入 `resolveForkAppDisplayName`，并加入 `forkGtReactBrandPlugin` 将 `gt-react` 重定向到 `src/fork/gtReactBrandShim.tsx`。
  9. `apps/web/src/branding.ts`（+4/-7 行）：Web 端 `APP_BASE_NAME` 与 `APP_DISPLAY_NAME` 接入 `@t3tools/shared/forkBrand`。
  10. `apps/web/src/branding.logic.ts`（+1/-1 行）：移除现仅内部使用的 `formatAppDisplayName` 外部导出以通过 `knip` 静态检查。
  11. `knip.jsonc`（+6/-1 行）：将 Vite 插件按路径加载的 `src/fork/gtReactBrandShim.tsx!` 加入 `apps/web` 入口白名单。
- **i18n 运行时总拦截点（3 处，免改 20 个翻译 JSON 与 50+ 组件）**： 12. `apps/desktop/src/i18n/messages.ts`（+6/-3 行）：`m()` 返回文本经过 `replaceUpstreamBrandName`。 13. `apps/web/src/i18n/messages.ts`（+6/-3 行）：Web `m()` 返回文本经过 `replaceUpstreamBrandName`。 14. `apps/web/src/i18n/initializeI18n.ts`（+2/-1 行）：非英语语言包加载时经过 `replaceUpstreamBrandInCatalog`。
- **HTML / PWA 清单与品牌字标组件（4 处）**： 15. `apps/web/index.html`（+3/-3 行）：页面默认 `<title>` 与启动屏无障碍标签。 16. `apps/web/public/manifest.webmanifest`（+2/-2 行）：`name` 与 `short_name`。 17. `apps/web/src/components/sidebar/SidebarChrome.tsx`（+7/-6 行）：侧边栏左上角字标从 T3 Code 改为 `Cooool Agent`。 18. `apps/web/src/components/ui/standalone-page.tsx`（+12/-6 行）：独立页页头字标改为 `Cooool Agent`。
- **未经过 `gt-react` / `m()` 的直出展示文案（15 处，每处仅 3–14 行变更）**： 19. `apps/desktop/src/permissions/MacPermissionHelper.ts`（+2/-1 行） 20. `apps/desktop/src/snapShot/SnapShotTransition.ts`（+2/-1 行） 21. `apps/desktop/src/backend/DesktopLocalEnvironmentAuth.ts`（+2/-1 行） 22. `apps/web/src/components/chat/TimelineAssistantRows.tsx`（+3/-2 行） 23. `apps/web/src/components/chat/turnDetailAnnouncement.ts`（+2/-1 行） 24. `apps/web/src/components/sidebar/UpdateEverythingDialog.tsx`（+3/-2 行） 25. `apps/web/src/components/settings/ThemePreviewCircles.tsx`（+2/-1 行） 26. `apps/web/src/components/settings/IntegrationsSettings.tsx`（+2/-1 行） 27. `apps/web/src/components/mcp/UseInAnotherAppDialog.tsx`（+2/-1 行） 28. `apps/web/src/connection/clientMetadata.ts`（+3/-2 行） 29. `apps/web/src/components/clerk/MobileClientsUserProfilePage.logic.ts`（+2/-1 行） 30. `apps/web/src/desktopAppActivation.ts`（+4/-3 行） 31. `apps/web/src/lib/bootError.ts`（+7/-7 行） 32. `packages/client-runtime/src/connection/diagnosis.ts`（+2/-1 行） 33. `packages/client-runtime/src/state/peerPairingCode.ts`（+2/-1 行）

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
