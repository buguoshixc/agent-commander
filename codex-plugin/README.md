# Agent Commander（Codex 插件）

以总指挥官（Commander）模式在 OpenAI Codex 中调度外部编码 Agent：Codex 负责需求澄清、只读探索、任务拆解、Diff 审查与最终汇报，具体的编码、重构、调试、测试与命令执行通过 `commander` MCP 服务派发给 DSH、Qoder 桌面端/CLI、Claude Code、Codex、OpenCode、Gemini CLI 等 Worker；配合分级权限审批、Git Worktree 隔离、多节点工作流（DAG、Maker-Checker、Best-of-N Arena、Map-Reduce），并通过 `open_commander_panel` 启动受 Token 保护的 **Localhost Web Control Panel**。

本插件按需加载 `SKILL.md`，**不注入常驻规则文件**。

## 前置条件

- **Node.js 22+**：`commander` MCP 服务通过 `node` 启动随包分发的 `dist/server/index.mjs`。
- **Git**：Worktree 隔离、Diff 审查与合并需要。
- **OpenAI Codex**。
- 至少一个可用 Worker（未安装外部 Agent 时可关闭指挥模式，由 Codex 自己完成工作）。

## 安装

### 方式一：Release ZIP 解压后执行安装脚本（推荐，免 `npm install`）

从 [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest) 下载 `agent-commander-codex-<version>.zip`，解压到本地目录后直接运行零依赖安装脚本：

```bash
node scripts/install.mjs
```

默认会执行以下操作：

1. 将自包含插件复制到 `<codexHome>/plugins/agent-commander/`（默认 `<codexHome>` 为 `CODEX_HOME` 或 `~/.codex`）；
2. 安装 `skills/agent-commander/SKILL.md` 到 `<codexHome>/skills/agent-commander/SKILL.md`；
3. 在 `<codexHome>/config.toml` 中安全地合并（upsert）以下配置块，同时**完整保留所有已有注释、顶层键与其它 `[sections]`**：

   ```toml
   [mcp_servers.commander]
   command = "node"
   args = ["<CODEX_HOME>/plugins/agent-commander/dist/server/index.mjs", "--host=codex"]
   startup_timeout_sec = 30
   tool_timeout_sec = 180

   [mcp_servers.commander.env]
   NODE_USE_ENV_PROXY = "0"
   ```

   TOML 中的 JS 路径统一使用正斜杠（`/`），避免 Windows 路径转义问题；
4. **绝不改动 `<codexHome>/plugins/data/`**，升级不会丢失任务、工作流与用量数据。

常用参数：

```bash
node scripts/install.mjs --codex-home "/path/to/.codex"
node scripts/install.mjs --dry-run     # 只打印将写入的路径与 TOML 块，不落盘
node scripts/install.mjs --uninstall   # 从 config.toml 移除 commander 配置块并删除插件与技能
node scripts/install.mjs --help
```

`--uninstall` 会干净移除 `[mcp_servers.commander]` 与 `[mcp_servers.commander.env]`（保留注释与其它配置节），并删除 `<codexHome>/plugins/agent-commander/` 与 `<codexHome>/skills/agent-commander/`，同样不触碰 `<codexHome>/plugins/data/`。

### 方式二：使用 `codex mcp add` 手动注册

如果不使用安装脚本，也可以先解压 Release ZIP（或保留任意本地目录），再用 Codex CLI 注册同一个 MCP 服务：

```bash
codex mcp add commander \
  --env NODE_USE_ENV_PROXY=0 \
  -- node /abs/path/to/agent-commander/dist/server/index.mjs --host=codex
```

随后按需把 `skills/agent-commander/SKILL.md` 复制到 `~/.codex/skills/agent-commander/SKILL.md`。注意手动方式不会自动管理 `config.toml` 中的超时项，也不会在卸载时清理已复制的技能文件。

### 卸载

```bash
node scripts/install.mjs --uninstall
node scripts/install.mjs --codex-home "/path/to/.codex" --uninstall
```

## 使用与 Localhost Web Control Panel

- 在 Codex 中直接提出需求（例如“打开 Agent Commander 面板 / 检查已安装的外部 Agent / 用 DSH 实现并审查其 worktree diff”），Codex 会通过 `commander` MCP 工具调度外部 Worker。
- 调用 `open_commander_panel`（可指定 `tab: "workers" | "agents" | "usage"`）会启动受随机 Token 保护的本地 HTTP 面板，并在 `structuredContent.panelUrl` 返回形如 `http://127.0.0.1:<port>/?token=<hex>&tab=workers` 的地址；同时会尝试自动打开默认浏览器。若浏览器未打开，请把该 URL 粘贴到浏览器访问。设置 `AGENT_COMMANDER_NO_OPEN_BROWSER=1` 可禁用自动打开。
- **Token 仅在本机 `127.0.0.1` 生效，属于本地敏感凭据，请勿分享给不可信方。**
- 面板支持切换指挥模式与权限档位、切换 `toolProfile`（`compact` 10 工具 / `full` 17 工具）、配置 Agent / 模型 / 调度与回退链、查看完整 Diff 与输出、审批高危操作与工作流门禁，以及管理配额、计价、导出与账本重置。
- 详细命令与工作流说明见 `skills/agent-commander/SKILL.md`。

## 文件位置

| 内容 | 路径 |
| --- | --- |
| 插件运行时 | `<codexHome>/plugins/agent-commander/` |
| 技能 | `<codexHome>/skills/agent-commander/SKILL.md` |
| MCP 配置 | `<codexHome>/config.toml` 的 `[mcp_servers.commander]` 与 `[mcp_servers.commander.env]` |
| 持久化数据 | 默认 `<codexHome>/plugins/data/agent-commander/`（安装与卸载脚本不会改动） |
