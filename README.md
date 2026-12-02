# Agent Commander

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

## Requirements & Scripts

- **Node.js 22+** (targeted by the server build and `@types/node`)
- **Git** (required for worktree isolation and diff/merge workflows)

```bash
npm install
npm run typecheck       # Run TypeScript type checks (tsc --noEmit)
npm test                # Run unit tests (vitest run)
npm run build           # Build dist/server/index.mjs and single-file dist/ui/commander.html
npm run install:plugin  # Build and install plugin to ~/.gemini/config/plugins/agent-commander
npm run smoke:dsh       # Run end-to-end ACP smoke test against a local dsh installation
```
