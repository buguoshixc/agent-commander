import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompanionSessionStore, ProbeCacheStore } from '../src/powertools-mod/session-store.js';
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
import {
  atomicRenameWithRetry,
  atomicWriteJson,
  atomicWriteText,
  cleanupOrphanTmpFiles,
  isOrphanTmpFileName,
} from '../src/server/storage/atomic-fs.js';
import { TaskManager, type TaskManagerOptions } from '../src/server/tasks/manager.js';
import {
  DEFAULT_MAX_ACTIVE_TASKS,
  MAX_TASK_DIFF_SNAPSHOT_BYTES,
  TaskStore,
} from '../src/server/tasks/task-store.js';
import { UsageLedger } from '../src/server/usage/ledger.js';
import { WorkflowEngine } from '../src/server/workflows/engine.js';
import type {
  AgentConfig,
  TaskDetailFile,
  TaskIndexFile,
  TaskRecord,
} from '../src/shared/types.js';
import { renderTaskCard } from '../src/ui/workflows-view.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const managers: TaskManager[] = [];
const engines: WorkflowEngine[] = [];
const servers: McpServer[] = [];
const clients: Client[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

async function initRepo(): Promise<string> {
  const dir = await makeTempDir('ac-storage-repo-');
  await git(['init'], dir);
  await git(['config', 'user.name', 'Tester'], dir);
  await git(['config', 'user.email', 'tester@example.com'], dir);
  await git(['config', 'core.autocrlf', 'false'], dir);
  await writeFile(path.join(dir, 'base.txt'), 'init\n', 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-m', 'init'], dir);
  return dir;
}

class StorageMockAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private counter = 0;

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
    this.counter += 1;
    const sessionId = request.sessionId ?? `ses_store_${this.counter}`;
    callbacks.onSessionCreated?.(sessionId);

    const writeMatch = /WRITE_([A-Za-z0-9_]+)/.exec(request.prompt);
    if (writeMatch?.[1]) {
      const name = writeMatch[1].toLowerCase();
      await writeFile(path.join(request.cwd, `${name}.txt`), `body-${name}\n`, 'utf8');
    }

    if (request.prompt.includes('HEAVY')) {
      callbacks.onThought?.('T'.repeat(6000));
      for (let i = 0; i < 12; i += 1) {
        callbacks.onToolCall?.({
          callId: `call_${i}`,
          title: `tool_${i}`,
          kind: 'exec',
          status: 'in_progress',
          rawInput: { index: i, payload: 'R'.repeat(200) },
          startedAt: Date.now(),
        });
        callbacks.onToolResult?.(`call_${i}`, 'completed', `preview_${i}`);
      }
      const bigOutput = `OUTPUT_START:${'O'.repeat(12000)}:OUTPUT_END`;
      callbacks.onText?.(bigOutput);
      return {
        sessionId,
        stopReason: 'end_turn',
        outputText: bigOutput,
        thoughtSummary: 'T'.repeat(6000),
        usage: { used: 100, size: 1000, totalTokens: 100, inputTokens: 60, outputTokens: 40 },
      };
    }

    const out = `ok:${request.prompt.slice(0, 64)}`;
    callbacks.onText?.(out);
    return {
      sessionId,
      stopReason: 'end_turn',
      outputText: out,
      usage: { used: 20, size: 1000, totalTokens: 20, inputTokens: 10, outputTokens: 10 },
    };
  }

  async cancel(): Promise<void> {}
  async closeSession(): Promise<void> {}
  async dispose(): Promise<void> {}
}

async function createManagerHarness(
  dataDir?: string,
  options?: TaskManagerOptions,
) {
  const dir = dataDir ?? (await makeTempDir('ac-storage-data-'));
  const store = new ConfigStore(dir, { companionSignalPath: null });
  await store.load();
  await store.updateSettings({ autoWorktree: false, defaultAgentId: 'dsh' });
  const registry = new AdapterRegistry(store, (cfg) => new StorageMockAdapter(cfg));
  const manager = new TaskManager(store, registry, undefined, options);
  await manager.load();
  managers.push(manager);
  return { dataDir: dir, store, registry, manager };
}

function makeLegacyTask(overrides: Partial<TaskRecord> & { taskId: string }): TaskRecord {
  const now = overrides.createdAt ?? 1_700_000_000_000;
  return {
    agentId: 'dsh',
    agentName: 'DSH',
    permission: 'workspace-write',
    prompt: `Legacy prompt ${overrides.taskId}`,
    requestedCwd: '/repo',
    effectiveCwd: '/repo',
    isolation: 'none',
    status: 'completed',
    outputText: `Legacy output ${overrides.taskId}`,
    toolActivities: [],
    pendingApprovals: [],
    createdAt: now,
    updatedAt: overrides.updatedAt ?? now + 100,
    completedAt: overrides.completedAt ?? now + 100,
    ...overrides,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (clients.length > 0) {
    await clients.pop()?.close().catch(() => undefined);
  }
  while (servers.length > 0) {
    await servers.pop()?.close().catch(() => undefined);
  }
  while (engines.length > 0) {
    engines.pop()?.dispose();
  }
  while (managers.length > 0) {
    managers.pop()?.dispose();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }).catch(
        () => undefined,
      );
    }
  }
});

describe('atomic-fs utilities', () => {
  it('writes atomically via same-dir .tmp + rename and leaves zero orphan .tmp files', async () => {
    const dir = await makeTempDir('ac-atomic-');
    const target = path.join(dir, 'state.json');

    await atomicWriteJson(target, { version: 1, ok: true });
    await atomicWriteJson(target, { version: 2, ok: true });

    const parsed = JSON.parse(await readFile(target, 'utf8')) as { version: number; ok: boolean };
    expect(parsed).toEqual({ version: 2, ok: true });

    const files = await readdir(dir);
    expect(files).toEqual(['state.json']);
  });

  it('retries transient Windows EPERM/EBUSY/EACCES rename errors and cleans up .tmp on fatal error', async () => {
    const dir = await makeTempDir('ac-atomic-retry-');
    const target = path.join(dir, 'retry.json');

    const transientCodes = ['EPERM', 'EBUSY', 'EACCES'];
    let calls = 0;
    await atomicWriteJson(
      target,
      { retried: true },
      {
        retryBaseDelayMs: 1,
        maxRenameAttempts: 5,
        renameFn: async (from, to) => {
          calls += 1;
          if (calls <= transientCodes.length) {
            const err = new Error(`mock ${transientCodes[calls - 1]}`) as NodeJS.ErrnoException;
            err.code = transientCodes[calls - 1];
            throw err;
          }
          await rename(from, to);
        },
      },
    );
    expect(calls).toBe(4);
    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ retried: true });
    expect(await readdir(dir)).toEqual(['retry.json']);

    // Permanent non-retryable error must remove the .tmp file before rethrowing.
    const fatalTarget = path.join(dir, 'fatal.json');
    await expect(
      atomicWriteText(fatalTarget, 'nope', {
        retryBaseDelayMs: 1,
        renameFn: async () => {
          const err = new Error('mock ENOSPC') as NodeJS.ErrnoException;
          err.code = 'ENOSPC';
          throw err;
        },
      }),
    ).rejects.toThrow('mock ENOSPC');
    expect(await readdir(dir)).toEqual(['retry.json']);

    // Exhausted retryable errors also clean up .tmp.
    await expect(
      atomicRenameWithRetry(path.join(dir, 'missing.tmp'), fatalTarget, {
        maxRenameAttempts: 2,
        retryBaseDelayMs: 1,
        renameFn: async () => {
          const err = new Error('persistent EBUSY') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        },
      }),
    ).rejects.toThrow('persistent EBUSY');
  });

  it('sweeps orphan .tmp files while sparing normal files and skipping worktrees/', async () => {
    const dir = await makeTempDir('ac-orphan-');
    const subTasks = path.join(dir, 'tasks');
    const worktreesDir = path.join(dir, 'worktrees');
    await mkdir(subTasks, { recursive: true });
    await mkdir(worktreesDir, { recursive: true });

    const orphan1 = path.join(dir, 'config.json.tmp.123.456.abcd');
    const orphan2 = path.join(dir, 'sessions.json.tmp-999-beef');
    const orphan3 = path.join(subTasks, 'tsk_1.json.tmp.1.2.3');
    const worktreeTmp = path.join(worktreesDir, 'user.tmp.123');
    const keepJson = path.join(dir, 'tasks-index.json');
    const keepBak = path.join(dir, 'tasks.json.bak');

    await Promise.all([
      writeFile(orphan1, 'x'),
      writeFile(orphan2, 'x'),
      writeFile(orphan3, 'x'),
      writeFile(worktreeTmp, 'x'),
      writeFile(keepJson, '{}'),
      writeFile(keepBak, '[]'),
    ]);

    expect(isOrphanTmpFileName('config.json.tmp.123.456.abcd')).toBe(true);
    expect(isOrphanTmpFileName('sessions.json.tmp-999-beef')).toBe(true);
    expect(isOrphanTmpFileName('tasks-index.json')).toBe(false);
    expect(isOrphanTmpFileName('tasks.json.bak')).toBe(false);

    const res = await cleanupOrphanTmpFiles(dir, { recursive: true });
    expect(res.errors).toEqual([]);
    expect(res.removed.sort()).toEqual([orphan1, orphan2, orphan3].sort());
    expect(existsSync(keepJson)).toBe(true);
    expect(existsSync(keepBak)).toBe(true);
    expect(existsSync(worktreeTmp)).toBe(true);

    // minAgeMs spares fresh tmp files and removes stale ones.
    const freshTmp = path.join(dir, 'fresh.json.tmp.1');
    const staleTmp = path.join(dir, 'stale.json.tmp.2');
    await writeFile(freshTmp, 'x');
    await writeFile(staleTmp, 'x');
    const now = Date.now();
    const past = new Date(now - 120_000);
    await utimes(staleTmp, past, past);

    const agedRes = await cleanupOrphanTmpFiles(dir, { minAgeMs: 60_000, now });
    expect(agedRes.removed).toEqual([staleTmp]);
    expect(existsSync(freshTmp)).toBe(true);
  });
});

describe('Split task persistence, lazy detail loading, and MCP/UI integration', () => {
  it('splits tasks-index.json and tasks/<taskId>.json, loads index-only on startup, and lazy-loads details on demand', async () => {
    const repoDir = await initRepo();
    const { dataDir, manager } = await createManagerHarness();

    const heavyPrompt = `HEAVY WRITE_DETAIL_FILE ${'P'.repeat(1200)}`;
    const task = await manager.dispatchTask({
      prompt: heavyPrompt,
      cwd: repoDir,
      isolation: 'worktree',
      waitMs: 10_000,
    });
    expect(task.status).toBe('completed');
    expect(task.outputText.length).toBeGreaterThan(12_000);
    expect(task.thoughtSummary?.length).toBe(6000);
    expect(task.toolActivities).toHaveLength(12);
    expect(task.diffSummary?.diffPreview.length).toBeGreaterThan(0);

    // Verify split files on disk.
    expect(existsSync(path.join(dataDir, 'tasks.json'))).toBe(false);
    expect(existsSync(path.join(dataDir, 'tasks-index.json'))).toBe(true);
    const detailFilePath = path.join(dataDir, 'tasks', `${task.taskId}.json`);
    expect(existsSync(detailFilePath)).toBe(true);

    const indexJson = JSON.parse(
      await readFile(path.join(dataDir, 'tasks-index.json'), 'utf8'),
    ) as TaskIndexFile;
    expect(indexJson.schemaVersion).toBe(1);
    expect(indexJson.activeLimit).toBe(DEFAULT_MAX_ACTIVE_TASKS);
    expect(indexJson.tasks).toHaveLength(1);
    const idxEntry = indexJson.tasks[0]!;
    expect(idxEntry.taskId).toBe(task.taskId);
    expect(idxEntry.promptPreview).toHaveLength(500);
    expect(idxEntry.promptLength).toBe(heavyPrompt.length);
    expect(idxEntry.outputTextLength).toBe(task.outputText.length);
    expect(idxEntry.toolActivityCount).toBe(12);
    expect(idxEntry.hasDetail).toBe(true);
    // Heavy fields must NOT be stored in tasks-index.json.
    expect('outputText' in (idxEntry as unknown as Record<string, unknown>)).toBe(false);
    expect('thoughtSummary' in (idxEntry as unknown as Record<string, unknown>)).toBe(false);
    expect('toolActivities' in (idxEntry as unknown as Record<string, unknown>)).toBe(false);
    expect(
      idxEntry.diffSummary &&
        'diffPreview' in (idxEntry.diffSummary as unknown as Record<string, unknown>),
    ).toBe(false);
    expect(idxEntry.diffSummary?.changedFiles.length).toBeGreaterThan(0);

    const detailJson = JSON.parse(await readFile(detailFilePath, 'utf8')) as TaskDetailFile;
    expect(detailJson.schemaVersion).toBe(1);
    expect(detailJson.task.outputText).toBe(task.outputText);
    expect(detailJson.task.thoughtSummary).toBe(task.thoughtSummary);
    expect(detailJson.task.toolActivities).toHaveLength(12);
    expect(detailJson.task.toolActivities[0]?.rawInput).toBeDefined();
    expect(detailJson.task.diffSummary?.diffPreview).toBe(task.diffSummary?.diffPreview);

    // Reload fresh TaskManager and assert ZERO detail file reads during startup / dashboard / list!
    const detailReadSpy = vi.spyOn(TaskStore.prototype, 'loadTaskDetail');
    const reloaded = await createManagerHarness(dataDir);
    expect(detailReadSpy).not.toHaveBeenCalled();

    const listed = reloaded.manager.listTasks();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.detailLoaded).toBe(false);
    expect(listed[0]?.outputText).toBe('');
    expect(listed[0]?.outputTextLength).toBe(task.outputText.length);
    expect(listed[0]?.toolActivities).toEqual([]);
    expect(listed[0]?.toolActivityCount).toBe(12);
    expect(detailReadSpy).not.toHaveBeenCalled();

    const dashboard = await reloaded.manager.getDashboardState({ includeUsage: false });
    expect(dashboard.tasks).toHaveLength(1);
    expect(dashboard.tasks[0]?.detailLoaded).toBe(false);
    expect(dashboard.tasks[0]?.outputText).toBe('');
    expect(dashboard.tasks[0]?.outputTextLength).toBe(task.outputText.length);
    expect(detailReadSpy).not.toHaveBeenCalled();

    // Selecting the task via getTaskDetail lazy-loads from tasks/<taskId>.json!
    const hydrated = await reloaded.manager.getTaskDetail(task.taskId);
    expect(detailReadSpy).toHaveBeenCalledTimes(1);
    expect(detailReadSpy).toHaveBeenCalledWith(task.taskId);
    expect(hydrated?.detailLoaded).toBe(true);
    expect(hydrated?.prompt).toBe(heavyPrompt);
    expect(hydrated?.outputText).toBe(task.outputText);
    expect(hydrated?.thoughtSummary).toBe(task.thoughtSummary);
    expect(hydrated?.toolActivities).toHaveLength(12);
    expect(hydrated?.diffSummary?.diffPreview).toBe(task.diffSummary?.diffPreview);

    // Second call hits in-memory cache without re-reading disk.
    await reloaded.manager.getTaskDetail(task.taskId);
    expect(detailReadSpy).toHaveBeenCalledTimes(1);

    // Deleting the task removes tasks/<taskId>.json while preserving usage-ledger.jsonl.
    const ledgerBefore = reloaded.manager.usageLedger.getEntries();
    await reloaded.manager.deleteTask(task.taskId, { discardWorktree: true });
    expect(existsSync(detailFilePath)).toBe(false);
    expect(reloaded.manager.usageLedger.getEntries()).toEqual(ledgerBefore);
  }, 30_000);

  it('prevents stale detail from overwriting newer cold-task worktree and diffSummary after reload', async () => {
    const repoDir = await initRepo();
    const { dataDir, manager } = await createManagerHarness();
    const task = await manager.dispatchTask({
      prompt: 'WRITE_WORKTREE_ALPHA',
      cwd: repoDir,
      isolation: 'worktree',
      waitMs: 10_000,
    });
    expect(task.status).toBe('completed');
    expect(task.worktree?.worktreePath).toBeTruthy();
    expect(task.diffSummary?.changedFiles.map((f) => f.path)).toContain('worktree_alpha.txt');

    const reloaded = await createManagerHarness(dataDir);
    const cold = reloaded.manager.getTask(task.taskId);
    expect(cold?.detailLoaded).toBe(false);
    expect(cold?.worktree?.baseSha).toBe(task.worktree?.baseSha);

    await writeFile(
      path.join(task.worktree!.worktreePath, 'cold_update.txt'),
      'cold update\n',
      'utf8',
    );
    await writeFile(path.join(repoDir, 'main-only.txt'), 'main progress\n', 'utf8');
    await git(['add', 'main-only.txt'], repoDir);
    await git(['commit', '-m', 'main progress'], repoDir);
    const newMainSha = await git(['rev-parse', 'HEAD'], repoDir);

    const syncRes = await reloaded.manager.manageWorktree({
      action: 'sync',
      taskId: task.taskId,
      mode: 'rebase',
    });
    expect(syncRes.action).toBe('sync');
    if (syncRes.action !== 'sync') throw new Error('unexpected');
    expect(syncRes.result.ok).toBe(true);

    const coldAfterSync = reloaded.manager.getTask(task.taskId)!;
    expect(coldAfterSync.worktree?.baseSha).toBe(newMainSha);
    expect(coldAfterSync.updatedAt).toBeGreaterThan(task.updatedAt);

    const hydrated = await reloaded.manager.getTaskDetail(task.taskId);
    expect(hydrated?.detailLoaded).toBe(true);
    expect(hydrated?.worktree?.baseSha).toBe(newMainSha);
    expect(hydrated?.worktreeState).toBe('active');
    expect(hydrated?.diffSummary?.changedFiles.map((f) => f.path).sort()).toEqual([
      'cold_update.txt',
      'worktree_alpha.txt',
    ]);
    expect(hydrated?.diffSummary?.diffPreview).toContain('cold update');

    const detailPath = path.join(dataDir, 'tasks', `${task.taskId}.json`);
    await vi.waitFor(
      async () => {
        const raw = JSON.parse(await readFile(detailPath, 'utf8')) as TaskDetailFile;
        expect(raw.task.worktree?.baseSha).toBe(newMainSha);
        expect(raw.task.diffSummary?.changedFiles.map((f) => f.path)).toContain(
          'cold_update.txt',
        );
      },
      { timeout: 5000 },
    );
  }, 30_000);

  it('caps persisted task diff snapshots at 8 MB while keeping metadata and complete small per-file diffs', async () => {
    const dataDir = await makeTempDir('ac-storage-diffcap-');
    const store = new TaskStore(dataDir);
    await store.load();
    const hugeDiff = `diff --git a/huge.txt b/huge.txt\n${'x'.repeat(
      MAX_TASK_DIFF_SNAPSHOT_BYTES + 64 * 1024,
    )}`;
    const taskId = 'tsk_diff_cap_test';
    await store.saveTaskDiffSnapshot(taskId, {
      schemaVersion: 1,
      taskId,
      capturedAt: Date.now(),
      changedFiles: [
        { path: 'huge.txt', status: 'added' },
        { path: 'small-a.txt', status: 'added' },
        { path: 'small-b.txt', status: 'added' },
      ],
      statText: '3 files changed, 100 insertions(+)',
      fileDiffs: {
        'huge.txt': hugeDiff,
        'small-a.txt': 'diff --git a/small-a.txt b/small-a.txt\n+small a',
        'small-b.txt': 'diff --git a/small-b.txt b/small-b.txt\n+small b',
      },
    });
    const snapshotPath = path.join(dataDir, 'tasks', 'diffs', `${taskId}.json`);
    const raw = await readFile(snapshotPath, 'utf8');
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(MAX_TASK_DIFF_SNAPSHOT_BYTES);
    const loaded = await store.loadTaskDiffSnapshot(taskId);
    expect(loaded?.changedFiles).toHaveLength(3);
    expect(loaded?.statText).toBe('3 files changed, 100 insertions(+)');
    expect(loaded?.truncated).toBe(true);
    expect(loaded?.fileDiffs['small-a.txt']).toContain('+small a');
    expect(loaded?.fileDiffs['small-b.txt']).toContain('+small b');
    expect(loaded?.fileDiffs['huge.txt']).toContain('... [diff truncated');
    expect(loaded?.fileDiffs['huge.txt']?.length ?? 0).toBeLessThan(hugeDiff.length);
  }, 30_000);

  it('degrades gracefully when a detail file is missing or corrupted', async () => {
    const repoDir = await initRepo();
    const { dataDir, manager } = await createManagerHarness();

    const t1 = await manager.dispatchTask({
      prompt: 'HEAVY missing detail',
      cwd: repoDir,
      isolation: 'none',
      waitMs: 10_000,
    });
    const t2 = await manager.dispatchTask({
      prompt: 'HEAVY corrupt detail',
      cwd: repoDir,
      isolation: 'none',
      waitMs: 10_000,
    });

    await rm(path.join(dataDir, 'tasks', `${t1.taskId}.json`), { force: true });
    await writeFile(path.join(dataDir, 'tasks', `${t2.taskId}.json`), '{broken json', 'utf8');

    const reloaded = await createManagerHarness(dataDir);
    const missingDetail = await reloaded.manager.getTaskDetail(t1.taskId);
    expect(missingDetail?.taskId).toBe(t1.taskId);
    expect(missingDetail?.detailLoaded).toBe(false);

    const corruptDetail = await reloaded.manager.getTaskDetail(t2.taskId);
    expect(corruptDetail?.taskId).toBe(t2.taskId);
    expect(corruptDetail?.detailLoaded).toBe(false);
  });

  it('exposes app_get_task_detail as app-only tool and lazy-loads via MCP & get_task_status', async () => {
    const repoDir = await initRepo();
    const first = await createManagerHarness();
    const task = await first.manager.dispatchTask({
      prompt: 'HEAVY mcp detail',
      cwd: repoDir,
      isolation: 'none',
      waitMs: 10_000,
    });

    const reloaded = await createManagerHarness(first.dataDir);
    const server = createCommanderMcpServer({
      configStore: reloaded.store,
      registry: reloaded.registry,
      taskManager: reloaded.manager,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'storage-test', version: '0.1.0' }, { capabilities: {} });
    await client.connect(clientTransport);
    servers.push(server);
    clients.push(client);

    const { tools } = await client.listTools();
    const detailTool = tools.find((t) => t.name === 'app_get_task_detail');
    expect(detailTool).toBeDefined();
    const meta = detailTool?._meta as unknown as { ui?: { visibility?: string[] } };
    expect(meta.ui?.visibility).toEqual(['app']);

    // Model-visible list mode does NOT read detail files.
    const spy = vi.spyOn(TaskStore.prototype, 'loadTaskDetail');
    const listRes = await client.callTool({
      name: 'manage_task',
      arguments: { action: 'status' },
    });
    expect(listRes.isError).not.toBe(true);
    expect(spy).not.toHaveBeenCalled();

    // App-only app_get_task_detail lazy-loads full detail.
    const appRes = await client.callTool({
      name: 'app_get_task_detail',
      arguments: { taskId: task.taskId },
    });
    expect(appRes.isError).not.toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const sc = appRes.structuredContent as unknown as { task?: TaskRecord };
    expect(sc.task?.taskId).toBe(task.taskId);
    expect(sc.task?.outputText).toBe(task.outputText);
    expect(sc.task?.detailLoaded).toBe(true);
  });
});

describe('Lossless legacy tasks.json migration', () => {
  it('migrates monolithic tasks.json to split index + details + tasks.json.bak losslessly and reconciles interrupted records', async () => {
    const dataDir = await makeTempDir('ac-migrate-');
    const now = 1_700_000_000_000;

    const completedTask = makeLegacyTask({
      taskId: 'tsk_legacy_done',
      prompt: `Full legacy prompt ${'A'.repeat(900)}`,
      outputText: `Full legacy output ${'B'.repeat(8000)}`,
      thoughtSummary: `Thoughts ${'C'.repeat(2000)}`,
      toolActivities: [
        {
          callId: 'c1',
          title: 'bash',
          status: 'completed',
          rawInput: { cmd: 'npm test' },
          outputPreview: 'all green',
          startedAt: now,
          finishedAt: now + 50,
        },
      ],
      diffSummary: {
        changedFiles: [{ path: 'src/x.ts', status: 'modified' }],
        statText: '1 file changed',
        diffPreview: '+const x = 1;',
        truncated: false,
      },
      createdAt: now,
      updatedAt: now + 100,
      completedAt: now + 100,
    });

    const interruptedTask = makeLegacyTask({
      taskId: 'tsk_legacy_running',
      status: 'running',
      completedAt: undefined,
      hostHandoff: {
        handoffId: 'hnd_1',
        taskId: 'tsk_legacy_running',
        agentId: 'antigravity-subagent',
        sessionId: 'ses_host_1',
        state: 'pending',
        prompt: `Pending host prompt ${'H'.repeat(1500)}`,
        cwd: '/repo',
        suggestedSubagent: 'coder',
        permission: 'workspace-write',
        createdAt: now + 200,
      },
      createdAt: now + 200,
      updatedAt: now + 200,
    });

    await writeFile(
      path.join(dataDir, 'tasks.json'),
      JSON.stringify([completedTask, interruptedTask], null, 2),
      'utf8',
    );

    const { manager } = await createManagerHarness(dataDir);
    expect(existsSync(path.join(dataDir, 'tasks.json'))).toBe(false);
    expect(existsSync(path.join(dataDir, 'tasks.json.bak'))).toBe(true);
    expect(existsSync(path.join(dataDir, 'tasks-index.json'))).toBe(true);
    expect(existsSync(path.join(dataDir, 'tasks', 'tsk_legacy_done.json'))).toBe(true);
    expect(existsSync(path.join(dataDir, 'tasks', 'tsk_legacy_running.json'))).toBe(true);

    // Verify lossless full detail preservation.
    const migratedDone = await manager.getTaskDetail('tsk_legacy_done');
    expect(migratedDone?.prompt).toBe(completedTask.prompt);
    expect(migratedDone?.outputText).toBe(completedTask.outputText);
    expect(migratedDone?.thoughtSummary).toBe(completedTask.thoughtSummary);
    expect(migratedDone?.toolActivities).toEqual(completedTask.toolActivities);
    expect(migratedDone?.diffSummary).toEqual(completedTask.diffSummary);

    // Verify restart reconciliation of running task & pending hostHandoff.
    const migratedRunning = await manager.getTaskDetail('tsk_legacy_running');
    expect(migratedRunning?.status).toBe('failed');
    expect(migratedRunning?.error).toContain('restarted');
    expect(migratedRunning?.hostHandoff?.state).toBe('cancelled');
    expect(migratedRunning?.hostHandoff?.error).toContain('restarted');
    expect(migratedRunning?.hostHandoff?.prompt).toBe(interruptedTask.hostHandoff?.prompt);

    // Second reload is idempotent and does not recreate backup files.
    const reloaded = await createManagerHarness(dataDir);
    expect(reloaded.manager.listTasks().map((t) => t.taskId).sort()).toEqual([
      'tsk_legacy_done',
      'tsk_legacy_running',
    ]);
    const files = await readdir(dataDir);
    expect(files.filter((f) => f.startsWith('tasks.json.bak'))).toHaveLength(1);
  });

  it('recovers cleanly when both tasks-index.json and legacy tasks.json exist, and survives corrupt tasks.json', async () => {
    // 1. Both files present (simulated crash before backup rename).
    const bothDir = await makeTempDir('ac-migrate-both-');
    const store1 = new TaskStore(bothDir);
    const task = makeLegacyTask({ taskId: 'tsk_idx_auth' });
    await store1.writeTaskDetail(task);
    await store1.writeIndex([
      {
        taskId: task.taskId,
        agentId: task.agentId,
        agentName: task.agentName,
        permission: task.permission,
        promptPreview: task.prompt,
        promptLength: task.prompt.length,
        requestedCwd: task.requestedCwd,
        effectiveCwd: task.effectiveCwd,
        isolation: task.isolation,
        status: task.status,
        outputTextLength: task.outputText.length,
        toolActivityCount: 0,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        completedAt: task.completedAt,
        hasDetail: true,
      },
    ]);
    await writeFile(path.join(bothDir, 'tasks.json'), '[]', 'utf8');

    const loadRes = await store1.load();
    expect(loadRes.migratedFromLegacy).toBe(false);
    expect(loadRes.entries.map((e) => e.taskId)).toEqual(['tsk_idx_auth']);
    expect(existsSync(path.join(bothDir, 'tasks.json'))).toBe(false);
    expect(existsSync(path.join(bothDir, 'tasks.json.bak'))).toBe(true);

    // 2. Corrupt legacy tasks.json does not crash startup.
    const corruptDir = await makeTempDir('ac-migrate-corrupt-');
    await writeFile(path.join(corruptDir, 'tasks.json'), '{not valid json', 'utf8');
    const { manager } = await createManagerHarness(corruptDir);
    expect(manager.listTasks()).toEqual([]);
    // Corrupt legacy file is preserved untouched for manual inspection.
    expect(existsSync(path.join(corruptDir, 'tasks.json'))).toBe(true);
  });
});

describe('Rolling archive & retention cap', () => {
  it('defaults to 100 active cap, archives overflow terminal tasks, and protects active/worktree tasks', async () => {
    const repoDir = await initRepo();
    const { dataDir, manager } = await createManagerHarness(undefined, {
      maxActiveTasks: 5,
    });
    expect(manager.taskStore.maxActiveTasks).toBe(5);
    expect(DEFAULT_MAX_ACTIVE_TASKS).toBe(100);

    // Oldest task has an active worktree -> must NEVER be archived!
    const protectedWt = await manager.dispatchTask({
      prompt: 'WRITE_PROTECTED_WT',
      cwd: repoDir,
      isolation: 'worktree',
      waitMs: 10_000,
    });
    expect(protectedWt.worktreeState).toBe('active');

    // Dispatch 7 regular completed tasks (total 8 -> 3 oldest regular terminal tasks should archive).
    const regularIds: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const done = await manager.dispatchTask({
        prompt: `REGULAR_TASK_${i}`,
        cwd: repoDir,
        isolation: 'none',
        waitMs: 10_000,
      });
      regularIds.push(done.taskId);
    }

    const activeList = manager.listTasks();
    expect(activeList).toHaveLength(5);
    expect(activeList.some((t) => t.taskId === protectedWt.taskId)).toBe(true);
    // Oldest 3 regular tasks evicted from active index and their heavy detail files removed.
    for (const evictedId of regularIds.slice(0, 3)) {
      expect(activeList.some((t) => t.taskId === evictedId)).toBe(false);
      expect(existsSync(path.join(dataDir, 'tasks', `${evictedId}.json`))).toBe(false);
    }
    // Latest 4 regular tasks + protected worktree task remain in index with detail files.
    for (const keptId of [protectedWt.taskId, ...regularIds.slice(3)]) {
      expect(existsSync(path.join(dataDir, 'tasks', `${keptId}.json`))).toBe(true);
    }

    const archived = await manager.taskStore.readArchivedEntries();
    expect(archived.map((e) => e.taskId)).toEqual(regularIds.slice(0, 3));
    expect(archived.every((e) => e.hasDetail === false && typeof e.archivedAt === 'number')).toBe(
      true,
    );

    // Clean up worktree so temp dir deletes cleanly.
    await manager.discardTask(protectedWt.taskId);
  }, 30_000);

  it('prunes archive entries by TTL and maxArchiveEntries cap', async () => {
    const dataDir = await makeTempDir('ac-archive-ttl-');
    const baseNow = 1_750_000_000_000;
    const store = new TaskStore(dataDir, {
      maxActiveTasks: 2,
      maxArchiveEntries: 2,
      archiveRetentionDays: 7,
      now: () => baseNow,
    });

    await mkdir(store.archiveDir, { recursive: true });
    const expiredEntry = {
      taskId: 'tsk_expired',
      agentId: 'dsh',
      agentName: 'DSH',
      permission: 'workspace-write',
      promptPreview: 'old',
      promptLength: 3,
      requestedCwd: '/repo',
      effectiveCwd: '/repo',
      isolation: 'none',
      status: 'completed',
      outputTextLength: 0,
      toolActivityCount: 0,
      createdAt: baseNow - 20 * 86_400_000,
      updatedAt: baseNow - 20 * 86_400_000,
      hasDetail: false,
      archivedAt: baseNow - 10 * 86_400_000,
    };
    const recent1 = { ...expiredEntry, taskId: 'tsk_recent_1', archivedAt: baseNow - 3 * 86_400_000 };
    const recent2 = { ...expiredEntry, taskId: 'tsk_recent_2', archivedAt: baseNow - 2 * 86_400_000 };
    const recent3 = { ...expiredEntry, taskId: 'tsk_recent_3', archivedAt: baseNow - 1 * 86_400_000 };

    await writeFile(
      store.archivePath,
      `${[expiredEntry, recent1, recent2, recent3].map((e) => JSON.stringify(e)).join('\n')}\n`,
      'utf8',
    );

    const pruned = await store.pruneArchive(baseNow);
    expect(pruned).toEqual({ removed: 2, remaining: 2 });
    const remaining = await store.readArchivedEntries();
    expect(remaining.map((e) => e.taskId)).toEqual(['tsk_recent_2', 'tsk_recent_3']);
  });
});

describe('Cross-store atomic writes, orphan cleanup, and UI lazy detail rendering', () => {
  it('sweeps orphan .tmp files on ConfigStore, WorkflowEngine, and UsageLedger load and keeps Powertools stores clean', async () => {
    const dataDir = await makeTempDir('ac-cross-store-');
    const signalDir = await makeTempDir('ac-signal-');
    const signalPath = path.join(signalDir, 'settings.json');
    const orphanCfg = path.join(dataDir, 'config.json.tmp.1.2.3');
    await writeFile(orphanCfg, 'orphan');

    const configStore = new ConfigStore(dataDir, { companionSignalPath: signalPath });
    await configStore.load();
    expect(existsSync(orphanCfg)).toBe(false);

    // Quota save writes config.json + #790 companion refresh signal atomically with no leftover .tmp.
    await configStore.saveAgentQuota({
      agentId: 'dsh',
      enforcement: 'warn',
      dailyTokenLimit: 100_000,
    });
    expect(existsSync(signalPath)).toBe(true);
    expect((await readdir(signalDir)).filter(isOrphanTmpFileName)).toEqual([]);

    // UsageLedger reset rewrites atomically via shared atomicWriteText with zero orphan .tmp.
    const ledger = new UsageLedger(dataDir);
    await ledger.load();
    await ledger.recordTask(makeLegacyTask({ taskId: 'tsk_led_1' }));
    await ledger.reset();
    expect((await readdir(dataDir)).filter(isOrphanTmpFileName)).toEqual([]);

    // WorkflowEngine load/save uses unified atomic writes with zero orphan .tmp.
    const registry = new AdapterRegistry(configStore, (cfg) => new StorageMockAdapter(cfg));
    const manager = new TaskManager(configStore, registry, ledger);
    await manager.load();
    managers.push(manager);
    const engine = new WorkflowEngine(configStore, manager);
    await engine.load();
    engines.push(engine);
    expect((await readdir(dataDir)).filter(isOrphanTmpFileName)).toEqual([]);

    // Powertools private stores use unified atomicWriteJson with zero orphan .tmp.
    const ptDir = await makeTempDir('ac-pt-store-');
    const sessionStore = new CompanionSessionStore(ptDir);
    await sessionStore.save({
      sessionId: 'ac_0123456789abcdef',
      agentId: 'dsh',
      rawSessionId: 'raw_1',
      cwd: ptDir,
      updatedAt: Date.now(),
    });
    const probeCache = new ProbeCacheStore(ptDir);
    await probeCache.setMany([
      {
        agentId: 'dsh',
        installed: true,
        models: [],
        reasoningOptions: [],
        probedAt: Date.now(),
      },
    ]);
    expect((await readdir(ptDir)).filter(isOrphanTmpFileName)).toEqual([]);
  });

  it('renders lazy detail loading state and manual load trigger on expanded cold task cards', () => {
    const coldTask = makeLegacyTask({
      taskId: 'tsk_ui_cold',
      outputText: '',
      outputTextLength: 4200,
      outputTextTruncated: true,
      toolActivities: [],
      toolActivityCount: 5,
      detailLoaded: false,
    });

    const loadingHtml = renderTaskCard(coldTask, Date.now(), {
      expanded: true,
      detailLoading: true,
    });
    expect(loadingHtml).toContain('正在加载任务详情...');

    const coldExpandedHtml = renderTaskCard(coldTask, Date.now(), {
      expanded: true,
      detailLoading: false,
    });
    expect(coldExpandedHtml).toContain('data-action="load-task-detail"');
    expect(coldExpandedHtml).toContain('加载完整详情');
  });
});
