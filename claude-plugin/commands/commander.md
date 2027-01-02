---
description: Open the Agent Commander Localhost Web Control Panel or run a Commander action (dispatch, workflow, wait, review, approve, merge, resume)
argument-hint: "[open|dispatch|workflow|status|wait|review|approve|merge|resume] [details]"
---

# /commander

Act as the Commander for this request using the `commander` MCP server tools. Never edit files or
run build/test commands locally while a worker owns that work and `commanderEnabled` is `true`.

## 1. Inspect status first

Call `list_agents` (pass workspace `cwd` when known; pass `includeUnavailable: true` only when
checking uninstalled/disabled presets, or `includeUsage: true` for quota/usage stats). Read
`commanderEnabled`, `defaultPermission`, `defaultAgentId`, `autoWorktree`, `toolProfile`, available
workers with live `models`, `unavailableCount`, active tasks, and `pendingApprovals`. If the user
references a workflow (`wf_...`), also call `manage_workflow({ workflowId, action: "status" })`.

Default `toolProfile: "compact"` exposes 10 flat model-visible tools (`list_agents`, `dispatch_task`,
`wait_task`, `manage_task`, `dispatch_workflow`, `wait_workflow`, `manage_workflow`,
`manage_worktree`, `resolve_approval`, `open_commander_panel`). Switching to `toolProfile: "full"`
restores the 17 legacy standalone tool names.

## 2. Act on `$ARGUMENTS`

- **Empty or `open`** — call `open_commander_panel`, then show the returned
  `structuredContent.panelUrl` (token-protected `http://127.0.0.1:<port>/?token=...`) to the
  user so they can open the Localhost Web Control Panel in a browser (it also tries to open the
  browser automatically). Summarize available workers, current permission tier, and anything
  waiting for approval (including gates and paused workflows shown in the panel). Never expose the
  panel token to untrusted parties.
- **`status`** — report `list_agents` plus `manage_task({ action: "status" })` (or
  `manage_task({ action: "status", taskId })` for one task) including `taskId`, `status`,
  `agentId`, and `changedFiles`. For any known workflow, include
  `manage_workflow({ workflowId, action: "status" })`.
- **`dispatch <request>`** — call `dispatch_task` with an absolute `cwd`, a prompt restating the
  user's request and acceptance criteria, and any requested `agentId` / `model` / `permission` /
  `priority` / `timeoutMs`. Collect long-running work with `wait_task({ taskId })` or batch-wait
  fan-out tasks with `wait_task({ taskIds, waitMode: "any" | "all", waitMs })`, never by re-sending
  the prompt.
- **`workflow <request>`** — for multi-step, dependency-driven, maker-checker, best-of-n, or
  map-reduce work, call `dispatch_workflow` with an absolute `cwd`, `pattern`, and configured
  nodes/options (`workspaceMode`, `promptTemplate`, `onNodeError`, `budget`, per-node `timeoutMs` /
  `maxRetries` / `fallbackChain` / `priority`). Start with `waitMs: 0`, report `workflowId`, and
  collect progress with `wait_workflow`.
- **`wait <workflowId|taskId>`** — for `wf_...`, call `wait_workflow` (`mode`: `all_done` or
  `any_event`, `waitMs`); otherwise call `wait_task`. Report stop points, pending approvals, and
  waiting gates; never re-dispatch.
- **`review <taskId>`** — call `manage_worktree({ action: "diff", taskId, file?, maxChars? })` and
  report changed files and diff (if truncated, filter by `file` or direct the user to
  `open_commander_panel`). Ask for confirmation before `manage_worktree({ action: "merge", taskId, ... })`;
  use `manage_task({ action: "discard", taskId })` only when the user says to abandon.
- **`approve <approvalId|workflowId>`** — show the pending operation `summary`, `reason`, and
  `riskLevel` first (for a workflow, inspect `manage_workflow({ workflowId, action: "status" })`),
  wait for explicit user confirmation, then call `resolve_approval` with `approvalId`,
  `approvalIds: [...]`, or `workflowId` and `decision: "allow" | "deny"`, then resume waiting.
- **`merge <taskId|workflowId>`** — for `tsk_...`, review via `manage_worktree({ action: "diff", taskId })`
  and ask confirmation before `manage_worktree({ action: "merge", taskId, strategy?, files?, commitMessage? })`.
  For `wf_...`, first run `manage_workflow({ workflowId, action: "merge", dryRun: true })` and
  report the conflict matrix (`overlaps`, `conflictFiles`), then ask confirmation before
  `manage_workflow({ workflowId, action: "merge", dryRun: false, strategy: "apply" | "merge_commit", verifyCommand? })`.
  On conflict or verification failure, explain that the main workspace is untouched and the staging
  worktree is preserved; on a merge conflict, offer
  `manage_workflow({ workflowId, action: "spawn_conflict_resolver" })`.
- **`resume <workflowId>`** — check `manage_workflow({ workflowId, action: "status" })` first, then
  call `manage_workflow({ workflowId, action: "resume" })` to recover paused or restart-interrupted
  workflows (completed branches are not re-run) and follow with `wait_workflow`. Use
  `manage_workflow` similarly for `add_nodes`, `approve_gate`, `retry_node`, `pause`, `cancel`,
  `select_winner`, and `prune_worktrees` (always ask the user before gates, winner selection, or
  cancellation).

If `$ARGUMENTS` is a free-form instruction instead of one of the keywords above, infer the matching
Commander action, state what you are about to do, and then call the tool.

## 3. Landing, Review & Reporting Rules

- **Never replay diffs via native edit tools**: Strictly never use the built-in `edit_file` /
  `write_file` (or equivalent native file-edit tools) to manually replay an external Worker's diff;
  always land changes through Agent Commander merge.
- **Default `strategy="apply"` without auto-commit**: After landing changes into the main workspace
  (default `strategy="apply"`), unless the user explicitly asks to commit, do NOT run `git commit`
  or `git push`; keep the merged edits uncommitted in the main workspace so the user can review
  file-by-file in the IDE's native Git Review / Source Control view.
- **Aggregated change summary**: When reporting completion, always provide the aggregated
  `diffStat` (changed file count and `+added / -deleted` lines) together with pointers to the Agent
  Commander Panel Diff Reviewer and native Git Review / Source Control.

## 4. Report back

Summarize what changed, which worker produced it, whether it was merged, discarded, or still
pending, the workflow status/gate state when a workflow was used, and list any decisions the user
still has to make (approvals, gates, Best-of-N winner selection, conflict resolution, or merge
confirmation). When the Localhost Web Control Panel was opened, include its `panelUrl`.
