import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createWorktree,
  detectGitContext,
  inspectWorktreeDiff,
  mergeWorktree,
  removeWorktree,
} from '../src/server/git/worktree.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

async function initRepoWithCommit(): Promise<{ repoDir: string; worktreeBase: string }> {
  const root = await makeTempDir('ac-wt-test-');
  const repoDir = path.join(root, 'repo');
  const worktreeBase = path.join(root, 'worktrees');
  await mkdir(repoDir, { recursive: true });
  await git(['init'], repoDir);
  await git(['config', 'user.name', 'Tester'], repoDir);
  await git(['config', 'user.email', 'tester@example.com'], repoDir);
  await writeFile(path.join(repoDir, 'README.md'), 'hello\nline2\nline3\n', 'utf8');
  await git(['add', '.'], repoDir);
  await git(['commit', '-m', 'init'], repoDir);
  return { repoDir, worktreeBase };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('worktree manager', () => {
  it('returns non-git gracefully for plain directories', async () => {
    const plain = await makeTempDir('ac-plain-');
    const ctx = await detectGitContext(plain);
    expect(ctx.isGitRepo).toBe(false);
    expect(ctx.reason).toBeTruthy();
  });

  it('creates isolated worktree, inspects tracked + untracked diff, and merges cleanly via 3-way apply', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt = await createWorktree(repoDir, 'task-001', worktreeBase);
    expect(existsSync(wt.worktreePath)).toBe(true);

    // Modify existing file and create an untracked file inside worktree
    await writeFile(path.join(wt.worktreePath, 'README.md'), 'hello\nupdated line2\nline3\n', 'utf8');
    await writeFile(path.join(wt.worktreePath, 'new-file.ts'), 'export const x = 42;\n', 'utf8');

    const diff = await inspectWorktreeDiff(wt.worktreePath, { baseSha: wt.baseSha });
    expect(diff.changedFiles.map((f) => f.path).sort()).toEqual(['README.md', 'new-file.ts']);
    expect(diff.diffPreview).toContain('updated line2');
    expect(diff.diffPreview).toContain('export const x = 42;');

    const merged = await mergeWorktree(wt, 'apply');
    expect(merged.ok).toBe(true);
    expect(merged.merged).toBe(true);
    expect(existsSync(wt.worktreePath)).toBe(false);

    const readmeMain = await readFile(path.join(repoDir, 'README.md'), 'utf8');
    const newMain = await readFile(path.join(repoDir, 'new-file.ts'), 'utf8');
    expect(readmeMain).toContain('updated line2');
    expect(newMain).toBe('export const x = 42;\n');
  });

  it('preserves worktree and leaves main repo untouched on conflict', async () => {
    const { repoDir, worktreeBase } = await initRepoWithCommit();
    const wt = await createWorktree(repoDir, 'task-conflict', worktreeBase);

    await writeFile(path.join(wt.worktreePath, 'README.md'), 'worker change\nline2\nline3\n', 'utf8');
    await writeFile(path.join(repoDir, 'README.md'), 'main repo conflicting change\nline2\nline3\n', 'utf8');
    await git(['add', 'README.md'], repoDir);
    await git(['commit', '-m', 'main conflict'], repoDir);

    const res = await mergeWorktree(wt, 'apply');
    expect(res.ok).toBe(false);
    expect(res.merged).toBe(false);
    expect(res.conflict).toBe(true);
    expect(existsSync(wt.worktreePath)).toBe(true);

    const mainContent = await readFile(path.join(repoDir, 'README.md'), 'utf8');
    expect(mainContent).toContain('main repo conflicting change');

    await removeWorktree(wt);
    expect(existsSync(wt.worktreePath)).toBe(false);
  });
});
