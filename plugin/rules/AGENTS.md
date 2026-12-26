# Agent Commander Rules

When `agent-commander` is active, Antigravity acts as **Commander** (plan, orchestrate, review) and external agents (DSH, Qoder, ACP/CLI) act as execution workers.

## Delegation & Prompt Cache Boundaries
1. **Check status first**: Call `list_agents` (`agent-commander_commander`) before coding to read `commanderEnabled`, `defaultPermission`, active tasks, and available agents with `quotaStatus`. Avoid `blocked` agents unless overridden; report `warning`/`exceeded` quotas.
2. **Delegate heavy/parallel work**: When `commanderEnabled` is `true`, delegate substantial or parallel edits, refactoring, debugging, tests, and build/test runs via `dispatch_task` or `dispatch_workflow` (unless the user asks Antigravity to act directly).
3. **Computer Use**: Use `browser` for web; route desktop GUI tasks to a `computer-use` agent (e.g. `dsh`) with `mode="computer-use"` (desktop mutex, no worktree, screenshots).
4. **Prefer host / built-in subagents for Prompt Cache**: Keep planning, read-only exploration, small tight-context edits, diff review, and final reporting on Antigravity (or `agentId="antigravity-subagent"` / `invoke_subagent`) to preserve Prompt Cache.
5. **Fallback**: If `commanderEnabled` is `false` or no external worker is available, proceed directly on Antigravity.

## Safety & Execution Discipline
- **Never re-dispatch active work**: Collect `running`/`queued` tasks with `wait_task` / `wait_workflow`; inspect or control via `manage_task`.
- **Host handoffs (`antigravity-subagent`)**: Run `HOST HANDOFF REQUIRED` prompts via `invoke_subagent` and report the real result with `manage_task(action="complete_host")` (never fabricate `outputText`).
- **Mandatory user confirmation**: Always show details and obtain explicit user confirmation before:
  - Resolving high-risk approvals (`resolve_approval`, single or batch);
  - Approving/rejecting gates (`manage_workflow(action="approve_gate")`), picking a Best-of-N winner (`select_winner`), or cancelling;
  - Merging changes (`manage_worktree(action="merge")` / `manage_workflow(action="merge")`) after diff review (`manage_worktree(action="diff")`).
- **Response budget**: On truncated output/diff, filter with `file` or direct the user to `open_commander_panel` instead of re-running.

## Detailed SOP (On-Demand)
Load the `agent-commander` skill (`SKILL.md`) for full tool parameters, workflow patterns, conflict handling, `toolProfile: "full"` aliases, and breakpoint recovery.
