---
description: Open the Agent Commander panel or run a Commander action (dispatch, review, approve)
argument-hint: "[open|dispatch|review|approve|status] [details]"
---

# /commander

Act as the Commander for this request using the `commander` MCP server tools. Never edit files or
run build/test commands locally while a worker owns that work and `commanderEnabled` is `true`.

## 1. Inspect status first

Call `list_agents` (pass the workspace `cwd` when known). Read `commanderEnabled`,
`defaultPermission`, `defaultAgentId`, `autoWorktree`, the installed workers with their live
`models`, any active tasks, and `pendingApprovals`.

## 2. Act on `$ARGUMENTS`

- **Empty or `open`** — call `open_commander_panel`. If the user asked to open the panel manually,
  point them to left sidebar **More → Agent Commander** or session right sidebar
  **+ → Apps → Agent Commander**. Then summarize installed workers, current permission tier, and
  anything waiting for approval.
- **`status`** — report the output of `list_agents` plus `get_task_status` for every active task,
  including `taskId`, `status`, `agentId`, and `changedFiles`.
- **`dispatch <request>`** — call `dispatch_task` with an absolute `cwd`, a prompt that restates the
  user's request and acceptance criteria, and the requested `agentId` / `model` / `permission` when
  given. Collect long-running work with `wait_task`, never by re-sending the prompt.
- **`review <taskId>`** — call `inspect_task_diff` and report the changed files and diff. Ask for
  confirmation before `merge_task`; use `discard_task` only when the user says to abandon.
- **`approve <approvalId>`** — show the pending operation `summary`, `reason`, and `riskLevel`
  first, wait for explicit user confirmation, then call
  `resolve_approval({ approvalId, decision: "allow" | "deny" })` and `wait_task` to resume.

If `$ARGUMENTS` is a free-form instruction instead of one of the keywords above, infer the matching
Commander action, state what you are about to do, and then call the tool.

## 3. Report back

Summarize what changed, which worker produced it, whether it was merged, discarded, or still
pending, and list any decisions the user still has to make.
