import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ChangedFileEntry, DiffSummary, WorktreeInfo } from '../../shared/types.js';

const execFileAsync = promisify(execFile);

export interface GitContext {
  isGitRepo: boolean;
  repoRoot?: string;
  baseSha?: string;
  baseBranch?: string;
  baseDirty?: boolean;
  reason?: string;
}

export interface MergeWorktreeResult {
  ok: boolean;
  merged: boolean;
  conflict?: boolean;
  changedFiles: ChangedFileEntry[];
  worktreePath?: string;
  branch?: string;
  note?: string;
  error?: string;
}

async function runGit(
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    maxBuffer: 20 * 1024 * 1024,
    encoding: 'utf8',
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

async function runGitBuffer(args: string[], cwd: string): Promise<Buffer> {
  const result = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    maxBuffer: 40 * 1024 * 1024,
    encoding: 'buffer',
  });
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? '');
}

async function runGitWithStdin(
  args: string[],
  cwd: string,
  stdinData: Buffer,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
    child.stdin.end(stdinData);
  });
}

export async function detectGitContext(cwd: string): Promise<GitContext> {
  if (!existsSync(cwd)) {
    return { isGitRepo: false, reason: `Directory does not exist: ${cwd}` };
  }

  try {
    const { stdout: topLevelRaw } = await runGit(['rev-parse', '--show-toplevel'], cwd);
    const repoRoot = path.resolve(topLevelRaw.trim());

    let baseSha = '';
    try {
      const { stdout: headRaw } = await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot);
      baseSha = headRaw.trim();
    } catch {
      return {
        isGitRepo: false,
        repoRoot,
        reason: 'Git 仓库尚无任何提交 (unborn HEAD)，回退到主工作区执行。',
      };
    }

    const { stdout: branchRaw } = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot);
    const { stdout: statusRaw } = await runGit(['status', '--porcelain'], repoRoot);

    return {
      isGitRepo: true,
      repoRoot,
      baseSha,
      baseBranch: branchRaw.trim() || 'HEAD',
      baseDirty: statusRaw.trim().length > 0,
    };
  } catch {
    return {
      isGitRepo: false,
      reason: '当前目录不是 Git 仓库，回退到原工作区执行。',
    };
  }
}

export async function createWorktree(
  repoRoot: string,
  taskId: string,
  worktreeBaseDir: string,
): Promise<WorktreeInfo> {
  const ctx = await detectGitContext(repoRoot);
  if (!ctx.isGitRepo || !ctx.repoRoot || !ctx.baseSha) {
    throw new Error(ctx.reason ?? `Cannot create git worktree for ${repoRoot}`);
  }

  const normalizedRoot = process.platform === 'win32' ? ctx.repoRoot.toLowerCase() : ctx.repoRoot;
  const repoHash = createHash('sha256').update(normalizedRoot).digest('hex').slice(0, 12);
  const worktreePath = path.join(worktreeBaseDir, repoHash, taskId);
  const branch = `agent-commander/${taskId}`;

  await mkdir(path.dirname(worktreePath), { recursive: true });
  await runGit(['worktree', 'add', '-b', branch, worktreePath, ctx.baseSha], ctx.repoRoot);

  return {
    repoRoot: ctx.repoRoot,
    worktreePath,
    branch,
    baseSha: ctx.baseSha,
    baseBranch: ctx.baseBranch ?? 'HEAD',
    baseDirty: ctx.baseDirty ?? false,
  };
}

function mapPorcelainStatus(xy: string): ChangedFileEntry['status'] {
  if (xy === '??') return 'untracked';
  if (xy.includes('R') || xy.includes('C')) return 'renamed';
  if (xy.includes('A')) return 'added';
  if (xy.includes('D')) return 'deleted';
  if (xy.includes('M')) return 'modified';
  return 'unknown';
}

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

export async function inspectWorktreeDiff(
  worktreePath: string,
  options?: { baseSha?: string; file?: string; maxChars?: number },
): Promise<DiffSummary> {
  const maxChars = options?.maxChars ?? 60000;
  const baseRef = options?.baseSha ?? 'HEAD';
  const fileArgs = options?.file ? ['--', options.file] : [];

  const { stdout: porcelain } = await runGit(
    ['status', '--porcelain=v1', '-uall', ...fileArgs],
    worktreePath,
  );

  const changedFiles: ChangedFileEntry[] = [];
  const seenPaths = new Set<string>();

  for (const line of porcelain.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const xy = line.slice(0, 2);
    let filePath = line.slice(3);
    if (xy.includes('R') || xy.includes('C')) {
      const arrowIdx = filePath.indexOf(' -> ');
      if (arrowIdx >= 0) {
        filePath = filePath.slice(arrowIdx + 4);
      }
    }
    const cleanPath = unquoteGitPath(filePath);
    if (!seenPaths.has(cleanPath)) {
      seenPaths.add(cleanPath);
      changedFiles.push({
        path: cleanPath,
        status: mapPorcelainStatus(xy),
      });
    }
  }

  // Also capture commits made inside the worktree branch ahead of baseSha (if any)
  if (options?.baseSha) {
    try {
      const { stdout: committedNames } = await runGit(
        ['diff', '--name-status', options.baseSha, 'HEAD', ...fileArgs],
        worktreePath,
      );
      for (const line of committedNames.split(/\r?\n/)) {
        const parts = line.split('\t');
        if (parts.length < 2) continue;
        const code = parts[0]?.[0] ?? 'M';
        const filePath = unquoteGitPath(parts[parts.length - 1] ?? '');
        if (filePath && !seenPaths.has(filePath)) {
          seenPaths.add(filePath);
          changedFiles.push({
            path: filePath,
            status:
              code === 'A'
                ? 'added'
                : code === 'D'
                  ? 'deleted'
                  : code === 'R'
                    ? 'renamed'
                    : 'modified',
          });
        }
      }
    } catch {
      // Ignore if baseSha is unavailable
    }
  }

  const { stdout: statOut } = await runGit(['diff', '--stat', baseRef, ...fileArgs], worktreePath);
  const { stdout: trackedDiff } = await runGit(['diff', baseRef, ...fileArgs], worktreePath);

  const parts: string[] = [];
  if (trackedDiff.trim()) {
    parts.push(trackedDiff.trimEnd());
  }

  const untrackedFiles = changedFiles.filter((f) => f.status === 'untracked');
  for (const entry of untrackedFiles) {
    if (parts.join('\n').length >= maxChars) break;
    const absFile = path.join(worktreePath, entry.path);
    try {
      const buf = await readFile(absFile);
      const isBinary = buf.subarray(0, 4096).includes(0);
      if (isBinary) {
        parts.push(`--- /dev/null\n+++ b/${entry.path}\nBinary file (${buf.length} bytes)`);
      } else {
        const lines = buf.toString('utf8').split(/\r?\n/).slice(0, 300);
        const body = lines.map((l) => `+${l}`).join('\n');
        parts.push(`--- /dev/null\n+++ b/${entry.path}\n@@ -0,0 +1,${lines.length} @@\n${body}`);
      }
    } catch {
      parts.push(`--- /dev/null\n+++ b/${entry.path}\n(unable to read untracked file)`);
    }
  }

  let combined = parts.join('\n\n');
  let truncated = false;
  if (combined.length > maxChars) {
    combined = `${combined.slice(0, maxChars)}\n... [diff truncated at ${maxChars} chars]`;
    truncated = true;
  }

  const statLines = [statOut.trim(), untrackedFiles.length > 0 ? `${untrackedFiles.length} untracked file(s)` : '']
    .filter(Boolean)
    .join('\n');

  return {
    changedFiles,
    statText: statLines || (changedFiles.length === 0 ? 'No changes.' : `${changedFiles.length} file(s) changed`),
    diffPreview: combined,
    truncated,
  };
}

export async function removeWorktree(info: WorktreeInfo): Promise<void> {
  try {
    await runGit(['worktree', 'remove', '--force', info.worktreePath], info.repoRoot);
  } catch {
    await rm(info.worktreePath, { recursive: true, force: true }).catch(() => undefined);
    await runGit(['worktree', 'prune'], info.repoRoot).catch(() => undefined);
  }
  await runGit(['branch', '-D', info.branch], info.repoRoot).catch(() => undefined);
}

export async function mergeWorktree(
  info: WorktreeInfo,
  strategy: 'apply' | 'merge_commit' = 'apply',
): Promise<MergeWorktreeResult> {
  if (!existsSync(info.worktreePath)) {
    return {
      ok: false,
      merged: false,
      changedFiles: [],
      error: `Worktree directory does not exist: ${info.worktreePath}`,
    };
  }

  const preDiff = await inspectWorktreeDiff(info.worktreePath, { baseSha: info.baseSha, maxChars: 8000 });
  const { stdout: statusBefore } = await runGit(['status', '--porcelain'], info.worktreePath);
  const { stdout: worktreeHeadBefore } = await runGit(['rev-parse', 'HEAD'], info.worktreePath);

  const hasUncommitted = statusBefore.trim().length > 0;
  const hasAheadCommits = worktreeHeadBefore.trim() !== info.baseSha;

  if (!hasUncommitted && !hasAheadCommits) {
    await removeWorktree(info);
    return {
      ok: true,
      merged: true,
      changedFiles: [],
      note: 'No changes to merge; worktree cleaned up.',
    };
  }

  if (hasUncommitted) {
    await runGit(['add', '-A'], info.worktreePath);
    await runGit(
      [
        '-c',
        'user.name=Agent Commander',
        '-c',
        'user.email=agent-commander@local',
        'commit',
        '--no-verify',
        '-m',
        `agent-commander: ${path.basename(info.worktreePath)}`,
      ],
      info.worktreePath,
    );
  }

  const changedFiles = preDiff.changedFiles;

  if (strategy === 'merge_commit') {
    try {
      await runGit(
        [
          '-c',
          'user.name=Agent Commander',
          '-c',
          'user.email=agent-commander@local',
          'merge',
          '--no-ff',
          info.branch,
          '-m',
          `Merge ${info.branch}`,
        ],
        info.repoRoot,
      );
      await removeWorktree(info);
      return {
        ok: true,
        merged: true,
        changedFiles,
        note: `Merged branch ${info.branch} into ${info.repoRoot} and removed worktree.`,
      };
    } catch (error) {
      await runGit(['merge', '--abort'], info.repoRoot).catch(() => undefined);
      return {
        ok: false,
        merged: false,
        conflict: true,
        changedFiles,
        worktreePath: info.worktreePath,
        branch: info.branch,
        error: `Merge conflict encountered; worktree preserved at ${info.worktreePath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  // Default strategy: 'apply' (atomic pre-check + 3-way apply onto working tree)
  const patchBuffer = await runGitBuffer(['diff', '--binary', info.baseSha, 'HEAD'], info.worktreePath);
  if (patchBuffer.length === 0) {
    await removeWorktree(info);
    return {
      ok: true,
      merged: true,
      changedFiles: [],
      note: 'Empty diff; worktree cleaned up.',
    };
  }

  const checkResult = await runGitWithStdin(['apply', '--check', '--3way', '-'], info.repoRoot, patchBuffer);
  if (checkResult.code !== 0) {
    return {
      ok: false,
      merged: false,
      conflict: true,
      changedFiles,
      worktreePath: info.worktreePath,
      branch: info.branch,
      error: `Patch conflict check failed; main workspace left untouched and worktree preserved at ${info.worktreePath}.\n${checkResult.stderr.trim()}`,
    };
  }

  const applyResult = await runGitWithStdin(['apply', '--3way', '-'], info.repoRoot, patchBuffer);
  if (applyResult.code !== 0) {
    return {
      ok: false,
      merged: false,
      conflict: true,
      changedFiles,
      worktreePath: info.worktreePath,
      branch: info.branch,
      error: `git apply --3way failed; worktree preserved at ${info.worktreePath}.\n${applyResult.stderr.trim()}`,
    };
  }

  await removeWorktree(info);
  return {
    ok: true,
    merged: true,
    changedFiles,
    note: `Applied changes from ${info.branch} into ${info.repoRoot} and cleaned up worktree.`,
  };
}
