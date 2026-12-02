# T3 Code Fork Guide (Cooool Agent / Orca Bot Collaboration + Antigravity Quota)

本仓库是基于 [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) 的个人 Fork，面向用户的产品展示名称已统一为 **Cooool Agent**。所有自定义逻辑与品牌配置都尽量隔离在独立目录中，上游文件仅保留极小接入点，内部渲染器 origin（`t3code://app`、`t3code-dev://app`）、内部包名与 CLI 命令名（`t3`）、环境变量前缀（`T3CODE_*`）以及对外部官方 `T3 Code` / `T3 Connect` 产品的精确名称引用均保持不变，方便持续无痛同步上游更新；同时外部 Deep Link 注册独立声明 `coooolagent://` / `coooolagent-dev://`（并兼容解析传入的 `t3code://` 与 `coooolagent://`；注：在 macOS/Linux/Windows 上，若官方 `T3 Code` 与 `Cooool Agent` 同时安装，系统外点 `t3code://` 链接仍由操作系统关联到对应已注册应用）。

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

- `packages/shared/src/fork/brand.json`：全仓唯一的品牌与隔离配置 JSON 单一事实来源（`appName`、`appShortName`、`appSuffixName`、`packageName`、`appId`、`devAppId`、`protocolScheme`、`devProtocolScheme`、`windowsNsisGuid`、`linuxWmClass`、`linuxDesktopEntryName`、`defaultBaseDirName`、`userDataDirNames` 等）。
- `packages/shared/src/fork/brand.ts`：读取 `brand.json` 并导出所有品牌常数与协议映射助手（`getForkExternalProtocolScheme`、`isSupportedExternalAppProtocol`、`mapProtocolSchemeUrl`）、打包隔离识别、路径规范化与官方 `~/.t3` 防误用守卫，以及模板阶段品牌替换（跳过官方下载/移动端与对端前缀文案，并保护 inline code 与德/瑞典语变体）（`@t3tools/shared/forkBrand`）。
- `packages/shared/src/fork/brandManifest.ts`：Web、桌面端与 CLI/Server 的构建期精确匹配品牌替换清单与共享插件构建器（`@t3tools/shared/forkBrandManifest`）。
- `packages/shared/src/fork/features.json` / `packages/shared/src/fork/features.ts`：全仓集中精简与可见性开关配置（`@t3tools/shared/forkFeatures`）：控制自动更新开关、遥测/反馈禁用、允许语言清单（`en` / `zh`，回退 `en`）、可见 AI 提供方（`antigravity` / `pi`）、可见代码托管平台（`github`）、隐藏独立任务平台/1Password/SSH 远程/T3 Connect 账号/Linux 入口等，单文件修改重构建即可恢复任意项。
- `fork/deleted-paths.txt`：本 Fork 整块删除目录/文件清单，配合 `fork/sync-upstream.sh` 在 rebase/merge 同步上游时自动解冲突并清理上游新增同名路径。
- `apps/web/src/fork/ForkBrandWordmark.tsx`：`SidebarChrome` 与 `standalone-page` 共用的品牌字标组件。
- `apps/web/src/fork/gtReactBrandShim.tsx`：对 `gt-react`（`useGT`、`useMessages`、`<T>`）做 `WeakMap` 稳定引用与 `_renderPreparedT` 管线包装，确保英文与非英文缺失 key 回退英文 JSX 时均仅在插值/回退前替换静态模板，绝不改写 `<Var>`、`<code>`、链接 `href` 与官方文案条目。
- `apps/web/src/fork/forkBrandVitePlugin.ts`：单插件统一处理 HTML 标题与启动屏、`manifest.webmanifest`、构建期 Exact-Match 文案替换校验与 `gt-react` 代理。
- `apps/desktop/src/fork/desktopBrandPlugin.ts` / `apps/server/src/fork/serverBrandPlugin.ts`：Rolldown（`vp pack`）构建期桌面端与 CLI/Server（含 `--help` 与 OAuth 回调页）直出文案替换与校验插件。
- `apps/desktop/src/fork/keychainMigration.ts`：旧 mock-keychain（`peanuts`）及历史 Fork Keychain 加密目录与 Saved Environment Bearer Token 迁移恢复逻辑（不碰官方 `t3code Safe Storage`）。
- `fork/launch-desktop.sh`：读取 `packages/shared/src/fork/brand.json`，支持 `--app` / `COOOOL_AGENT_APP` 指定包与规范化架构（`arm64`/`x64`/`mac`）查找，通过 `realpath` 祖先链彻底解析符号链接以防落入 `~/.t3`，严格校验并真监听探测可用端口（`127.0.0.1` / `0.0.0.0` / `::`，支持启动失败顺延重试），以独立持久 Keychain 启动打包后的 `Cooool Agent`。
- `apps/server/src/bot-collab/`：Bot 协作核心引擎（SQLite 状态机与事件持久化、任务依赖图、git worktree 自动派生、跨 provider/model 派单、看门狗超时检测、MCP 工具注入、HTTP + SSE 接口）
- `apps/web/src/bot-collab/`：Web 端 Bot 协作侧滑面板（实时任务列表、工人状态、提问回复、决策关卡批准/驳回）
- `apps/server/src/fork/antigravityQuota.ts`：恢复的 Antigravity（`agy`）剩余额度读取与缓存包装器
- `fork/sync-upstream.sh`：一键同步上游脚本（读取 `fork/deleted-paths.txt` 自动清理已删路径并解冲突）

## 3. 上游原文件接入点

### 3.1 Bot 协作与 Antigravity 额度接入点（共 5 处）

1. `apps/server/src/server.ts`：在 `layerMakeRoutes` 挂载 Bot 协作 HTTP/SSE 路由，并在 `layerMakeServer` 提供 `BotCollabServer.layer`。
2. `apps/server/src/mcp/McpHttpServer.ts`：在 `layerTools` 中注册 `BotCollabMcp.BotCollabToolkit` / `BotCollabMcp.handlersLayer`。
3. `apps/web/src/components/sidebar/SidebarChrome.tsx`：在 `SidebarUtilityMenu` 中放置 `<BotCollabLauncher />` 入口按钮与面板。
4. `apps/server/src/provider/Drivers/AntigravityDriver.ts`：在 `AntigravityDriver.create` 返回前通过 `withAntigravityQuota(...)` 挂载 `agy` 额度探测。
5. `packages/contracts/src/settings.ts`：新增 Antigravity 额度展示开关字段。

### 3.2 「Cooool Agent」品牌展示、打包隔离、Deep Link 与 Keychain 兼容接入点（36 个上游源码文件 + 3 个既有单测适配；全 Fork 累计修改 43 个上游文件）

通过构建期插件收敛了原先分散在 Web / Desktop / Server CLI 中的展示文案硬编码改动，同步上游如遇冲突仅需关注以下接入点（未修改任何翻译 JSON、`index.html`、`manifest.webmanifest`、DMG `.svg` 与 `installer.nsh` 源文件）：

- **构建期收敛与公共出口（12 处）**：
  1. `packages/shared/package.json`：导出 `./forkBrand` 与 `./forkBrandManifest`。
  2. `packages/client-runtime/src/connection/diagnosis.ts`：诊断报告抬头接入 `FORK_APP_NAME`。
  3. `packages/client-runtime/src/state/peerPairingCode.ts`：跨设备配对标签接入 `FORK_APP_NAME`。
  4. `packages/shared/src/providerAuthReturnUrl.ts` / `5. codexAuthHandoff.ts` / `6. remote.ts` / `7. promptLinks.ts`：同时接受 `t3code://` 与 `coooolagent://`（及对应 `-dev`），Fork 主动发起的认证/跳转链路切至 `coooolagent://`（或 `coooolagent-dev://`）。
  5. `knip.jsonc`：保留动态 `resolveId` 挂载的 `src/fork/gtReactBrandShim.tsx!` 入口白名单。
  6. `apps/web/vite.config.ts` / `10. apps/server/vite.config.ts`：分别接入 `forkBrandVitePlugin(...)` 与 `serverBrandPlugin()`。
  7. `apps/web/src/branding.ts`：`APP_BASE_NAME` 接入 `FORK_APP_NAME`，沿用上游 `formatAppDisplayName` 渠道格式。
  8. `apps/web/src/i18n/initializeI18n.ts` / `apps/web/src/i18n/messages.ts`：语言包稀疏替换与插值前模板替换（`3260726e13a6882b`、`34ccbdf619b83be3` 等官方条目保持原名）。
  9. `apps/web/src/components/sidebar/SidebarChrome.tsx` / `apps/web/src/components/ui/standalone-page.tsx`：复用 `<ForkBrandWordmark />`。
  10. `apps/web/src/components/settings/CodexSetupSection.tsx` / `apps/web/src/components/promptLinks/HostedPromptLinkLanding.tsx`：Fork 下发浏览器回跳与提示词 Deep Link 使用 `coooolagent://`（`coooolagent-dev://`）。
- **桌面端打包、运行隔离与 Keychain 迁移（17 处）**： 15. `apps/desktop/package.json`：`productName` 设为 `"Cooool Agent"`。 16. `apps/desktop/vite.config.ts`：在主进程与 worker `vp pack` 入口接入 `desktopBrandPlugin()`。 17. `apps/desktop/scripts/electron-launcher.mjs`：从 `brand.json` 读取展示名、Bundle ID、权限描述与 `coooolagent` / `coooolagent-dev` URL scheme。 18. `apps/desktop/src/electron/ElectronApp.ts`：读取 `package.json.name === "cooool-agent"` / `.app` 路径识别 `isForkPackaged`。 19. `apps/desktop/src/app/DesktopApp.ts`：macOS / Windows Fork 包启动时注册 `coooolagent://` 为默认协议客户端。 20. `apps/desktop/src/app/DesktopClerk.ts` / `21. DesktopLifecycle.ts`：接收 `coooolagent://app/...` 后映射回内部 `t3code://app/...` 渲染器 origin，并在重启时过滤两种 scheme 参数。 22. `apps/desktop/src/app/DesktopEnvironment.ts` / `23. DesktopStatePaths.ts` / `24. DesktopUserData.ts`：隔离 `baseDir`（`~/.t3-cooool-agent`）、拒绝 `~/.t3`、独立 `userData`（`cooool-agent-v2` / `cooool-agent-dev`）、`appUserModelId` 与 `linuxDesktopEntryName`。 25. `apps/desktop/src/app/DesktopEarlyElectronStartup.ts` / `26. DesktopPreReadyPlatform.ts` / `27. DesktopLinuxUrlHandler.ts`：写独立 `.desktop` / 图标，并将系统 scheme 关联到 `coooolagent://`（不抢官方 `t3code://`）。 28. `apps/desktop/src/app/DesktopAppIdentity.ts`：保留上游 `app.setName("T3 Code <stage>")` 以维持 User-Agent 与现有安装身份不变。 29. `apps/desktop/src/app/DesktopLegacyLocalStorage.ts`：开发态、Fork 打包态或非 `~/.t3` 隔离目录时跳过官方 V1 Local Storage 首次导入。 30. `apps/desktop/src/app/DesktopConnectionCatalogStore.ts` / `31. apps/desktop/src/settings/DesktopSavedEnvironments.ts`：主 Keychain 解密失败时分别通过 `tryRecoverLegacyForkEncryptedCatalog` / `tryRecoverLegacyForkEncryptedSecret` 兼容恢复并重加密，彻底失效时降级跳过而不阻断启动。 32. `apps/desktop/src/i18n/messages.ts`：模板插值前替换与稀疏翻译目录替换。 33. `scripts/build-desktop-artifact.ts`：写入独立 `appId`、`package.json.name`（`cooool-agent` -> 独立 Keychain `"cooool-agent Safe Storage"`，并由 `electron-builder` 自动推导 `updaterCacheDirName = "cooool-agent-updater"`）与系统 `coooolagent://` scheme；构建阶段动态改写暂存 DMG SVG、`installer.nsh` 与 Linux metainfo；产出 `release/desktop-artifact.json`。
- **既有单元测试预期适配（3 处，仅更新品牌展示预期，保留所有不变量）**：
  `DesktopAppIdentity.test.ts`、`DesktopPreReadyPlatform.test.ts`、`scripts/build-desktop-artifact.test.ts`。

### 3.3 精简改造接入点（由 `packages/shared/src/fork/features.json` 集中驱动）

- **版本更新禁用与入口隐藏**：`DesktopUpdatePolicy.ts`、`DesktopUpdates.ts`、`DesktopApplicationMenu.ts`、`appInit.tsx`、`SidebarChrome.tsx`、`SidebarProviderUpdatePill.tsx`、`SettingsPanels.tsx`、`ConnectionsSettings.tsx`、`settingsSearch.ts`。
- **遥测 / OTLP / 中继追踪 / Feedback 彻底关闭与清零**：移除 `AnalyticsService.ts` 默认官方 key 与 `ingest.t3.codes`，并通过 `otelEnvironment.ts`、`apps/server/src/cloud/publicConfig.ts`、`apps/web/src/cloud/publicConfig.ts`、`scripts/lib/public-config.ts`、`clientTracing.ts`、`ServerEnvironment.ts`、`server.ts`、`McpHttpServer.ts` 在构建期与运行期关死；UI 隐藏见 `DiagnosticsSettings.tsx`、`LabsSettingsPanel.tsx`、`WelcomePage.tsx`、`SettingsPanels.tsx`。
- **多语言精简**：全仓仅保留 `en` / `zh`（含 `apps/web`、`apps/desktop` 与 `packages/client-runtime/src/locales.ts`），其余语言文件与元数据已彻底删除。
- **能力 / 提供方 / 托管平台可见性隐藏**：`providerInstances.ts`、`modelSelection.ts`、`ProviderSettingsPanel.tsx`、`AddProviderInstanceDialog.tsx`、`WelcomePage.tsx`、`packages/client-runtime/src/operations/projects.ts`、`SourceControlSettings.tsx`、`IssueTrackerSettings.tsx`、`GitActionsControl.tsx`、`CommandPalette.tsx`、`ConnectionsSettings.tsx`、`AddEnvironmentDialog.tsx`、`DeviceSourcesSettings.tsx`、`LabsSettingsPanel.tsx`、`SettingsSidebarNav.tsx`、`SecretSourceInput.tsx`、`SecretRequestCard.tsx`、`CloudVoiceConfiguration.tsx`、`useAvailableSettingsSearchItems.ts`、`settingsSearch.ts`。
- **审查后补强**：`apps/server/src/fork/settingsLocks.ts` 经 `serverSettings.ts` 一处接入，自动更新关闭时强制关掉提供方版本检查与远程模型清单拉取；`server.ts` 与 `AgentAwarenessRelay.ts` 在隐藏官方账号/中继时不再恢复旧隧道、不再发布会话活动；`pairingUrls.ts` 让配对二维码始终直连本机、不经官方网页（请在手机 App 内扫码）；`modelSelection.ts` 只对回退选择应用提供方隐藏，已保存的文字生成模型照常解析。
- **手机端（`apps/mobile`）策略**：本仓已移除 `apps/mobile` 源码、移动端专属脚本与补丁，但完整保留服务端局域网配对、已授权客户端、Tailscale HTTPS 直连与官方手机 App 协议兼容。

### 3.4 已整块删除的独立上游模块（配合 `fork/deleted-paths.txt`）

- `.repos/`（参考资料库）
- `apps/marketing/`（官网/营销站，已同步清理 `package.json`、`knip.jsonc`、`fork/fast-build.mjs`）
- `apps/mobile/` 与移动端专属脚本/补丁（已同步清理 `pnpm-workspace.yaml`、`package.json`、`knip.jsonc`、`vite.config.ts`、`scripts/check-changed.ts`、`scripts/i18n-check.ts` 等）
- `.task-cache.json`（上游远程任务缓存地址）
- `infra/`（`infra/relay`、`infra/task-cache` 中继与缓存服务）
- `evals/`（评测集）
- `.coderabbit.config.ts`、`.devcontainer/`、`.cursor/`、`.macroscope/`、`packaging/`（Arch AUR）
- `.github/` 下的上游 CI 流水线、Actions、Issue/PR 模板与分诊机器人脚本（仅保留 `scripts/check-changed.ts` 依赖的 `.github/scripts/ci-changes.cjs` / `.d.cts`）

## 4. Bot 协作协议工具（MCP）

所有协议工具均通过 T3 Code 既有 MCP 服务暴露（含 `tool_search` / `tool_call` 与直接 MCP 调用）：

- `bot_dispatch`：队长派单，支持 `dependsOn` 任务依赖图校验、无环检查、`gateId` 关卡绑定、跨 `providerInstanceId`/`driverKind`/`model` 与选项保留、自动继承/限制模式与 `linkOrigin`；写任务直接在仓库 `main` 上按仓库串行排队执行（调研/审查可并行），启动前持久化捕获主人未提交文件基线以防误提。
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
