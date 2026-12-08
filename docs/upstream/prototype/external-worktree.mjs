import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,127}$/;
export const DEFAULT_GIT_CMD_TIMEOUT_MS = 15_000;
export const DEFAULT_DIFF_MAX_CHARS = 60_000;
export const DEFAULT_MAX_BUFFER_BYTES = 20 * 1024 * 1024;
export const WORKTREE_BRANCH_PREFIX = 'agy-worker/';

function makeWorktreeError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function normalizeForCompare(targetPath, platform = process.platform) {
  const resolved = path.resolve(targetPath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathInsideRoot(rootDir, targetPath, platform = process.platform) {
  const normRoot = normalizeForCompare(rootDir, platform);
  const normTarget = normalizeForCompare(targetPath, platform);
  const rel = path.relative(normRoot, normTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertValidSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !SAFE_SESSION_ID_RE.test(sessionId.trim())) {
    throw makeWorktreeError('invalid-session-id', `Invalid worktree sessionId: ${String(sessionId)}`);
  }
  return sessionId.trim();
}

async function runGit(args, cwd, { timeoutMs = DEFAULT_GIT_CMD_TIMEOUT_MS } = {}) {
  const result = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: DEFAULT_MAX_BUFFER_BYTES,
    encoding: 'utf8',
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

async function runGitBuffer(args, cwd, { timeoutMs = DEFAULT_GIT_CMD_TIMEOUT_MS } = {}) {
  const result = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 40 * 1024 * 1024,
    encoding: 'buffer',
  });
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? '');
}

async function runGitWithStdin(args, cwd, stdinData, { timeoutMs = DEFAULT_GIT_CMD_TIMEOUT_MS } = {}) {
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', args, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      rejectPromise(makeWorktreeError('TIMEOUT', `git ${args[0] || ''} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout.on('data', (chunk) => outChunks.push(chunk));
    child.stderr.on('data', (chunk) => errChunks.push(chunk));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        code: code ?? 1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
    child.stdin.end(stdinData);
  });
}

function unquoteGitPath(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

function mapPorcelainStatus(xy) {
  if (xy === '??') return 'untracked';
  if (xy.includes('R') || xy.includes('C')) return 'renamed';
  if (xy.includes('A')) return 'added';
  if (xy.includes('D')) return 'deleted';
  if (xy.includes('M')) return 'modified';
  return 'unknown';
}

export async function detectGitContext(cwd) {
  const absCwd = path.resolve(String(cwd || ''));
  if (!existsSync(absCwd)) {
    return { isGitRepo: false, reason: `Directory does not exist: ${absCwd}` };
  }

  try {
    const { stdout: topLevelRaw } = await runGit(['rev-parse', '--show-toplevel'], absCwd);
    const repoRoot = path.resolve(topLevelRaw.trim());

    let baseSha = '';
    try {
      const { stdout: headRaw } = await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot);
      baseSha = headRaw.trim();
    } catch {
      return {
        isGitRepo: false,
        repoRoot,
        reason: 'Git repository has an unborn HEAD (no commits yet).',
      };
    }

    const { stdout: branchRaw } = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot);
    const { stdout: statusRaw } = await runGit(['status', '--porcelain'], repoRoot);

    const rawRel = path.relative(repoRoot, absCwd);
    const subdirRel =
      rawRel && rawRel !== '.' && !rawRel.startsWith('..') && !path.isAbsolute(rawRel)
        ? rawRel
        : '';

    return {
      isGitRepo: true,
      repoRoot,
      subdirRel,
      baseSha,
      baseBranch: branchRaw.trim() || 'HEAD',
      baseDirty: statusRaw.trim().length > 0,
    };
  } catch {
    return {
      isGitRepo: false,
      reason: 'Target directory is not inside a Git repository.',
    };
  }
}

export async function createWorkerWorktree({
  cwd,
  sessionId,
  worktreeBaseDir,
  ephemeral = false,
  strictGit = false,
}) {
  if (ephemeral) {
    throw makeWorktreeError(
      'ephemeral-worktree-conflict',
      'isolateWorktree cannot be combined with ephemeral: true.',
    );
  }
  const cleanSessionId = assertValidSessionId(sessionId);
  if (!worktreeBaseDir || typeof worktreeBaseDir !== 'string') {
    throw makeWorktreeError('invalid-worktree-base', 'worktreeBaseDir must be a non-empty path');
  }

  const absRequestedCwd = path.resolve(cwd);
  const ctx = await detectGitContext(absRequestedCwd);
  if (!ctx.isGitRepo || !ctx.repoRoot || !ctx.baseSha) {
    if (strictGit) {
      throw makeWorktreeError('git-unavailable', ctx.reason || 'Git worktree isolation unavailable');
    }
    return {
      isolated: false,
      effectiveCwd: absRequestedCwd,
      fallbackReason: ctx.reason || 'Not a Git repository',
      worktree: null,
    };
  }

  const normalizedRoot = process.platform === 'win32' ? ctx.repoRoot.toLowerCase() : ctx.repoRoot;
  const repoHash = createHash('sha256').update(normalizedRoot).digest('hex').slice(0, 12);
  const absBaseDir = path.resolve(worktreeBaseDir);
  await mkdir(absBaseDir, { recursive: true });
  const realBaseDir = realpathSync(absBaseDir);

  const worktreePath = path.resolve(realBaseDir, repoHash, cleanSessionId);
  if (!isPathInsideRoot(realBaseDir, worktreePath) || worktreePath === realBaseDir) {
    throw makeWorktreeError('worktree-path-escape', 'Computed worktree path escaped base directory');
  }

  const branch = `${WORKTREE_BRANCH_PREFIX}${cleanSessionId}`;
  await mkdir(path.dirname(worktreePath), { recursive: true });
  await runGit(['worktree', 'add', '-b', branch, worktreePath, ctx.baseSha], ctx.repoRoot);

  const effectiveCwd = ctx.subdirRel ? path.join(worktreePath, ctx.subdirRel) : worktreePath;

  return {
    isolated: true,
    effectiveCwd,
    worktree: {
      repoRoot: ctx.repoRoot,
      worktreePath,
      effectiveCwd,
      subdirRel: ctx.subdirRel || '',
      branch,
      baseSha: ctx.baseSha,
      baseBranch: ctx.baseBranch,
      baseDirty: ctx.baseDirty,
    },
  };
}

export async function inspectWorkerWorktreeDiff(
  worktreePath,
  { baseSha = 'HEAD', file, maxChars = DEFAULT_DIFF_MAX_CHARS } = {},
) {
  const safeMaxChars = Math.max(512, Math.floor(Number(maxChars) || DEFAULT_DIFF_MAX_CHARS));
  const baseRef = baseSha || 'HEAD';
  const fileArgs = file ? ['--', file] : [];

  const { stdout: porcelain } = await runGit(
    ['status', '--porcelain=v1', '-uall', ...fileArgs],
    worktreePath,
  );

  const changedFiles = [];
  const seenPaths = new Set();

  for (const line of porcelain.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const xy = line.slice(0, 2);
    let filePath = line.slice(3);
    if (xy.includes('R') || xy.includes('C')) {
      const arrowIdx = filePath.indexOf(' -> ');
      if (arrowIdx >= 0) filePath = filePath.slice(arrowIdx + 4);
    }
    const cleanPath = unquoteGitPath(filePath);
    if (cleanPath && !seenPaths.has(cleanPath)) {
      seenPaths.add(cleanPath);
      changedFiles.push({ path: cleanPath, status: mapPorcelainStatus(xy) });
    }
  }

  if (baseSha) {
    try {
      const { stdout: committedNames } = await runGit(
        ['diff', '--name-status', baseSha, 'HEAD', ...fileArgs],
        worktreePath,
      );
      for (const line of committedNames.split(/\r?\n/)) {
        const parts = line.split('\t');
        if (parts.length < 2) continue;
        const code = parts[0]?.[0] || 'M';
        const filePath = unquoteGitPath(parts[parts.length - 1] || '');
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
      // Ignore if baseSha cannot be diffed against HEAD
    }
  }

  const { stdout: statOut } = await runGit(['diff', '--stat', baseRef, ...fileArgs], worktreePath);
  const { stdout: trackedDiff } = await runGit(['diff', baseRef, ...fileArgs], worktreePath);

  const parts = [];
  if (trackedDiff.trim()) {
    parts.push(trackedDiff.trimEnd());
  }

  const untrackedFiles = changedFiles.filter((f) => f.status === 'untracked');
  for (const entry of untrackedFiles) {
    if (parts.join('\n\n').length >= safeMaxChars) break;
    const absFile = path.resolve(worktreePath, entry.path);
    if (!isPathInsideRoot(worktreePath, absFile)) continue;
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
  if (combined.length > safeMaxChars) {
    combined = `${combined.slice(0, safeMaxChars)}\n... [diff truncated at ${safeMaxChars} chars]`;
    truncated = true;
  }

  const statText = [
    statOut.trim(),
    untrackedFiles.length > 0 ? `${untrackedFiles.length} untracked file(s)` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    changedFiles,
    statText: statText || (changedFiles.length === 0 ? 'No changes.' : `${changedFiles.length} file(s) changed`),
    diffPreview: combined,
    truncated,
  };
}

function assertContainedWorktreePath(worktreePath, worktreeBaseDir) {
  const absTarget = path.resolve(worktreePath);
  if (worktreeBaseDir) {
    const absBase = path.resolve(worktreeBaseDir);
    if (!isPathInsideRoot(absBase, absTarget) || normalizeForCompare(absBase) === normalizeForCompare(absTarget)) {
      throw makeWorktreeError(
        'worktree-path-escape',
        `Refusing to remove worktree outside base directory: ${absTarget}`,
      );
    }
    if (existsSync(absTarget)) {
      const lst = lstatSync(absTarget);
      if (lst.isSymbolicLink()) {
        throw makeWorktreeError('symlink-rejected', `Refusing symlink worktree path: ${absTarget}`);
      }
    }
  }
  return absTarget;
}

export async function discardWorkerWorktree(info, { worktreeBaseDir } = {}) {
  const targetPath = assertContainedWorktreePath(info.worktreePath, worktreeBaseDir);
  try {
    await runGit(['worktree', 'remove', '--force', targetPath], info.repoRoot);
  } catch {
    await rm(targetPath, { recursive: true, force: true }).catch(() => undefined);
    await runGit(['worktree', 'prune'], info.repoRoot).catch(() => undefined);
  }
  if (info.branch && String(info.branch).startsWith(WORKTREE_BRANCH_PREFIX)) {
    await runGit(['branch', '-D', info.branch], info.repoRoot).catch(() => undefined);
  }
  return { ok: true, discarded: true };
}

export async function mergeWorkerWorktree(
  info,
  { strategy = 'apply', worktreeBaseDir } = {},
) {
  if (!existsSync(info.worktreePath)) {
    return {
      ok: false,
      merged: false,
      changedFiles: [],
      error: `Worktree directory does not exist: ${info.worktreePath}`,
    };
  }

  const preDiff = await inspectWorkerWorktreeDiff(info.worktreePath, {
    baseSha: info.baseSha,
    maxChars: 8000,
  });
  const { stdout: statusBefore } = await runGit(['status', '--porcelain'], info.worktreePath);
  const { stdout: headBefore } = await runGit(['rev-parse', 'HEAD'], info.worktreePath);

  const hasUncommitted = statusBefore.trim().length > 0;
  const hasAheadCommits = headBefore.trim() !== info.baseSha;

  if (!hasUncommitted && !hasAheadCommits) {
    await discardWorkerWorktree(info, { worktreeBaseDir });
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
        'user.name=Agy Powertools Worker',
        '-c',
        'user.email=agy-worker@local',
        'commit',
        '--no-verify',
        '-m',
        `agy-worker: ${path.basename(info.worktreePath)}`,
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
          'user.name=Agy Powertools Worker',
          '-c',
          'user.email=agy-worker@local',
          'merge',
          '--no-ff',
          info.branch,
          '-m',
          `Merge ${info.branch}`,
        ],
        info.repoRoot,
      );
      await discardWorkerWorktree(info, { worktreeBaseDir });
      return {
        ok: true,
        merged: true,
        changedFiles,
        note: `Merged ${info.branch} into ${info.repoRoot} and removed worktree.`,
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

  const patchBuffer = await runGitBuffer(['diff', '--binary', info.baseSha, 'HEAD'], info.worktreePath);
  if (patchBuffer.length === 0) {
    await discardWorkerWorktree(info, { worktreeBaseDir });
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

  await discardWorkerWorktree(info, { worktreeBaseDir });
  return {
    ok: true,
    merged: true,
    changedFiles,
    note: `Applied changes from ${info.branch} into ${info.repoRoot} and cleaned up worktree.`,
  };
}

export async function pruneStaleWorkerWorktrees({
  worktreeBaseDir,
  activeSessionIds = [],
  maxAgeMs = 24 * 60 * 60 * 1000,
  now = () => Date.now(),
} = {}) {
  if (!worktreeBaseDir || !existsSync(worktreeBaseDir)) {
    return { removed: [] };
  }
  const absBase = path.resolve(worktreeBaseDir);
  const activeSet = new Set(activeSessionIds);
  const removed = [];
  const repoEntries = await readdir(absBase, { withFileTypes: true }).catch(() => []);

  for (const repoEntry of repoEntries) {
    if (!repoEntry.isDirectory() || repoEntry.isSymbolicLink()) continue;
    const repoDir = path.join(absBase, repoEntry.name);
    const sessionEntries = await readdir(repoDir, { withFileTypes: true }).catch(() => []);
    for (const sessEntry of sessionEntries) {
      if (!sessEntry.isDirectory() || sessEntry.isSymbolicLink()) continue;
      if (activeSet.has(sessEntry.name)) continue;

      const wtDir = path.join(repoDir, sessEntry.name);
      let stat;
      try {
        stat = lstatSync(wtDir);
      } catch {
        continue;
      }
      if (now() - stat.mtimeMs < maxAgeMs) continue;

      let repoRoot = '';
      try {
        const dotGitText = await readFile(path.join(wtDir, '.git'), 'utf8');
        const m = /^gitdir:\s*(.+)$/im.exec(dotGitText);
        if (m?.[1]) {
          const gitDir = path.resolve(wtDir, m[1].trim());
          // Typically <repoRoot>/.git/worktrees/<name>
          const parts = gitDir.split(path.sep);
          const gitIdx = parts.lastIndexOf('.git');
          if (gitIdx > 0) {
            repoRoot = parts.slice(0, gitIdx).join(path.sep);
          }
        }
      } catch {
        // Fallback to direct rm if .git file unreadable
      }

      if (repoRoot && existsSync(repoRoot)) {
        await discardWorkerWorktree(
          {
            repoRoot,
            worktreePath: wtDir,
            branch: `${WORKTREE_BRANCH_PREFIX}${sessEntry.name}`,
          },
          { worktreeBaseDir: absBase },
        ).catch(() => undefined);
      } else if (isPathInsideRoot(absBase, wtDir)) {
        await rm(wtDir, { recursive: true, force: true }).catch(() => undefined);
      }
      removed.push(wtDir);
    }
  }

  return { removed };
}
