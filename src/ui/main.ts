import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type { McpUiHostContext } from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import type {
  AgentConfig,
  AgentRuntimeInfo,
  DashboardState,
  DiffSummary,
  PendingApproval,
  PermissionTier,
  TaskRecord,
} from '../shared/types.js';

const ToggleAuxPaneSchema = z.object({ isError: z.boolean().optional() }).passthrough();
const EmptyOrErrorSchema = z.object({ isError: z.boolean().optional() }).passthrough();

// autoResize must stay off: Qoder only wants explicit size-changed notifications while inline.
const app = new App(
  { name: 'Agent Commander', version: '0.2.0' },
  { availableDisplayModes: ['inline', 'fullscreen'] },
  { autoResize: false },
);

let currentState: DashboardState | undefined;
let activeTab: 'workers' | 'agents' = 'workers';
let busyAction = false;
let inFlightPoll = false;
let pollTimer: number | undefined;
let toastTimer: number | undefined;
let toastMessage: { text: string; isError?: boolean } | undefined;
let diffModal: { taskId: string; diff: DiffSummary; worktreePath?: string } | undefined;
let showAgentForm = false;
let editingAgentId: string | undefined;
let hostContext: McpUiHostContext | undefined;
let closed = false;

function toFileUri(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return `file:///${normalized}`;
  }
  return `file://${normalized.startsWith('/') ? '' : '/'}${normalized}`;
}

function normalizeFsPath(filePath: string): string {
  return /^[a-zA-Z]:\\/.test(filePath) ? filePath.replace(/\\/g, '/') : filePath;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${sec % 60}s`;
}

function statusBadgeClass(status: string): string {
  if (status === 'completed' || status === 'merged') return 'ac-badge ac-badge--ok';
  if (status === 'waiting_approval' || status === 'conflict') return 'ac-badge ac-badge--warn';
  if (status === 'failed' || status === 'cancelled' || status === 'discarded') {
    return 'ac-badge ac-badge--danger';
  }
  return 'ac-badge ac-badge--info';
}

function statusLabel(status: TaskRecord['status']): string {
  switch (status) {
    case 'running':
      return '运行中';
    case 'waiting_approval':
      return '待审批';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '已取消';
    case 'queued':
      return '排队中';
  }
}

function setToast(text: string, isError = false): void {
  if (closed) return;
  toastMessage = { text, isError };
  render();
  if (toastTimer !== undefined) {
    window.clearTimeout(toastTimer);
  }
  toastTimer = window.setTimeout(() => {
    toastTimer = undefined;
    if (toastMessage?.text === text) {
      toastMessage = undefined;
      render();
    }
  }, 4500);
}

function applyPayload(structured: unknown): void {
  if (closed) return;
  if (!structured || typeof structured !== 'object') return;
  const obj = structured as Record<string, unknown>;
  if (obj.state && typeof obj.state === 'object') {
    currentState = obj.state as DashboardState;
  } else if (obj.settings && obj.agents && obj.tasks) {
    currentState = obj as unknown as DashboardState;
  }
  if (obj.initialTab === 'workers' || obj.initialTab === 'agents') {
    activeTab = obj.initialTab;
  }
  schedulePolling();
  render();
}

function schedulePolling(): void {
  if (closed) return;
  if (pollTimer !== undefined) {
    window.clearTimeout(pollTimer);
    pollTimer = undefined;
  }
  const hasActive = currentState?.tasks.some(
    (t) => t.status === 'running' || t.status === 'waiting_approval',
  );
  if (!hasActive) return;

  pollTimer = window.setTimeout(() => {
    pollTimer = undefined;
    void refreshState(false);
  }, 2000);
}

async function callServer(name: string, args: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  if (closed) return undefined;
  const caps = app.getHostCapabilities();
  if (!caps?.serverTools) {
    setToast('当前视图不支持服务端工具调用。', true);
    return undefined;
  }
  const result = await app.callServerTool({ name, arguments: args });
  if (result.isError) {
    const errText =
      result.content
        ?.map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
        .join(' ') || '操作失败';
    setToast(errText, true);
    return undefined;
  }
  return result.structuredContent as Record<string, unknown> | undefined;
}

async function refreshState(forceProbe = false): Promise<void> {
  if (closed || inFlightPoll) return;
  if (!forceProbe && (busyAction || showAgentForm || diffModal)) {
    schedulePolling();
    return;
  }
  inFlightPoll = true;
  try {
    const tool = forceProbe ? 'app_refresh_agents' : 'app_get_state';
    const sc = await callServer(tool, {});
    if (sc && !busyAction) applyPayload(sc);
  } catch (err) {
    if (forceProbe) {
      setToast(err instanceof Error ? err.message : String(err), true);
    }
  } finally {
    inFlightPoll = false;
  }
}

async function runAction(fn: () => Promise<void>): Promise<void> {
  if (closed || busyAction) return;
  busyAction = true;
  render();
  try {
    await fn();
  } catch (err) {
    setToast(err instanceof Error ? err.message : String(err), true);
  } finally {
    busyAction = false;
    render();
  }
}

async function openFileInPane(absPath: string): Promise<void> {
  if (closed) return;

  // Qoder exposes its local-file bridge through host capabilities.
  const caps = app.getHostCapabilities() as unknown as Record<string, unknown> | undefined;
  const exp = caps?.experimental as Record<string, unknown> | undefined;

  if (exp?.['qoder/files']) {
    try {
      const res = await app.request(
        {
          method: 'qoder/files/open',
          params: { path: normalizeFsPath(absPath) },
        } as unknown as Parameters<typeof app.request>[0],
        EmptyOrErrorSchema,
      );
      if (!res?.isError) return;
    } catch {
      // Older Qoder builds may not route the bridge yet; try Antigravity below.
    }
  }

  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri: toFileUri(absPath) },
      } as unknown as Parameters<typeof app.request>[0],
      ToggleAuxPaneSchema,
    );
    if (!res?.isError) return;
  } catch {
    // Global view or unsupported host returns -32601 / isError
  }

  setToast('当前宿主不支持在本次会话中打开本地文件，请在编辑器中直接打开该路径。');
}

function renderApprovals(approvals: PendingApproval[]): string {
  if (approvals.length === 0) return '';
  return `
    <section class="ac-approvals">
      ${approvals
        .map(
          (apr) => `
        <div class="ac-approval-card">
          <div class="ac-approval-head">
            <div>
              <span class="ac-badge ac-badge--danger">待审批 · ${escapeHtml(apr.riskLevel.toUpperCase())}</span>
              <strong style="margin-left:6px;">${escapeHtml(apr.toolName)}</strong>
              <span class="ac-muted ac-mono" style="margin-left:6px;">${escapeHtml(apr.taskId)} / ${escapeHtml(apr.agentId)}</span>
            </div>
            <div class="ac-control-group">
              <button class="ac-btn ac-btn--success ac-btn--sm" data-action="approve" data-id="${escapeHtml(apr.approvalId)}" ${busyAction ? 'disabled' : ''}>允许一次</button>
              <button class="ac-btn ac-btn--danger ac-btn--sm" data-action="deny" data-id="${escapeHtml(apr.approvalId)}" ${busyAction ? 'disabled' : ''}>拒绝</button>
            </div>
          </div>
          <div class="ac-mono">${escapeHtml(apr.summary)}</div>
          <div class="ac-muted">${escapeHtml(apr.reason)}</div>
          ${
            apr.rawInput !== undefined
              ? `<details><summary class="ac-muted" style="cursor:pointer;">查看原始参数</summary><pre class="ac-pre">${escapeHtml(JSON.stringify(apr.rawInput, null, 2))}</pre></details>`
              : ''
          }
        </div>
      `,
        )
        .join('')}
    </section>
  `;
}

function renderTaskCard(task: TaskRecord, now: number): string {
  const duration = formatDuration((task.completedAt ?? now) - task.createdAt);
  const canStop = task.status === 'running' || task.status === 'waiting_approval';
  const canWorktreeAct = Boolean(task.worktree) && (task.worktreeState === 'active' || task.worktreeState === 'conflict') && !canStop;
  const basePath = task.worktree?.worktreePath ?? task.effectiveCwd;
  const changed = task.diffSummary?.changedFiles ?? [];
  const recentTools = task.toolActivities.slice(-5);

  return `
    <article class="ac-card">
      <div class="ac-card-row">
        <div>
          <span class="${statusBadgeClass(task.status)}">${statusLabel(task.status)}</span>
          <strong class="ac-card-title" style="margin-left:6px;">${escapeHtml(task.agentName)}</strong>
          <span class="ac-badge" style="margin-left:4px;">${escapeHtml(task.permission)}</span>
          ${task.worktree ? `<span class="ac-badge" style="margin-left:4px;">worktree:${escapeHtml(task.worktreeState ?? 'active')}</span>` : ''}
        </div>
        <div class="ac-muted ac-mono">
          ${escapeHtml(task.taskId)} · ${duration}
        </div>
      </div>

      <div class="ac-muted">${escapeHtml(task.prompt.slice(0, 200))}${task.prompt.length > 200 ? '...' : ''}</div>

      <div class="ac-muted ac-mono">
        cwd: ${escapeHtml(task.effectiveCwd)}${task.model ? ` · model: ${escapeHtml(task.model)}` : ''}${task.sessionId ? ` · ses: ${escapeHtml(task.sessionId.slice(0, 12))}` : ''}
      </div>

      ${task.isolationFallbackReason ? `<div class="ac-muted">ⓘ ${escapeHtml(task.isolationFallbackReason)}</div>` : ''}

      ${
        recentTools.length > 0
          ? `<div class="ac-tools-list">
              ${recentTools
                .map(
                  (tool) => `
                <div class="ac-tool-item">
                  <span class="ac-mono">${escapeHtml(tool.title)}</span>
                  <span class="${statusBadgeClass(tool.status)}">${escapeHtml(tool.status)}</span>
                </div>
              `,
                )
                .join('')}
            </div>`
          : ''
      }

      ${
        changed.length > 0
          ? `<div>
              <div class="ac-label" style="margin-bottom:4px;">变更文件 (${changed.length})：</div>
              <div class="ac-files">
                ${changed
                  .slice(0, 12)
                  .map(
                    (f) => `<button class="ac-file-chip" data-action="open-file" data-path="${escapeHtml(`${basePath.replace(/[\\/]$/, '')}/${f.path}`)}" title="打开文件">${escapeHtml(f.status[0]?.toUpperCase() ?? 'M')} ${escapeHtml(f.path)}</button>`,
                  )
                  .join('')}
              </div>
            </div>`
          : ''
      }

      ${task.error ? `<pre class="ac-pre" style="color:var(--ac-danger);">${escapeHtml(task.error)}</pre>` : ''}

      ${
        task.outputText
          ? `<details ${task.status === 'completed' ? '' : ''}>
              <summary class="ac-muted" style="cursor:pointer;">查看输出摘要 (${task.outputText.length} 字符)</summary>
              <pre class="ac-pre">${escapeHtml(task.outputText.slice(0, 4000))}</pre>
            </details>`
          : ''
      }

      <div class="ac-control-group">
        ${canStop ? `<button class="ac-btn ac-btn--danger ac-btn--sm" data-action="cancel-task" data-id="${escapeHtml(task.taskId)}" ${busyAction ? 'disabled' : ''}>停止任务</button>` : ''}
        ${task.worktree ? `<button class="ac-btn ac-btn--sm" data-action="view-diff" data-id="${escapeHtml(task.taskId)}" ${busyAction ? 'disabled' : ''}>查看 Diff</button>` : ''}
        ${canWorktreeAct ? `<button class="ac-btn ac-btn--primary ac-btn--sm" data-action="merge-task" data-id="${escapeHtml(task.taskId)}" ${busyAction ? 'disabled' : ''}>合并到主工作区</button>` : ''}
        ${canWorktreeAct ? `<button class="ac-btn ac-btn--sm" data-action="discard-task" data-id="${escapeHtml(task.taskId)}" ${busyAction ? 'disabled' : ''}>丢弃</button>` : ''}
      </div>
    </article>
  `;
}

function renderWorkersTab(state: DashboardState): string {
  if (state.tasks.length === 0) {
    return `<div class="ac-empty">暂无外部派发任务。在主对话中提出编码、重构或测试需求后，外部 Worker 的运行状态、工具流与 Diff 将在此处实时展示。</div>`;
  }
  return `<div class="ac-list">${state.tasks.map((t) => renderTaskCard(t, state.serverTime)).join('')}</div>`;
}

function renderAgentForm(editing?: AgentConfig): string {
  if (!showAgentForm) return '';
  const isEdit = Boolean(editing);
  const protocol = editing?.protocol ?? 'acp';
  const fallbackCommands = editing?.fallbackCommands?.join(', ') ?? '';
  const cliArgs = editing?.cliOptions?.argsTemplate?.join(' ') ?? '-p {{prompt}}';
  const resumeArgs = editing?.cliOptions?.resumeArgsTemplate?.join(' ') ?? '';
  const promptVia = editing?.cliOptions?.promptVia ?? 'arg';
  const outputFormat = editing?.cliOptions?.outputFormat ?? 'text';
  const ndjsonDialect = editing?.cliOptions?.ndjsonDialect ?? 'dsh';

  return `
    <div class="ac-card" style="border-color: var(--ac-accent);">
      <div class="ac-card-row">
        <strong>${isEdit ? `编辑 Agent: ${escapeHtml(editing!.id)}` : '注册自定义外部 Agent'}</strong>
        <button class="ac-btn ac-btn--sm" data-action="close-agent-form">取消</button>
      </div>
      <form id="agent-form" class="ac-list" style="gap:8px;">
        <div class="ac-grid">
          <div class="ac-field">
            <label class="ac-label">ID (唯一标识)</label>
            <input class="ac-input" name="id" required pattern="[a-zA-Z0-9_-]+" value="${escapeHtml(editing?.id ?? '')}" ${isEdit ? 'readonly' : ''} placeholder="例如 my-agent" />
          </div>
          <div class="ac-field">
            <label class="ac-label">显示名称</label>
            <input class="ac-input" name="name" required value="${escapeHtml(editing?.name ?? '')}" placeholder="例如 My Coding Agent" />
          </div>
          <div class="ac-field">
            <label class="ac-label">协议类型</label>
            <select class="ac-select" name="protocol" id="agent-form-protocol">
              <option value="acp" ${protocol === 'acp' ? 'selected' : ''}>ACP (JSON-RPC stdio)</option>
              <option value="cli" ${protocol === 'cli' ? 'selected' : ''}>通用 CLI 子进程</option>
            </select>
          </div>
          <div class="ac-field">
            <label class="ac-label">可执行命令</label>
            <input class="ac-input" name="command" required value="${escapeHtml(editing?.command ?? '')}" placeholder="例如 dsh 或 claude-code-acp" />
          </div>
        </div>
        <div class="ac-field">
          <label class="ac-label">固定启动参数 (空格分隔)</label>
          <input class="ac-input" name="args" value="${escapeHtml(editing?.args?.join(' ') ?? '')}" placeholder="例如 --profile acp" />
        </div>
        <div class="ac-field">
          <label class="ac-label">备选命令别名 (逗号或空格分隔，可选)</label>
          <input class="ac-input" name="fallbackCommands" value="${escapeHtml(fallbackCommands)}" placeholder="例如 agent 或 qoderclicn" />
        </div>
        <div id="cli-extra-fields" class="ac-grid" style="${protocol === 'cli' ? '' : 'display:none;'}">
          <div class="ac-field">
            <label class="ac-label">CLI Prompt 传入方式</label>
            <select class="ac-select" name="promptVia">
              <option value="arg" ${promptVia === 'arg' ? 'selected' : ''}>命令行参数 ({{prompt}})</option>
              <option value="stdin" ${promptVia === 'stdin' ? 'selected' : ''}>标准输入 stdin</option>
            </select>
          </div>
          <div class="ac-field">
            <label class="ac-label">CLI 输出格式</label>
            <select class="ac-select" name="outputFormat">
              <option value="text" ${outputFormat === 'text' ? 'selected' : ''}>纯文本 stdout</option>
              <option value="ndjson" ${outputFormat === 'ndjson' ? 'selected' : ''}>NDJSON 事件流</option>
            </select>
          </div>
          <div class="ac-field">
            <label class="ac-label">NDJSON 方言 (输出为 NDJSON 时生效)</label>
            <select class="ac-select" name="ndjsonDialect">
              <option value="dsh" ${ndjsonDialect === 'dsh' ? 'selected' : ''}>DSH 默认事件流</option>
              <option value="claude" ${ndjsonDialect === 'claude' ? 'selected' : ''}>Claude stream-json</option>
              <option value="codex" ${ndjsonDialect === 'codex' ? 'selected' : ''}>Codex exec --json</option>
              <option value="gemini" ${ndjsonDialect === 'gemini' ? 'selected' : ''}>Gemini stream-json</option>
              <option value="generic" ${ndjsonDialect === 'generic' ? 'selected' : ''}>通用兼容 (generic)</option>
            </select>
          </div>
          <div class="ac-field" style="grid-column: 1 / -1;">
            <label class="ac-label">CLI 参数模板 (支持 {{prompt}} {{cwd}} {{model}} {{reasoningEffort}} {{sessionId}} {{permissionArgs}})</label>
            <input class="ac-input" name="argsTemplate" value="${escapeHtml(cliArgs)}" />
          </div>
          <div class="ac-field" style="grid-column: 1 / -1;">
            <label class="ac-label">会话恢复参数模板 (可选，留空表示不启用恢复)</label>
            <input class="ac-input" name="resumeArgsTemplate" value="${escapeHtml(resumeArgs)}" placeholder="例如 -p --resume {{sessionId}} --output-format stream-json" />
          </div>
        </div>
        <div class="ac-control-group">
          <button type="submit" class="ac-btn ac-btn--primary" ${busyAction ? 'disabled' : ''}>保存并探测</button>
        </div>
      </form>
    </div>
  `;
}

function renderGroupedModelOptions(
  models: AgentRuntimeInfo['models'],
  selectedModel?: string,
): string {
  const groups = new Map<string, AgentRuntimeInfo['models']>();
  for (const m of models) {
    const key = m.provider ?? '';
    const list = groups.get(key) ?? [];
    list.push(m);
    groups.set(key, list);
  }

  return [...groups.entries()]
    .map(([provider, items]) => {
      const optionsHtml = items
        .map(
          (m) =>
            `<option value="${escapeHtml(m.value)}" ${selectedModel === m.value ? 'selected' : ''}>${escapeHtml(m.name)}</option>`,
        )
        .join('');
      return provider
        ? `<optgroup label="${escapeHtml(provider)}">${optionsHtml}</optgroup>`
        : optionsHtml;
    })
    .join('');
}

function renderAgentsTab(state: DashboardState): string {
  const { settings, agents } = state;
  const defaultAgent = agents.find((a) => a.id === settings.defaultAgentId);
  const models = defaultAgent?.models ?? [];
  const reasoningOpts = defaultAgent?.reasoningOptions ?? [];
  const editingAgent = editingAgentId
    ? settings.agents.find((a) => a.id === editingAgentId)
    : undefined;

  return `
    <div class="ac-list">
      <div class="ac-card">
        <div class="ac-card-row">
          <strong>默认派发路由</strong>
          <button class="ac-btn ac-btn--sm" data-action="open-agent-form">+ 注册外部 Agent</button>
        </div>
        <div class="ac-grid">
          <div class="ac-field">
            <label class="ac-label">默认外部 Agent</label>
            <select class="ac-select" id="select-default-agent" ${busyAction ? 'disabled' : ''}>
              ${agents
                .map(
                  (a) =>
                    `<option value="${escapeHtml(a.id)}" ${a.id === settings.defaultAgentId ? 'selected' : ''}>${escapeHtml(a.name)}${a.installed ? '' : ' (未检测到)'}</option>`,
                )
                .join('')}
            </select>
          </div>
          <div class="ac-field">
            <label class="ac-label">默认模型 (由 ACP 实时读取)</label>
            <select class="ac-select" id="select-default-model" ${busyAction || models.length === 0 ? 'disabled' : ''}>
              <option value="">跟随目标 Agent 默认模型</option>
              ${renderGroupedModelOptions(models, settings.defaultModel)}
            </select>
          </div>
          <div class="ac-field">
            <label class="ac-label">默认推理强度</label>
            <select class="ac-select" id="select-default-reasoning" ${busyAction || reasoningOpts.length === 0 ? 'disabled' : ''}>
              <option value="">跟随模型默认</option>
              ${reasoningOpts
                .map(
                  (r) =>
                    `<option value="${escapeHtml(r.value)}" ${settings.defaultReasoningEffort === r.value ? 'selected' : ''}>${escapeHtml(r.name)}</option>`,
                )
                .join('')}
            </select>
          </div>
        </div>
      </div>

      ${renderAgentForm(editingAgent)}

      ${agents
        .map((a: AgentRuntimeInfo) => {
          const badgeClass = !a.installed
            ? 'ac-badge'
            : a.connected
              ? 'ac-badge ac-badge--ok'
              : 'ac-badge ac-badge--info';
          const badgeText = !a.installed ? '未安装' : a.connected ? 'ACP 已连接' : '已就绪';
          const providers = [...new Set(a.models.map((m) => m.provider).filter(Boolean))] as string[];
          return `
          <div class="ac-card">
            <div class="ac-card-row">
              <div>
                <strong>${escapeHtml(a.name)}</strong>
                <span class="ac-badge" style="margin-left:5px;">${escapeHtml(a.protocol.toUpperCase())}</span>
                <span class="${badgeClass}" style="margin-left:4px;">${badgeText}</span>
                ${a.models.length > 0 ? `<span class="ac-badge" style="margin-left:4px;">${a.models.length} 模型</span>` : ''}
                ${providers.map((p) => `<span class="ac-badge ac-badge--info" style="margin-left:4px;">${escapeHtml(p)}</span>`).join('')}
              </div>
              <div class="ac-control-group">
                <button class="ac-btn ac-btn--sm" data-action="toggle-agent" data-id="${escapeHtml(a.id)}" ${busyAction ? 'disabled' : ''}>${a.enabled ? '已启用' : '已禁用'}</button>
                <button class="ac-btn ac-btn--sm" data-action="edit-agent" data-id="${escapeHtml(a.id)}" ${busyAction ? 'disabled' : ''}>编辑</button>
                ${!a.builtin ? `<button class="ac-btn ac-btn--danger ac-btn--sm" data-action="delete-agent" data-id="${escapeHtml(a.id)}" ${busyAction ? 'disabled' : ''}>删除</button>` : ''}
              </div>
            </div>
            <div class="ac-muted ac-mono">
              cmd: ${escapeHtml(a.command)} ${escapeHtml(a.args.join(' '))}${a.fallbackCommands?.length ? ` (aliases: ${escapeHtml(a.fallbackCommands.join(', '))})` : ''}${a.resolvedExecutable ? ` -> ${escapeHtml(a.resolvedExecutable)}` : ''}
            </div>
            ${a.description ? `<div class="ac-muted">${escapeHtml(a.description)}</div>` : ''}
            ${a.id === 'dsh' ? `<div class="ac-muted">ⓘ 自动同步 DSH Web/Desktop 的第三方 API 配置；在 DSH 新增接口后点击「刷新探测」即可加载。</div>` : ''}
            ${a.id === 'qoder-desktop' ? `<div class="ac-muted">ⓘ 自动发现本机 Qoder / Qoder CN 桌面端内置 ACP 运行时；首次使用需完成 Qoder CLI 登录或配置 QODER_PERSONAL_ACCESS_TOKEN。</div>` : ''}
            ${a.id === 'qoder-cli' ? `<div class="ac-muted">ⓘ 自动匹配系统 PATH 中的 qodercli / qoderclicn（--acp 模式）。</div>` : ''}
            ${a.probeError ? `<div class="ac-muted" style="color:var(--ac-danger);">探测错误: ${escapeHtml(a.probeError)}</div>` : ''}
          </div>
        `;
        })
        .join('')}
    </div>
  `;
}

function renderDiffModal(): string {
  if (!diffModal) return '';
  return `
    <div class="ac-modal-backdrop" id="diff-backdrop">
      <div class="ac-modal">
        <div class="ac-card-row">
          <div>
            <strong>变更 Diff 审查 · ${escapeHtml(diffModal.taskId)}</strong>
            ${diffModal.worktreePath ? `<div class="ac-muted ac-mono">${escapeHtml(diffModal.worktreePath)}</div>` : ''}
          </div>
          <button class="ac-btn ac-btn--sm" data-action="close-diff">关闭</button>
        </div>
        <div class="ac-muted ac-mono">${escapeHtml(diffModal.diff.statText)}</div>
        <div class="ac-modal-body">
          <pre class="ac-pre" style="max-height:none;">${escapeHtml(diffModal.diff.diffPreview || '(无文本差异)')}</pre>
        </div>
      </div>
    </div>
  `;
}

function measureContentHeight(): number {
  const root = document.getElementById('app');
  const target = root?.firstElementChild ?? root;
  if (!target) return 0;
  return Math.ceil(target.getBoundingClientRect().height);
}

function reportInlineSize(): void {
  // Hosts only accept inline height notifications; fullscreen/independent views
  // own their viewport and must never be resized from inside the app.
  if (closed || hostContext?.displayMode !== 'inline') return;
  const height = measureContentHeight();
  if (height <= 0) return;
  void app.sendSizeChanged({ height }).catch(() => undefined);
}

function render(): void {
  const root = document.getElementById('app');
  if (!root) return;

  if (!currentState) {
    root.innerHTML = `<div class="ac-shell"><div class="ac-empty">正在连接 Agent Commander 服务...</div></div>`;
    reportInlineSize();
    return;
  }

  const { settings, pendingApprovals, tasks } = currentState;
  const tiers: Array<{ id: PermissionTier; label: string }> = [
    { id: 'read-only', label: '只读' },
    { id: 'workspace-write', label: '工作区写入' },
    { id: 'full-access', label: '完全权限' },
  ];

  root.innerHTML = `
    <div class="ac-shell">
      <header class="ac-header">
        <div class="ac-header-top">
          <div class="ac-brand">
            <span class="ac-brand-title">Agent Commander</span>
            <span class="ac-badge ${settings.commanderEnabled ? 'ac-badge--ok' : 'ac-badge--warn'}">
              ${settings.commanderEnabled ? '指挥模式开启' : '指挥模式暂停'}
            </span>
          </div>
          <div class="ac-control-group">
            <button class="ac-toggle" data-action="toggle-commander" ${busyAction ? 'disabled' : ''}>
              <span class="ac-dot ${settings.commanderEnabled ? 'ac-dot--on' : ''}"></span>
              <span>${settings.commanderEnabled ? '停用指挥' : '启用指挥'}</span>
            </button>
            <button class="ac-btn ac-btn--sm" data-action="refresh" ${busyAction ? 'disabled' : ''}>刷新探测</button>
          </div>
        </div>

        <div class="ac-controls">
          <div class="ac-control-group">
            <span class="ac-label">默认权限:</span>
            <div class="ac-segmented" role="group" aria-label="默认权限等级">
              ${tiers
                .map(
                  (t) =>
                    `<button class="ac-seg-btn ${settings.defaultPermission === t.id ? 'is-active' : ''}" data-action="set-tier" data-tier="${t.id}" ${busyAction ? 'disabled' : ''}>${t.label}</button>`,
                )
                .join('')}
            </div>
          </div>

          <button class="ac-toggle" data-action="toggle-worktree" ${busyAction ? 'disabled' : ''} title="并行写入任务自动创建独立 Git Worktree 隔离分支">
            <span class="ac-dot ${settings.autoWorktree ? 'ac-dot--on' : ''}"></span>
            <span>自动 Worktree 隔离</span>
          </button>
        </div>
      </header>

      ${
        toastMessage
          ? `<div class="ac-toast ${toastMessage.isError ? 'ac-toast--error' : ''}"><span>${escapeHtml(toastMessage.text)}</span><button class="ac-btn ac-btn--sm" data-action="dismiss-toast">×</button></div>`
          : ''
      }

      ${renderApprovals(pendingApprovals)}

      <nav class="ac-tabs">
        <button class="ac-tab ${activeTab === 'workers' ? 'is-active' : ''}" data-action="tab" data-tab="workers">运行看板 (${tasks.length})</button>
        <button class="ac-tab ${activeTab === 'agents' ? 'is-active' : ''}" data-action="tab" data-tab="agents">Agent 与模型 (${currentState.agents.length})</button>
      </nav>

      <main>
        ${activeTab === 'workers' ? renderWorkersTab(currentState) : renderAgentsTab(currentState)}
      </main>
    </div>
    ${renderDiffModal()}
  `;
  reportInlineSize();
}

document.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-action]');
  if (!target) {
    if ((event.target as HTMLElement | null)?.id === 'diff-backdrop') {
      diffModal = undefined;
      render();
    }
    return;
  }

  const action = target.dataset.action;
  const id = target.dataset.id ?? '';

  if (action === 'tab') {
    activeTab = target.dataset.tab === 'agents' ? 'agents' : 'workers';
    render();
    return;
  }
  if (action === 'dismiss-toast') {
    toastMessage = undefined;
    render();
    return;
  }
  if (action === 'close-diff') {
    diffModal = undefined;
    render();
    return;
  }
  if (action === 'open-agent-form') {
    editingAgentId = undefined;
    showAgentForm = true;
    render();
    return;
  }
  if (action === 'edit-agent') {
    editingAgentId = id;
    showAgentForm = true;
    render();
    return;
  }
  if (action === 'close-agent-form') {
    showAgentForm = false;
    editingAgentId = undefined;
    render();
    return;
  }
  if (action === 'open-file') {
    const filePath = target.dataset.path;
    if (filePath) void openFileInPane(filePath);
    return;
  }

  if (action === 'set-tier') {
    const tier = target.dataset.tier as PermissionTier | undefined;
    if (!tier) return;
    void runAction(async () => {
      const sc = await callServer('app_update_settings', { defaultPermission: tier });
      if (sc) {
        applyPayload(sc);
        setToast(`默认权限已切换为 ${tier}`);
      }
    });
    return;
  }

  if (action === 'toggle-commander') {
    if (!currentState) return;
    const nextVal = !currentState.settings.commanderEnabled;
    void runAction(async () => {
      const sc = await callServer('app_update_settings', { commanderEnabled: nextVal });
      if (sc) applyPayload(sc);
    });
    return;
  }

  if (action === 'toggle-worktree') {
    if (!currentState) return;
    const nextVal = !currentState.settings.autoWorktree;
    void runAction(async () => {
      const sc = await callServer('app_update_settings', { autoWorktree: nextVal });
      if (sc) applyPayload(sc);
    });
    return;
  }

  if (action === 'refresh') {
    void runAction(async () => {
      await refreshState(true);
      setToast('已完成外部 Agent 实时探测');
    });
    return;
  }

  if (action === 'approve' || action === 'deny') {
    const decision = action === 'approve' ? 'allow' : 'deny';
    void runAction(async () => {
      const sc = await callServer('app_resolve_approval', { approvalId: id, decision });
      if (sc) applyPayload(sc);
    });
    return;
  }

  if (action === 'cancel-task') {
    void runAction(async () => {
      const sc = await callServer('app_cancel_task', { taskId: id });
      if (sc) applyPayload(sc);
    });
    return;
  }

  if (action === 'view-diff') {
    void runAction(async () => {
      const sc = await callServer('app_get_task_diff', { taskId: id });
      if (sc && sc.diff) {
        const wt = sc.worktree as { worktreePath?: string } | undefined;
        diffModal = {
          taskId: id,
          diff: sc.diff as DiffSummary,
          worktreePath: wt?.worktreePath,
        };
        render();
      }
    });
    return;
  }

  if (action === 'merge-task') {
    void runAction(async () => {
      const sc = await callServer('app_merge_task', { taskId: id });
      if (sc) {
        applyPayload(sc);
        const mergeRes = sc.mergeResult as { merged?: boolean; note?: string; error?: string } | undefined;
        if (mergeRes?.merged) {
          setToast(mergeRes.note ?? '已合并到主工作区');
        } else {
          setToast(mergeRes?.error ?? '合并发生冲突，已保留 Worktree 现场', true);
        }
      }
    });
    return;
  }

  if (action === 'discard-task') {
    void runAction(async () => {
      const sc = await callServer('app_discard_task', { taskId: id });
      if (sc) {
        applyPayload(sc);
        setToast(`已清理任务 ${id} 的 Worktree`);
      }
    });
    return;
  }

  if (action === 'toggle-agent') {
    const agent = currentState?.settings.agents.find((a) => a.id === id);
    if (!agent) return;
    void runAction(async () => {
      const sc = await callServer('app_save_agent', {
        ...agent,
        enabled: !agent.enabled,
      });
      if (sc) applyPayload(sc);
    });
    return;
  }

  if (action === 'delete-agent') {
    void runAction(async () => {
      const sc = await callServer('app_delete_agent', { agentId: id });
      if (sc) {
        applyPayload(sc);
        setToast(`已删除自定义 Agent: ${id}`);
      }
    });
  }
});

document.addEventListener('change', (event) => {
  const el = event.target as HTMLSelectElement | null;
  if (!el) return;

  if (el.id === 'agent-form-protocol') {
    const cliBox = document.getElementById('cli-extra-fields');
    if (cliBox) {
      cliBox.style.display = el.value === 'cli' ? '' : 'none';
    }
    return;
  }

  if (el.id === 'select-default-agent') {
    void runAction(async () => {
      const sc = await callServer('app_update_settings', {
        defaultAgentId: el.value,
        defaultModel: null,
        defaultReasoningEffort: null,
      });
      if (sc) applyPayload(sc);
    });
    return;
  }

  if (el.id === 'select-default-model') {
    void runAction(async () => {
      const sc = await callServer('app_update_settings', {
        defaultModel: el.value || null,
        defaultReasoningEffort: null,
      });
      if (sc) applyPayload(sc);
    });
    return;
  }

  if (el.id === 'select-default-reasoning') {
    void runAction(async () => {
      const sc = await callServer('app_update_settings', {
        defaultReasoningEffort: el.value || null,
      });
      if (sc) applyPayload(sc);
    });
  }
});

document.addEventListener('submit', (event) => {
  const form = event.target as HTMLFormElement | null;
  if (!form || form.id !== 'agent-form') return;
  event.preventDefault();

  const fd = new FormData(form);
  const id = String(fd.get('id') ?? '').trim();
  const name = String(fd.get('name') ?? '').trim();
  const protocol = String(fd.get('protocol') ?? 'acp') as 'acp' | 'cli';
  const command = String(fd.get('command') ?? '').trim();
  const argsStr = String(fd.get('args') ?? '').trim();
  const args = argsStr ? argsStr.split(/\s+/) : [];
  const fallbackRaw = String(fd.get('fallbackCommands') ?? '').trim();
  const fallbackCommands = fallbackRaw ? fallbackRaw.split(/[\s,]+/).filter(Boolean) : [];
  const existing = currentState?.settings.agents.find((a) => a.id === id);

  const payload: Record<string, unknown> = {
    id,
    name,
    protocol,
    command,
    ...(fallbackCommands.length > 0 ? { fallbackCommands } : {}),
    args,
    enabled: existing?.enabled ?? true,
    ...(existing?.description ? { description: existing.description } : {}),
    ...(existing?.env ? { env: existing.env } : {}),
  };

  if (protocol === 'cli') {
    const promptVia = String(fd.get('promptVia') ?? 'arg') as 'arg' | 'stdin';
    const outputFormat = String(fd.get('outputFormat') ?? 'text') as 'text' | 'ndjson';
    const ndjsonDialect = String(fd.get('ndjsonDialect') ?? 'dsh').trim();
    const tplRaw = String(fd.get('argsTemplate') ?? '').trim();
    const resumeRaw = String(fd.get('resumeArgsTemplate') ?? '').trim();
    const resumeArgsTemplate = resumeRaw ? resumeRaw.split(/\s+/).filter(Boolean) : undefined;
    payload.cliOptions = {
      promptVia,
      outputFormat,
      ...(outputFormat === 'ndjson' && ndjsonDialect ? { ndjsonDialect } : {}),
      argsTemplate: tplRaw ? tplRaw.split(/\s+/) : [],
      ...(resumeArgsTemplate?.length ? { resumeArgsTemplate } : {}),
      ...(existing?.cliOptions?.sessionIdField
        ? { sessionIdField: existing.cliOptions.sessionIdField }
        : {}),
      ...(existing?.cliOptions?.permissionArgs
        ? { permissionArgs: existing.cliOptions.permissionArgs }
        : {}),
    };
  }

  void runAction(async () => {
    const sc = await callServer('app_save_agent', payload);
    if (sc) {
      showAgentForm = false;
      editingAgentId = undefined;
      applyPayload(sc);
      setToast(`已保存 Agent: ${id}`);
    }
  });
});

function handleWindowResize(): void {
  if (closed || hostContext?.displayMode !== 'inline') return;
  reportInlineSize();
}

function dispose(): void {
  if (closed) return;
  closed = true;
  if (pollTimer !== undefined) {
    window.clearTimeout(pollTimer);
    pollTimer = undefined;
  }
  if (toastTimer !== undefined) {
    window.clearTimeout(toastTimer);
    toastTimer = undefined;
  }
  window.removeEventListener('resize', handleWindowResize);
}

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx || closed) return;
  hostContext = { ...hostContext, ...ctx };

  if (ctx.theme === 'light' || ctx.theme === 'dark') {
    // Qoder only sends hostContext.theme; set the attribute ourselves so the
    // [data-theme="dark"] token set applies even if applyDocumentTheme changes.
    document.documentElement.dataset.theme = ctx.theme;
    applyDocumentTheme(ctx.theme);
  }

  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }

  const dimensions = ctx.containerDimensions as unknown as
    | Record<string, number | undefined>
    | undefined;
  if (dimensions && 'maxHeight' in dimensions) {
    const maxHeight = dimensions['maxHeight'];
    if (typeof maxHeight === 'number' && maxHeight > 0) {
      document.documentElement.style.setProperty('--app-max-height', `${maxHeight}px`);
    }
  }

  const deepLink = (ctx as Record<string, unknown>)['qoder/deepLink'] as
    | { url?: string }
    | undefined;
  const deepLinkUrl = deepLink?.url;
  if (deepLinkUrl) {
    if (deepLinkUrl.startsWith('/agents') || deepLinkUrl.startsWith('/settings')) {
      activeTab = 'agents';
      render();
    } else if (deepLinkUrl.startsWith('/workers')) {
      activeTab = 'workers';
      render();
    }
  }
}

function renderStandalonePreview(): void {
  const root = document.getElementById('app');
  if (!root) return;
  root.innerHTML = `
    <div class="ac-shell">
      <div class="ac-empty">请在 Antigravity 或 Qoder 中通过 Agent Commander 插件打开此面板。</div>
    </div>
  `;
}

// Register handlers BEFORE connect()
app.ontoolinput = () => {
  render();
};

app.ontoolresult = (result) => {
  if (result.structuredContent) {
    applyPayload(result.structuredContent);
  }
};

app.ontoolcancelled = () => {
  setToast('工具调用已取消', true);
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

app.onteardown = async () => {
  dispose();
  return {};
};

window.addEventListener('resize', handleWindowResize);
window.addEventListener('pagehide', dispose);

async function boot(): Promise<void> {
  // Standalone browser preview has no host transport: show guidance instead of
  // waiting forever for a ui/initialize handshake that will never arrive.
  if (window.parent === window) {
    renderStandalonePreview();
    return;
  }

  render();
  try {
    await app.connect();
  } catch (err) {
    setToast(err instanceof Error ? err.message : String(err), true);
    return;
  }

  applyHostContext(app.getHostContext());
  if (!currentState) {
    await refreshState(false);
  }
  render();
  reportInlineSize();
}

void boot();
