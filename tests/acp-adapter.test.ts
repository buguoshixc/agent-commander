import path from 'node:path';
import {
  agent as createAcpAgentApp,
  methods,
  PROTOCOL_VERSION,
  RequestError,
  type NewSessionResponse,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import {
  AcpAdapter,
  PROBE_CACHE_TIMEOUT_TTL_MS,
} from '../src/server/adapters/acp-adapter.js';
import { AcpClientManager } from '../src/server/adapters/acp-client.js';
import { BUILTIN_AGENT_PRESETS } from '../src/server/config/presets.js';
import type { AgentConfig, UsageInfo } from '../src/shared/types.js';

function createMockDshLikeAgent() {
  const closedSessions: string[] = [];
  const configCalls: Array<{ sessionId: string; configId: string; value: unknown }> = [];
  const promptsReceived: Array<{ sessionId: string; text: string }> = [];
  const sessionState = new Map<
    string,
    {
      cwd: string;
      modelValue: string;
      effortValue: string;
      cancelled: boolean;
    }
  >();
  let counter = 0;

  const buildOptions = (modelValue: string, effortValue: string): SessionConfigOption[] => {
    const isPro = modelValue.includes('deepseek-v4-pro');
    return [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: modelValue,
        options: [
          {
            group: 'deepseek-official',
            name: 'DeepSeek',
            options: [
              { value: '["deepseek-official","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
              { value: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
            ],
          },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        currentValue: effortValue,
        options: isPro
          ? [
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ]
          : [{ value: 'medium', name: 'Medium' }],
      },
    ];
  };

  let clientCtx: Parameters<Parameters<ReturnType<typeof createAcpAgentApp>['onConnect']>[0]>[0]['client'] | undefined;

  const app = createAcpAgentApp({ name: 'mock-dsh-acp' })
    .onConnect((conn) => {
      clientCtx = conn.client;
    })
    .onRequest(methods.agent.initialize, async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'mock-dsh', version: '0.1.0' },
      agentCapabilities: {
        mcpCapabilities: { http: true },
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        sessionCapabilities: { close: {}, list: {}, resume: {} },
      },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, async ({ params }) => {
      counter += 1;
      const sessionId = `ses_${counter}`;
      const modelValue = '["deepseek-official","deepseek-flash"]';
      const effortValue = 'medium';
      sessionState.set(sessionId, { cwd: params.cwd, modelValue, effortValue, cancelled: false });
      return { sessionId, configOptions: buildOptions(modelValue, effortValue) };
    })
    .onRequest(methods.agent.session.resume, async ({ params }) => {
      const state = sessionState.get(params.sessionId) ?? {
        cwd: params.cwd,
        modelValue: '["deepseek-official","deepseek-flash"]',
        effortValue: 'medium',
        cancelled: false,
      };
      sessionState.set(params.sessionId, state);
      return { configOptions: buildOptions(state.modelValue, state.effortValue) };
    })
    .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
      const state = sessionState.get(params.sessionId);
      if (!state) throw new Error('unknown session');
      const value = 'value' in params ? params.value : '';
      configCalls.push({ sessionId: params.sessionId, configId: params.configId, value });
      if (params.configId === 'model' && typeof value === 'string') {
        state.modelValue = value;
      } else if (params.configId === 'reasoning_effort' && typeof value === 'string') {
        state.effortValue = value;
      }
      return { configOptions: buildOptions(state.modelValue, state.effortValue) };
    })
    .onRequest(methods.agent.session.close, async ({ params }) => {
      closedSessions.push(params.sessionId);
      return {};
    })
    .onNotification(methods.agent.session.cancel, ({ params }) => {
      const state = sessionState.get(params.sessionId);
      if (state) state.cancelled = true;
    })
    .onRequest(methods.agent.session.prompt, async ({ params }) => {
      const state = sessionState.get(params.sessionId);
      if (!state || !clientCtx) throw new Error('missing state');
      state.cancelled = false;
      const text = params.prompt
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('');
      promptsReceived.push({ sessionId: params.sessionId, text });

      if (text.includes('WAIT_CANCEL')) {
        await new Promise<void>((resolve) => {
          const timer = setInterval(() => {
            if (state.cancelled) {
              clearInterval(timer);
              resolve();
            }
          }, 15);
        });
        return { stopReason: 'cancelled' };
      }

      const callId = `call_${counter}`;
      await clientCtx.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: callId,
          title: 'bash',
          kind: 'other',
          status: 'in_progress',
          rawInput: { command: text.includes('DANGEROUS') ? 'git push origin main' : 'npm test' },
        },
      });

      // DSH only passes toolCallId in session/request_permission
      const perm = await clientCtx.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: callId },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      });

      const allowed =
        perm.outcome.outcome === 'selected' && perm.outcome.optionId === 'allow-once';

      await clientCtx.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          status: allowed ? 'completed' : 'failed',
          content: [{ type: 'content', content: { type: 'text', text: allowed ? 'ok' : 'denied' } }],
        },
      });

      await clientCtx.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Checking tests...' },
        },
      });

      await clientCtx.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: allowed ? `Done (${state.modelValue}/${state.effortValue})` : 'Permission denied',
          },
        },
      });

      await clientCtx.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'usage_update',
          used: 1200,
          size: 64000,
        },
      });

      return { stopReason: 'end_turn' };
    });

  return { app, closedSessions, configCalls, promptsReceived };
}

function createMockLegacyQoderAgent(options?: { requireAuth?: boolean }) {
  const setModelCalls: Array<{ sessionId: string; modelId: string }> = [];
  const configOptionCalls: Array<{ sessionId: string; configId: string; value: unknown }> = [];
  const closedSessions: string[] = [];

  const app = createAcpAgentApp({ name: 'mock-qoder-legacy' })
    .onRequest(methods.agent.initialize, async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'Qoder CLI CN', version: '1.1.86-hotfix.4' },
      agentCapabilities: {
        sessionCapabilities: { close: {}, resume: {} },
      },
      authMethods: options?.requireAuth
        ? [{ id: 'qoder-login', name: 'Qoder login', description: 'Log in to Qoder' }]
        : [],
    }))
    .onRequest(methods.agent.session.new, async () => {
      if (options?.requireAuth) {
        throw RequestError.authRequired();
      }
      return {
        sessionId: 'ses_legacy',
        models: {
          availableModels: [
            { modelId: 'qwen3-coder-plus', name: 'Qwen3 Coder Plus' },
            {
              modelId: 'qwen3-coder-flash',
              name: 'Qwen3 Coder Flash',
              description: 'Fast model',
            },
          ],
          currentModelId: 'qwen3-coder-plus',
        },
      } as unknown as NewSessionResponse;
    })
    .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
      configOptionCalls.push({
        sessionId: params.sessionId,
        configId: params.configId,
        value: 'value' in params ? params.value : undefined,
      });
      throw new Error('session/set_config_option is not supported by this mock');
    })
    .onRequest(
      'session/set_model',
      (params) => params as { sessionId: string; modelId: string },
      async ({ params }) => {
        setModelCalls.push(params);
        return {};
      },
    )
    .onRequest(methods.agent.session.close, async ({ params }) => {
      closedSessions.push(params.sessionId);
      return {};
    })
    .onRequest(methods.agent.session.prompt, async () => ({ stopReason: 'end_turn' }));

  return { app, setModelCalls, configOptionCalls, closedSessions };
}

function createMockUsageAgent(options: {
  usageUpdate?: {
    used: number;
    size: number;
    cost?: { amount: number; currency: string };
  };
  promptUsage?: {
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    thoughtTokens?: number | null;
    cachedReadTokens?: number | null;
    cachedWriteTokens?: number | null;
  };
}) {
  let clientCtx:
    | Parameters<Parameters<ReturnType<typeof createAcpAgentApp>['onConnect']>[0]>[0]['client']
    | undefined;

  const app = createAcpAgentApp({ name: 'mock-usage-acp' })
    .onConnect((conn) => {
      clientCtx = conn.client;
    })
    .onRequest(methods.agent.initialize, async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'mock-usage', version: '1.0.0' },
      agentCapabilities: {},
      authMethods: [],
    }))
    .onRequest(methods.agent.session.new, async () => ({ sessionId: 'ses_usage_1' }))
    .onRequest(methods.agent.session.prompt, async ({ params }) => {
      if (options.usageUpdate) {
        await clientCtx?.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: options.usageUpdate.used,
            size: options.usageUpdate.size,
            ...(options.usageUpdate.cost ? { cost: options.usageUpdate.cost } : {}),
          },
        });
      }
      await clientCtx?.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'usage ok' },
        },
      });
      return {
        stopReason: 'end_turn' as const,
        ...(options.promptUsage ? { usage: options.promptUsage } : {}),
      };
    });

  return app;
}

const MOCK_CFG: AgentConfig = {
  id: 'dsh',
  name: 'Mock DSH',
  protocol: 'acp',
  command: 'dsh',
  args: ['--profile', 'acp'],
  enabled: true,
  builtin: true,
};

const QODER_CFG: AgentConfig = {
  id: 'qoder-cli',
  name: 'Qoder CLI (ACP)',
  protocol: 'acp',
  command: 'qodercli',
  args: ['--acp'],
  enabled: true,
  builtin: true,
};

describe('AcpAdapter', () => {
  it('probes models and reasoning options, then closes probe session', async () => {
    const mock = createMockDshLikeAgent();
    const adapter = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: mock.app }));

    const probe = await adapter.probe(path.resolve('.'));
    expect(probe.installed).toBe(true);
    expect(probe.connected).toBe(true);
    expect(probe.models).toHaveLength(2);
    expect(probe.models[1]?.value).toBe('["deepseek-official","deepseek-v4-pro"]');
    expect(mock.closedSessions).toEqual(['ses_1']);

    await adapter.dispose();
  });

  it('switches model and reasoning, joins toolCallId permission requests, and streams output', async () => {
    const mock = createMockDshLikeAgent();
    const adapter = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: mock.app }));

    const seenPermNames: string[] = [];
    const seenInputs: unknown[] = [];
    const res = await adapter.runTurn(
      {
        cwd: path.resolve('.'),
        prompt: 'DANGEROUS task',
        model: 'deepseek-official/deepseek-v4-pro',
        reasoningEffort: 'high',
      },
      {
        onPermissionRequest: async (req) => {
          seenPermNames.push(req.toolName);
          seenInputs.push(req.rawInput);
          return 'allow';
        },
      },
    );

    expect(mock.configCalls).toEqual([
      {
        sessionId: 'ses_1',
        configId: 'model',
        value: '["deepseek-official","deepseek-v4-pro"]',
      },
      {
        sessionId: 'ses_1',
        configId: 'reasoning_effort',
        value: 'high',
      },
    ]);
    expect(seenPermNames).toEqual(['bash']);
    expect(seenInputs).toEqual([{ command: 'git push origin main' }]);
    expect(res.outputText).toContain('deepseek-v4-pro');
    expect(res.outputText).toContain('high');
    expect(res.usage).toEqual({ used: 1200, size: 64000 });

    await adapter.dispose();
  });

  it('supports cancellation and session resume across fresh connection', async () => {
    const mock = createMockDshLikeAgent();
    const adapter1 = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: mock.app }));

    let createdId = '';
    const turnPromise = adapter1.runTurn(
      { cwd: path.resolve('.'), prompt: 'WAIT_CANCEL' },
      {
        onSessionCreated: (id) => {
          createdId = id;
        },
        onPermissionRequest: async () => 'allow',
      },
    );

    // Wait until session is created, then cancel
    await new Promise((r) => setTimeout(r, 40));
    await adapter1.cancel(createdId);
    const cancelledRes = await turnPromise;
    expect(cancelledRes.stopReason).toBe('cancelled');
    await adapter1.dispose();

    // New adapter resumes the session id via session/resume
    const adapter2 = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: mock.app }));
    const resumedRes = await adapter2.runTurn(
      { cwd: path.resolve('.'), prompt: 'follow up', sessionId: createdId },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(resumedRes.sessionId).toBe(createdId);
    expect(resumedRes.outputText).toContain('Done');
    await adapter2.dispose();
  });

  it('parses legacy models and falls back to session/set_model when config options are unsupported', async () => {
    const mock = createMockLegacyQoderAgent();
    const adapter = new AcpAdapter(QODER_CFG, async () => ({ agentApp: mock.app }));

    const probe = await adapter.probe(path.resolve('.'), true);
    expect(probe.installed).toBe(true);
    expect(probe.connected).toBe(true);
    expect(probe.models).toEqual([
      { value: 'qwen3-coder-plus', name: 'Qwen3 Coder Plus' },
      {
        value: 'qwen3-coder-flash',
        name: 'Qwen3 Coder Flash',
        description: 'Fast model',
      },
    ]);
    expect(probe.currentModel).toBe('qwen3-coder-plus');

    const result = await adapter.runTurn(
      {
        cwd: path.resolve('.'),
        prompt: 'switch model',
        model: 'qwen3-coder-flash',
      },
      { onPermissionRequest: async () => 'allow' },
    );

    expect(mock.configOptionCalls).toEqual([
      { sessionId: 'ses_legacy', configId: 'model', value: 'qwen3-coder-flash' },
    ]);
    expect(mock.setModelCalls).toEqual([
      { sessionId: 'ses_legacy', modelId: 'qwen3-coder-flash' },
    ]);
    expect(result.currentModel).toBe('qwen3-coder-flash');
    expect(result.models).toHaveLength(2);

    await adapter.dispose();
  });

  it('returns a friendly authentication probe error while keeping the connection state', async () => {
    const mock = createMockLegacyQoderAgent({ requireAuth: true });
    const adapter = new AcpAdapter(QODER_CFG, async () => ({ agentApp: mock.app }));

    const probe = await adapter.probe(path.resolve('.'), true);
    expect(probe.installed).toBe(true);
    expect(probe.connected).toBe(true);
    expect(probe.models).toEqual([]);
    expect(probe.error).toContain('Authentication required');
    expect(probe.error).toContain('Qoder CLI CN 1.1.86-hotfix.4');
    expect(probe.error).toContain('qodercli login');
    expect(probe.error).toContain('QODER_PERSONAL_ACCESS_TOKEN');

    await adapter.dispose();
  });

  it('registers all newly added ACP and CLI built-in presets with verified specs', () => {
    const byId = new Map(BUILTIN_AGENT_PRESETS.map((p) => [p.id, p]));

    expect(byId.get('gemini-acp')).toMatchObject({ protocol: 'acp', command: 'gemini', args: ['--acp'], enabled: true });
    expect(byId.get('codebuddy-acp')).toMatchObject({ protocol: 'acp', command: 'codebuddy', args: ['--acp'], enabled: true });
    expect(byId.get('qwen-acp')).toMatchObject({ protocol: 'acp', command: 'qwen', args: ['--acp'], enabled: true });
    expect(byId.get('kimi-acp')).toMatchObject({ protocol: 'acp', command: 'kimi', args: ['acp'], enabled: true });
    expect(byId.get('cursor-acp')).toMatchObject({
      protocol: 'acp',
      command: 'cursor-agent',
      fallbackCommands: ['agent'],
      args: ['acp'],
      enabled: true,
    });
    expect(byId.get('copilot-acp')).toMatchObject({
      protocol: 'acp',
      command: 'copilot',
      args: ['--acp', '--stdio'],
      enabled: true,
    });
    expect(byId.get('claude-cli')).toMatchObject({ protocol: 'cli', command: 'claude', enabled: true });
    expect(byId.get('codex-cli')).toMatchObject({ protocol: 'cli', command: 'codex', enabled: true });
    expect(byId.get('gemini-cli')).toMatchObject({ protocol: 'cli', command: 'gemini', enabled: true });
  });

  it('registers all 10 new ACP presets and claude-acp fallback alias with expected commands and args', () => {
    const byId = new Map(BUILTIN_AGENT_PRESETS.map((p) => [p.id, p]));
    expect(BUILTIN_AGENT_PRESETS).toHaveLength(43);
    expect(byId.size).toBe(43);

    const expectedAcpPresets: Record<string, { command: string; args: string[] }> = {
      'kiro-acp': { command: 'kiro-cli', args: ['acp'] },
      'junie-acp': { command: 'junie', args: ['--acp', 'true'] },
      'goose-acp': { command: 'goose', args: ['acp'] },
      'auggie-acp': { command: 'auggie', args: ['--acp'] },
      'vibe-acp': { command: 'vibe-acp', args: [] },
      'cline-acp': { command: 'cline', args: ['--acp'] },
      'droid-acp': { command: 'droid', args: ['exec', '--output-format', 'acp'] },
      'amp-acp': { command: 'amp-acp', args: [] },
      'devin-acp': { command: 'devin', args: ['acp'] },
      'openhands-acp': { command: 'openhands', args: ['acp'] },
    };

    for (const [id, spec] of Object.entries(expectedAcpPresets)) {
      const preset = byId.get(id);
      expect(preset, id).toBeDefined();
      expect(preset, id).toMatchObject({
        protocol: 'acp',
        command: spec.command,
        args: spec.args,
        enabled: true,
        builtin: true,
      });
      expect(preset?.description, id).toBeTruthy();
    }

    expect(byId.get('claude-acp')).toMatchObject({
      command: 'claude-code-acp',
      fallbackCommands: ['claude-agent-acp'],
      args: [],
      enabled: true,
    });
  });

  it('falls back to session/load when ACP agent advertises loadSession without sessionCapabilities.resume', async () => {
    let loadedSessions: string[] = [];
    let clientCtx:
      | Parameters<Parameters<ReturnType<typeof createAcpAgentApp>['onConnect']>[0]>[0]['client']
      | undefined;

    const app = createAcpAgentApp({ name: 'mock-load-only-acp' })
      .onConnect((conn) => {
        clientCtx = conn.client;
      })
      .onRequest(methods.agent.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'mock-copilot-like', version: '1.0.0' },
        agentCapabilities: {
          loadSession: true,
        },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, async () => ({
        sessionId: 'ses_load_1',
      }))
      .onRequest(methods.agent.session.load, async ({ params }) => {
        loadedSessions.push(params.sessionId);
        // Simulate standard ACP session/load history replay notification
        await clientCtx?.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'HISTORICAL_MESSAGE_SHOULD_NOT_LEAK' },
          },
        });
        return {};
      })
      .onRequest(methods.agent.session.prompt, async ({ params }) => {
        await clientCtx?.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Fresh reply on loaded session' },
          },
        });
        return { stopReason: 'end_turn' };
      });

    const adapter1 = new AcpAdapter(
      { id: 'copilot-acp', name: 'Copilot', protocol: 'acp', command: 'copilot', args: ['--acp', '--stdio'], enabled: true },
      async () => ({ agentApp: app }),
    );
    const turn1 = await adapter1.runTurn(
      { cwd: path.resolve('.'), prompt: 'turn 1' },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(turn1.sessionId).toBe('ses_load_1');
    await adapter1.dispose();

    const adapter2 = new AcpAdapter(
      { id: 'copilot-acp', name: 'Copilot', protocol: 'acp', command: 'copilot', args: ['--acp', '--stdio'], enabled: true },
      async () => ({ agentApp: app }),
    );
    const turn2 = await adapter2.runTurn(
      { cwd: path.resolve('.'), prompt: 'turn 2', sessionId: 'ses_load_1' },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(loadedSessions).toEqual(['ses_load_1']);
    expect(turn2.outputText).toBe('Fresh reply on loaded session');
    await adapter2.dispose();

    // Agent with neither resume nor loadSession must still reject with session/resume unsupported
    const noResumeApp = createAcpAgentApp({ name: 'mock-no-resume' })
      .onRequest(methods.agent.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'no-resume', version: '1.0.0' },
        agentCapabilities: {},
        authMethods: [],
      }));
    const noResumeAdapter = new AcpAdapter(
      { id: 'no-resume', name: 'NoResume', protocol: 'acp', command: 'none', args: [], enabled: true },
      async () => ({ agentApp: noResumeApp }),
    );
    await expect(
      noResumeAdapter.runTurn(
        { cwd: path.resolve('.'), prompt: 'resume', sessionId: 'ses_x' },
        { onPermissionRequest: async () => 'allow' },
      ),
    ).rejects.toThrow('does not support session/resume');
    await noResumeAdapter.dispose();
  });

  it('forwards usage_update cost and merges prompt usage with latest context usage', async () => {
    const app = createMockUsageAgent({
      usageUpdate: { used: 1200, size: 64000, cost: { amount: 0.42, currency: ' USD ' } },
      promptUsage: {
        totalTokens: 1500,
        inputTokens: 1000,
        outputTokens: 200,
        thoughtTokens: 100,
        cachedReadTokens: 300,
        cachedWriteTokens: 50,
      },
    });
    const adapter = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: app }));
    const usageEvents: UsageInfo[] = [];
    const res = await adapter.runTurn(
      { cwd: path.resolve('.'), prompt: 'usage check' },
      {
        onUsage: (u) => usageEvents.push(u),
        onPermissionRequest: async () => 'allow',
      },
    );

    expect(usageEvents).toEqual([
      { used: 1200, size: 64000, cost: { amount: 0.42, currency: 'USD' } },
      {
        used: 1200,
        size: 64000,
        cost: { amount: 0.42, currency: 'USD' },
        totalTokens: 1500,
        inputTokens: 1000,
        outputTokens: 200,
        thoughtTokens: 100,
        cachedInputTokens: 300,
        cachedWriteTokens: 50,
      },
    ]);
    expect(res.usage).toEqual(usageEvents[1]);
    await adapter.dispose();
  });

  it('uses prompt usage as base usage when no usage_update arrives', async () => {
    const app = createMockUsageAgent({
      promptUsage: {
        totalTokens: 500,
        inputTokens: 300,
        outputTokens: 120,
        cachedReadTokens: 80,
      },
    });
    const adapter = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: app }));
    const usageEvents: UsageInfo[] = [];
    const res = await adapter.runTurn(
      { cwd: path.resolve('.'), prompt: 'usage only' },
      {
        onUsage: (u) => usageEvents.push(u),
        onPermissionRequest: async () => 'allow',
      },
    );

    expect(usageEvents).toEqual([
      {
        used: 500,
        size: 0,
        totalTokens: 500,
        inputTokens: 300,
        outputTokens: 120,
        cachedInputTokens: 80,
      },
    ]);
    expect(res.usage).toEqual(usageEvents[0]);
    await adapter.dispose();
  });

  it('aborts a hung ACP initialize, tears down the connection, and keeps later probes healthy', async () => {
    let markInitializeStarted!: () => void;
    const initializeStarted = new Promise<void>((resolve) => {
      markInitializeStarted = resolve;
    });
    let markFirstClosed!: () => void;
    const firstClosed = new Promise<void>((resolve) => {
      markFirstClosed = resolve;
    });
    const hungApp = createAcpAgentApp({ name: 'mock-hung-init' })
      .onConnect((conn) => {
        void conn.closed.then(() => markFirstClosed());
      })
      .onRequest(methods.agent.initialize, async () => {
        markInitializeStarted();
        return await new Promise<never>(() => {});
      });
    const healthy = createMockDshLikeAgent();
    let transportCalls = 0;
    const adapter = new AcpAdapter(MOCK_CFG, async () => {
      transportCalls += 1;
      return { agentApp: transportCalls === 1 ? hungApp : healthy.app };
    });

    try {
      const controller = new AbortController();
      const probePromise = adapter.probe(path.resolve('.'), true, undefined, controller.signal);
      await initializeStarted;
      controller.abort();

      const result = await probePromise;
      expect(result.installed).toBe(true);
      expect(result.connected).toBe(false);
      expect(result.error).toMatch(/aborted/i);
      expect(adapter.isConnected()).toBe(false);
      await firstClosed;
      expect(
        adapter.hasFreshProbeCache(undefined, result.probedAt + PROBE_CACHE_TIMEOUT_TTL_MS - 1),
      ).toBe(true);
      expect(
        adapter.hasFreshProbeCache(undefined, result.probedAt + PROBE_CACHE_TIMEOUT_TTL_MS),
      ).toBe(false);

      const second = await adapter.probe(path.resolve('.'), true);
      expect(second.installed).toBe(true);
      expect(second.connected).toBe(true);
      expect(second.error).toBeUndefined();
      expect(second.models).toHaveLength(2);
      expect(transportCalls).toBe(2);
    } finally {
      await adapter.dispose();
    }
  });

  it('ensureConnected rejects with AbortError and allows an immediate reconnect after aborting a hung initialize', async () => {
    let markInitializeStarted!: () => void;
    const initializeStarted = new Promise<void>((resolve) => {
      markInitializeStarted = resolve;
    });
    const hungApp = createAcpAgentApp({ name: 'mock-hung-client-init' }).onRequest(
      methods.agent.initialize,
      async () => {
        markInitializeStarted();
        return await new Promise<never>(() => {});
      },
    );
    const healthy = createMockDshLikeAgent();
    let transportCalls = 0;
    const client = new AcpClientManager(MOCK_CFG, async () => {
      transportCalls += 1;
      return { agentApp: transportCalls === 1 ? hungApp : healthy.app };
    });

    try {
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(client.ensureConnected(preAborted.signal)).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(transportCalls).toBe(0);

      const controller = new AbortController();
      const first = client.ensureConnected(controller.signal);
      await initializeStarted;
      controller.abort();
      await expect(first).rejects.toMatchObject({ name: 'AbortError' });
      expect(client.isConnected()).toBe(false);

      const ctx = await client.ensureConnected();
      expect(ctx).toBeDefined();
      expect(client.isConnected()).toBe(true);
      expect(transportCalls).toBe(2);
    } finally {
      await client.dispose();
    }
  });

  it('races callers awaiting an existing connection attempt against their AbortSignal', async () => {
    let releaseFactory!: () => void;
    const factoryGate = new Promise<void>((resolve) => {
      releaseFactory = resolve;
    });
    const healthy = createMockDshLikeAgent();
    let transportCalls = 0;
    const client = new AcpClientManager(MOCK_CFG, async () => {
      transportCalls += 1;
      if (transportCalls === 1) {
        await factoryGate;
      }
      return { agentApp: healthy.app };
    });

    try {
      const owner = client.ensureConnected();
      const controller = new AbortController();
      const joiner = client.ensureConnected(controller.signal);
      controller.abort();
      await expect(joiner).rejects.toMatchObject({ name: 'AbortError' });
      expect(transportCalls).toBe(1);

      releaseFactory();
      const ctx = await owner;
      expect(ctx).toBeDefined();
      expect(client.isConnected()).toBe(true);
      expect(transportCalls).toBe(1);
    } finally {
      await client.dispose();
    }
  });

  it('aborts a hung ACP session/new, resets the probe connection, and recovers on later probes', async () => {
    let markSessionNewStarted!: () => void;
    const sessionNewStarted = new Promise<void>((resolve) => {
      markSessionNewStarted = resolve;
    });
    let markFirstClosed!: () => void;
    const firstClosed = new Promise<void>((resolve) => {
      markFirstClosed = resolve;
    });
    const hungSessionApp = createAcpAgentApp({ name: 'mock-hung-session' })
      .onConnect((conn) => {
        void conn.closed.then(() => markFirstClosed());
      })
      .onRequest(methods.agent.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'hung-session', version: '1.0.0' },
        agentCapabilities: {},
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, async () => {
        markSessionNewStarted();
        return await new Promise<never>(() => {});
      });
    const healthy = createMockDshLikeAgent();
    let transportCalls = 0;
    const adapter = new AcpAdapter(MOCK_CFG, async () => {
      transportCalls += 1;
      return { agentApp: transportCalls === 1 ? hungSessionApp : healthy.app };
    });

    try {
      const controller = new AbortController();
      const probePromise = adapter.probe(path.resolve('.'), true, undefined, controller.signal);
      await sessionNewStarted;
      controller.abort();

      const result = await probePromise;
      expect(result.installed).toBe(true);
      expect(result.connected).toBe(false);
      expect(result.error).toMatch(/aborted/i);
      expect(adapter.isConnected()).toBe(false);
      await firstClosed;

      const second = await adapter.probe(path.resolve('.'), true);
      expect(second.installed).toBe(true);
      expect(second.connected).toBe(true);
      expect(second.error).toBeUndefined();
      expect(second.models).toHaveLength(2);
      expect(transportCalls).toBe(2);
    } finally {
      await adapter.dispose();
    }
  });

  it('does not reset the shared ACP connection when a probe aborts during an active task session', async () => {
    let markPromptStarted!: () => void;
    const promptStarted = new Promise<void>((resolve) => {
      markPromptStarted = resolve;
    });
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    let markProbeSessionStarted!: () => void;
    const probeSessionStarted = new Promise<void>((resolve) => {
      markProbeSessionStarted = resolve;
    });
    let sessionCounter = 0;
    const app = createAcpAgentApp({ name: 'mock-active-session' })
      .onRequest(methods.agent.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'active-session', version: '1.0.0' },
        agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, async () => {
        sessionCounter += 1;
        if (sessionCounter === 1) {
          return { sessionId: 'ses_active_task' };
        }
        markProbeSessionStarted();
        return await new Promise<never>(() => {});
      })
      .onRequest(methods.agent.session.close, async () => ({}))
      .onRequest(methods.agent.session.prompt, async () => {
        markPromptStarted();
        await promptGate;
        return { stopReason: 'end_turn' as const };
      });
    const adapter = new AcpAdapter(MOCK_CFG, async () => ({ agentApp: app }));

    try {
      const turnPromise = adapter.runTurn(
        { cwd: path.resolve('.'), prompt: 'keep running' },
        { onPermissionRequest: async () => 'allow' },
      );
      await promptStarted;

      const controller = new AbortController();
      const probePromise = adapter.probe(path.resolve('.'), true, undefined, controller.signal);
      await probeSessionStarted;
      controller.abort();

      const probeResult = await probePromise;
      expect(probeResult.installed).toBe(true);
      expect(probeResult.error).toMatch(/aborted/i);
      expect(adapter.isConnected()).toBe(true);

      releasePrompt();
      const turnResult = await turnPromise;
      expect(turnResult.stopReason).toBe('end_turn');
      expect(turnResult.sessionId).toBe('ses_active_task');
      expect(adapter.isConnected()).toBe(true);
    } finally {
      await adapter.dispose();
    }
  });

  it('keeps detected executable info and uses the short timeout TTL when a probe is aborted', async () => {
    const adapter = new AcpAdapter({
      id: 'node-hung-acp',
      name: 'Node Hung ACP',
      protocol: 'acp',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      enabled: true,
    });

    try {
      const controller = new AbortController();
      const probePromise = adapter.probe(path.resolve('.'), true, undefined, controller.signal);
      setTimeout(() => controller.abort(), 150);
      const result = await probePromise;
      expect(result.installed).toBe(true);
      expect(result.resolvedExecutable).toBeTruthy();
      expect(result.error).toMatch(/aborted/i);
      expect(adapter.getKnownInstallInfo()).toEqual({
        installed: true,
        resolvedExecutable: result.resolvedExecutable,
      });
      expect(
        adapter.hasFreshProbeCache(undefined, result.probedAt + PROBE_CACHE_TIMEOUT_TTL_MS - 1),
      ).toBe(true);
      expect(
        adapter.hasFreshProbeCache(undefined, result.probedAt + PROBE_CACHE_TIMEOUT_TTL_MS),
      ).toBe(false);
    } finally {
      await adapter.dispose();
    }
  });
});
