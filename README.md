# Agent Commander

English | [简体中文](./README.zh-CN.md)

An Antigravity plugin and MCP server/app that orchestrates external coding agents (starting with DeepSeek Harness / DSH over persistent ACP) from Antigravity as commander, with tiered permissions, Git worktree isolation, and a unified control panel.

## Key Features

- **ACP & CLI Adapters**: Persistent Agent Client Protocol (ACP) JSON-RPC stdio sessions plus configurable one-shot CLI fallback.
- **Built-in Agent Presets**:
  - `dsh` — DeepSeek Harness over persistent ACP (`dsh --profile acp`, default)
  - `dsh-headless` — DeepSeek Harness one-shot CLI fallback (`--profile headless --json`)
  - `claude-acp` — Claude Code ACP (`claude-code-acp`)
  - `codex-acp` — OpenAI Codex ACP (`codex-acp`)
  - `opencode-acp` — OpenCode ACP (`opencode acp`)
  - `gemini-cli` — Gemini CLI non-interactive fallback (`gemini -p`)
  - Plus custom ACP/CLI agent registration via the control panel UI.
- **Tiered Permission & Approval Policy**: Supports `read-only`, `workspace-write`, and `full-access` modes. Out-of-bounds writes or high-risk shell commands pause with `waiting_approval` for explicit `allow` or `deny` confirmation.
- **Git Worktree Isolation & Diff Workflow**: Automatically creates per-task Git worktrees for write-capable tasks, supports parallel fan-out (`waitMs: 0`), unified diff inspection (`inspect_task_diff`), same-session rework (`sessionId`), 3-way patch or merge-commit integration (`merge_task`), and clean rollback (`discard_task`).
- **Unified MCP App Control Panel**: Bundles into a single self-contained HTML UI (`dist/ui/commander.html`) launched via `open_commander_panel` to toggle commander mode, switch permission tiers, configure agents, and approve or merge tasks visually.

## Installation

### Prerequisites

- **Node.js 22+** and **npm**
- **Git** (required for automatic worktree isolation, diff inspection, and merge workflows)
- **Antigravity** (as the host IDE/runtime)
- At least one external coding agent available on `PATH` (for example DeepSeek Harness `dsh`, `claude-code-acp`, `codex-acp`, `opencode`, or `gemini`)

### Option 1: Install via Antigravity Agent (Recommended)

Paste the following prompt directly into Antigravity chat (or any coding agent with terminal access) to automate downloading, building, and installing the plugin:

```text
Please install the Antigravity plugin "Agent Commander" from https://github.com/buguoshixc/agent-commander.git by following these steps:
1. Check that `git`, `node` (v22+), and `npm` are available on PATH. If anything is missing, stop and tell me what needs to be installed.
2. Clone https://github.com/buguoshixc/agent-commander.git into a temporary directory, run `npm install`, and run `npm run install:plugin` to build and install the self-contained plugin into `~/.gemini/config/plugins/agent-commander` without touching any persistent plugin data.
3. Verify that `plugin.json`, `mcp_config.json`, `dist/server/index.mjs`, and `dist/ui/commander.html` exist under `~/.gemini/config/plugins/agent-commander`, then remove the temporary clone directory.
4. Detect which external coding agents (`dsh`, `claude-code-acp`, `codex-acp`, `opencode`, `gemini`) are available on PATH and report them to me.
5. Do not hand-edit `~/.gemini/config/config.json`; guide me to enable Agent Commander on Antigravity's Customizations / Plugins page (or via `/plugin`).
```

> The installed directory (`~/.gemini/config/plugins/agent-commander`) is completely self-contained (bundled Node MCP server + single-file HTML UI), so keeping the cloned source repository afterward is optional.

### Option 2: Manual Installation from Source

```bash
git clone https://github.com/buguoshixc/agent-commander.git
cd agent-commander
npm install
npm run install:plugin
```

`npm run install:plugin` builds the server bundle (`dist/server/index.mjs`) and the single-file UI (`dist/ui/commander.html`) via `scripts/build.mjs`, then copies the plugin files into `~/.gemini/config/plugins/agent-commander` via `scripts/install-plugin.mjs`. Persistent settings and task state are stored separately under `~/.gemini/config/plugin-data/agent-commander` (or `${PLUGIN_DATA}` when launched by Antigravity) and are preserved across rebuilds.

### Enable in Antigravity

1. Open Antigravity's **Customizations / Plugins** page (or run `/plugin` in chat).
2. Locate **Agent Commander** (`agent-commander`) and ensure it is enabled. Plugin activation takes effect live without restarting.

### Optional End-to-End Verification

If you have `dsh` installed locally, you can run the ACP smoke test from a local clone of this repository to verify probing, isolated worktree execution, diff inspection, and merging:

```bash
npm run smoke:dsh
```

### Updating & Uninstalling

- **Update**: Re-run the Agent installation prompt above, or pull the latest changes in your local clone and re-run install (persistent plugin data is preserved):
  ```bash
  git pull
  npm install
  npm run install:plugin
  ```
- **Uninstall**: Disable or uninstall **Agent Commander** from Antigravity's Customizations / Plugins page (or remove `~/.gemini/config/plugins/agent-commander`).

## Usage

### 1. Open the Control Panel

You can open **Agent Commander** in any of three ways:

- Click **Agent Commander** in Antigravity's global sidebar.
- Add **Agent Commander** from the side-pane `+` menu (`aux_pane`).
- Ask Antigravity directly in chat (for example, `"Open Agent Commander panel and check installed external agents"`), which calls `open_commander_panel`.

### 2. Configure Commander Mode, Permissions & Models

In the control panel header and tabs:

- **Commander Mode** (`commanderEnabled`, enabled by default): When active, Antigravity focuses on planning, read-only codebase exploration, task decomposition, diff review, and reporting, while delegating implementation, refactoring, debugging, test authoring, and build/test commands to external agents via `dispatch_task`. Toggle it off anytime in the panel header to have Antigravity edit files directly.
- **Default Permission Tier** (`defaultPermission`, default `workspace-write`):
  - `read-only`: Auto-allows read and search tools; file writes and shell commands require approval.
  - `workspace-write`: Auto-allows reads and writes within the workspace; out-of-bounds writes and high-risk shell commands (such as `rm -rf`, `Remove-Item -Recurse`, `git push`, `git reset --hard`, `git clean -f`, `sudo`, global package installs, or piped remote scripts) pause with `waiting_approval`.
  - `full-access`: Auto-allows tool operations without pausing for approval.
- **Auto Worktree Isolation** (`autoWorktree`, enabled by default): Automatically runs write-capable tasks in isolated Git worktrees on temporary branches so parallel tasks do not collide in the main workspace.
- **Agents & Models Tab**:
  - Select the default external agent (`defaultAgentId`), live-probed ACP model (grouped by provider), and reasoning effort.
  - Click **Refresh Probe** (`刷新探测`) to re-detect installed agents and live models.
  - Click **+ Register External Agent** (`+ 注册外部 Agent`) to add custom ACP (`JSON-RPC stdio`) or CLI subprocess agents (supporting `{{prompt}}`, `{{cwd}}`, `{{model}}`, and `{{sessionId}}` placeholders, `arg` or `stdin` prompt delivery, and `text` or `ndjson` output).

### 3. Typical Workflows in Antigravity Chat

- **Single-Task Delegation**: Ask Antigravity to implement, refactor, or test something (for example, `"Delegate a refactoring task to DSH and review its worktree diff"`). Antigravity inspects `list_agents`, dispatches via `dispatch_task`, collects long-running tasks via `wait_task` (default sync wait budget `120000` ms), reviews changes, and merges them.
- **Parallel Fan-Out**: Ask Antigravity to run independent subtasks concurrently (for example, `"Run two independent implementation subtasks in parallel using DSH"`). Workers launch asynchronously (`waitMs: 0`) in separate Git worktrees and merge sequentially so any conflicts are handled cleanly.
- **High-Risk Permission Approvals**: When a worker triggers a gated action and enters `waiting_approval`, inspect the operation summary and reason, then click **Allow once** (`允许一次`) / **Deny** (`拒绝`) in the control panel or respond in chat (`resolve_approval`).
- **Diff Review, Same-Session Rework, Merge & Discard**: In the **Workers** tab (`运行看板`) or via chat:
  - Click changed file chips to preview files in the auxiliary pane, or click **View Diff** (`查看 Diff`) to inspect the unified diff (`inspect_task_diff`).
  - Ask Antigravity for adjustments on the same `sessionId` to resume work inside the existing worktree.
  - Click **Merge to Main Workspace** (`merge_task`, using 3-way patch `apply` by default or `merge_commit`) once verified, or **Discard** (`discard_task`) to remove the worktree and temporary branch.

## MCP Tools

| Tool | Description |
| --- | --- |
| `list_agents` | Inspect commander status, default settings, active tasks, approvals, and live agent models/reasoning options. |
| `dispatch_task` | Dispatch a task to an external agent (or resume an existing `sessionId`), optionally running asynchronously (`waitMs: 0`). |
| `wait_task` | Wait for a running or resumed task to complete or pause for approval. |
| `get_task_status` | Query status and pending approvals for a specific task or all tracked tasks. |
| `cancel_task` | Cancel a running task. |
| `resolve_approval` | Allow once or deny a pending high-risk approval request (`approvalId`). |
| `inspect_task_diff` | Review `changedFiles` and unified diff output for a task. |
| `merge_task` | Merge a completed worktree task into the main workspace (`apply` 3-way patch or `merge_commit`). |
| `discard_task` | Discard a task's worktree changes and clean up the worktree. |
| `open_commander_panel` | Open the Agent Commander control panel UI (`workers` or `agents` tab). |

## Project Structure

```text
.
├── plugin/                  # Antigravity plugin manifest, MCP config, rules, skill, and logo
│   ├── assets/logo.svg
│   ├── mcp_config.json
│   ├── plugin.json
│   ├── rules/AGENTS.md
│   └── skills/agent-commander/SKILL.md
├── scripts/                 # Build, plugin install, and DSH ACP smoke test scripts
│   ├── build.mjs
│   ├── install-plugin.mjs
│   └── smoke-dsh.mjs
├── src/
│   ├── server/              # MCP server, ACP/CLI adapters, config store & presets, DSH overlay, Git worktree, policy, task manager
│   ├── shared/              # Shared TypeScript types
│   └── ui/                  # Control panel frontend (HTML, CSS, TS)
├── tests/                   # Vitest unit tests
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

## Development Scripts

```bash
npm install
npm run typecheck       # Run TypeScript type checks (tsc --noEmit)
npm test                # Run unit tests (vitest run)
npm run build           # Build dist/server/index.mjs and single-file dist/ui/commander.html
npm run install:plugin  # Build and install plugin to ~/.gemini/config/plugins/agent-commander
npm run smoke:dsh       # Run end-to-end ACP smoke test against a local dsh installation
```
