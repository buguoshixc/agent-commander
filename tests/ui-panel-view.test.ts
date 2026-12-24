import { describe, expect, it } from 'vitest';
import { HOST_MODELS } from '../src/shared/host-models.js';
import type {
  AgentConfig,
  AgentRuntimeInfo,
  CommanderSettings,
  DashboardState,
  SchedulingSnapshot,
  TaskRecord,
  WorkflowNode,
  WorkflowRecord,
} from '../src/shared/types.js';
import {
  buildSchedulingUpdatePayload,
  isAttentionTask,
  isAttentionWorkflow,
  renderAgentsTabView,
  renderBoardToolbar,
  renderHeaderView,
  renderHostReasoningSelectContent,
  renderSchedulingSettingsCard,
  renderTaskCard,
  renderWorkflowsSection,
} from '../src/ui/workflows-view.js';

const NOW = 1_700_000_000_000;

function makeAgent(
  overrides: Partial<AgentRuntimeInfo> & { id: string; name: string },
): AgentRuntimeInfo {
  return {
    protocol: 'acp',
    enabled: true,
    builtin: true,
    command: overrides.id,
    args: [],
    installed: false,
    connected: false,
    models: [],
    reasoningOptions: [],
    ...overrides,
  };
}

function makeAgentConfig(overrides: Partial<AgentConfig> & { id: string; name: string }): AgentConfig {
  return {
    protocol: 'acp',
    command: overrides.id,
    args: [],
    enabled: true,
    builtin: true,
    ...overrides,
  };
}

function makeWorktree(taskId: string): NonNullable<TaskRecord['worktree']> {
  return {
    repoRoot: '/repo',
    worktreePath: `/repo/.worktrees/${taskId}`,
    branch: `ac/${taskId}`,
    baseSha: 'abc123',
    baseBranch: 'main',
    baseDirty: false,
  };
}

function makeTask(overrides: Partial<TaskRecord> & { taskId: string }): TaskRecord {
  return {
    agentId: 'dsh',
    agentName: 'DSH',
    permission: 'workspace-write',
    prompt: '实现一个测试任务',
    requestedCwd: '/repo',
    effectiveCwd: '/repo',
    isolation: 'none',
    status: 'completed',
    outputText: '',
    toolActivities: [],
    pendingApprovals: [],
    createdAt: NOW - 60_000,
    updatedAt: NOW - 1_000,
    completedAt: NOW - 1_000,
    ...overrides,
  };
}

function makeNode(overrides: Partial<WorkflowNode> & { nodeId: string }): WorkflowNode {
  return {
    kind: 'task',
    dependsOn: [],
    workspaceMode: 'inherit',
    status: 'pending',
    attemptTaskIds: [],
    ...overrides,
  };
}

function makeWorkflow(overrides: Partial<WorkflowRecord> & { workflowId: string }): WorkflowRecord {
  return {
    name: overrides.workflowId,
    pattern: 'dag',
    cwd: '/repo',
    status: 'completed',
    onNodeError: 'continue_independent',
    nodes: [makeNode({ nodeId: 'n1', status: 'completed' })],
    createdAt: NOW - 180_000,
    updatedAt: NOW - 60_000,
    completedAt: NOW - 60_000,
    ...overrides,
  };
}

function makeScheduling(overrides: Partial<SchedulingSnapshot> = {}): SchedulingSnapshot {
  return {
    maxConcurrentTasks: 4,
    runningGlobal: 0,
    queuedCount: 0,
    runningByAgent: {},
    queuedByAgent: {},
    perAgentMaxConcurrency: {},
    rpmBackoffEnabled: false,
    queuedTasks: [],
    ...overrides,
  };
}

function makeState(
  overrides: Partial<Omit<DashboardState, 'settings'>> & { settings?: Partial<CommanderSettings> } = {},
): DashboardState {
  const { settings: settingsOverride, ...rest } = overrides;
  const defaultAgent = makeAgent({
    id: 'dsh',
    name: 'DSH',
    installed: true,
    connected: true,
  });
  const baseSettings: CommanderSettings = {
    commanderEnabled: true,
    defaultPermission: 'workspace-write',
    defaultAgentId: 'dsh',
    autoWorktree: false,
    defaultWaitMs: 30_000,
    agents: [makeAgentConfig({ id: 'dsh', name: 'DSH' })],
  };
  return {
    settings: { ...baseSettings, ...(settingsOverride ?? {}) },
    agents: [defaultAgent],
    tasks: [],
    pendingApprovals: [],
    serverTime: NOW,
    scheduling: makeScheduling(),
    workflows: [],
    ...rest,
  };
}

describe('compact header', () => {
  it('renders a single-row header without permission tier buttons and shows the settings summary link', () => {
    const state = makeState({
      settings: { defaultPermission: 'full-access', autoWorktree: true },
    });
    const html = renderHeaderView(state, false);
    expect(html).toContain('<header class="ac-header">');
    expect(html).toContain('data-action="open-settings-tab"');
    expect(html).toContain('完全权限 · Worktree 开');
    expect(html).toContain('data-action="toggle-commander"');
    expect(html).toContain('指挥中');
    expect(html).toContain('data-action="refresh"');
    expect(html).not.toContain('data-action="set-tier"');
    expect(html).not.toContain('data-tier=');
    expect(html).not.toContain('data-action="toggle-worktree"');
    expect(html).not.toContain('默认权限');
    expect(html).not.toContain('ac-header-top');
    expect(html).not.toContain('ac-controls');
  });

  it('shows the paused state and workspace-write summary', () => {
    const state = makeState({
      settings: {
        commanderEnabled: false,
        defaultPermission: 'workspace-write',
        autoWorktree: false,
      },
    });
    const html = renderHeaderView(state, false);
    expect(html).toContain('已暂停');
    expect(html).toContain('工作区写入 · Worktree 关');
    expect(html).not.toContain('data-action="set-tier"');
    expect(html).not.toContain('指挥中');
  });
});

describe('workflow progressive disclosure', () => {
  const activeWorkflow = makeWorkflow({
    workflowId: 'wf-active',
    name: '运行中的编排',
    status: 'running',
    completedAt: undefined,
    nodes: [makeNode({ nodeId: 'n1', status: 'running' })],
  });
  const historyWorkflow = makeWorkflow({
    workflowId: 'wf-history',
    name: '历史编排',
    status: 'completed',
    nodes: [
      makeNode({ nodeId: 'n1', status: 'completed' }),
      makeNode({ nodeId: 'n2', status: 'completed' }),
      makeNode({ nodeId: 'n3', status: 'skipped' }),
    ],
  });

  it('renders historical workflows collapsed by default while active workflows render the DAG', () => {
    const historyHtml = renderWorkflowsSection([historyWorkflow], [], NOW, { busyAction: false });
    expect(historyHtml).toContain('ac-wf-card--compact');
    expect(historyHtml).not.toContain('<svg');
    expect(historyHtml).toContain('data-action="toggle-wf-expand"');
    expect(historyHtml).toContain('data-wf-id="wf-history"');
    expect(historyHtml).toContain('DAG');
    expect(historyHtml).toContain('节点 2/3');

    const activeHtml = renderWorkflowsSection([activeWorkflow], [], NOW, { busyAction: false });
    expect(activeHtml).toContain('<svg');
    expect(activeHtml).not.toContain('ac-wf-card--compact');
    expect(activeHtml).toContain('cwd: /repo');
  });

  it('expands historical workflows via expandedWorkflowIds and collapses active ones via collapsedWorkflowIds', () => {
    const expandedHistory = renderWorkflowsSection([historyWorkflow], [], NOW, {
      busyAction: false,
      expandedWorkflowIds: new Set(['wf-history']),
    });
    expect(expandedHistory).toContain('<svg');
    expect(expandedHistory).not.toContain('ac-wf-card--compact');

    const collapsedActive = renderWorkflowsSection([activeWorkflow], [], NOW, {
      busyAction: false,
      collapsedWorkflowIds: new Set(['wf-active']),
    });
    expect(collapsedActive).not.toContain('<svg');
    expect(collapsedActive).toContain('ac-wf-card--compact');
  });

  it('classifies active/attention tasks and workflows including pending worktrees and paused status', () => {
    expect(isAttentionTask(makeTask({ taskId: 't-run', status: 'running', completedAt: undefined }))).toBe(true);
    expect(isAttentionTask(makeTask({ taskId: 't-queued', status: 'queued', completedAt: undefined }))).toBe(true);
    expect(
      isAttentionTask(
        makeTask({
          taskId: 't-wt',
          status: 'completed',
          worktree: makeWorktree('t-wt'),
          worktreeState: 'active',
        }),
      ),
    ).toBe(true);
    expect(
      isAttentionTask(
        makeTask({
          taskId: 't-merged',
          status: 'completed',
          worktree: makeWorktree('t-merged'),
          worktreeState: 'merged',
        }),
      ),
    ).toBe(false);

    expect(isAttentionWorkflow(activeWorkflow)).toBe(true);
    expect(isAttentionWorkflow(makeWorkflow({ workflowId: 'wf-paused', status: 'paused' }))).toBe(true);
    expect(
      isAttentionWorkflow(
        makeWorkflow({
          workflowId: 'wf-staging',
          status: 'completed',
          stagingWorktree: makeWorktree('stage'),
        }),
      ),
    ).toBe(true);
    expect(
      isAttentionWorkflow(
        makeWorkflow({
          workflowId: 'wf-node-wt',
          status: 'completed',
          nodes: [
            makeNode({
              nodeId: 'n1',
              status: 'completed',
              worktree: makeWorktree('n1'),
              worktreeState: 'conflict',
            }),
          ],
        }),
      ),
    ).toBe(true);
    expect(isAttentionWorkflow(historyWorkflow)).toBe(false);
  });
});

describe('scheduling settings card', () => {
  it('starts collapsed without the open attribute and summarizes key values', () => {
    const state = makeState({
      scheduling: makeScheduling({ maxConcurrentTasks: 4, rpmBackoffEnabled: true }),
    });
    const html = renderSchedulingSettingsCard(state, false);
    const match = html.match(/<details[^>]*class="ac-sched-settings"[^>]*>/);
    expect(match).not.toBeNull();
    const tag = match![0];
    expect(tag).toContain('data-preserve-open');
    expect(tag).toContain('data-key="sched-settings"');
    expect(/\sopen(?=[\s>])/.test(tag)).toBe(false);
    expect(html).toContain('并发上限 4 · RPM 退避开');
  });
});

describe('history delete actions', () => {
  it('renders delete buttons for terminal tasks and not for running or queued tasks', () => {
    const completedHtml = renderTaskCard(makeTask({ taskId: 't-completed', status: 'completed' }), NOW);
    expect(completedHtml).toContain('ac-task-card--compact');
    expect(completedHtml).toContain('data-action="delete-task"');
    expect(completedHtml).toContain('data-id="t-completed"');

    const failedHtml = renderTaskCard(makeTask({ taskId: 't-failed', status: 'failed' }), NOW);
    expect(failedHtml).toContain('data-action="delete-task"');
    expect(failedHtml).toContain('data-id="t-failed"');

    const runningHtml = renderTaskCard(
      makeTask({ taskId: 't-running', status: 'running', completedAt: undefined }),
      NOW,
    );
    expect(runningHtml).toContain('ac-task-card--expanded');
    expect(runningHtml).not.toContain('data-action="delete-task"');

    const queuedHtml = renderTaskCard(
      makeTask({ taskId: 't-queued', status: 'queued', completedAt: undefined }),
      NOW,
    );
    expect(queuedHtml).not.toContain('data-action="delete-task"');
  });

  it('asks for inline confirmation when a task still has an active worktree', () => {
    const task = makeTask({
      taskId: 't-worktree',
      status: 'completed',
      worktree: makeWorktree('t-worktree'),
      worktreeState: 'active',
    });
    const confirmHtml = renderTaskCard(task, NOW, { expanded: false, confirmDelete: true });
    expect(confirmHtml).toContain('data-action="confirm-delete-task"');
    expect(confirmHtml).toContain('data-id="t-worktree"');
    expect(confirmHtml).toContain('删除并丢弃 Worktree');
    expect(confirmHtml).toContain('data-action="cancel-delete-confirm"');
  });

  it('renders workflow delete buttons only for terminal workflows and supports inline confirmation', () => {
    const terminalWorkflow = makeWorkflow({ workflowId: 'wf-done', status: 'completed' });
    const terminalHtml = renderWorkflowsSection([terminalWorkflow], [], NOW, { busyAction: false });
    expect(terminalHtml).toContain('data-action="delete-workflow"');
    expect(terminalHtml).toContain('data-wf-id="wf-done"');

    const partialWorkflow = makeWorkflow({ workflowId: 'wf-partial', status: 'partial_failed' });
    expect(
      renderWorkflowsSection([partialWorkflow], [], NOW, { busyAction: false }),
    ).toContain('data-action="delete-workflow"');

    const runningWorkflow = makeWorkflow({
      workflowId: 'wf-running',
      status: 'running',
      completedAt: undefined,
    });
    const runningHtml = renderWorkflowsSection([runningWorkflow], [], NOW, { busyAction: false });
    expect(runningHtml).not.toContain('data-action="delete-workflow"');

    const confirmHtml = renderWorkflowsSection([terminalWorkflow], [], NOW, {
      busyAction: false,
      confirmDeleteWorkflowId: 'wf-done',
    });
    expect(confirmHtml).toContain('data-action="confirm-delete-workflow"');
    expect(confirmHtml).toContain('data-wf-id="wf-done"');
    expect(confirmHtml).toContain('删除并丢弃 Worktree');
    expect(confirmHtml).toContain('data-action="cancel-delete-confirm"');
  });
});

describe('board toolbar', () => {
  it('keeps cleanup actions inside the collapsible cleanup bar and shows compact scheduling state', () => {
    const baseOptions = {
      filter: 'all' as const,
      activeCount: 1,
      historyCount: 3,
      totalCount: 4,
      workflowTaskCount: 2,
      showAllWorkflowTasks: false,
      scheduling: makeScheduling({ maxConcurrentTasks: 4 }),
      agents: [{ id: 'dsh', name: 'DSH' }],
      busyAction: false,
    };
    const idleHtml = renderBoardToolbar({ ...baseOptions, cleanupBarOpen: false });
    expect(idleHtml).toContain('ac-board-toolbar');
    expect(idleHtml).toContain('调度池 空闲 0/4');
    expect(idleHtml).toContain('data-action="toggle-cleanup-bar"');
    expect(idleHtml).toContain('含子任务 (2)');
    expect(idleHtml).not.toContain('ac-cleanup-bar');
    expect(idleHtml).not.toContain('data-action="prune-orphan-worktrees"');

    const busyHtml = renderBoardToolbar({
      ...baseOptions,
      scheduling: makeScheduling({
        maxConcurrentTasks: 4,
        runningGlobal: 2,
        queuedCount: 1,
        runningByAgent: { dsh: 2 },
        queuedByAgent: { dsh: 1 },
        perAgentMaxConcurrency: { dsh: 2 },
      }),
      cleanupBarOpen: true,
    });
    expect(busyHtml).toContain('运行 2/4');
    expect(busyHtml).toContain('排队 1');
    expect(busyHtml).toContain('ac-cleanup-bar');
    expect(busyHtml).toContain('data-action="clear-history" data-scope="all"');
    expect(busyHtml).toContain('data-action="clear-history" data-scope="failed"');
    expect(busyHtml).toContain('data-action="prune-orphan-worktrees"');
  });
});

describe('agents tab decluttering', () => {
  function makeAgentsState(): DashboardState {
    const agents = [
      makeAgent({ id: 'dsh', name: 'DSH', installed: true, connected: true, builtin: true }),
      makeAgent({
        id: 'my-custom',
        name: 'My Custom',
        builtin: false,
        installed: false,
        protocol: 'cli',
      }),
      makeAgent({ id: 'claude-code-acp', name: 'Claude Code ACP', builtin: true, installed: false }),
      makeAgent({ id: 'codex-acp', name: 'Codex ACP', builtin: true, installed: false }),
    ];
    return makeState({
      agents,
      settings: {
        defaultPermission: 'full-access',
        autoWorktree: true,
        agents: [
          makeAgentConfig({ id: 'dsh', name: 'DSH' }),
          makeAgentConfig({ id: 'my-custom', name: 'My Custom', builtin: false, protocol: 'cli' }),
          makeAgentConfig({ id: 'claude-code-acp', name: 'Claude Code ACP' }),
          makeAgentConfig({ id: 'codex-acp', name: 'Codex ACP' }),
        ],
      },
    });
  }

  it('groups uninstalled built-in agents into a collapsed details block while installed/custom agents stay visible', () => {
    const html = renderAgentsTabView(makeAgentsState(), { busyAction: false });
    const detailsStart = html.indexOf('<details class="ac-card ac-collapsed-group"');
    expect(detailsStart).toBeGreaterThan(-1);
    const detailsEnd = html.indexOf('</details>', detailsStart);
    expect(detailsEnd).toBeGreaterThan(detailsStart);
    const detailsHtml = html.slice(detailsStart, detailsEnd + '</details>'.length);
    const beforeDetails = html.slice(0, detailsStart);
    const openTag = detailsHtml.slice(0, detailsHtml.indexOf('>') + 1);

    expect(openTag).toContain('data-preserve-open');
    expect(openTag).toContain('data-key="uninstalled-agents"');
    expect(/\sopen(?=[\s>])/.test(openTag)).toBe(false);
    expect(detailsHtml).toContain('其他内置预设 · 未检测到 (2)');
    expect(detailsHtml).toContain('data-key="agent:claude-code-acp"');
    expect(detailsHtml).toContain('data-key="agent:codex-acp"');

    expect(beforeDetails).toContain('已检测 / 自定义 Agent (2)');
    expect(beforeDetails).toContain('data-key="agent:dsh"');
    expect(beforeDetails).toContain('data-key="agent:my-custom"');
    expect(beforeDetails).not.toContain('data-key="agent:claude-code-acp"');
  });

  it('combines default permission, worktree toggle and default routing in the top runtime config card', () => {
    const html = renderAgentsTabView(makeAgentsState(), { busyAction: false });
    expect(html).toContain('运行配置与默认路由');
    expect(html).toContain('data-action="set-tier"');
    expect(html).toContain('data-tier="read-only"');
    expect(html).toContain('data-tier="workspace-write"');
    expect(html).toContain('data-tier="full-access"');
    expect(html).toContain('data-action="toggle-worktree"');
    expect(html).toContain('自动 Worktree 隔离');
    expect(html).toContain('+ 注册外部 Agent');
  });

  it('renders per-agent model & reasoning controls on cards and in the edit agent form including Antigravity host models', () => {
    const hostRuntime = makeAgent({
      id: 'antigravity-subagent',
      name: 'Antigravity Subagent (Host)',
      protocol: 'host',
      command: 'host',
      installed: true,
      connected: true,
      builtin: true,
      models: HOST_MODELS,
      defaultModel: 'Gemini Neon',
      defaultReasoningEffort: 'XHigh',
      reasoningOptions: [
        { value: 'Low', name: 'Low' },
        { value: 'Medium', name: 'Medium' },
        { value: 'High', name: 'High' },
        { value: 'XHigh', name: 'XHigh' },
      ],
    });
    const dshRuntime = makeAgent({
      id: 'dsh',
      name: 'DSH',
      protocol: 'acp',
      installed: true,
      connected: true,
      builtin: true,
      models: [{ value: 'deepseek-reasoner', name: 'DeepSeek Reasoner', provider: 'DeepSeek' }],
      defaultModel: 'deepseek-reasoner',
      reasoningOptions: [
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
      defaultReasoningEffort: 'high',
    });
    const cliRuntime = makeAgent({
      id: 'custom-cli',
      name: 'Custom CLI',
      protocol: 'cli',
      command: 'my-cli',
      installed: true,
      connected: false,
      builtin: false,
      models: [],
      reasoningOptions: [],
    });

    const state = makeState({
      agents: [hostRuntime, dshRuntime, cliRuntime],
      settings: {
        defaultAgentId: 'antigravity-subagent',
        defaultModel: 'Gemini Neon',
        defaultReasoningEffort: 'XHigh',
        agents: [
          makeAgentConfig({
            id: 'antigravity-subagent',
            name: 'Antigravity Subagent (Host)',
            protocol: 'host',
            command: 'host',
            defaultModel: 'Gemini Neon',
            defaultReasoningEffort: 'XHigh',
          }),
          makeAgentConfig({
            id: 'dsh',
            name: 'DSH',
            protocol: 'acp',
            defaultModel: 'deepseek-reasoner',
            defaultReasoningEffort: 'high',
          }),
          makeAgentConfig({
            id: 'custom-cli',
            name: 'Custom CLI',
            protocol: 'cli',
            command: 'my-cli',
            builtin: false,
          }),
        ],
      },
    });

    const html = renderAgentsTabView(state, { busyAction: false });
    expect(html).toContain('默认模型 (Host 内置模型)');
    expect(html).toContain('ac-agent-model-row');
    expect(html).toContain('data-action="set-agent-model" data-id="antigravity-subagent"');
    expect(html).toContain('data-action="set-agent-reasoning" data-id="antigravity-subagent"');
    expect(html).toContain('data-action="set-agent-model" data-id="dsh"');
    expect(html).toContain('data-action="set-agent-reasoning" data-id="dsh"');
    // Unprobed CLI agent without defaultModel does not render an empty model row
    expect(html).not.toContain('data-action="set-agent-model" data-id="custom-cli"');

    for (const modelName of [
      'Gemini Neon',
      'Gemini Carbon',
      'Gemini Helium',
      'Gemini Hydrogen',
      'Orchestrator (Neon)',
      'Orchestrator (Carbon)',
    ]) {
      expect(html).toContain(modelName);
    }
    expect(html).toContain('<optgroup label="Gemini">');
    expect(html).toContain('<optgroup label="Orchestrator">');
    expect(html).toContain('<option value="XHigh" selected>XHigh</option>');

    // Edit form for host agent renders host model/reasoning selects and hides fallbackCommands
    const hostFormHtml = renderAgentsTabView(state, {
      busyAction: false,
      showAgentForm: true,
      editingAgentId: 'antigravity-subagent',
    });
    expect(hostFormHtml).toContain('编辑 Agent: antigravity-subagent');
    expect(hostFormHtml).toContain('默认模型 (可选)');
    expect(hostFormHtml).toContain('默认推理强度 (可选)');
    expect(hostFormHtml).toContain('<select class="ac-select" name="defaultModel" id="agent-form-default-model">');
    expect(hostFormHtml).toContain(
      '<select class="ac-select" name="defaultReasoningEffort" id="agent-form-default-reasoning"',
    );
    expect(hostFormHtml).toContain('id="agent-fallback-field" style="display:none;"');

    // Edit form for unprobed CLI agent renders free-text inputs for defaultModel and defaultReasoningEffort
    const cliFormHtml = renderAgentsTabView(state, {
      busyAction: false,
      showAgentForm: true,
      editingAgentId: 'custom-cli',
    });
    expect(cliFormHtml).toContain('<input class="ac-input" name="defaultModel" id="agent-form-default-model"');
    expect(cliFormHtml).toContain(
      '<input class="ac-input" name="defaultReasoningEffort" id="agent-form-default-reasoning"',
    );

    // Dynamic host reasoning helper enables 4 levels for Helium, 3 levels for Carbon, disables for Orchestrator/inherit
    const heliumReasoning = renderHostReasoningSelectContent('Gemini Helium', 'XHigh');
    expect(heliumReasoning.disabled).toBe(false);
    expect(heliumReasoning.optionsHtml).toContain('<option value="XHigh" selected>XHigh</option>');

    const carbonReasoning = renderHostReasoningSelectContent('Gemini Carbon', 'XHigh');
    expect(carbonReasoning.disabled).toBe(false);
    expect(carbonReasoning.optionsHtml).toContain('High');
    expect(carbonReasoning.optionsHtml).not.toContain('XHigh');

    const orchReasoning = renderHostReasoningSelectContent('Orchestrator (Neon)', 'High');
    expect(orchReasoning.disabled).toBe(true);
    expect(orchReasoning.optionsHtml).toBe('<option value="">跟随模型默认</option>');

    // Renders MCP toolProfile segmented toggle defaulting to compact and highlighting full when set
    expect(html).toContain('MCP 工具集');
    expect(html).toContain('data-action="set-tool-profile" data-profile="compact"');
    expect(html).toContain('data-action="set-tool-profile" data-profile="full"');
    expect(html).toMatch(/ac-seg-btn is-active[^>]*data-profile="compact"/);

    const fullProfileHtml = renderAgentsTabView(
      { ...state, settings: { ...state.settings, toolProfile: 'full' } },
      { busyAction: false, showAgentForm: false },
    );
    expect(fullProfileHtml).toMatch(/ac-seg-btn is-active[^>]*data-profile="full"/);
  });
});

describe('agent preset verification tiers, folding and search', () => {
  function makeTieredState(): DashboardState {
    const agents = [
      makeAgent({
        id: 'dsh',
        name: 'DeepSeek Harness (DSH)',
        description: 'Local DeepSeek Harness over persistent ACP JSON-RPC stdio.',
        installed: true,
        connected: true,
        builtin: true,
        verificationTier: 'verified',
        command: 'dsh',
      }),
      makeAgent({
        id: 'claude-acp',
        name: 'Claude Code (ACP)',
        description: 'Claude Code ACP adapter if installed on PATH.',
        builtin: true,
        installed: true,
        connected: true,
        verificationTier: 'acp-standard',
        command: 'claude-code-acp',
      }),
      makeAgent({
        id: 'aider-cli',
        name: 'Aider CLI',
        description: 'Aider one-shot headless CLI.',
        builtin: true,
        installed: true,
        enabled: true,
        verificationTier: 'experimental',
        command: 'aider',
        protocol: 'cli',
      }),
      makeAgent({
        id: 'claude-cli',
        name: 'Claude Code (CLI)',
        builtin: true,
        installed: false,
        enabled: false,
        verificationTier: 'experimental',
        command: 'claude',
        protocol: 'cli',
      }),
      makeAgent({
        id: 'codex-acp',
        name: 'Codex ACP',
        builtin: true,
        installed: false,
        verificationTier: 'acp-standard',
        command: 'codex-acp',
      }),
      makeAgent({
        id: 'my-custom',
        name: 'My Custom',
        builtin: false,
        installed: false,
        protocol: 'cli',
        command: 'my-custom',
      }),
    ];
    return makeState({
      agents,
      settings: {
        defaultAgentId: 'dsh',
        agents: agents.map((agent) =>
          makeAgentConfig({
            id: agent.id,
            name: agent.name,
            builtin: agent.builtin,
            protocol: agent.protocol,
            command: agent.command,
            verificationTier: agent.verificationTier,
          }),
        ),
      },
    });
  }

  it('renders verification tier badges for verified, acp-standard, experimental and custom agents', () => {
    const html = renderAgentsTabView(makeTieredState(), { busyAction: false });
    expect(html).toMatch(/class="ac-badge ac-badge--ok ac-agent-tier">实机验证 · Tier 1</);
    expect(html).toMatch(/class="ac-badge ac-badge--info ac-agent-tier">ACP 标准 · Tier 2</);
    expect(html).toMatch(/class="ac-badge ac-badge--warn ac-agent-tier">未实机验证 · Community</);

    const dshCardStart = html.indexOf('data-key="agent:dsh"');
    expect(dshCardStart).toBeGreaterThan(-1);
    const dshCard = html.slice(
      dshCardStart,
      html.indexOf('data-action="toggle-agent"', dshCardStart),
    );
    expect(dshCard).toContain('实机验证 · Tier 1');
    expect(dshCard).not.toContain('自定义');

    const customCardStart = html.indexOf('data-key="agent:my-custom"');
    expect(customCardStart).toBeGreaterThan(-1);
    const customCard = html.slice(
      customCardStart,
      html.indexOf('data-action="toggle-agent"', customCardStart),
    );
    expect(customCard).toMatch(/class="ac-badge ac-agent-tier">自定义</);
  });

  it('folds experimental presets by default while installed Tier 1/2 and custom agents stay visible', () => {
    const html = renderAgentsTabView(makeTieredState(), { busyAction: false });

    const expKeyIndex = html.indexOf('data-key="experimental-agents"');
    expect(expKeyIndex).toBeGreaterThan(-1);
    const expStart = html.lastIndexOf('<details', expKeyIndex);
    const expEnd = html.indexOf('</details>', expKeyIndex);
    const expHtml = html.slice(expStart, expEnd + '</details>'.length);
    const expOpenTag = expHtml.slice(0, expHtml.indexOf('>') + 1);
    expect(expOpenTag).toContain('data-key="experimental-agents"');
    expect(/\sopen(?=[\s>])/.test(expOpenTag)).toBe(false);
    expect(expHtml).toContain('未实机验证 / Community (2)');
    expect(expHtml).toContain('已检测 1 · 已启用 1');
    expect(expHtml).toContain('data-key="agent:aider-cli"');
    expect(expHtml).toContain('data-key="agent:claude-cli"');
    expect(expHtml).not.toContain('data-key="agent:dsh"');

    const unKeyIndex = html.indexOf('data-key="uninstalled-agents"');
    expect(unKeyIndex).toBeGreaterThan(-1);
    const unStart = html.lastIndexOf('<details', unKeyIndex);
    const unEnd = html.indexOf('</details>', unKeyIndex);
    const unHtml = html.slice(unStart, unEnd + '</details>'.length);
    expect(unHtml).toContain('其他内置预设 · 未检测到 (1)');
    expect(unHtml).toContain('data-key="agent:codex-acp"');
    expect(unHtml).not.toContain('data-key="agent:aider-cli"');
    expect(unHtml).not.toContain('data-key="agent:claude-cli"');

    const beforeUninstalled = html.slice(0, unStart);
    expect(beforeUninstalled).toContain('已检测 / 自定义 Agent (3)');
    expect(beforeUninstalled).toContain('data-key="agent:dsh"');
    expect(beforeUninstalled).toContain('data-key="agent:claude-acp"');
    expect(beforeUninstalled).toContain('data-key="agent:my-custom"');
    expect(beforeUninstalled).not.toContain('data-key="agent:aider-cli"');
    expect(beforeUninstalled).not.toContain('data-key="agent:claude-cli"');
    expect(beforeUninstalled).not.toContain('data-key="agent:codex-acp"');
  });

  it('opens experimental-agents when experimentalExpanded is true', () => {
    const html = renderAgentsTabView(makeTieredState(), {
      busyAction: false,
      experimentalExpanded: true,
    });
    const keyIndex = html.indexOf('data-key="experimental-agents"');
    expect(keyIndex).toBeGreaterThan(-1);
    const start = html.lastIndexOf('<details', keyIndex);
    const openTag = html.slice(start, html.indexOf('>', keyIndex) + 1);
    expect(/\sopen(?=[\s>])/.test(openTag)).toBe(true);
  });

  it('filters agents by searchQuery and auto-opens groups with matching toggle-agent buttons', () => {
    const state = makeTieredState();

    const aiderHtml = renderAgentsTabView(state, { busyAction: false, searchQuery: 'aider' });
    expect(aiderHtml).toContain('id="agent-search-input"');
    expect(aiderHtml).toContain('value="aider"');
    expect(aiderHtml).toContain('匹配 1 个 Agent');
    expect(aiderHtml).toContain('data-key="agent:aider-cli"');
    expect(aiderHtml).not.toContain('data-key="agent:dsh"');
    expect(aiderHtml).not.toContain('data-key="agent:claude-acp"');
    expect(aiderHtml).not.toContain('data-key="agent:my-custom"');
    expect(aiderHtml).not.toContain('data-key="uninstalled-agents"');

    const aiderExpKey = aiderHtml.indexOf('data-key="experimental-agents"');
    expect(aiderExpKey).toBeGreaterThan(-1);
    const aiderExpStart = aiderHtml.lastIndexOf('<details', aiderExpKey);
    const aiderExpEnd = aiderHtml.indexOf('</details>', aiderExpKey);
    const aiderExpHtml = aiderHtml.slice(aiderExpStart, aiderExpEnd + '</details>'.length);
    const aiderExpOpenTag = aiderExpHtml.slice(0, aiderExpHtml.indexOf('>') + 1);
    expect(/\sopen(?=[\s>])/.test(aiderExpOpenTag)).toBe(true);
    expect(aiderExpHtml).toContain('未实机验证 / Community (1)');
    expect(aiderExpHtml).toContain('data-action="toggle-agent" data-id="aider-cli"');
    expect(aiderExpHtml).not.toContain('data-key="agent:claude-cli"');

    // Case-insensitive tier label search matches both Tier 2 presets and auto-opens the uninstalled group.
    const tierHtml = renderAgentsTabView(state, { busyAction: false, searchQuery: 'TIER 2' });
    expect(tierHtml).toContain('匹配 2 个 Agent');
    expect(tierHtml).toContain('data-key="agent:claude-acp"');
    expect(tierHtml).not.toContain('data-key="agent:dsh"');
    expect(tierHtml).not.toContain('data-key="agent:my-custom"');
    expect(tierHtml).not.toContain('data-key="agent:aider-cli"');
    const tierUnKey = tierHtml.indexOf('data-key="uninstalled-agents"');
    expect(tierUnKey).toBeGreaterThan(-1);
    const tierUnStart = tierHtml.lastIndexOf('<details', tierUnKey);
    const tierUnEnd = tierHtml.indexOf('</details>', tierUnKey);
    const tierUnHtml = tierHtml.slice(tierUnStart, tierUnEnd + '</details>'.length);
    const tierUnOpenTag = tierUnHtml.slice(0, tierUnHtml.indexOf('>') + 1);
    expect(/\sopen(?=[\s>])/.test(tierUnOpenTag)).toBe(true);
    expect(tierUnHtml).toContain('其他内置预设 · 未检测到 (1)');
    expect(tierUnHtml).toContain('data-key="agent:codex-acp"');
    expect(tierUnHtml).toContain('data-action="toggle-agent" data-id="codex-acp"');

    // Searching by ID for an uninstalled experimental CLI preset also filters and auto-opens.
    const claudeCliHtml = renderAgentsTabView(state, {
      busyAction: false,
      searchQuery: 'claude-cli',
    });
    expect(claudeCliHtml).toContain('匹配 1 个 Agent');
    expect(claudeCliHtml).toContain('data-key="agent:claude-cli"');
    expect(claudeCliHtml).not.toContain('data-key="agent:claude-acp"');
    expect(claudeCliHtml).toContain('未实机验证 / Community (1)');

    // Search also matches descriptions.
    const descriptionHtml = renderAgentsTabView(state, {
      busyAction: false,
      searchQuery: 'adapter',
    });
    expect(descriptionHtml).toContain('匹配 1 个 Agent');
    expect(descriptionHtml).toContain('data-key="agent:claude-acp"');

    // Zero matches renders a clean empty state while keeping the search input available.
    const emptyHtml = renderAgentsTabView(state, {
      busyAction: false,
      searchQuery: 'zzz-no-such-agent',
    });
    expect(emptyHtml).toContain('id="agent-search-input"');
    expect(emptyHtml).toContain('未找到匹配');
    expect(emptyHtml).not.toContain('data-key="agent:');
    expect(emptyHtml).not.toContain('data-key="experimental-agents"');
    expect(emptyHtml).not.toContain('data-key="uninstalled-agents"');
  });
});

describe('enforceSettingsPermission and timeout presets UI', () => {
  it('renders enforceSettingsPermission toggle and locked header pill when enabled', () => {
    const offState = makeState({
      settings: { defaultPermission: 'full-access', enforceSettingsPermission: false },
    });
    expect(renderHeaderView(offState, false)).toContain('完全权限 · Worktree 关');
    const offTabHtml = renderAgentsTabView(offState, { busyAction: false });
    expect(offTabHtml).toContain('data-action="toggle-enforce-permission"');
    expect(offTabHtml).toContain('aria-pressed="false"');

    const onState = makeState({
      settings: { defaultPermission: 'full-access', enforceSettingsPermission: true },
    });
    expect(renderHeaderView(onState, false)).toContain('完全权限(强制) · Worktree 关');
    const onTabHtml = renderAgentsTabView(onState, { busyAction: false });
    expect(onTabHtml).toContain('data-action="toggle-enforce-permission"');
    expect(onTabHtml).toContain('aria-pressed="true"');
  });

  it('renders timeout ceiling, idle watchdog inputs, per-agent idle inputs, and quick preset buttons', () => {
    const state = makeState({
      settings: {
        scheduling: {
          maxConcurrentTasks: 4,
          perAgentMaxConcurrency: {},
          rpmBackoffEnabled: true,
          rpmBackoffMaxWaitMs: 65_000,
          defaultTaskTimeoutMs: 7_200_000,
          maxTaskTimeoutMs: 14_400_000,
          defaultIdleTimeoutMs: 900_000,
          perAgentIdleTimeoutMs: { dsh: 300_000 },
        },
      },
    });
    const html = renderSchedulingSettingsCard(state, false);
    expect(html).toContain('name="maxTaskTimeoutMs"');
    expect(html).toContain('name="defaultIdleTimeoutMs"');
    expect(html).toContain('name="perAgentIdleTimeout:dsh"');
    expect(html).toContain('data-action="fill-timeout-preset"');
    expect(html).toContain('data-field="defaultTaskTimeoutMs"');
    expect(html).toContain('data-field="maxTaskTimeoutMs"');
    expect(html).toContain('data-field="defaultIdleTimeoutMs"');
    expect(html).toContain('8h');
    expect(html).toContain('12h');
    expect(html).toContain('15m');

    const taskHtml = renderTaskCard(
      makeTask({
        taskId: 't-idle',
        status: 'running',
        completedAt: undefined,
        timeoutMs: 3_600_000,
        idleTimeoutMs: 900_000,
      }),
      NOW,
      { busyAction: false },
    );
    expect(taskHtml).toContain('超时');
    expect(taskHtml).toContain('看门狗');
  });

  it('parses and validates timeout ceiling and idle watchdog fields in buildSchedulingUpdatePayload', () => {
    const fd = new FormData();
    fd.set('maxConcurrentTasks', '4');
    fd.set('rpmBackoffMaxWaitMs', '65000');
    fd.set('defaultTaskTimeoutMs', '7200000');
    fd.set('maxTaskTimeoutMs', '14400000');
    fd.set('defaultIdleTimeoutMs', '900000');
    fd.set('rpmBackoffEnabled', 'on');
    fd.set('__agentIds', 'dsh,claude-cli');
    fd.set('perAgentIdleTimeout:dsh', '0');
    fd.set('perAgentIdleTimeout:claude-cli', '');

    const payload = buildSchedulingUpdatePayload(fd);
    expect(payload.defaultTaskTimeoutMs).toBe(7_200_000);
    expect(payload.maxTaskTimeoutMs).toBe(14_400_000);
    expect(payload.defaultIdleTimeoutMs).toBe(900_000);
    expect(payload.perAgentIdleTimeoutMs).toEqual({
      dsh: 0,
      'claude-cli': null,
    });

    const invalidFd = new FormData();
    invalidFd.set('maxConcurrentTasks', '4');
    invalidFd.set('rpmBackoffMaxWaitMs', '65000');
    invalidFd.set('defaultTaskTimeoutMs', '14400000');
    invalidFd.set('maxTaskTimeoutMs', '3600000');
    expect(() => buildSchedulingUpdatePayload(invalidFd)).toThrow(
      '默认任务超时不能大于最大任务超时上限',
    );
  });
});
