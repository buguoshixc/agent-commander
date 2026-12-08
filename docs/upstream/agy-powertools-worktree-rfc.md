# [RFC]: 外部子智能体可选 Git Worktree 自动隔离与 Diff 审查/三路合并闭环 (`isolateWorktree`)

> **TL;DR (English)**: Proposes an opt-in, zero-dependency Git worktree isolation capability (`isolateWorktree: true`, default `false`) for `external_worker_run` that automatically works across **all** backends (Direct-API, Native Codex, Native Claude Code, and Companion Adapters) by swapping the worker's effective `cwd`, plus a minimal diff/merge/discard MCP workflow compatible with `v2.20.0-beta.21` coalesced batch wakeup (`batchId` + `external_wait_workers`). Looking for maintainer alignment on the MCP tool shape before opening a scoped PR against `beta`.

---

## 1. 痛点与动机

`agy-powertools` 在 `v2.20.0-beta.21` 已经拥有非常优秀的并行子智能体调度与零轮询原生唤醒体验（`external_worker_run({ async: true, batchId })` + `external_wait_workers`），但目前所有并发派发的写入型 Worker 依然**共用主工作区的同一个 `cwd`**：

1. 当主 Agent 同时派发两个写入任务（例如分别修改不同模块或互相引用共享文件）时，Worker 之间会互相覆盖文件或触发 `git` 锁冲突。
2. 若主工作区本身已有未提交改动，Worker 改乱代码后极难把「Worker 本次改动」与「用户原有工作区修改」安全剥离和回滚。
3. Codex / Claude Code / Direct-API / 伴生适配器各自独立，若在每个后端内分别实现快照或回滚，维护成本极高。

---

## 2. 核心设计原则（贴合 Powertools `beta` 架构约束）

为了避免增加维护负担、设置页复杂度和任何外部依赖，本提案遵循以下 4 条约束：

1. **纯 Node 22+ 零外部依赖**：新增单一工具模块 `lib/external-worktree.mjs`，仅使用 `node:child_process` 调用系统 `git`（全程 `shell: false`、`windowsHide: true`、命令超时上限与 bounded buffer），风格与 `lib/git-context.mjs` 保持一致。
2. **一次落地覆盖全后端**：在任务启动阶段基于 `requestedCwd` 自动创建临时 Git Worktree 与分支（`agy-worker/<sessionId>`），将**包含 monorepo 子目录偏移在内的 `effectiveCwd`** 透传给 Worker（同时保持用户可见或记录用的 `requestedCwd`）。**Direct-API、Native Codex、Native Claude Code、Companion Adapters 四大后端无需单独适配即可天然获得工作区隔离**。
3. **默认关闭、零设置面膨胀**：Phase 1 **不在设置页新增任何配置开关**，也不引入规则文件；仅当调用方显式传 `external_worker_run({ isolateWorktree: true })` 且权限非 `read-only` 时启用。
4. **完全兼容 `beta.21` 批次唤醒**：主 Agent 并行派发多个带 `isolateWorktree: true` 与同一 `batchId` 的任务并结束回合；收到 `<SYSTEM_MESSAGE>` 终态唤醒后，再通过下方最小工具逐个审查 Diff、按需同 `sessionId` 返工，确认后三路合并回主工作区或一键丢弃。

---

## 3. 最小 MCP 接口设计（请维护者确认方案）

在 `scripts/external-agent-mcp.mjs` 中提供两个可选接口形态，希望先和 @WhiteBr1ck 对齐偏好：

### 方案 1（推荐，仅新增 1 个工具）：`external_worktree_action`

```json
{
  "name": "external_worktree_action",
  "inputSchema": {
    "type": "object",
    "properties": {
      "sessionId": { "type": "string" },
      "action": { "type": "string", "enum": ["diff", "merge", "discard"] },
      "strategy": { "type": "string", "enum": ["apply", "merge_commit"] },
      "file": { "type": "string" },
      "maxChars": { "type": "integer" }
    },
    "required": ["sessionId", "action"],
    "additionalProperties": false
  }
}
```

### 方案 2（语义直白，新增 3 个独立工具）
- `external_worker_diff({ sessionId, file?, maxChars? })`
- `external_worker_merge({ sessionId, strategy?: "apply" | "merge_commit" })`
- `external_worker_discard({ sessionId })`

> 个人更倾向 **方案 1**：仅增加 1 个 MCP 工具名，极少占用主 Agent 上下文工具描述预算，且权限/校验逻辑高度内聚。

---

## 4. 关键边界、安全性与异常治理

1. **目录隔离与路径 containment**：
   - Worktree 固定存放在 `${dataDir}/external-worktrees/<repoHash>/<sessionId>/`（复用已有磁盘记录管理）。
   - 严格校验 `SAFE_SESSION_ID_RE` 与 `realpathSync` 根目录 containment，删除或清理前绝不触碰 `worktreeBaseDir` 之外的任何路径。
2. **Monorepo 子目录偏移保留**：
   - 若 `requestedCwd` 位于 Git 仓库子目录（如 `<repo>/packages/web`），隔离后将 `effectiveCwd` 映射为 `<worktreePath>/packages/web`，确保 Worker 相对路径与工具工作目录语义不变。
3. **原子预检与冲突无损保留**：
   - 默认合并策略 `apply`：在临时 Worktree 生成与 `baseSha` 的二进制差异补丁，先在主工作区执行 `git apply --check --3way` 预检；**预检不通过则主工作区零修改**，直接返回 `conflict: true` 及保留的 `worktreePath` 供用户或主 Agent 处理。
   - `merge_commit` 策略：在主工作区执行 `git merge --no-ff <branch>`；冲突时自动 `git merge --abort` 回滚主工作区并保留 Worktree。
   - 统一 Diff 预览同时覆盖已跟踪修改、分支Ahead提交、未跟踪文本文件（自动生成标准 unified diff）以及二进制文件提示，并支持 `maxChars` 安全截断。
4. **`ephemeral` 与降级处理**：
   - `ephemeral: true` 与 `isolateWorktree: true` 明确互斥，立即报错拒绝（防止隐私模式落盘残留 git worktree）。
   - 非 Git 目录或尚无提交（unborn `HEAD`）时，平滑记录 `isolationFallbackReason` 并按既有行为回退到原 `cwd`（或按需报错，可由参数控制）。
5. **同会话返工与孤儿清理**：
   - 对已绑定活跃 Worktree 的 `sessionId` 调用 `external_worker_run({ sessionId, prompt })` 继续返工时，自动复用原 Worktree 的 `effectiveCwd`。
   - 提供 `pruneStaleWorkerWorktrees` 清理已完成/超时/残留超过阈值的失效 Worktree 与临时分支，并在卸载流程同步覆盖。

---

## 5. 分期 PR 计划

在获得维护者确认后，我们已准备好一套独立的零依赖原型与 `node --test` 用例（[参考原型](https://github.com/buguoshixc/agent-commander/tree/main/docs/upstream/prototype)），计划分两阶段提交：

- **PR 1（纯后端 + MCP + `node --test` 单测，约 500–700 行，零 UI 侵入）**：
  - `lib/external-worktree.mjs`
  - `lib/external-agent.mjs`（记录 worktree 元数据、替换 `effectiveCwd`、续聊复用）
  - `scripts/external-agent-mcp.mjs`（`isolateWorktree` 参数与 `external_worktree_action`）
  - `skills/external-subagent/SKILL.md`
  - `tests/external-worktree.test.mjs`（真实临时 `git init` 仓库全链路验证）
- **PR 2（可选，待 PR 1 稳定合入后另开）**：
  - Powertools 抽屉卡片补充「查看 Diff / 合并 / 丢弃」操作入口及 13 国语言本地化文案。

请问 @WhiteBr1ck 对这个方向及 MCP 接口形态（方案 1 vs 方案 2）是否认可？确认后我将基于最新 `beta` 分支提交干净的 PR 1。
