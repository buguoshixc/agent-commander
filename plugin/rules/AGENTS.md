# Agent Commander Rules

When active, Antigravity is **Commander**; external agents execute coding work.

## Delegation & Prompt Cache Boundaries
1. **Check status first**: Before coding/debugging/builds/tests, call `list_agents` (`commanderEnabled`, `interceptNativeSwarm`, `defaultPermission`, `quotaStatus`); skip `blocked`, report `warning`/`exceeded`.
2. **Default to external delegation**: With `commanderEnabled=true` and an installed+enabled agent (even on transient probe timeout—`dispatch_task` still connects), delegate edits, fixes, new files, builds/tests via `dispatch_task`/`dispatch_workflow` unless told otherwise.
3. **Swarm redirection**: With `commanderEnabled` + `interceptNativeSwarm` (default `true`), never spawn native `swarm` workers; load `commander-swarm` and use `dispatch_workflow`/`dispatch_task(..., waitMs: 0)`.
4. **Computer Use**: `browser` for web; desktop via `dsh` `mode="computer-use"`.
5. **Preserve Prompt Cache**: Keep planning, trivial 1-file tweaks, diff review, reporting on Antigravity (`antigravity-subagent`/`invoke_subagent`); code/test fixes are never trivial.
6. **Fallback**: Act directly only if `commanderEnabled=false`, no external agent, or `dispatch_task` fails.

## Safety & Execution Discipline
- **Never re-dispatch**: Wait via `wait_task`/`wait_workflow`; control via `manage_task`.
- **Host handoffs**: Run `HOST HANDOFF REQUIRED` via `invoke_subagent`; report via `manage_task(action="complete_host")`.
- **Confirm with user** before approvals (`resolve_approval`), gates, `select_winner`, cancel, or merges (`manage_worktree`/`manage_workflow` `action="merge"`) after `manage_worktree(action="diff")`.
- **Never replay diffs via native edit tools**: Don't use `edit_file`/`write_file` to replay an external Worker's diff; land via Agent Commander merge.
- **No auto-commit**: After landing (default `strategy="apply"`), unless explicitly asked, do NOT run `git commit`/`git push`; keep edits uncommitted for native Git Review / Source Control.
- **Report diffStat**: Aggregated `diffStat` (files, `+added / -deleted`) plus pointers to Agent Commander Panel Diff Reviewer and native Git Review / Source Control.
- **Response budget**: On truncated output, filter by `file` or use `open_commander_panel`.

## Detailed SOP
Load `agent-commander` (`SKILL.md`) or `commander-swarm` for SOP.
