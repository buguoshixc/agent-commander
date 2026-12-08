# Agent Commander ACP Bridge (`agy-powertools-mods-agent-commander`)

[中文说明](#中文说明) | [English Guide](#english-guide)

---

## 中文说明

这是 [Agent Commander](https://github.com/buguoshixc/agent-commander) 为 [Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools) 提供的**官方伴生子智能体适配器（Companion Subagent Adapter Protocol v1）**。

通过它，你可以在 **Agy Powertools** 的原生子智能体模型选择器与官方 MCP（`external_list_workers` / `external_ask` / `external_worker_run`）中直接调度本机已安装且启用的全部外部编码 Agent（策略 B：凡 `PATH` 探测命中且启用的预设均开放给 Powertools），包括：

- **原生实机验证**：**DeepSeek Harness (`dsh`)**、**Qoder Desktop / Qoder CN**、**Qoder CLI**
- **按官方规范预置（Mock 测试覆盖，欢迎社区反馈）**：**Claude Code (`claude` / `claude-code-acp`)**、**OpenAI Codex (`codex` / `codex-acp`)**、**Google Gemini CLI (`gemini --acp` / `gemini -p stream-json`)**、**腾讯 CodeBuddy (`codebuddy --acp`)**、**阿里 Qwen Code (`qwen --acp`)**、**月之暗面 Kimi CLI (`kimi acp`)**、**Cursor Agent (`cursor-agent acp` / `agent acp`)**、**GitHub Copilot CLI (`copilot --acp --stdio`)**、**OpenCode (`opencode acp`)**

自动复用 Powertools 的原生流式抽屉、用量统计与 `beta.21` 零轮询唤醒能力（冷启动 `probe` 采用有界并发 + 缓存，确保在 4000ms 上限内返回）。

> 如果需要完整的交互式 **Git Worktree 隔离 + Diff 审查/三路合并** 以及 **高危操作交互审批弹窗**，请安装完整版 [Agent Commander](https://github.com/buguoshixc/agent-commander) MCP 插件（支持与本伴生适配器并排共存）。

### 安装与启用

1. 从 [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest) 下载 `agy-powertools-mods-agent-commander-<version>.zip` 与对应的 `.sha256` 文件校验哈希后，将压缩包内容（扁平根目录，直接包含 `plugin.json` 与 `dist/adapter.mjs`）解压**到** `~/.gemini/config/plugins/agy-powertools-mods-agent-commander/`（或从源码仓库执行 `npm install` 后运行 `npm run install:powertools`）。
2. 打开 Antigravity，进入 **Powertools -> 设置 -> 高级功能 -> 插件的插件**。
3. 在 `Agent Commander ACP Bridge` 卡片弹窗中手动开启 **「启用为子智能体后端」**。
4. 在子智能体模型选择器左侧栏即可看到 `Agent Commander (ACP)` 及本机已安装的 Agent 模型（如 `dsh/default`、`qoder-desktop/default`）。
5. 可选：在终端执行 `node ~/.gemini/config/plugins/agy-powertools-mods-agent-commander/dist/adapter.mjs warmup` 提前预热 ACP 模型列表缓存。

### 隐私、路径与安全声明

- **不修改客户端与 Powertools 本体**：不触碰 `app.asar`，不写入或修改 `~/.gemini/config/plugins/agy-powertools/`，不读取 Powertools 配置文件或系统凭据管理器/钥匙串。
- **本地读写路径披露**：
  - 只读（可选）：`~/.gemini/config/plugin-data/agent-commander/config.json`（兼容旧版 `settings.json`，用于读取用户自定义的 Agent 列表与启用状态）。
  - 读写（仅本伴生插件私有目录）：`~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/`（保存 `probe-cache.json` 模型缓存与 `sessions.json` 会话映射；`ephemeral: true` 调用时严格零落盘）。
- **子进程与联网范围**：仅以 `shell: false` 启动用户本机已安装且显式启用的 ACP/CLI 程序（如 `dsh`、`qodercli`、`claude`、`codex`、`gemini`、`codebuddy`、`qwen`、`kimi`、`cursor-agent`/`agent`、`copilot`、`opencode`）；本插件自身**不发起任何隐式外连、远程下载或热更新**。
- **无头权限边界**：忠实遵循 Powertools 钳制后的 4 档权限（`read-only` / `workspace-write` / `workspace-exec` / `full-access`）；在非 `full-access` 下对工作区外写入、敏感路径（`.env`、`.ssh`、`.git/hooks`、`~/.gemini/antigravity` 等）与高危命令一律硬拒绝。

### 彻底卸载

在 **Powertools -> 设置 -> 高级功能 -> 插件的插件** 关闭信任开关，然后删除以下两个目录即可（或在源码仓库执行 `npm run uninstall:powertools`）：

- `~/.gemini/config/plugins/agy-powertools-mods-agent-commander/`
- `~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/`（可选清理缓存）

---

## English Guide

This is the official **Companion Subagent Adapter Protocol v1** package for [Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools), maintained by [Agent Commander](https://github.com/buguoshixc/agent-commander).

It bridges all locally installed, enabled external coding agents (Strategy B: any preset detected on `PATH` and enabled is exposed to Powertools) into Agy Powertools Subagents (`mod:agent-commander::*`) and official MCP tools (`external_list_workers`, `external_ask`, `external_worker_run`):

- **Locally verified on real runtimes**: **DeepSeek Harness (`dsh`)**, **Qoder Desktop / Qoder CN**, **Qoder CLI**
- **Preset per official specifications (mock-tested; community feedback welcome)**: **Claude Code (`claude` / `claude-code-acp`)**, **OpenAI Codex (`codex` / `codex-acp`)**, **Google Gemini CLI (`gemini --acp` / `gemini -p stream-json`)**, **CodeBuddy (`codebuddy --acp`)**, **Qwen Code (`qwen --acp`)**, **Kimi CLI (`kimi acp`)**, **Cursor Agent (`cursor-agent acp` / `agent acp`)**, **GitHub Copilot CLI (`copilot --acp --stdio`)**, **OpenCode (`opencode acp`)**

> For full interactive **Git Worktree isolation + 3-way diff/merge** and **interactive high-risk approval prompts**, run the standalone [Agent Commander](https://github.com/buguoshixc/agent-commander) plugin side-by-side.

### Installation & Activation

1. Download `agy-powertools-mods-agent-commander-<version>.zip` and its `.sha256` checksum from [GitHub Releases](https://github.com/buguoshixc/agent-commander/releases/latest), verify the SHA-256 hash, and extract the flat archive contents directly **into** `~/.gemini/config/plugins/agy-powertools-mods-agent-commander/` (or run `npm install` and `npm run install:powertools` from source).
2. In Antigravity, open **Powertools -> Settings -> Advanced -> Companion Plugins**.
3. Open `Agent Commander ACP Bridge` and toggle **Enable as Subagent Backend**.
4. Select `Agent Commander (ACP)` in the Subagent model picker.
5. Optional: run `node ~/.gemini/config/plugins/agy-powertools-mods-agent-commander/dist/adapter.mjs warmup` in a terminal to pre-warm the ACP model list cache.

### Runtime & Security Disclosure

- **Zero tampering**: Never modifies `app.asar`, never edits files inside `agy-powertools/`, and never reads Powertools settings or OS keyring credentials.
- **Local paths**:
  - Read-only (optional): `~/.gemini/config/plugin-data/agent-commander/config.json` (with legacy `settings.json` fallback; custom agent presets & enabled flags).
  - Read/write (private mod data only): `~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/` (`probe-cache.json` and `sessions.json`; zero disk writes when `ephemeral: true`).
- **Process & network scope**: Spawns only locally installed, enabled ACP/CLI executables with `shell: false`. Performs zero remote code downloads or hidden outbound connections of its own.
- **Uninstall**: Disable the adapter toggle in Powertools Settings and delete `~/.gemini/config/plugins/agy-powertools-mods-agent-commander/` (and optionally `~/.gemini/antigravity/plugin_data/agy-powertools-mods-agent-commander/`).
