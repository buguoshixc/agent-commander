import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { agent as createAcpAgentApp, methods, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpAdapter } from '../src/server/adapters/acp-adapter.js';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from '../src/server/adapters/types.js';
import { ConfigStore } from '../src/server/config/store.js';
import { createCommanderMcpServer } from '../src/server/mcp/server.js';
import { evaluateCompanionPermission, evaluatePermission } from '../src/server/permissions/policy.js';
import { SchedulerQueue } from '../src/server/tasks/scheduler.js';
import { TaskManager } from '../src/server/tasks/manager.js';
import {
  COMPUTER_USE_MIN_IDLE_TIMEOUT_MS,
  resolveEffectiveTaskTimeouts,
} from '../src/server/tasks/timeouts.js';
import type {
  AgentConfig,
  AgentRuntimeInfo,
  CommanderSettings,
  DashboardState,
  SchedulingSettings,
  TaskRecord,
} from '../src/shared/types.js';
import {
  renderAgentsTabView,
  renderBoardSchedulingChip,
  renderTaskCard,
} from '../src/ui/workflows-view.js';

// 1x1 valid PNG pixel
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2NAAAAAASUVORK5CYII=';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'ac-cu-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('Computer Use optimization', () => {
  describe('Agent capabilities & preset migration', () => {
    it('marks dsh with computer-use and vision capabilities and backfills legacy config.json', async () => {
      const dataDir = await makeTempDir();
      // Simulate a legacy saved config.json without capabilities on dsh
      await writeFile(
        path.join(dataDir, 'config.json'),
        JSON.stringify({
          commanderEnabled: true,
          defaultPermission: 'workspace-write',
          defaultAgentId: 'dsh',
          autoWorktree: true,
          defaultWaitMs: 120000,
          agents: [
            {
              id: 'dsh',
              name: 'DeepSeek Harness (DSH)',
              protocol: 'acp',
              command: 'dsh',
              args: ['--profile', 'acp'],
              enabled: true,
              builtin: true,
            },
          ],
        }),
        'utf8',
      );

      const store = new ConfigStore(dataDir, { companionSignalPath: null });
      const settings = await store.load();
      const dsh = settings.agents.find((a) => a.id === 'dsh');
      const host = settings.agents.find((a) => a.id === 'antigravity-subagent');

      expect(dsh?.capabilities).toEqual(['computer-use', 'vision']);
      expect(host?.capabilities).toEqual(['browser']);

      // Explicit user override via saveAgent persists cleanly
      await store.saveAgent({
        ...dsh!,
        capabilities: ['vision'],
      });
      const reloaded = new ConfigStore(dataDir, { companionSignalPath: null });
      const reloadedSettings = await reloaded.load();
      expect(reloadedSettings.agents.find((a) => a.id === 'dsh')?.capabilities).toEqual(['vision']);
    });
  });

  describe('Desktop exclusive resource mutex in SchedulerQueue', () => {
    it('serializes desktop-exclusive tasks while allowing regular coding tasks in parallel', async () => {
      const scheduling: SchedulingSettings = {
        maxConcurrentTasks: 4,
        perAgentMaxConcurrency: { dsh: 3 },
        rpmBackoffEnabled: false,
        rpmBackoffMaxWaitMs: 60_000,
      };
      const queue = new SchedulerQueue({ getSettings: () => scheduling });

      const events: string[] = [];
      let releaseDesktop1!: () => void;
      let releaseCode!: () => void;
      let releaseDesktop2!: () => void;

      const desktop1 = queue.enqueue({
        taskId: 'tsk_desk_1',
        agentId: 'dsh',
        exclusiveResources: ['desktop'],
        onStart: () => events.push('start:desk1'),
        run: () =>
          new Promise<string>((resolve) => {
            releaseDesktop1 = () => resolve('desk1');
          }),
      });

      const desktop2 = queue.enqueue({
        taskId: 'tsk_desk_2',
        agentId: 'dsh',
        exclusiveResources: ['desktop'],
        onStart: () => events.push('start:desk2'),
        run: () =>
          new Promise<string>((resolve) => {
            releaseDesktop2 = () => resolve('desk2');
          }),
      });

      const codeTask = queue.enqueue({
        taskId: 'tsk_code_1',
        agentId: 'dsh',
        onStart: () => events.push('start:code1'),
        run: () =>
          new Promise<string>((resolve) => {
            releaseCode = () => resolve('code1');
          }),
      });

      // desktop1 and codeTask run concurrently; desktop2 waits on resource_busy without blocking codeTask!
      expect(events).toEqual(['start:desk1', 'start:code1']);
      const snap = queue.getSnapshot();
      expect(snap.activeResources).toEqual({ desktop: 'tsk_desk_1' });
      expect(snap.queuedTasks).toHaveLength(1);
      expect(snap.queuedTasks[0]).toMatchObject({
        taskId: 'tsk_desk_2',
        reason: 'resource_busy',
        waitingForResources: ['desktop'],
      });

      releaseDesktop1();
      expect(await desktop1).toBe('desk1');
      // desktop2 should immediately acquire the desktop lock
      expect(events).toEqual(['start:desk1', 'start:code1', 'start:desk2']);
      expect(queue.getSnapshot().activeResources).toEqual({ desktop: 'tsk_desk_2' });

      releaseCode();
      releaseDesktop2();
      expect(await codeTask).toBe('code1');
      expect(await desktop2).toBe('desk2');
      expect(queue.getSnapshot().activeResources).toBeUndefined();
      queue.dispose();
    });
  });

  describe('Computer Use permission classification (DSH + generic CUA)', () => {
    const workspaceRoot = os.tmpdir();

    it('auto-allows read-only CUA observation tools under read-only and workspace-write', () => {
      for (const tier of ['read-only', 'workspace-write'] as const) {
        expect(
          evaluatePermission({
            tier,
            workspaceRoot,
            toolName: 'cua_get_api_reference',
            toolKind: 'other',
          }),
        ).toMatchObject({ action: 'allow', riskLevel: 'low' });

        expect(
          evaluatePermission({
            tier,
            workspaceRoot,
            toolName: 'cua_run_code',
            toolKind: 'other',
            rawInput: { code: 'const apps = await cua.listApps(); await cua.screenshot();' },
          }),
        ).toMatchObject({ action: 'allow', riskLevel: 'low' });

        expect(
          evaluatePermission({
            tier,
            workspaceRoot,
            toolName: 'computer',
            rawInput: { action: 'screenshot' },
          }),
        ).toMatchObject({ action: 'allow', riskLevel: 'low' });
      }
    });

    it('asks for interactive CUA actions under workspace-write and escalates high-risk actions', () => {
      const normalClick = evaluatePermission({
        tier: 'workspace-write',
        workspaceRoot,
        toolName: 'cua_run_code',
        toolKind: 'other',
        rawInput: { code: 'await cua.click(320, 240);' },
      });
      expect(normalClick.action).toBe('ask');
      expect(normalClick.riskLevel).toBe('medium');
      expect(normalClick.summary).toContain('cua_run_code');
      expect(normalClick.summary).toContain('cua.click(320, 240)');

      const highRiskAction = evaluatePermission({
        tier: 'workspace-write',
        workspaceRoot,
        toolName: 'cua_run_code',
        toolKind: 'other',
        rawInput: { code: 'await cua.openApp("1Password"); await cua.hotkey("Ctrl+Alt+Del");' },
      });
      expect(highRiskAction.action).toBe('ask');
      expect(highRiskAction.riskLevel).toBe('high');

      const resetInWrite = evaluatePermission({
        tier: 'workspace-write',
        workspaceRoot,
        toolName: 'cua_reset',
      });
      expect(resetInWrite).toMatchObject({ action: 'allow', riskLevel: 'low' });

      const resetInReadOnly = evaluatePermission({
        tier: 'read-only',
        workspaceRoot,
        toolName: 'cua_reset',
      });
      expect(resetInReadOnly).toMatchObject({ action: 'ask', riskLevel: 'medium' });

      const fullAccessClick = evaluatePermission({
        tier: 'full-access',
        workspaceRoot,
        toolName: 'cua_run_code',
        rawInput: { code: 'await cua.click(10, 20);' },
      });
      expect(fullAccessClick.action).toBe('allow');
      expect(fullAccessClick.summary).toContain('cua.click(10, 20)');

      expect(
        evaluateCompanionPermission({
          tier: 'read-only',
          workspaceRoot,
          toolName: 'cua_run_code',
          toolKind: 'other',
          rawInput: { code: 'await cua.screenshot();' },
        }),
      ).toMatchObject({ action: 'allow', riskLevel: 'low' });
      expect(
        evaluateCompanionPermission({
          tier: 'workspace-write',
          workspaceRoot,
          toolName: 'cua_run_code',
          toolKind: 'other',
          rawInput: { code: 'await cua.click(100, 100);' },
        }),
      ).toMatchObject({ action: 'ask', riskLevel: 'medium' });
      expect(
        evaluateCompanionPermission({
          tier: 'full-access',
          workspaceRoot,
          toolName: 'cua_run_code',
          toolKind: 'other',
          rawInput: { code: 'await cua.click(100, 100);' },
        }),
      ).toMatchObject({ action: 'allow' });
    });
  });

  describe('Computer Use timeout floor', () => {
    it('enforces minimum idle watchdog floor for computer-use tasks unless explicitly overridden', () => {
      const raised = resolveEffectiveTaskTimeouts({
        agentId: 'dsh',
        mode: 'computer-use',
        scheduling: {
          maxConcurrentTasks: 4,
          perAgentMaxConcurrency: {},
          rpmBackoffEnabled: true,
          rpmBackoffMaxWaitMs: 65_000,
          defaultIdleTimeoutMs: 30_000,
        },
      });
      expect(raised.idleTimeoutMs).toBe(COMPUTER_USE_MIN_IDLE_TIMEOUT_MS);

      const explicitOverride = resolveEffectiveTaskTimeouts({
        agentId: 'dsh',
        mode: 'computer-use',
        requestedIdleTimeoutMs: 45_000,
        scheduling: {
          maxConcurrentTasks: 4,
          perAgentMaxConcurrency: {},
          rpmBackoffEnabled: true,
          rpmBackoffMaxWaitMs: 65_000,
          defaultIdleTimeoutMs: 30_000,
        },
      });
      expect(explicitOverride.idleTimeoutMs).toBe(45_000);
    });
  });

  describe('End-to-end DSH ACP screenshot capture, MCP inline image return & cleanup', () => {
    it('captures ACP tool_call_update & assistant images, skips worktree, returns inline MCP image, and cleans up on delete', async () => {
      const dataDir = await makeTempDir('ac-cu-e2e-');
      const workspaceDir = await makeTempDir('ac-cu-ws-');

      const configStore = new ConfigStore(dataDir, { companionSignalPath: null });
      await configStore.load();
      await configStore.updateSettings({
        defaultAgentId: 'dsh',
        defaultPermission: 'full-access',
        autoWorktree: true,
      });

      const dshConfig: AgentConfig = {
        ...configStore.getAgent('dsh')!,
        enabled: true,
      };

      const receivedPrompts: string[] = [];

      const createMockDshApp = () =>
        createAcpAgentApp({ name: 'mock-dsh-cua' })
          .onRequest(methods.agent.initialize, async () => ({
            protocolVersion: PROTOCOL_VERSION,
            agentInfo: { name: 'deepseek-harness-acp', version: '0.3.0-test' },
            agentCapabilities: {
              promptCapabilities: { image: true },
              sessionCapabilities: { close: {}, resume: {} },
            },
          }))
          .onRequest(methods.agent.session.new, async () => ({
            sessionId: 'ses-dsh-cua-1',
            configOptions: [],
          }))
          .onRequest(methods.agent.session.close, async () => ({}))
          .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
            const promptText = params.prompt
              .map((b) => (b.type === 'text' ? b.text : ''))
              .join('\n');
            receivedPrompts.push(promptText);

            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'call_cua_1',
                title: 'cua_run_code',
                kind: 'other',
                status: 'in_progress',
                rawInput: { code: 'await cua.screenshot();' },
              },
            });
            // Exact DSH ACP toolResultUpdate payload shape (wrapped content -> image)
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'call_cua_1',
                status: 'completed',
                content: [
                  { type: 'content', content: { type: 'text', text: 'Captured desktop.' } },
                  {
                    type: 'content',
                    content: {
                      type: 'image',
                      data: TINY_PNG_BASE64,
                      mimeType: 'image/png',
                    },
                  },
                ],
              },
            });
            await client.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Done verifying desktop window.' },
              },
            });
            return { stopReason: 'end_turn' };
          });

      const registry = new AdapterRegistry(configStore, (cfg) => {
        if (cfg.id === 'dsh') {
          return new AcpAdapter(cfg, async () => ({ agentApp: createMockDshApp() }), dataDir);
        }
        const noop: ExternalAgentAdapter = {
          config: cfg,
          isConnected: () => false,
          probe: async (): Promise<AdapterProbeResult> => ({
            installed: false,
            connected: false,
            models: [],
            reasoningOptions: [],
            probedAt: Date.now(),
          }),
          runTurn: async (_req: AdapterTurnRequest, _cb: AdapterTurnCallbacks): Promise<AdapterTurnResult> => {
            throw new Error('unused');
          },
          cancel: async () => undefined,
          closeSession: async () => undefined,
          dispose: async () => undefined,
        };
        return noop;
      });

      const taskManager = new TaskManager(configStore, registry);
      await taskManager.load();

      const server = createCommanderMcpServer({
        configStore,
        registry,
        taskManager,
        hostPlatform: 'antigravity',
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: 'test-client', version: '1.0.0' });
      await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

      try {
        // 1. list_agents surfaces dsh capabilities
        const listRes = await mcpClient.callTool({ name: 'list_agents', arguments: { cwd: workspaceDir } });
        const listText = (listRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
        expect(listText).toContain('capabilities=[computer-use,vision]');

        // 2. dispatch_task with mode="computer-use"
        const dispatchRes = await mcpClient.callTool({
          name: 'dispatch_task',
          arguments: {
            prompt: 'Open Calculator and verify display',
            cwd: workspaceDir,
            agentId: 'dsh',
            mode: 'computer-use',
          },
        });
        const contentBlocks = dispatchRes.content as Array<{
          type: string;
          text?: string;
          data?: string;
          mimeType?: string;
        }>;
        const textBlock = contentBlocks.find((b) => b.type === 'text');
        const imageBlock = contentBlocks.find((b) => b.type === 'image');
        expect(textBlock?.text).toContain('mode=computer-use');
        expect(textBlock?.text).toContain('Screenshots captured (1)');
        expect(imageBlock).toEqual({
          type: 'image',
          data: TINY_PNG_BASE64,
          mimeType: 'image/png',
        });

        // Verify prompt included Computer Use exclusive context and skipped worktree
        expect(receivedPrompts[0]).toContain('[Agent Commander Computer Use Context]');
        const sc = dispatchRes.structuredContent as Record<string, unknown>;
        expect(sc.mode).toBe('computer-use');
        expect(sc.exclusiveResources).toEqual(['desktop']);
        expect(sc.isolation).toBe('none');
        expect(sc.worktree).toBeUndefined();
        const taskId = String(sc.taskId);
        const artifacts = sc.artifacts as Array<{ artifactId: string; filePath: string; toolName?: string }>;
        expect(artifacts).toHaveLength(1);
        expect(artifacts[0]?.toolName).toBe('cua_run_code');
        expect(existsSync(artifacts[0]!.filePath)).toBe(true);

        // 3. includeImages: false suppresses inline MCP image block
        const noImgRes = await mcpClient.callTool({
          name: 'wait_task',
          arguments: { taskId, includeImages: false },
        });
        expect((noImgRes.content as Array<{ type: string }>).some((b) => b.type === 'image')).toBe(
          false,
        );

        // 4. app_get_task_artifact serves dataUrl for panel preview
        const artRes = await mcpClient.callTool({
          name: 'app_get_task_artifact',
          arguments: { taskId, artifactId: artifacts[0]!.artifactId },
        });
        const artSc = artRes.structuredContent as { dataUrl: string };
        expect(artSc.dataUrl).toBe(`data:image/png;base64,${TINY_PNG_BASE64}`);

        // 5. Deleting task cleans up persisted screenshot files on disk
        await taskManager.deleteTask(taskId);
        expect(existsSync(artifacts[0]!.filePath)).toBe(false);
      } finally {
        await mcpClient.close();
        await server.close();
        await registry.dispose();
        taskManager.dispose();
      }
    });
  });

  describe('UI Panel Computer Use views', () => {
    it('renders desktop mutex pill, Computer Use badges, emergency stop label, screenshot timeline, and agent capability tags', () => {
      const chipHtml = renderBoardSchedulingChip({
        maxConcurrentTasks: 4,
        runningGlobal: 1,
        queuedCount: 1,
        runningByAgent: { dsh: 1 },
        queuedByAgent: { dsh: 1 },
        perAgentMaxConcurrency: {},
        rpmBackoffEnabled: true,
        activeResources: { desktop: 'tsk_cu_1' },
        queuedTasks: [],
      });
      expect(chipHtml).toContain('桌面独占 · tsk_cu_1');

      const task: TaskRecord = {
        taskId: 'tsk_cu_1',
        agentId: 'dsh',
        agentName: 'DeepSeek Harness (DSH)',
        permission: 'full-access',
        mode: 'computer-use',
        exclusiveResources: ['desktop'],
        prompt: 'Verify desktop app',
        requestedCwd: '/tmp',
        effectiveCwd: '/tmp',
        isolation: 'none',
        status: 'running',
        outputText: '',
        toolActivities: [],
        artifacts: [
          {
            artifactId: 'art_1',
            kind: 'image',
            mimeType: 'image/png',
            filePath: '/tmp/art_1.png',
            fileName: '001-art_1.png',
            bytes: 1024,
            source: 'tool_result',
            toolName: 'cua_run_code',
            createdAt: Date.now(),
          },
        ],
        artifactCount: 1,
        pendingApprovals: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const cache = new Map([['tsk_cu_1:art_1', `data:image/png;base64,${TINY_PNG_BASE64}`]]);
      const cardHtml = renderTaskCard(task, Date.now(), {
        expanded: true,
        artifactDataUrls: cache,
      });
      expect(cardHtml).toContain('Computer Use');
      expect(cardHtml).toContain('紧急停止桌面操作');
      expect(cardHtml).toContain('视觉截图时间线 (1)');
      expect(cardHtml).toContain('cua_run_code');
      expect(cardHtml).toContain('data-action="open-artifact"');

      const dshRuntime: AgentRuntimeInfo = {
        id: 'dsh',
        name: 'DeepSeek Harness (DSH)',
        protocol: 'acp',
        enabled: true,
        builtin: true,
        command: 'dsh',
        args: ['--profile', 'acp'],
        installed: true,
        connected: true,
        models: [],
        reasoningOptions: [],
        verificationTier: 'verified',
        capabilities: ['computer-use', 'vision'],
      };
      const settings: CommanderSettings = {
        commanderEnabled: true,
        defaultPermission: 'full-access',
        defaultAgentId: 'dsh',
        autoWorktree: true,
        defaultWaitMs: 120000,
        agents: [
          {
            id: 'dsh',
            name: 'DeepSeek Harness (DSH)',
            protocol: 'acp',
            command: 'dsh',
            args: ['--profile', 'acp'],
            enabled: true,
            builtin: true,
            capabilities: ['computer-use', 'vision'],
          },
        ],
      };
      const state: DashboardState = {
        settings,
        agents: [dshRuntime],
        tasks: [],
        pendingApprovals: [],
        serverTime: Date.now(),
      };
      const agentsHtml = renderAgentsTabView(state, {
        busyAction: false,
        showAgentForm: true,
        editingAgentId: 'dsh',
      });
      expect(agentsHtml).toContain('🖥 Computer Use');
      expect(agentsHtml).toContain('👁 Vision');
      expect(agentsHtml).toContain('name="capabilities" value="computer-use" checked');
    });
  });
});
