import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NdjsonEvent } from '../src/powertools-mod/adapter-protocol.js';
import { runExecAction } from '../src/powertools-mod/adapter-runner.js';
import { loadReadOnlyAgentConfigs } from '../src/powertools-mod/session-store.js';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from '../src/server/adapters/types.js';
import { ConfigStore } from '../src/server/config/store.js';
import {
  resolveEffectiveCompanionPermission,
  resolveEffectiveTaskPermission,
} from '../src/server/permissions/policy.js';
import { TaskManager } from '../src/server/tasks/manager.js';
import { resolveEffectiveTaskTimeouts } from '../src/server/tasks/timeouts.js';
import { WorkflowEngine } from '../src/server/workflows/engine.js';
import { classifyNodeFailure } from '../src/server/workflows/resilience.js';
import type { AgentConfig, CliPermissionTier } from '../src/shared/types.js';

const tempDirs: string[] = [];
const managers: TaskManager[] = [];
const engines: WorkflowEngine[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (engines.length > 0) {
    engines.pop()?.dispose();
  }
  while (managers.length > 0) {
    managers.pop()?.dispose();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

class ControlledAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  readonly receivedPermissions: Array<CliPermissionTier | undefined> = [];
  readonly cancelCalls: string[] = [];
  private counter = 0;
  private readonly hangResolvers = new Map<string, (result: AdapterTurnResult) => void>();

  constructor(config: AgentConfig) {
    this.config = config;
  }

  isConnected(): boolean {
    return true;
  }

  async probe(): Promise<AdapterProbeResult> {
    return {
      installed: true,
      connected: true,
      models: [],
      reasoningOptions: [],
      probedAt: Date.now(),
    };
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    this.receivedPermissions.push(request.permission);
    const sessionId = request.sessionId ?? `ses_ctrl_${this.config.id}_${++this.counter}`;
    callbacks.onSessionCreated?.(sessionId);

    if (request.prompt.includes('SILENT_HANG')) {
      return await new Promise<AdapterTurnResult>((resolve) => {
        this.hangResolvers.set(sessionId, resolve);
      });
    }

    if (request.prompt.includes('STREAM_KEEPALIVE')) {
      for (let i = 0; i < 4; i += 1) {
        await sleep(35);
        callbacks.onText?.(`chunk-${i} `);
      }
      return {
        sessionId,
        stopReason: 'end_turn',
        outputText: 'chunk-0 chunk-1 chunk-2 chunk-3',
      };
    }

    if (request.prompt.includes('APPROVAL_WAIT')) {
      const ac = new AbortController();
      callbacks.onToolCall?.({
        callId: 'call_wait_1',
        title: 'bash',
        status: 'in_progress',
        rawInput: { command: 'git push origin main' },
        startedAt: Date.now(),
      });
      const decision = await callbacks.onPermissionRequest(
        {
          sessionId,
          toolCallId: 'call_wait_1',
          toolName: 'bash',
          rawInput: { command: 'git push origin main' },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
        ac.signal,
      );
      callbacks.onToolResult?.('call_wait_1', decision === 'allow' ? 'completed' : 'failed');
      return {
        sessionId,
        stopReason: 'end_turn',
        outputText: `approval:${decision}`,
      };
    }

    if (request.prompt.includes('CHECK_TOOL_PERMISSION')) {
      const ac = new AbortController();
      const decision = await callbacks.onPermissionRequest(
        {
          sessionId,
          toolCallId: 'call_exec_1',
          toolName: 'bash',
          kind: 'execute',
          rawInput: { command: 'npm test' },
          options: [],
        },
        ac.signal,
      );
      return {
        sessionId,
        stopReason: 'end_turn',
        outputText: `perm:${request.permission ?? 'none'}:${decision}`,
      };
    }

    return {
      sessionId,
      stopReason: 'end_turn',
      outputText: `ok:${request.permission ?? 'none'}`,
    };
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelCalls.push(sessionId);
    const resolver = this.hangResolvers.get(sessionId);
    if (resolver) {
      this.hangResolvers.delete(sessionId);
      resolver({ sessionId, stopReason: 'cancelled', outputText: '' });
    }
  }

  async closeSession(_sessionId: string): Promise<void> {
    // no-op
  }

  async dispose(): Promise<void> {
    for (const [sid, resolver] of this.hangResolvers.entries()) {
      resolver({ sessionId: sid, stopReason: 'cancelled', outputText: '' });
    }
    this.hangResolvers.clear();
  }
}

describe('resolveEffectiveTaskTimeouts', () => {
  it('returns unlimited when no timeout or watchdog is configured', () => {
    expect(resolveEffectiveTaskTimeouts({ agentId: 'dsh' })).toEqual({});
  });

  it('applies defaultTaskTimeoutMs and clamps against maxTaskTimeoutMs', () => {
    const scheduling = {
      maxConcurrentTasks: 4,
      perAgentMaxConcurrency: {},
      rpmBackoffEnabled: true,
      rpmBackoffMaxWaitMs: 65_000,
      defaultTaskTimeoutMs: 120_000,
      maxTaskTimeoutMs: 300_000,
    };
    expect(resolveEffectiveTaskTimeouts({ agentId: 'dsh', scheduling })).toEqual({
      timeoutMs: 120_000,
    });
    expect(
      resolveEffectiveTaskTimeouts({
        agentId: 'dsh',
        requestedTimeoutMs: 600_000,
        scheduling,
      }),
    ).toEqual({
      timeoutMs: 300_000,
      clampedByMax: true,
    });
    // Explicit 0 cannot bypass maxTaskTimeoutMs ceiling
    expect(
      resolveEffectiveTaskTimeouts({
        agentId: 'dsh',
        requestedTimeoutMs: 0,
        scheduling,
      }),
    ).toEqual({
      timeoutMs: 300_000,
      clampedByMax: true,
    });
  });

  it('applies maxTaskTimeoutMs even when defaultTaskTimeoutMs is unset', () => {
    const scheduling = {
      maxConcurrentTasks: 4,
      perAgentMaxConcurrency: {},
      rpmBackoffEnabled: true,
      rpmBackoffMaxWaitMs: 65_000,
      maxTaskTimeoutMs: 600_000,
    };
    expect(resolveEffectiveTaskTimeouts({ agentId: 'dsh', scheduling })).toEqual({
      timeoutMs: 600_000,
      clampedByMax: true,
    });
  });

  it('resolves idleTimeoutMs with precedence task > per-agent > global and supports 0 to disable', () => {
    const scheduling = {
      maxConcurrentTasks: 4,
      perAgentMaxConcurrency: {},
      rpmBackoffEnabled: true,
      rpmBackoffMaxWaitMs: 65_000,
      defaultTaskTimeoutMs: 1_000_000,
      defaultIdleTimeoutMs: 120_000,
      perAgentIdleTimeoutMs: {
        'claude-cli': 300_000,
        'codex-cli': 0,
      },
    };
    expect(resolveEffectiveTaskTimeouts({ agentId: 'dsh', scheduling })).toEqual({
      timeoutMs: 1_000_000,
      idleTimeoutMs: 120_000,
    });
    expect(resolveEffectiveTaskTimeouts({ agentId: 'claude-cli', scheduling })).toEqual({
      timeoutMs: 1_000_000,
      idleTimeoutMs: 300_000,
    });
    expect(resolveEffectiveTaskTimeouts({ agentId: 'codex-cli', scheduling })).toEqual({
      timeoutMs: 1_000_000,
    });
    expect(
      resolveEffectiveTaskTimeouts({
        agentId: 'claude-cli',
        requestedIdleTimeoutMs: 0,
        scheduling,
      }),
    ).toEqual({
      timeoutMs: 1_000_000,
    });
    // idleTimeoutMs is bounded by effective timeoutMs
    expect(
      resolveEffectiveTaskTimeouts({
        agentId: 'claude-cli',
        requestedTimeoutMs: 50_000,
        scheduling,
      }),
    ).toEqual({
      timeoutMs: 50_000,
      idleTimeoutMs: 50_000,
    });
  });
});

describe('permission enforcement helpers', () => {
  it('resolveEffectiveTaskPermission honors enforceSettingsPermission toggle', () => {
    expect(resolveEffectiveTaskPermission('read-only', 'full-access', false)).toBe('read-only');
    expect(resolveEffectiveTaskPermission(undefined, 'full-access', false)).toBe('full-access');
    expect(resolveEffectiveTaskPermission('read-only', 'full-access', true)).toBe('full-access');
    expect(resolveEffectiveTaskPermission('workspace-write', 'full-access', true)).toBe(
      'full-access',
    );
    expect(resolveEffectiveTaskPermission(undefined, 'full-access', true)).toBe('full-access');
  });

  it('resolveEffectiveCompanionPermission honors enforceSettingsPermission toggle', () => {
    expect(
      resolveEffectiveCompanionPermission('workspace-write', {
        defaultPermission: 'full-access',
        enforceSettingsPermission: false,
      }),
    ).toBe('workspace-write');
    expect(
      resolveEffectiveCompanionPermission(undefined, {
        defaultPermission: 'full-access',
        enforceSettingsPermission: false,
      }),
    ).toBe('read-only');
    expect(
      resolveEffectiveCompanionPermission('workspace-write', {
        defaultPermission: 'full-access',
        enforceSettingsPermission: true,
      }),
    ).toBe('full-access');
    expect(
      resolveEffectiveCompanionPermission(undefined, {
        defaultPermission: 'full-access',
        enforceSettingsPermission: true,
      }),
    ).toBe('full-access');
  });
});

describe('TaskManager timeout ceiling, idle watchdog, and enforceSettingsPermission', () => {
  async function createHarness() {
    const dataDir = await makeTempDir('ac-timeout-data-');
    const workspaceDir = await makeTempDir('ac-timeout-ws-');
    const store = new ConfigStore(dataDir, { companionSignalPath: null });
    await store.load();
    await store.updateSettings({ autoWorktree: false });
    const dshConfig = store.getAgent('dsh')!;
    const fallbackConfig = store.getAgent('qoder-cli')!;
    const dshAdapter = new ControlledAdapter(dshConfig);
    const fallbackAdapter = new ControlledAdapter(fallbackConfig);
    const adapters = new Map<string, ExternalAgentAdapter>([
      ['dsh', dshAdapter],
      ['qoder-cli', fallbackAdapter],
    ]);
    const registry = {
      getAdapter: (id: string) => {
        const found = adapters.get(id);
        if (!found) throw new Error(`Unknown adapter: ${id}`);
        return found;
      },
      listRuntimeInfo: async () => [],
      getProbeRevision: () => 0,
    } as unknown as AdapterRegistry;
    const manager = new TaskManager(store, registry);
    await manager.load();
    managers.push(manager);
    return { dataDir, workspaceDir, store, manager, dshAdapter, fallbackAdapter };
  }

  it('enforces settings defaultPermission when enforceSettingsPermission is true', async () => {
    const { workspaceDir, store, manager, dshAdapter } = await createHarness();
    await store.updateSettings({
      defaultPermission: 'full-access',
      enforceSettingsPermission: true,
    });

    const task = await manager.dispatchTask({
      prompt: 'simple work',
      cwd: workspaceDir,
      agentId: 'dsh',
      permission: 'read-only',
      waitMs: 5000,
    });
    expect(task.status).toBe('completed');
    expect(task.permission).toBe('full-access');
    expect(dshAdapter.receivedPermissions).toEqual(['full-access']);

    // Disabling the toggle restores per-task override behavior
    await store.updateSettings({ enforceSettingsPermission: false });
    const task2 = await manager.dispatchTask({
      prompt: 'read-only work',
      cwd: workspaceDir,
      agentId: 'dsh',
      permission: 'read-only',
      waitMs: 5000,
    });
    expect(task2.permission).toBe('read-only');
    expect(dshAdapter.receivedPermissions).toEqual(['full-access', 'read-only']);
  });

  it('clamps dispatch timeoutMs to maxTaskTimeoutMs and times out', async () => {
    const { workspaceDir, store, manager, dshAdapter } = await createHarness();
    await store.updateSchedulingSettings({ maxTaskTimeoutMs: 80 });

    const task = await manager.dispatchTask({
      prompt: 'SILENT_HANG',
      cwd: workspaceDir,
      agentId: 'dsh',
      timeoutMs: 60_000,
      waitMs: 5000,
    });
    expect(task.timeoutMs).toBe(80);
    expect(task.status).toBe('failed');
    expect(task.error).toContain('Task timed out after 80ms');
    expect(dshAdapter.cancelCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('triggers idle watchdog on silent hang and classifies failure as timeout', async () => {
    const { workspaceDir, store, manager } = await createHarness();
    await store.updateSchedulingSettings({
      defaultIdleTimeoutMs: 2000,
      perAgentIdleTimeoutMs: { dsh: 70 },
    });

    const task = await manager.dispatchTask({
      prompt: 'SILENT_HANG',
      cwd: workspaceDir,
      agentId: 'dsh',
      waitMs: 5000,
    });
    expect(task.idleTimeoutMs).toBe(70);
    expect(task.status).toBe('failed');
    expect(task.error).toContain('timed out after 70ms of inactivity (idle watchdog)');
    expect(classifyNodeFailure(task)).toBe('timeout');
  });

  it('resets idle watchdog on streaming activity so active tasks finish cleanly', async () => {
    const { workspaceDir, store, manager } = await createHarness();
    await store.updateSchedulingSettings({
      defaultIdleTimeoutMs: 90,
    });

    const task = await manager.dispatchTask({
      prompt: 'STREAM_KEEPALIVE',
      cwd: workspaceDir,
      agentId: 'dsh',
      waitMs: 5000,
    });
    expect(task.idleTimeoutMs).toBe(90);
    expect(task.status).toBe('completed');
    expect(task.outputText).toContain('chunk-3');
  });

  it('pauses idle watchdog while waiting for user approval and resumes after approval', async () => {
    const { workspaceDir, store, manager } = await createHarness();
    await store.updateSettings({ defaultPermission: 'workspace-write' });
    await store.updateSchedulingSettings({ defaultIdleTimeoutMs: 80 });

    const paused = await manager.dispatchTask({
      prompt: 'APPROVAL_WAIT',
      cwd: workspaceDir,
      agentId: 'dsh',
      waitMs: 5000,
    });
    expect(paused.status).toBe('waiting_approval');
    expect(paused.pendingApprovals).toHaveLength(1);

    // Wait longer than idleTimeoutMs while awaiting approval — task must NOT time out
    await sleep(140);
    const stillPaused = manager.getTask(paused.taskId)!;
    expect(stillPaused.status).toBe('waiting_approval');

    await manager.resolveApproval(paused.pendingApprovals[0]!.approvalId, 'allow');
    const finished = await manager.waitTask(paused.taskId, 5000);
    expect(finished.status).toBe('completed');
    expect(finished.outputText).toBe('approval:allow');
  });

  it('retries and falls back in WorkflowEngine when idle watchdog fires and enforces workflow node permission', async () => {
    const { workspaceDir, store, manager, fallbackAdapter } = await createHarness();
    await store.updateSettings({
      defaultPermission: 'full-access',
      enforceSettingsPermission: true,
    });
    await store.updateSchedulingSettings({
      perAgentIdleTimeoutMs: { dsh: 60, 'qoder-cli': 0 },
      fallbackChains: { dsh: [{ agentId: 'qoder-cli' }] },
    });

    const engine = new WorkflowEngine(store, manager);
    await engine.load();
    engines.push(engine);

    const wf = await engine.dispatchWorkflow({
      cwd: workspaceDir,
      pattern: 'dag',
      nodes: [
        {
          nodeId: 'n1',
          agentId: 'dsh',
          permission: 'read-only',
          promptTemplate: 'SILENT_HANG',
          maxRetries: 0,
        },
      ],
      waitMs: 5000,
    });

    // Note: SILENT_HANG on fallback would also hang unless we check with a prompt that only hangs on dsh;
    // verify node permission was locked to full-access and workspaceMode defaulted to isolated!
    expect(wf.nodes[0]?.permission).toBe('full-access');
    expect(wf.nodes[0]?.workspaceMode).toBe('isolated');

    // Cleanly cancel the fallback attempt that is running SILENT_HANG
    await engine.manageWorkflow({ workflowId: wf.workflowId, action: 'cancel' });
    expect(fallbackAdapter.receivedPermissions).toEqual(['full-access']);
  });
});

describe('powertools-mod enforceSettingsPermission and inner watchdog', () => {
  it('reads defaultPermission, enforceSettingsPermission, and scheduling from config.json', async () => {
    const commanderDir = await makeTempDir('ac-pt-cfg-');
    await writeFile(
      path.join(commanderDir, 'config.json'),
      JSON.stringify({
        commanderEnabled: true,
        defaultPermission: 'full-access',
        enforceSettingsPermission: true,
        defaultAgentId: 'dsh',
        autoWorktree: true,
        defaultWaitMs: 120000,
        scheduling: {
          maxConcurrentTasks: 4,
          perAgentMaxConcurrency: {},
          rpmBackoffEnabled: true,
          rpmBackoffMaxWaitMs: 65000,
          defaultTaskTimeoutMs: 7_200_000,
          maxTaskTimeoutMs: 14_400_000,
          defaultIdleTimeoutMs: 900_000,
          perAgentIdleTimeoutMs: { dsh: 0 },
        },
        agents: [],
      }),
      'utf8',
    );

    const catalog = loadReadOnlyAgentConfigs({ agentCommanderDataDir: commanderDir });
    expect(catalog.defaultPermission).toBe('full-access');
    expect(catalog.enforceSettingsPermission).toBe(true);
    expect(catalog.scheduling?.defaultTaskTimeoutMs).toBe(7_200_000);
    expect(catalog.scheduling?.maxTaskTimeoutMs).toBe(14_400_000);
    expect(catalog.scheduling?.defaultIdleTimeoutMs).toBe(900_000);
    expect(catalog.scheduling?.perAgentIdleTimeoutMs).toEqual({ dsh: 0 });
  });

  it('enforces defaultPermission across initial run and session resume when enforceSettingsPermission is true', async () => {
    const dataDir = await makeTempDir('ac-pt-mod-data-');
    const workspaceDir = await makeTempDir('ac-pt-mod-ws-');
    await mkdir(workspaceDir, { recursive: true });

    const agent: AgentConfig = {
      id: 'dsh',
      name: 'DSH',
      protocol: 'acp',
      command: 'dsh',
      args: [],
      enabled: true,
      builtin: true,
    };

    const events1: NdjsonEvent[] = [];
    const res1 = await runExecAction(
      {
        action: 'run',
        prompt: 'CHECK_TOOL_PERMISSION',
        cwd: workspaceDir,
        permission: 'workspace-write',
      },
      {
        dataDir,
        loadCatalog: () => ({
          agents: [agent],
          defaultAgentId: 'dsh',
          defaultPermission: 'full-access',
          enforceSettingsPermission: true,
        }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => events1.push(ev),
        createAdapter: (cfg) => new ControlledAdapter(cfg),
      },
    );
    expect(res1).toEqual({ ok: true, exitCode: 0 });
    const done1 = events1.find(
      (ev): ev is Extract<NdjsonEvent, { type: 'done' }> => ev.type === 'done',
    );
    expect(done1?.text).toBe('perm:full-access:allow');
    expect(done1?.sessionId).toBeTruthy();

    // Resume with downgraded permission — must still enforce full-access
    const events2: NdjsonEvent[] = [];
    const res2 = await runExecAction(
      {
        action: 'run',
        prompt: 'CHECK_TOOL_PERMISSION',
        cwd: workspaceDir,
        sessionId: done1!.sessionId,
        permission: 'read-only',
      },
      {
        dataDir,
        loadCatalog: () => ({
          agents: [agent],
          defaultAgentId: 'dsh',
          defaultPermission: 'full-access',
          enforceSettingsPermission: true,
        }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => events2.push(ev),
        createAdapter: (cfg) => new ControlledAdapter(cfg),
      },
    );
    expect(res2).toEqual({ ok: true, exitCode: 0 });
    const done2 = events2.find(
      (ev): ev is Extract<NdjsonEvent, { type: 'done' }> => ev.type === 'done',
    );
    expect(done2?.text).toBe('perm:full-access:allow');
  });

  it('applies configured scheduling idle watchdog inside powertools-mod runExecAction', async () => {
    const dataDir = await makeTempDir('ac-pt-watchdog-');
    const workspaceDir = await makeTempDir('ac-pt-watchdog-ws-');
    const agent: AgentConfig = {
      id: 'dsh',
      name: 'DSH',
      protocol: 'acp',
      command: 'dsh',
      args: [],
      enabled: true,
      builtin: true,
    };

    const events: NdjsonEvent[] = [];
    const res = await runExecAction(
      {
        action: 'run',
        prompt: 'SILENT_HANG',
        cwd: workspaceDir,
        permission: 'read-only',
      },
      {
        dataDir,
        loadCatalog: () => ({
          agents: [agent],
          defaultAgentId: 'dsh',
          scheduling: {
            maxConcurrentTasks: 4,
            perAgentMaxConcurrency: {},
            rpmBackoffEnabled: true,
            rpmBackoffMaxWaitMs: 65000,
            perAgentIdleTimeoutMs: { dsh: 60 },
          },
        }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) => new ControlledAdapter(cfg),
      },
    );

    expect(res).toEqual({ ok: false, exitCode: 1 });
    const errEv = events.find(
      (ev): ev is Extract<NdjsonEvent, { type: 'error' }> => ev.type === 'error',
    );
    expect(errEv?.code).toBe('timeout');
    expect(errEv?.message).toContain('idle watchdog');
  });
});
