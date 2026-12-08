import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  createWorkerWorktree,
  detectGitContext,
  discardWorkerWorktree,
  inspectWorkerWorktreeDiff,
  mergeWorkerWorktree,
  pruneStaleWorkerWorktrees,
} from './external-worktree.mjs';

const execFileAsync = promisify(execFile);

async function git(args, cwd) {
  return await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    encoding: 'utf8',
  });
}

async function initTempRepo() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-wt-proto-'));
  const repoDir = path.join(root, 'repo');
  const worktreeBase = path.join(root, 'worktrees');
  await mkdir(path.join(repoDir, 'packages', 'api'), { recursive: true });
  await git(['init'], repoDir);
  await git(['config', 'user.name', 'Test User'], repoDir);
  await git(['config', 'user.email', 'test@example.com'], repoDir);
  await writeFile(path.join(repoDir, 'README.md'), 'line 1\nline 2\n', 'utf8');
  await writeFile(path.join(repoDir, 'packages', 'api', 'index.js'), 'export const v = 1;\n', 'utf8');
  await git(['add', '-A'], repoDir);
  await git(['commit', '-m', 'init'], repoDir);
  return { root, repoDir, worktreeBase };
}

test('detectGitContext handles non-git directories and unborn HEAD', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agy-wt-nongit-'));
  try {
    const nonGit = await detectGitContext(dir);
    assert.equal(nonGit.isGitRepo, false);

    await git(['init'], dir);
    const unborn = await detectGitContext(dir);
    assert.equal(unborn.isGitRepo, false);
    assert.match(unborn.reason || '', /unborn/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('preserves monorepo subdir offset and rejects ephemeral + unsafe sessionId', async () => {
  const { root, repoDir, worktreeBase } = await initTempRepo();
  try {
    await assert.rejects(
      () =>
        createWorkerWorktree({
          cwd: repoDir,
          sessionId: 'sess_1234',
          worktreeBaseDir: worktreeBase,
          ephemeral: true,
        }),
      (err) => err.code === 'ephemeral-worktree-conflict',
    );

    await assert.rejects(
      () =>
        createWorkerWorktree({
          cwd: repoDir,
          sessionId: '../escape',
          worktreeBaseDir: worktreeBase,
        }),
      (err) => err.code === 'invalid-session-id',
    );

    const subCwd = path.join(repoDir, 'packages', 'api');
    const created = await createWorkerWorktree({
      cwd: subCwd,
      sessionId: 'ext_sub_001',
      worktreeBaseDir: worktreeBase,
    });
    assert.equal(created.isolated, true);
    assert.equal(
      created.effectiveCwd,
      path.join(created.worktree.worktreePath, 'packages', 'api'),
    );
    assert.ok(existsSync(path.join(created.effectiveCwd, 'index.js')));

    await discardWorkerWorktree(created.worktree, { worktreeBaseDir: worktreeBase });
    assert.equal(existsSync(created.worktree.worktreePath), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('inspects tracked, committed, untracked, and binary diff and merges cleanly via 3-way apply', async () => {
  const { root, repoDir, worktreeBase } = await initTempRepo();
  try {
    const created = await createWorkerWorktree({
      cwd: repoDir,
      sessionId: 'ext_apply_001',
      worktreeBaseDir: worktreeBase,
    });
    const wt = created.worktree;

    await writeFile(path.join(wt.worktreePath, 'README.md'), 'line 1\nline 2\nline 3\n', 'utf8');
    await writeFile(path.join(wt.worktreePath, 'new-note.txt'), 'hello world\n', 'utf8');
    await writeFile(path.join(wt.worktreePath, 'big.txt'), `${'line content\n'.repeat(80)}`, 'utf8');
    await writeFile(path.join(wt.worktreePath, 'blob.bin'), Buffer.from([0, 1, 2, 3, 4]));

    const fullDiff = await inspectWorkerWorktreeDiff(wt.worktreePath, { baseSha: wt.baseSha });
    assert.ok(fullDiff.changedFiles.some((f) => f.path === 'README.md' && f.status === 'modified'));
    assert.ok(fullDiff.changedFiles.some((f) => f.path === 'new-note.txt' && f.status === 'untracked'));
    assert.ok(fullDiff.changedFiles.some((f) => f.path === 'blob.bin' && f.status === 'untracked'));
    assert.match(fullDiff.diffPreview, /\+line 3/);
    assert.match(fullDiff.diffPreview, /Binary file/);

    const truncatedDiff = await inspectWorkerWorktreeDiff(wt.worktreePath, {
      baseSha: wt.baseSha,
      maxChars: 512,
    });
    assert.equal(truncatedDiff.truncated, true);
    assert.match(truncatedDiff.diffPreview, /diff truncated at 512 chars/);

    const merged = await mergeWorkerWorktree(wt, {
      strategy: 'apply',
      worktreeBaseDir: worktreeBase,
    });
    assert.equal(merged.ok, true);
    assert.equal(merged.merged, true);
    assert.equal(existsSync(wt.worktreePath), false);
    assert.match(await readFile(path.join(repoDir, 'README.md'), 'utf8'), /line 3/);
    assert.equal(await readFile(path.join(repoDir, 'new-note.txt'), 'utf8'), 'hello world\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('leaves main workspace untouched and preserves worktree on apply and merge_commit conflicts', async () => {
  const { root, repoDir, worktreeBase } = await initTempRepo();
  try {
    const c1 = await createWorkerWorktree({
      cwd: repoDir,
      sessionId: 'ext_conflict_001',
      worktreeBaseDir: worktreeBase,
    });
    const wt = c1.worktree;

    // Modify same line in both worktree and main workspace
    await writeFile(path.join(wt.worktreePath, 'README.md'), 'worker edit\nline 2\n', 'utf8');
    await writeFile(path.join(repoDir, 'README.md'), 'main edit\nline 2\n', 'utf8');

    const resApply = await mergeWorkerWorktree(wt, {
      strategy: 'apply',
      worktreeBaseDir: worktreeBase,
    });
    assert.equal(resApply.ok, false);
    assert.equal(resApply.conflict, true);
    assert.equal(existsSync(wt.worktreePath), true);
    assert.equal(await readFile(path.join(repoDir, 'README.md'), 'utf8'), 'main edit\nline 2\n');

    // Also verify merge_commit conflict aborts cleanly when main branch commits conflicting line
    await git(['add', 'README.md'], repoDir);
    await git(['commit', '-m', 'main conflicting commit'], repoDir);
    const resMerge = await mergeWorkerWorktree(wt, {
      strategy: 'merge_commit',
      worktreeBaseDir: worktreeBase,
    });
    assert.equal(resMerge.ok, false);
    assert.equal(resMerge.conflict, true);
    assert.equal(existsSync(wt.worktreePath), true);
    assert.equal(await readFile(path.join(repoDir, 'README.md'), 'utf8'), 'main edit\nline 2\n');

    await discardWorkerWorktree(wt, { worktreeBaseDir: worktreeBase });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('supports clean merge_commit and stale worktree pruning', async () => {
  const { root, repoDir, worktreeBase } = await initTempRepo();
  try {
    const c1 = await createWorkerWorktree({
      cwd: repoDir,
      sessionId: 'ext_merge_001',
      worktreeBaseDir: worktreeBase,
    });
    await writeFile(path.join(c1.worktree.worktreePath, 'added.txt'), 'committed via merge\n', 'utf8');

    const res = await mergeWorkerWorktree(c1.worktree, {
      strategy: 'merge_commit',
      worktreeBaseDir: worktreeBase,
    });
    assert.equal(res.ok, true);
    assert.equal(res.merged, true);
    assert.equal(await readFile(path.join(repoDir, 'added.txt'), 'utf8'), 'committed via merge\n');

    const c2 = await createWorkerWorktree({
      cwd: repoDir,
      sessionId: 'ext_stale_001',
      worktreeBaseDir: worktreeBase,
    });
    const pruned = await pruneStaleWorkerWorktrees({
      worktreeBaseDir: worktreeBase,
      activeSessionIds: [],
      maxAgeMs: 0,
      now: () => Date.now() + 10_000,
    });
    assert.equal(pruned.removed.length, 1);
    assert.equal(existsSync(c2.worktree.worktreePath), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
