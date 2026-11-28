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

- `packages/shared/src/fork/brand.ts`：集中定义品牌常量（`FORK_APP_NAME = "Cooool Agent"`、`FORK_PACKAGE_NAME = "cooool-agent"`、`FORK_APP_ID = "com.cooool.agent"`、`FORK_DEFAULT_BASE_DIR_NAME = ".t3-cooool-agent"` 等）、打包隔离识别、路径规范化与官方 `~/.t3` 防误用守卫，以及模板阶段品牌替换（跳过官方下载/移动端链接并保护 inline code 与德/瑞典语变体）（`@t3tools/shared/forkBrand`）。
- `packages/shared/src/fork/brandManifest.ts`：Web 与桌面端的构建期精确匹配品牌替换清单与校验器（`@t3tools/shared/forkBrandManifest`）。
- `apps/web/src/fork/ForkBrandWordmark.tsx`：`SidebarChrome` 与 `standalone-page` 共用的品牌字标组件。
- `apps/web/src/fork/gtReactBrandShim.tsx`：对 `gt-react`（`useGT`、`useMessages`、`<T>`）做 `WeakMap` 稳定引用包装，仅在插值前修改静态英文/回退模板，绝不改写 `<Var>`、`<code>`、链接 `href` 与用户输入/变量值。
- `apps/web/src/fork/forkBrandVitePlugin.ts`：单插件统一处理 HTML 标题与启动屏、`manifest.webmanifest`、构建期 Exact-Match 文案替换校验与 `gt-react` 代理。
- `apps/desktop/src/fork/desktopBrandPlugin.ts`：Rolldown 构建期桌面端直出文案替换与校验插件。
- `apps/desktop/src/fork/keychainMigration.ts`：旧 mock-keychain（`peanuts`）及历史 Fork Keychain 加密目录迁移恢复逻辑（不碰官方 `t3code Safe Storage`）。
- `fork/launch-desktop.sh`：读取 `release/desktop-artifact.json`（自动适配渠道包名），规范化并校验 `T3CODE_HOME`（拒绝 `~/.t3`）、不传 `--use-mock-keychain`，使用独立持久化 Keychain 与端口并存启动打包后的 `Cooool Agent`。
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

### 3.2 「Cooool Agent」品牌展示、打包隔离与 Keychain 兼容接入点（23 个上游源码文件 + 3 个既有单测适配）

通过构建期插件收敛了原先分散在 18 个 Web / Desktop 文件中的展示文案硬编码改动（已全部还原为干净上游版本），同步上游如遇冲突仅需关注以下接入点（未修改任何翻译 JSON 文件、`index.html`、`manifest.webmanifest` 与直出展示组件）：

- **构建期收敛与公共出口（10 处）**：
  1. `packages/shared/package.json`：导出 `./forkBrand` 与 `./forkBrandManifest`。
  2. `packages/client-runtime/src/connection/diagnosis.ts`：诊断报告抬头接入 `FORK_APP_NAME`。
  3. `packages/client-runtime/src/state/peerPairingCode.ts`：跨设备配对标签接入 `FORK_APP_NAME`。
  4. `knip.jsonc`：保留动态 `resolveId` 挂载的 `src/fork/gtReactBrandShim.tsx!` 入口白名单。
  5. `apps/web/vite.config.ts`：注册 `forkBrandVitePlugin(...)`（仅非 Vitest dev/build 生效）。
  6. `apps/web/src/branding.ts`：`APP_BASE_NAME` 接入 `FORK_APP_NAME`，沿用上游 `formatAppDisplayName` 渠道格式。
  7. `apps/web/src/i18n/initializeI18n.ts`：语言包加载时稀疏替换品牌并保护官方下载/移动端条目。
  8. `apps/web/src/i18n/messages.ts`：`m()` 仅在插值前替换模板，不改变量与官方链接文案（Vitest 下保持上游行为）。
  9. `apps/web/src/components/sidebar/SidebarChrome.tsx`：复用 `<ForkBrandWordmark />`。
  10. `apps/web/src/components/ui/standalone-page.tsx`：复用 `<ForkBrandWordmark size="lg" />`。
- **桌面端打包、运行隔离与 Keychain 迁移（13 处）**：
  11. `apps/desktop/package.json`：`productName` 设为 `"Cooool Agent"`。
  12. `apps/desktop/vite.config.ts`：在主进程与 worker `vp pack` 入口接入 `desktopBrandPlugin()`。
  13. `apps/desktop/src/electron/ElectronApp.ts`：读取 `package.json.name === "cooool-agent"` / `.app` 路径识别 `isForkPackaged`。
  14. `apps/desktop/src/app/DesktopEnvironment.ts`：`APP_BASE_NAME` 接入 `FORK_APP_NAME`，按 `isForkPackaged` 分配独立 `appUserModelId`、`linuxDesktopEntryName` 与隔离 `baseDir`。
  15. `apps/desktop/src/app/DesktopStatePaths.ts`：统一展开 `~` 并规范化绝对路径，Fork 包默认使用 `~/.t3-cooool-agent` 并拒绝 `~/.t3`。
  16. `apps/desktop/src/app/DesktopUserData.ts`：规范化比较 `baseDir`（消除尾斜杠差异），Fork 默认持久化包使用独立 `cooool-agent-v2` / `cooool-agent-dev`（直接双击启动也可并存），拒绝回落官方目录。
  17. `apps/desktop/src/app/DesktopEarlyElectronStartup.ts` / 18. `DesktopPreReadyPlatform.ts` / 19. `DesktopLinuxUrlHandler.ts`：向 Linux 预初始化传递 `isForkPackaged`，写独立 `.desktop` / 图标并跳过 `t3code://` 系统 URL scheme 注册。
  20. `apps/desktop/src/app/DesktopAppIdentity.ts`：保留上游 `app.setName("T3 Code <stage>")` 以维持 User-Agent 与现有安装身份不变。
  21. `apps/desktop/src/app/DesktopConnectionCatalogStore.ts`：当主 Keychain 解密失败时触发 `tryRecoverLegacyForkEncryptedCatalog` 并用当前密钥重加密落盘。
  22. `apps/desktop/src/i18n/messages.ts`：模板插值前替换与稀疏翻译目录替换。
  23. `scripts/build-desktop-artifact.ts`：写入独立 `appId`（`com.cooool.agent`）与 `package.json.name`（`cooool-agent` -> 独立 Keychain `"cooool-agent Safe Storage"`），移除系统 `t3code://` scheme 声明，保持原发布渠道与 `T3-Code-*`/`t3code` 产物命名，生成独立 Linux metainfo、Windows NSIS 标识并产出 `release/desktop-artifact.json`。
- **既有单元测试预期适配（3 处，仅更新品牌展示预期，保留所有不变量）**：
  `DesktopAppIdentity.test.ts`、`DesktopPreReadyPlatform.test.ts`、`scripts/build-desktop-artifact.test.ts`。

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
