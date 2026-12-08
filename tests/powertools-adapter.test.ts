import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CliAdapter } from '../src/server/adapters/cli-adapter.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from '../src/server/adapters/types.js';
import { BUILTIN_AGENT_PRESETS } from '../src/server/config/presets.js';
import type { AgentConfig } from '../src/shared/types.js';
import type { NdjsonEvent } from '../src/powertools-mod/adapter-protocol.js';
import { runExecAction, runProbeAction } from '../src/powertools-mod/adapter-runner.js';
import {
  loadReadOnlyAgentConfigs,
  sortAgentsByCompanionPriority,
} from '../src/powertools-mod/session-store.js';

function makeAgent(id: string, name: string, protocol: 'acp' | 'cli' = 'acp'): AgentConfig {
  return {
    id,
    name,
    protocol,
    command: id,
    args: [],
    enabled: true,
    builtin: true,
  };
}

class MockAdapter implements ExternalAgentAdapter {
  disposed = false;
  cancelledSessionId: string | undefined;

  constructor(
    public readonly config: AgentConfig,
    private readonly handlers: {
      probe?: () => Promise<AdapterProbeResult>;
      runTurn?: (req: AdapterTurnRequest, cb: AdapterTurnCallbacks) => Promise<AdapterTurnResult>;
    } = {},
  ) {}

  isConnected(): boolean {
    return !this.disposed;
  }

  async probe(): Promise<AdapterProbeResult> {
    if (this.handlers.probe) {
      return await this.handlers.probe();
    }
    return {
      installed: true,
      connected: true,
      models: [],
      reasoningOptions: [],
      probedAt: Date.now(),
    };
  }

  async runTurn(req: AdapterTurnRequest, cb: AdapterTurnCallbacks): Promise<AdapterTurnResult> {
    if (this.handlers.runTurn) {
      return await this.handlers.runTurn(req, cb);
    }
    return {
      sessionId: req.sessionId ?? 'raw-default',
      stopReason: 'end_turn',
      outputText: 'ok',
    };
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelledSessionId = sessionId;
  }

  async closeSession(): Promise<void> {}

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

describe('Powertools Companion Adapter', () => {
  let tempDir: string;
  let dataDir: string;
  let commanderDir: string;
  let workspaceDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'ac-mod-test-'));
    dataDir = path.join(tempDir, 'mod-data');
    commanderDir = path.join(tempDir, 'commander-data');
    workspaceDir = path.join(tempDir, 'workspace');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('probes installed agents, maps DSH JSON models without middle dots, labels ACP adapters, and caches results', async () => {
    let dshProbeCount = 0;
    const agents = [
      makeAgent('dsh', 'DeepSeek Harness (DSH)'),
      makeAgent('qoder-desktop', 'Qoder Desktop (ACP)'),
      makeAgent('claude-acp', 'Claude Code (ACP)'),
    ];

    const deps = {
      dataDir,
      agentCommanderDataDir: commanderDir,
      maxLiveProbes: 3,
      loadCatalog: () => ({ agents, defaultAgentId: 'dsh' }),
      detectCommandFn: async (cmd: string) => ({
        installed: cmd === 'dsh' || cmd === 'qoder-desktop' || cmd === 'claude-acp',
        resolvedExecutable: `/usr/bin/${cmd}`,
      }),
      createAdapter: (cfg: AgentConfig) => {
        if (cfg.id === 'dsh') {
          return new MockAdapter(cfg, {
            probe: async () => {
              dshProbeCount += 1;
              return {
                installed: true,
                connected: true,
                models: [
                  {
                    value: '["deepseek-official","deepseek-flash"]',
                    name: 'deepseek-flash',
                    provider: 'deepseek-official',
                  },
                ],
                currentModel: '["deepseek-official","deepseek-flash"]',
                reasoningOptions: [
                  { value: 'low', name: 'Low' },
                  { value: 'high', name: 'High' },
                ],
                currentReasoningEffort: 'high',
                probedAt: Date.now(),
              };
            },
          });
        }
        if (cfg.id === 'qoder-desktop') {
          return new MockAdapter(cfg, {
            probe: async () => ({
              installed: true,
              connected: true,
              models: [],
              reasoningOptions: [],
              error: 'Qoder ACP 已连接，但尚未完成登录鉴权',
              probedAt: Date.now(),
            }),
          });
        }
        return new MockAdapter(cfg, {
          probe: async () => ({
            installed: true,
            connected: true,
            models: [{ value: 'claude-sonnet', name: 'Sonnet' }],
            reasoningOptions: [],
            probedAt: Date.now(),
          }),
        });
      },
    };

    const res1 = await runProbeAction({ protocolVersion: 1, action: 'probe' }, deps);
    expect(res1.available).toBe(true);
    expect(res1.defaultModel).toBe('dsh/default');
    expect(dshProbeCount).toBe(1);

    const slugs = (res1.models ?? []).map((m) => m.model);
    expect(slugs).toContain('dsh/default');
    expect(slugs).toContain('dsh/deepseek-official/deepseek-flash');
    expect(slugs).toContain('qoder-desktop/default');
    expect(slugs).toContain('claude-acp/default');
    expect(slugs).toContain('claude-acp/claude-sonnet');

    const claudeEntry = res1.models?.find((m) => m.model === 'claude-acp/default');
    expect(claudeEntry?.displayName).toContain('Claude Code (ACP)');

    for (const entry of res1.models ?? []) {
      expect(entry.model).not.toContain('::');
      expect(entry.model.startsWith('-')).toBe(false);
      expect(entry.displayName ?? '').not.toMatch(/[·•‧・]/);
    }

    // Second probe hits cache instead of re-probing live ACP
    const res2 = await runProbeAction({ protocolVersion: 1, action: 'probe' }, deps);
    expect(res2.available).toBe(true);
    expect(dshProbeCount).toBe(1);
    expect(res2.models?.some((m) => m.model === 'dsh/deepseek-official/deepseek-flash')).toBe(true);
  });

  it('bounds slow live probes without hanging and returns available=false when PATH has no agents', async () => {
    let createdAdapter: MockAdapter | undefined;
    const slowRes = await runProbeAction(
      { action: 'probe' },
      {
        dataDir,
        probeBudgetMs: 100,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: true }),
        createAdapter: (cfg) => {
          createdAdapter = new MockAdapter(cfg, {
            probe: async () => await new Promise(() => {}),
          });
          return createdAdapter;
        },
      },
    );

    expect(slowRes.available).toBe(true);
    expect(slowRes.models?.map((m) => m.model)).toEqual(['dsh/default']);
    expect(createdAdapter?.disposed).toBe(true);

    const emptyRes = await runProbeAction(
      { action: 'probe' },
      {
        dataDir,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: false }),
      },
    );
    expect(emptyRes.available).toBe(false);
    expect(emptyRes.error).toBeTruthy();
  });

  it('coalesces thought chunks, streams NDJSON events with relative tool paths, and resumes persisted sessions', async () => {
    const events: NdjsonEvent[] = [];
    const seenPrompts: string[] = [];
    const seenSessionIds: Array<string | undefined> = [];
    let activeAdapter: MockAdapter | undefined;

    const deps = {
      dataDir,
      loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
      detectCommandFn: async () => ({ installed: true }),
      emit: (ev: NdjsonEvent) => events.push(ev),
      createAdapter: (cfg: AgentConfig) => {
        activeAdapter = new MockAdapter(cfg, {
          runTurn: async (req, cb) => {
            seenPrompts.push(req.prompt);
            seenSessionIds.push(req.sessionId);

            if (!req.sessionId) {
              cb.onSessionCreated?.('raw-acp-sess-1');
              cb.onConfigOptions?.(
                [{ value: '["deepseek-official","deepseek-flash"]', name: 'deepseek-flash' }],
                '["deepseek-official","deepseek-flash"]',
              );
              cb.onThought?.('step 1 ');
              cb.onThought?.('step 2');
              cb.onToolCall?.({
                callId: 't1',
                title: 'edit_file',
                status: 'in_progress',
                rawInput: { path: path.join(workspaceDir, 'src', 'app.ts') },
                startedAt: Date.now(),
              });
              cb.onToolResult?.('t1', 'completed', 'ok');
              cb.onThought?.('after tool');
              cb.onText?.('Hello ');
              cb.onText?.('world');
              cb.onUsage?.({ used: 1500, size: 128000 });
              return {
                sessionId: 'raw-acp-sess-1',
                stopReason: 'end_turn',
                outputText: 'Hello world',
                models: [{ value: '["deepseek-official","deepseek-flash"]', name: 'deepseek-flash' }],
                currentModel: '["deepseek-official","deepseek-flash"]',
                usage: { used: 1500, size: 128000 },
              };
            }

            cb.onSessionCreated?.(req.sessionId);
            cb.onText?.('Follow-up done');
            return {
              sessionId: req.sessionId,
              stopReason: 'end_turn',
              outputText: 'Follow-up done',
            };
          },
        });
        return activeAdapter;
      },
    };

    const turn1 = await runExecAction(
      {
        action: 'run',
        prompt: 'Implement feature',
        systemPrompt: 'System guide',
        cwd: workspaceDir,
        permission: 'workspace-write',
        model: 'dsh/deepseek-official/deepseek-flash',
      },
      deps,
    );

    expect(turn1.ok).toBe(true);
    expect(turn1.exitCode).toBe(0);
    expect(activeAdapter?.disposed).toBe(true);
    expect(seenPrompts[0]).toContain('System guide');
    expect(seenPrompts[0]).toContain('Implement feature');

    const types = events.map((e) => e.type);
    expect(types).toEqual([
      'init',
      'phase',
      'thinking',
      'tool_start',
      'tool_end',
      'thinking',
      'delta',
      'delta',
      'usage',
      'done',
    ]);

    const initEv = events[0] as Extract<NdjsonEvent, { type: 'init' }>;
    expect(initEv.sessionId).toMatch(/^ac_[0-9a-f]{16}$/);
    const toolStartEv = events.find((e) => e.type === 'tool_start') as Extract<
      NdjsonEvent,
      { type: 'tool_start' }
    >;
    expect(toolStartEv.path).toBe('src/app.ts');

    const thinkingEvents = events.filter((e) => e.type === 'thinking') as Array<
      Extract<NdjsonEvent, { type: 'thinking' }>
    >;
    expect(thinkingEvents.map((e) => e.text)).toEqual(['step 1 step 2', 'after tool']);

    const doneEv = events[events.length - 1] as Extract<NdjsonEvent, { type: 'done' }>;
    expect(doneEv.model).toBe('dsh/deepseek-official/deepseek-flash');
    expect(doneEv.sessionId).toBe(initEv.sessionId);

    // Turn 2 resume should resolve rawSessionId and NOT re-prepend systemPrompt
    events.length = 0;
    const turn2 = await runExecAction(
      {
        action: 'run',
        prompt: 'Now add tests',
        systemPrompt: 'System guide',
        cwd: workspaceDir,
        sessionId: doneEv.sessionId,
      },
      deps,
    );
    expect(turn2.ok).toBe(true);
    expect(seenSessionIds[1]).toBe('raw-acp-sess-1');
    expect(seenPrompts[1]).toBe('Now add tests');
  });

  it('enforces headless 4-tier permissions inside onPermissionRequest', async () => {
    const decisions: Array<'allow' | 'deny' | 'cancelled'> = [];

    for (const [tier, toolName, rawInput, expected] of [
      ['read-only', 'write_file', { path: path.join(workspaceDir, 'a.ts') }, 'deny'],
      ['workspace-write', 'write_file', { path: path.join(workspaceDir, 'a.ts') }, 'allow'],
      ['workspace-write', 'bash', { command: 'npm test' }, 'deny'],
      ['workspace-write', 'write_file', { path: path.join(workspaceDir, '.env') }, 'deny'],
      ['workspace-exec', 'bash', { command: 'npm test' }, 'allow'],
      ['workspace-exec', 'bash', { command: 'git push origin main' }, 'deny'],
      ['full-access', 'custom_tool', { command: 'npm test' }, 'allow'],
    ] as const) {
      await runExecAction(
        { action: 'run', prompt: 'check perm', cwd: workspaceDir, permission: tier },
        {
          dataDir,
          loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
          detectCommandFn: async () => ({ installed: true }),
          emit: () => {},
          createAdapter: (cfg) =>
            new MockAdapter(cfg, {
              runTurn: async (_req, cb) => {
                const res = await cb.onPermissionRequest(
                  {
                    sessionId: 'raw-1',
                    toolCallId: 'c1',
                    toolName,
                    rawInput,
                    options: [],
                  },
                  new AbortController().signal,
                );
                decisions.push(res);
                return { sessionId: 'raw-1', stopReason: 'end_turn', outputText: 'ok' };
              },
            }),
        },
      );
      expect(decisions[decisions.length - 1]).toBe(expected);
    }
  });

  it('fails fast on unknown sessionId and resume-unsupported errors without creating new sessions', async () => {
    let runTurnCalled = false;
    const events: NdjsonEvent[] = [];

    const badRes = await runExecAction(
      { action: 'run', prompt: 'continue', cwd: workspaceDir, sessionId: 'ac_missing_1234' },
      {
        dataDir,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            runTurn: async () => {
              runTurnCalled = true;
              return { sessionId: 'x', stopReason: 'end_turn', outputText: '' };
            },
          }),
      },
    );
    expect(badRes.ok).toBe(false);
    expect(badRes.exitCode).toBe(1);
    expect(runTurnCalled).toBe(false);
    expect(events[0]).toMatchObject({ type: 'error', code: 'invalid-session-id' });

    const seedEvents: NdjsonEvent[] = [];
    let callCount = 0;
    const deps = {
      dataDir,
      loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
      detectCommandFn: async () => ({ installed: true }),
      emit: (ev: NdjsonEvent) => seedEvents.push(ev),
      createAdapter: (cfg: AgentConfig) =>
        new MockAdapter(cfg, {
          runTurn: async (req) => {
            callCount += 1;
            if (callCount === 1) {
              return { sessionId: 'raw-1', stopReason: 'end_turn', outputText: 'turn1' };
            }
            throw new Error(`ACP agent "dsh" does not support session/resume for ${req.sessionId}`);
          },
        }),
    };
    await runExecAction({ action: 'run', prompt: 't1', cwd: workspaceDir }, deps);
    const done1 = seedEvents.find((e) => e.type === 'done') as Extract<NdjsonEvent, { type: 'done' }>;
    seedEvents.length = 0;
    const resumeErr = await runExecAction(
      { action: 'run', prompt: 't2', cwd: workspaceDir, sessionId: done1.sessionId },
      deps,
    );
    expect(resumeErr.ok).toBe(false);
    expect(resumeErr.exitCode).toBe(1);
    expect(seedEvents[0]).toMatchObject({ type: 'error', code: 'resume-unsupported' });
  });

  it('writes zero session or cache files when ephemeral=true and omits sessionId', async () => {
    const events: NdjsonEvent[] = [];
    const res = await runExecAction(
      { action: 'run', prompt: 'ephemeral check', cwd: workspaceDir, ephemeral: true },
      {
        dataDir,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            runTurn: async (_req, cb) => {
              cb.onSessionCreated?.('raw-ephemeral-1');
              cb.onText?.('secret');
              return {
                sessionId: 'raw-ephemeral-1',
                stopReason: 'end_turn',
                outputText: 'secret',
                models: [{ value: 'm1', name: 'm1' }],
              };
            },
          }),
      },
    );

    expect(res.ok).toBe(true);
    expect(existsSync(path.join(dataDir, 'sessions.json'))).toBe(false);
    expect(existsSync(path.join(dataDir, 'probe-cache.json'))).toBe(false);
    const initEv = events.find((e) => e.type === 'init') as Extract<NdjsonEvent, { type: 'init' }>;
    const doneEv = events.find((e) => e.type === 'done') as Extract<NdjsonEvent, { type: 'done' }>;
    expect(initEv.sessionId).toBeUndefined();
    expect(doneEv.sessionId).toBeUndefined();
    expect(doneEv.resumeCommand).toBeUndefined();
  });

  it('cancels and disposes adapter on AbortSignal', async () => {
    const controller = new AbortController();
    const events: NdjsonEvent[] = [];
    let adapterRef: MockAdapter | undefined;

    const runPromise = runExecAction(
      { action: 'run', prompt: 'long task', cwd: workspaceDir },
      {
        dataDir,
        signal: controller.signal,
        loadCatalog: () => ({ agents: [makeAgent('dsh', 'DSH')], defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) => {
          adapterRef = new MockAdapter(cfg, {
            runTurn: async (_req, cb) => {
              cb.onSessionCreated?.('raw-abort-1');
              controller.abort('terminated');
              const err = new Error('Operation aborted');
              err.name = 'AbortError';
              throw err;
            },
          });
          return adapterRef;
        },
      },
    );

    const res = await runPromise;
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(adapterRef?.cancelledSessionId).toBe('raw-abort-1');
    expect(adapterRef?.disposed).toBe(true);
    expect(events.some((e) => e.type === 'error' && e.code === 'ABORT_ERR')).toBe(true);
  });

  it('exposes all new ACP and CLI presets under Strategy B with priority order, zero middle dots, and fallbackCommands forwarding', async () => {
    const sorted = sortAgentsByCompanionPriority(BUILTIN_AGENT_PRESETS.map((p) => structuredClone(p)));
    const expectedIds = [
      'dsh',
      'qoder-desktop',
      'qoder-cli',
      'gemini-acp',
      'codebuddy-acp',
      'qwen-acp',
      'kimi-acp',
      'cursor-acp',
      'copilot-acp',
      'opencode-acp',
      'claude-acp',
      'claude-cli',
      'codex-acp',
      'codex-cli',
      'gemini-cli',
      'dsh-headless',
    ];
    expect(sorted.map((a) => a.id)).toEqual(expectedIds);

    const seenDetections: Array<{ command: string; fallbackCommands?: string[] }> = [];
    const probeRes = await runProbeAction(
      { protocolVersion: 1, action: 'probe' },
      {
        dataDir,
        maxLiveProbes: 2,
        loadCatalog: () => ({ agents: sorted, defaultAgentId: 'dsh' }),
        detectCommandFn: async (cmd, fallbackCommands) => {
          seenDetections.push({ command: cmd, fallbackCommands });
          return { installed: true, resolvedExecutable: `/mock/${cmd}` };
        },
        createAdapter: (cfg) =>
          new MockAdapter(cfg, {
            probe: async () => ({
              installed: true,
              connected: true,
              models: [{ value: `${cfg.id}-default`, name: `${cfg.id} model` }],
              reasoningOptions: [],
              probedAt: Date.now(),
            }),
          }),
      },
    );

    expect(probeRes.available).toBe(true);
    const slugs = (probeRes.models ?? []).map((m) => m.model);
    for (const id of [
      'dsh',
      'qoder-desktop',
      'qoder-cli',
      'gemini-acp',
      'codebuddy-acp',
      'qwen-acp',
      'kimi-acp',
      'cursor-acp',
      'copilot-acp',
      'claude-acp',
      'claude-cli',
      'codex-acp',
      'codex-cli',
      'gemini-cli',
    ]) {
      expect(slugs).toContain(`${id}/default`);
    }
    // dsh-headless is disabled by default so should not be included
    expect(slugs).not.toContain('dsh-headless/default');

    for (const entry of probeRes.models ?? []) {
      expect(entry.displayName ?? '').not.toMatch(/[\u00b7\u2022\u2027\u30fb]/);
      expect(entry.description ?? '').not.toMatch(/[\u00b7\u2022\u2027\u30fb]/);
    }

    const cursorCall = seenDetections.find((d) => d.command === 'cursor-agent');
    expect(cursorCall?.fallbackCommands).toEqual(['agent']);

    const emptyRes = await runProbeAction(
      { action: 'probe' },
      {
        dataDir,
        loadCatalog: () => ({ agents: sorted, defaultAgentId: 'dsh' }),
        detectCommandFn: async () => ({ installed: false }),
      },
    );
    expect(emptyRes.available).toBe(false);
    expect(emptyRes.error ?? '').not.toMatch(/[\u00b7\u2022\u2027\u30fb]/);
  });

  it('forwards Powertools 4-tier permissions into CliAdapter subprocesses, reports split usage, and keeps ephemeral zero-disk', async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(workspaceDir, { recursive: true });
    const scriptPath = path.join(tempDir, 'mock-pt-codex.mjs');
    await writeFile(
      scriptPath,
      `
import fs from 'node:fs';
const args = process.argv.slice(2);
const stdinText = fs.readFileSync(0, 'utf8').trim();
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr_pt_1' }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'ARGS:' + args.join('|') + ' PROMPT:' + stdinText } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 30 } }));
`,
      'utf8',
    );

    const codexPreset = BUILTIN_AGENT_PRESETS.find((p) => p.id === 'codex-cli')!;
    const mockCodexCfg: AgentConfig = {
      ...structuredClone(codexPreset),
      command: process.execPath,
      args: [scriptPath],
    };

    const events: NdjsonEvent[] = [];
    const res = await runExecAction(
      {
        action: 'run',
        prompt: 'audit code',
        cwd: workspaceDir,
        permission: 'read-only',
        model: 'codex-cli/default',
        ephemeral: true,
      },
      {
        dataDir,
        loadCatalog: () => ({ agents: [mockCodexCfg], defaultAgentId: 'codex-cli' }),
        detectCommandFn: async () => ({ installed: true }),
        emit: (ev) => events.push(ev),
        createAdapter: (cfg) => new CliAdapter(cfg),
      },
    );

    expect(res.ok).toBe(true);
    expect(existsSync(path.join(dataDir, 'sessions.json'))).toBe(false);
    expect(existsSync(path.join(dataDir, 'probe-cache.json'))).toBe(false);

    const doneEv = events.find((e) => e.type === 'done') as Extract<NdjsonEvent, { type: 'done' }>;
    expect(doneEv.text).toContain('--ask-for-approval|never|--sandbox|read-only|exec|--json');
    expect(doneEv.usage).toEqual({
      inputTokens: 200,
      outputTokens: 30,
      cachedInputTokens: 50,
      totalTokens: 230,
    });
  });

  it('loads read-only catalog from config.json (preferring over settings.json) and upgrades legacy gemini-cli', async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(commanderDir, { recursive: true });
    await writeFile(
      path.join(commanderDir, 'config.json'),
      JSON.stringify({
        defaultAgentId: 'cursor-acp',
        agents: [
          {
            id: 'gemini-cli',
            name: 'Gemini CLI',
            description: 'Google Gemini CLI non-interactive mode fallback.',
            protocol: 'cli',
            command: 'gemini',
            args: [],
            enabled: false,
            cliOptions: {
              promptVia: 'arg',
              argsTemplate: ['-p', '{{prompt}}'],
              outputFormat: 'text',
            },
          },
        ],
      }),
      'utf8',
    );

    const catalog = loadReadOnlyAgentConfigs({ agentCommanderDataDir: commanderDir });
    expect(catalog.defaultAgentId).toBe('cursor-acp');
    const gemini = catalog.agents.find((a) => a.id === 'gemini-cli');
    expect(gemini?.enabled).toBe(false);
    expect(gemini?.cliOptions?.ndjsonDialect).toBe('gemini');
    expect(gemini?.cliOptions?.outputFormat).toBe('ndjson');
    expect(catalog.agents.find((a) => a.id === 'cursor-acp')?.fallbackCommands).toEqual(['agent']);
  });
});
