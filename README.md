# Cooool Agent

Cooool Agent 是一个独立维护的本地桌面与 Web 编程 Agent 客户端（基于 `eachann1024/t3code`），支持多 Provider（Codex、Claude Code、Antigravity、Cursor、OpenCode 等）、多会话编排、Git 工作流、Issue/PR 集成与远程访问。

## 开发与构建

```bash
# 类型与代码检查（仅检查改动包）
vp run check:changed

# 构建并安装 macOS 桌面端（若 App 正在运行会自动暂存，退出后替换）
node fork/fast-build.mjs --target desktop-install
```

## 目录说明

- `apps/desktop`：Electron 桌面端壳与本地服务托管
- `apps/web`：React / Vite Web 前端界面
- `apps/server`：Node WebSocket 与事件溯源编排服务端
- `packages/`：共享契约、运行时、源码管理与工具包
- `fork/`：本地构建与桌面端安装脚本
