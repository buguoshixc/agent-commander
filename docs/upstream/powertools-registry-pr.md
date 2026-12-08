# Agy Powertools Registry Submission Draft (`plugins/registry.json`)

> 目标上游仓库：`https://github.com/WhiteBr1ck/agy-powertools`（`beta` 分支 -> `plugins/registry.json` 的 `mods` 数组）

## 1. JSON 条目（已对照 `lib/companion-mods.mjs` `validateRegistryEntry` 逐字段核验）

```json
{
  "id": "agy-powertools-mods-agent-commander",
  "name": "agy-powertools-mods-agent-commander",
  "author": "buguoshixc",
  "repoUrl": "https://github.com/buguoshixc/agent-commander",
  "releasesUrl": "https://github.com/buguoshixc/agent-commander/releases",
  "category": "subagents",
  "summary": {
    "zh-CN": "通过标准 ACP/CLI 协议将本机 DSH、Qoder Desktop/CLI、OpenCode 等编码 Agent 接入 Powertools 子智能体与官方 MCP。",
    "en": "Bridge local ACP/CLI coding agents (DSH, Qoder Desktop/CLI, OpenCode, Gemini CLI) into Powertools Subagents and official MCP."
  },
  "riskNote": {
    "zh-CN": "社区独立维护。仅以 shell:false 启动用户本机已安装的外部 ACP/CLI 进程；只读 agent-commander 配置并读写本插件私有数据目录，不修改 app.asar、Powertools 文件或系统钥匙串，无隐式远程下载。",
    "en": "Independently maintained by the community. Spawns locally installed external ACP/CLI agents with shell:false, reads agent-commander settings read-only, writes only its own plugin_data folder, and never touches app.asar, Powertools files, or OS keyrings."
  },
  "legacyCompatible": false,
  "recommendedNaming": "agy-powertools-mods-*"
}
```

## 2. 提交前检查清单（Pre-Submission Checklist）

- [ ] 本仓库 `main` 分支已包含 `LICENSE`（MIT）、`powertools-mod/` 与 `README.md` / `README.zh-CN.md` 更新。
- [ ] 已在本地跑通 `npm run typecheck && npm test && npm run build:powertools && npm run smoke:powertools`。
- [ ] 已在 Antigravity + Agy Powertools（Beta）手动开启信任并端到端实测通过。
- [ ] 已在 `https://github.com/buguoshixc/agent-commander/releases` 发布带 `agy-powertools-mods-agent-commander-<version>.zip` 附件的 Release。
- [ ] Fork `WhiteBr1ck/agy-powertools` 并基于最新 `beta` 分支将上方 JSON 条目加入 `plugins/registry.json` 的 `mods` 末尾。

## 3. PR 标题与正文模板

**PR 标题**：
`feat(registry): add agy-powertools-mods-agent-commander companion subagent adapter`

**PR 正文**：

```markdown
### Summary
Adds `agy-powertools-mods-agent-commander` (maintained in https://github.com/buguoshixc/agent-commander) to `plugins/registry.json`.

It implements **Companion Subagent Adapter Protocol v1** (`subagent-adapter.json` + NDJSON stdio `probe` / `run`) so Powertools users can opt into using locally installed ACP/CLI coding agents (**DeepSeek Harness `dsh`**, **Qoder Desktop / Qoder CN**, **Qoder CLI**, **OpenCode**, and **Gemini CLI**) via Powertools' native Subagents UI and official MCP (`mod:agent-commander::*`).

### Compliance & Safety Checklist
- [x] Standard ID & directory naming: `agy-powertools-mods-agent-commander` (`legacyCompatible: false`)
- [x] Repository root contains MIT `LICENSE`, `powertools-mod/plugin.json`, `powertools-mod/subagent-adapter.json`, and bilingual README with clear runtime/path disclosure and uninstall instructions
- [x] Does NOT patch `app.asar`, modify `agy-powertools/` files, touch OS keyrings/Refresh Tokens, or inject `rules/AGENTS.md`
- [x] Bounded `< 4s` `probe` with local cache (`probe-cache.json`), strict headless 4-tier permission enforcement (`read-only` / `workspace-write` / `workspace-exec` / `full-access`), `ephemeral: true` zero-persistence compliance, and fail-fast invalid `sessionId` handling
- [x] Releases archive (`agy-powertools-mods-agent-commander-<version>.zip`) is self-contained (zero `npm install` needed)

### Related
- Follows the companion adapter protocol introduced in #406 and the feedback from #337.
```
