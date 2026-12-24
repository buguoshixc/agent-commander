# Agent Commander（OpenCode 插件）

以总指挥官（Commander）模式在 OpenCode 中调度外部编码 Agent：OpenCode 负责需求澄清、只读探索、任务拆解、Diff 审查与最终汇报，具体的编码、重构、调试、测试与命令执行通过 `commander` MCP 服务派发给 DSH、Qoder 桌面端/CLI、Claude Code、Codex、OpenCode、Gemini CLI 等 Worker；配合分级权限审批、Git Worktree 隔离、多节点工作流（DAG、Maker-Checker、Best-of-N Arena、Map-Reduce），并提供 `/commander` 命令与受 Token 保护的 **Localhost Web Control Panel**。

本插件按需加载 `SKILL.md` 与 `/commander` 命令，**不注入常驻规则文件**。

## 前置条件

- **Node.js 22+**：`commander` MCP 服务通过 `node` 启动随包分发的 `dist/server/index.mjs`。
- **Git**：Worktree 隔离、Diff 审查与合并需要。
- **OpenCode**。
- 至少一个可用 Worker（未安装外部 Agent 时可关闭指挥模式，由 OpenCode 自己完成工作）。

## 安装

### 方式一：Release ZIP 解压后执行安装脚本（推荐，免 `npm install`）

从 [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest) 下载 `agent-commander-opencode-<version>.zip`，解压到本地目录后直接运行零依赖安装脚本：

```bash
node scripts/install.mjs
```

默认会执行以下操作：

1. 将自包含插件复制到 `<configDir>/plugins/agent-commander/`；
2. 安装 `<configDir>/skills/agent-commander/SKILL.md` 与 `<configDir>/commands/commander.md`；
3. 安全解析已有 `<configDir>/opencode.json`（支持字符串外的 `//`、`/* */` 注释及尾随逗号），合并 OpenCode v2 的 `mcp.servers.commander` 条目，**保留所有其它键**并原子写入；
4. **绝不改动 `<configDir>/plugin-data/`**，升级不会丢失任务、工作流与用量数据。

配置目录解析优先级：`--config-dir` → `OPENCODE_CONFIG_DIR` → `$XDG_CONFIG_HOME/opencode` → `~/.config/opencode`。

OpenCode v2 配置片段（写入后路径指向 `<configDir>/plugins/agent-commander/dist/server/index.mjs`）：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "commander": {
        "type": "local",
        "command": ["node", "/abs/path/to/plugins/agent-commander/dist/server/index.mjs", "--host=opencode"],
        "environment": { "NODE_USE_ENV_PROXY": "0" },
        "disabled": false,
        "timeout": { "startup": 30000, "execution": 180000 }
      }
    }
  }
}
```

常用参数：

```bash
node scripts/install.mjs --config-dir "/path/to/opencode"
node scripts/install.mjs --dry-run     # 只打印将写入的路径与 JSON 变化，不落盘
node scripts/install.mjs --uninstall   # 移除 commander 配置条目及已安装的插件/技能/命令
node scripts/install.mjs --help
```

### 方式二：项目级安装

将配置安装到指定项目目录（不修改全局配置目录）：

```bash
node scripts/install.mjs --project <项目目录>
```

会写入 `<项目目录>/opencode.json`（合并 `mcp.servers.commander`，保留其它键），安装 `<项目目录>/.opencode/skills/agent-commander/SKILL.md` 与 `<项目目录>/.opencode/commands/commander.md`，并将运行时复制到 `<项目目录>/.opencode/plugins/agent-commander/`。卸载时追加 `--uninstall`：

```bash
node scripts/install.mjs --project <项目目录> --uninstall
```

### 方式三：旧版 OpenCode v1 配置（`--legacy-schema`）

较旧的 OpenCode v1 使用扁平的 `mcp.commander`，并采用布尔值 `enabled: true` 与数字 `timeout: 180000`。在安装（或项目级安装）时加上 `--legacy-schema` 即可：

```bash
node scripts/install.mjs --legacy-schema
node scripts/install.mjs --project <项目目录> --legacy-schema
```

生成的条目形如：

```json
{
  "mcp": {
    "commander": {
      "type": "local",
      "command": ["node", "/abs/path/to/plugins/agent-commander/dist/server/index.mjs", "--host=opencode"],
      "environment": { "NODE_USE_ENV_PROXY": "0" },
      "enabled": true,
      "timeout": 180000
    }
  }
}
```

### 卸载

```bash
node scripts/install.mjs --uninstall
node scripts/install.mjs --config-dir "/path/to/opencode" --uninstall
```

卸载会从 `opencode.json` 的 `mcp.servers` 与旧版 `mcp` 中移除 `commander` 条目（保留其它键），并删除已安装的插件、技能与命令文件，同样不会触碰 `plugin-data/`。

## 使用与 Localhost Web Control Panel

- 在 OpenCode 中输入 `/commander`，或直接说“打开 Agent Commander 面板 / 检查已安装的外部 Agent / 把某任务派发给 DSH”。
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
| MCP 配置 | `<configDir>/opencode.json`（项目级为 `<project>/opencode.json`） |
| 持久化数据 | 默认 `<configDir>/plugin-data/agent-commander/`（安装与卸载脚本不会改动） |
