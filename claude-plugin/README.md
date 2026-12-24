# Agent Commander（Claude Code 插件）

以总指挥官（Commander）模式在 Claude Code 中调度外部编码 Agent：Claude Code 负责需求澄清、只读探索、任务拆解、Diff 审查与最终汇报，具体的编码、重构、调试、测试与命令执行通过 `commander` MCP 服务派发给 DSH、Qoder 桌面端/CLI、Claude Code、Codex、OpenCode、Gemini CLI 等 Worker；配合分级权限审批、Git Worktree 隔离、多节点工作流（DAG、Maker-Checker、Best-of-N Arena、Map-Reduce），并通过 `open_commander_panel` 启动受 Token 保护的 **Localhost Web Control Panel**。

本插件采用按需加载的 `SKILL.md` 与 `/commander` 命令，**不注入常驻 `CLAUDE.md` 规则**。

## 前置条件

- **Node.js 22+**：`commander` MCP 服务通过 `node` 启动随包分发的 `dist/server/index.mjs`。
- **Git**：Worktree 隔离、Diff 审查与合并需要。
- **Claude Code**（支持 `--plugin-dir`）。
- 至少一个可用 Worker（未安装外部 Agent 时可关闭指挥模式，由 Claude Code 自己完成工作）。

## 安装

### 方式一：直接加载解压目录（免全局安装）

从 [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest) 下载 `agent-commander-claude-code-<version>.zip` 并解压到任意目录，然后直接运行：

```bash
claude --plugin-dir <解压目录>
```

该压缩包根目录就是插件根目录（包含 `.claude-plugin/plugin.json`、`.mcp.json`、`skills/`、`commands/`、`dist/server/index.mjs`、`dist/ui/commander.html` 与 `scripts/install.mjs`），`.mcp.json` 使用 `${CLAUDE_PLUGIN_ROOT}` 自动定位随包服务端，无需执行 `npm install`。

### 方式二：用户级安装（Release ZIP 解压后执行）

在解压后的目录内直接运行零依赖安装脚本：

```bash
node scripts/install.mjs
```

默认会执行以下操作：

1. 将自包含插件复制到 `<configDir>/plugins/agent-commander/`；
2. 安装 `skills/agent-commander/SKILL.md` 到 `<configDir>/skills/agent-commander/SKILL.md`；
3. 安装 `commands/commander.md` 到 `<configDir>/commands/commander.md`；
4. 在 `~/.claude.json` 中安全合并 `mcpServers.commander`（保留全部其它顶层键与已有 MCP 服务），指向 `<configDir>/plugins/agent-commander/dist/server/index.mjs --host=claude`，并设置 `NODE_USE_ENV_PROXY=0`；
5. **绝不改动 `<configDir>/plugins/data/`**，升级不会丢失任务、工作流与用量数据。

安装脚本还会提示：也可以不进行全局安装，直接运行 `claude --plugin-dir <解压目录>`。

常用参数：

```bash
node scripts/install.mjs --config-dir "/path/to/.claude"
node scripts/install.mjs --claude-json "/path/to/.claude.json"
node scripts/install.mjs --dry-run     # 只打印将写入的路径与 JSON 变化，不落盘
node scripts/install.mjs --uninstall   # 移除 MCP 条目、插件、技能与命令
node scripts/install.mjs --help
```

默认路径：`--config-dir` 优先，其次 `CLAUDE_CONFIG_DIR`，最后 `~/.claude`；`--claude-json` 默认 `~/.claude.json`。

### 方式三：项目级安装

将插件配置安装到指定项目目录（不修改用户级 `~/.claude.json`）：

```bash
node scripts/install.mjs --project <项目目录>
```

会写入 `<项目目录>/.mcp.json`（合并 `mcpServers.commander`，保留其它 MCP 服务）、`<项目目录>/.claude/skills/agent-commander/SKILL.md`、`<项目目录>/.claude/commands/commander.md`，并将运行时复制到 `<项目目录>/.claude/plugins/agent-commander/`。卸载时追加 `--uninstall`：

```bash
node scripts/install.mjs --project <项目目录> --uninstall
```

### 卸载用户级安装

```bash
node scripts/install.mjs --uninstall
# 或指定自定义路径 / 先预览：
node scripts/install.mjs --config-dir "/path/to/.claude" --claude-json "/path/to/.claude.json" --uninstall
node scripts/install.mjs --uninstall --dry-run
```

卸载会从 `~/.claude.json` 中移除 `mcpServers.commander`（保留其它全部键），并删除 `<configDir>/plugins/agent-commander/`、`<configDir>/skills/agent-commander/` 与 `<configDir>/commands/commander.md`，同样不会触碰 `<configDir>/plugins/data/`。

## 使用与 Localhost Web Control Panel

- 在 Claude Code 中输入 `/commander`，或直接说“打开 Agent Commander 面板 / 检查已安装的外部 Agent / 把某任务派发给 DSH”。
- 调用 `open_commander_panel`（可指定 `tab: "workers" | "agents" | "usage"`）会启动受随机 Token 保护的本地 HTTP 面板，并在 `structuredContent.panelUrl` 返回形如 `http://127.0.0.1:<port>/?token=<hex>&tab=workers` 的地址；同时会尝试自动打开默认浏览器。若浏览器未打开，请把该 URL 粘贴到浏览器访问。设置 `AGENT_COMMANDER_NO_OPEN_BROWSER=1` 可禁用自动打开。
- **Token 仅在本机 `127.0.0.1` 生效，属于本地敏感凭据，请勿分享给不可信方。**
- 面板支持切换指挥模式与权限档位、切换 `toolProfile`（`compact` 10 工具 / `full` 17 工具）、配置 Agent / 模型 / 调度与回退链、查看完整 Diff 与输出、审批高危操作与工作流门禁，以及管理配额、计价、导出与账本重置。
- 详细命令与工作流说明见 `skills/agent-commander/SKILL.md` 与 `commands/commander.md`。

## 文件位置

| 内容 | 路径 |
| --- | --- |
| 插件运行时 | `<configDir>/plugins/agent-commander/` |
| 技能 | `<configDir>/skills/agent-commander/SKILL.md` |
| 命令 | `<configDir>/commands/commander.md` |
| MCP 配置 | `~/.claude.json` 的 `mcpServers.commander`（或项目 `.mcp.json`） |
| 持久化数据 | 默认 `<configDir>/plugins/data/agent-commander/`（安装与卸载脚本不会改动） |
