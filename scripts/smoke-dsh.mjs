import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import { ConfigStore } from '../src/server/config/store.js';
import { TaskManager } from '../src/server/tasks/manager.js';

const execFileAsync = promisify(execFile);

async function git(args, cwd) {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

async function main() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ac-smoke-dsh-'));
  const dataDir = path.join(root, 'data');
  const repoDir = path.join(root, 'repo');

  let registry;
  try {
    await mkdir(repoDir, { recursive: true });
    await git(['init'], repoDir);
    await git(['config', 'user.name', 'SmokeTester'], repoDir);
    await git(['config', 'user.email', 'smoke@example.com'], repoDir);
    await writeFile(path.join(repoDir, 'README.md'), '# Smoke Test Repo\n', 'utf8');
    await git(['add', '.'], repoDir);
    await git(['commit', '-m', 'init'], repoDir);

    const store = new ConfigStore(dataDir);
    await store.load();
    registry = new AdapterRegistry(store);
    const manager = new TaskManager(store, registry);
    await manager.load();

    console.log('1) Probing DSH over ACP...');
    const runtimes = await registry.listRuntimeInfo({ cwd: repoDir, forceProbe: true });
    const dsh = runtimes.find((a) => a.id === 'dsh');
    const groupedModels = {};
    for (const m of dsh?.models ?? []) {
      const key = m.provider ?? 'default';
      groupedModels[key] = groupedModels[key] ?? [];
      groupedModels[key].push(m.name);
    }
    console.log('DSH runtime:', JSON.stringify({
      installed: dsh?.installed,
      resolvedExecutable: dsh?.resolvedExecutable,
      connected: dsh?.connected,
      modelCount: dsh?.models.length ?? 0,
      modelsByProvider: groupedModels,
      currentModel: dsh?.currentModel,
      reasoningOptions: dsh?.reasoningOptions.map((r) => r.value),
      probeError: dsh?.probeError,
    }, null, 2));

    if (!dsh?.installed || !dsh.connected) {
      throw new Error(`DSH ACP probe failed: ${dsh?.probeError ?? 'not installed/connected'}`);
    }

    console.log('2) Dispatching tiny coding task to real DSH in isolated Git worktree...');
    const task = await manager.dispatchTask({
      agentId: 'dsh',
      cwd: repoDir,
      permission: 'workspace-write',
      isolation: 'worktree',
      waitMs: 120000,
      prompt: 'Create a new file named hello-dsh.txt in the current working directory with exact content "hello from dsh" (no extra files), then reply with DONE.',
    });

    console.log('Task outcome:', JSON.stringify({
      taskId: task.taskId,
      sessionId: task.sessionId,
      status: task.status,
      stopReason: task.stopReason,
      model: task.model,
      error: task.error,
      pendingApprovals: task.pendingApprovals,
      changedFiles: task.diffSummary?.changedFiles,
      outputPreview: task.outputText.slice(0, 300),
    }, null, 2));

    if (task.status !== 'completed') {
      throw new Error(`DSH task did not complete (status=${task.status}, error=${task.error ?? 'none'})`);
    }

    console.log('3) Inspecting diff and merging worktree back to temp repo...');
    const diffRes = await manager.inspectTaskDiff(task.taskId);
    console.log('Changed files:', diffRes.diff.changedFiles.map((f) => `${f.status}:${f.path}`).join(', '));

    const mergeRes = await manager.mergeTask(task.taskId, 'apply');
    console.log('Merge result:', JSON.stringify({
      ok: mergeRes.ok,
      merged: mergeRes.merged,
      note: mergeRes.note,
    }));

    const targetFile = path.join(repoDir, 'hello-dsh.txt');
    if (!existsSync(targetFile)) {
      throw new Error('hello-dsh.txt was not found in main repo after merge!');
    }
    const content = await readFile(targetFile, 'utf8');
    console.log('Verified merged file content:', JSON.stringify(content));
    console.log('SMOKE TEST PASSED!');
  } finally {
    if (registry) {
      await registry.dispose().catch(() => undefined);
    }
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error('SMOKE TEST FAILED:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
