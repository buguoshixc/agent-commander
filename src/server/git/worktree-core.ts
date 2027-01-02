import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type {
  ChangedFileEntry,
  DiffSummary,
  DirtyWorkspacePolicy,
  WorktreeInfo,
} from '../../shared/types.js';
import {
  COMMANDER_BRANCH_PREFIX,
  isPathInsideRoot,
  isTemporaryCommanderBranch,
  normalizePathForCompare,
  parsePorcelainStatus,
  resolveRealOrNearest,
  runGit,
  toPosixRelPath,
  unquoteGitPath,
  validateBranchName,
} from './worktree-git.js';
import {
  cleanupWorktreeHydration,
  hydrateWorktreeAssets,
  runSetupCommands,
  snapshotDirtyWorkspace,
} from './worktree-hydrate.js';

const UNTRACKED_PREVIEW_LINE_LIMIT = 300;
const MAX_SNAPSHOT_SINGLE_FILE_CHARS = 8 * 1024 * 1024;
const SNAPSHOT_FILE_TRUNCATION_MARKER =
  '\n... [diff truncated: file exceeds persisted snapshot per-file capture limit]';

function normalizeDiffFilePath(filePath: string): string {
  let normalized = filePath.replace(/\\/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

function formatUntrackedFileDiff(
  entryPath: string,
  content: string,
  lineLimit?: number,
): { text: string; omittedLines: number } {
  const rawLines = content.split(/\r?\n/);
  // A trailing newline terminates the last line; it does not create an extra empty line.
  const allLines =
    rawLines.length > 0 && rawLines[rawLines.length - 1] === ''
      ? rawLines.slice(0, -1)
      : rawLines;
  const shownLines =
    lineLimit !== undefined && allLines.length > lineLimit
      ? allLines.slice(0, lineLimit)
      : allLines;
  const omittedLines = Math.max(0, allLines.length - shownLines.length);
  const body = shownLines.map((line) => `+${line}`).join('\n');
  let text = `--- /dev/null\n+++ b/${entryPath}\n@@ -0,0 +1,${shownLines.length} @@\n${body}`;
  if (omittedLines > 0) {
    text += `\n... [+${omittedLines} more lines]`;
  }
  return { text, omittedLines };
}

function extractDiffSectionPath(section: string): string | undefined {
  const lines = section.split(/\r?\n/);
  for (const line of lines) {
    if (!line.startsWith('+++ ')) continue;
    const raw = line.slice(4).trim();
    if (!raw || raw === '/dev/null') continue;
    const stripped = raw.startsWith('b/') ? raw.slice(2) : raw;
    return normalizeDiffFilePath(unquoteGitPath(stripped));
  }
  for (const line of lines) {
    if (!line.startsWith('--- ')) continue;
    const raw = line.slice(4).trim();
    if (!raw || raw === '/dev/null') continue;
    const stripped = raw.startsWith('a/') ? raw.slice(2) : raw;
    return normalizeDiffFilePath(unquoteGitPath(stripped));
  }
  const header = lines[0] ?? '';
  const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(header);
  if (match?.[2]) return normalizeDiffFilePath(unquoteGitPath(match[2]));
  return undefined;
}

function splitGitDiffByFile(diffText: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!diffText.trim()) return result;
  let current: string[] = [];
  const flush = (): void => {
    if (current.length === 0) return;
    const section = current.join('\n');
    const sectionPath = extractDiffSectionPath(section);
    if (sectionPath && !(sectionPath in result)) {
      result[sectionPath] = section;
    }
    current = [];
  };
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      flush();
      current = [line];
    } else if (current.length > 0) {
      current.push(line);
    }
  }
  flush();
  return result;
}

export interface GitContext {
  isGitRepo: boolean;
  repoRoot?: string;
  subdirRel?: string;
  baseSha?: string;
  baseBranch?: string;
  baseDirty?: boolean;
  dirtyFiles?: ChangedFileEntry[];
  reason?: string;
}

export interface CreateWorktreeOptions {
  baseRef?: string;
  branchName?: string;
  dirtyPolicy?: DirtyWorkspacePolicy;
  copyFiles?: string[];
  symlinkDirs?: string[];
  setupCommands?: string[];
  skippedSetupCommands?: string[];
  gitTimeoutMs?: number;
  setupCommandTimeoutMs?: number;
}

export interface RemoveWorktreeOptions {
  keepBranch?: boolean;
  deleteBranch?: boolean;
  timeoutMs?: number;
}

export async function detectGitContext(
  cwd: string,
  options?: { timeoutMs?: number },
): Promise<GitContext> {
  if (!existsSync(cwd)) {
    return { isGitRepo: false, reason: `Directory does not exist: ${cwd}` };
  }

  const timeoutMs = options?.timeoutMs;
  try {
    const { stdout: topLevelRaw } = await runGit(['rev-parse', '--show-toplevel'], cwd, {
      timeoutMs,
    });
    const repoRoot = path.resolve(topLevelRaw.trim());

    let baseSha = '';
    try {
      const { stdout: headRaw } = await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot, {
        timeoutMs,
      });
      baseSha = headRaw.trim();
    } catch {
      return {
        isGitRepo: false,
        repoRoot,
        reason: 'Git 仓库尚无任何提交 (unborn HEAD)，回退到主工作区执行。',
      };
    }

    const { stdout: branchRaw } = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, {
      timeoutMs,
    });
    const { stdout: statusRaw } = await runGit(
      ['status', '--porcelain=v1', '-uall'],
      repoRoot,
      { timeoutMs },
    );

    const dirtyFiles = parsePorcelainStatus(statusRaw);
    const realRoot = resolveRealOrNearest(repoRoot);
    const realCwd = resolveRealOrNearest(cwd);
    const rawRel = path.relative(realRoot, realCwd);
    const subdirRel =
      rawRel && rawRel !== '.' && !rawRel.startsWith('..') && !path.isAbsolute(rawRel)
        ? toPosixRelPath(rawRel)
        : '';

    return {
      isGitRepo: true,
      repoRoot,
      subdirRel,
      baseSha,
      baseBranch: branchRaw.trim() || 'HEAD',
      baseDirty: dirtyFiles.length > 0,
      dirtyFiles,
    };
  } catch {
    return {
      isGitRepo: false,
      reason: '当前目录不是 Git 仓库，回退到原工作区执行。',
    };
  }
}

export async function createWorktree(
  cwdOrRepoRoot: string,
  taskId: string,
  worktreeBaseDir: string,
  options?: CreateWorktreeOptions,
): Promise<WorktreeInfo> {
  const timeoutMs = options?.gitTimeoutMs;
  const ctx = await detectGitContext(cwdOrRepoRoot, { timeoutMs });
  if (!ctx.isGitRepo || !ctx.repoRoot || !ctx.baseSha) {
    throw new Error(ctx.reason ?? `Cannot create git worktree for ${cwdOrRepoRoot}`);
  }

  const repoRoot = ctx.repoRoot;
  const subdirRel = ctx.subdirRel ?? '';
  let resolvedBaseSha = ctx.baseSha;
  let resolvedBaseBranch = ctx.baseBranch ?? 'HEAD';

  if (options?.baseRef?.trim()) {
    const requestedRef = options.baseRef.trim();
    try {
      const { stdout } = await runGit(
        ['rev-parse', '--verify', `${requestedRef}^{commit}`],
        repoRoot,
        { timeoutMs },
      );
      resolvedBaseSha = stdout.trim();
      resolvedBaseBranch = requestedRef;
    } catch (error) {
      throw new Error(
        `Invalid or unresolvable baseRef "${requestedRef}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  let branch = `${COMMANDER_BRANCH_PREFIX}${taskId}`;
  let customBranch = false;
  if (options?.branchName?.trim()) {
    branch = await validateBranchName(options.branchName, repoRoot, timeoutMs);
    customBranch = true;
    // Check if branch already exists
    try {
      await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot, {
        timeoutMs,
      });
      throw new Error(`Branch "${branch}" already exists in ${repoRoot}.`);
    } catch (error) {
      if (error instanceof Error && error.message.includes('already exists')) {
        throw error;
      }
      // Ref does not exist — good to proceed
    }
  }

  const normalizedRoot = normalizePathForCompare(repoRoot);
  const repoHash = createHash('sha256').update(normalizedRoot).digest('hex').slice(0, 12);
  const worktreePath = path.resolve(worktreeBaseDir, repoHash, taskId);

  await mkdir(path.dirname(worktreePath), { recursive: true });
  await runGit(['worktree', 'add', '-b', branch, worktreePath, resolvedBaseSha], repoRoot, {
    timeoutMs,
  });

  const info: WorktreeInfo = {
    repoRoot,
    worktreePath,
    branch,
    baseSha: resolvedBaseSha,
    baselineSha: resolvedBaseSha,
    baseBranch: resolvedBaseBranch,
    baseDirty: ctx.baseDirty ?? false,
    ...(subdirRel ? { subdirRel } : {}),
    effectiveCwd: worktreePath,
    customBranch,
    ...(options?.dirtyPolicy ? { dirtyPolicy: options.dirtyPolicy } : {}),
    createdAt: Date.now(),
  };

  try {
    // 1. Apply dirty snapshot as internal baselineSha if requested
    if (options?.dirtyPolicy === 'snapshot-dirty' && ctx.baseDirty) {
      info.baselineSha = await snapshotDirtyWorkspace(
        repoRoot,
        worktreePath,
        resolvedBaseSha,
        timeoutMs,
      );
    }

    // 2. Compute monorepo effectiveCwd inside the new worktree
    if (subdirRel) {
      const candidateSubdir = path.join(worktreePath, subdirRel);
      if (existsSync(candidateSubdir) && isPathInsideRoot(candidateSubdir, worktreePath)) {
        info.effectiveCwd = candidateSubdir;
      }
    }

    // 3. Hydrate copyFiles & symlinkDirs and write worktree exclude block
    if ((options?.copyFiles?.length ?? 0) > 0 || (options?.symlinkDirs?.length ?? 0) > 0) {
      const hydrated = await hydrateWorktreeAssets(repoRoot, worktreePath, taskId, {
        copyFiles: options?.copyFiles,
        symlinkDirs: options?.symlinkDirs,
        timeoutMs,
      });
      if (hydrated.hydratedCopies.length > 0) {
        info.hydratedCopies = hydrated.hydratedCopies;
      }
      if (hydrated.hydratedLinks.length > 0) {
        info.hydratedLinks = hydrated.hydratedLinks;
      }
    }

    // 4. Execute approved post-create setup commands
    if (options?.skippedSetupCommands && options.skippedSetupCommands.length > 0) {
      info.skippedSetupCommands = [...options.skippedSetupCommands];
    }
    if (options?.setupCommands && options.setupCommands.length > 0) {
      const executed = await runSetupCommands(
        options.setupCommands,
        info.effectiveCwd ?? worktreePath,
        options.setupCommandTimeoutMs,
      );
      if (executed.length > 0) {
        info.executedSetupCommands = executed;
      }
    }
  } catch (error) {
    // Roll back partially created worktree cleanly on hydration or setup failure
    await removeWorktree(info, { deleteBranch: true, timeoutMs }).catch(() => undefined);
    throw error;
  }

  return info;
}

export async function inspectWorktreeDiff(
  worktreePath: string,
  options?: { baseSha?: string; baselineSha?: string; file?: string; maxChars?: number; timeoutMs?: number },
): Promise<DiffSummary> {
  const maxChars = options?.maxChars ?? 60000;
  const baseRef = options?.baselineSha ?? options?.baseSha ?? 'HEAD';
  const fileArgs = options?.file ? ['--', options.file] : [];
  const timeoutMs = options?.timeoutMs;

  const { stdout: porcelain } = await runGit(
    ['status', '--porcelain=v1', '-uall', ...fileArgs],
    worktreePath,
    { timeoutMs },
  );

  const changedFiles = parsePorcelainStatus(porcelain);
  const seenPaths = new Set(changedFiles.map((f) => f.path));

  // Also capture commits made inside the worktree branch ahead of baselineSha/baseSha
  if (baseRef !== 'HEAD') {
    try {
      const { stdout: committedNames } = await runGit(
        ['diff', '--name-status', baseRef, 'HEAD', ...fileArgs],
        worktreePath,
        { timeoutMs },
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
      // Ignore if baseRef is unavailable
    }
  }

  const { stdout: statOut } = await runGit(['diff', '--stat', baseRef, ...fileArgs], worktreePath, {
    timeoutMs,
  });
  const { stdout: trackedDiff } = await runGit(['diff', baseRef, ...fileArgs], worktreePath, {
    timeoutMs,
  });

  const parts: string[] = [];
  if (trackedDiff.trim()) {
    parts.push(trackedDiff.trimEnd());
  }

  const untrackedFiles = changedFiles.filter((f) => f.status === 'untracked');
  let untrackedTruncated = false;
  for (const entry of untrackedFiles) {
    if (parts.join('\n').length >= maxChars) break;
    const absFile = path.join(worktreePath, entry.path);
    try {
      if (!isPathInsideRoot(absFile, worktreePath)) {
        parts.push(
          `--- /dev/null\n+++ b/${entry.path}\n(skipped: path escapes worktree root)`,
        );
        continue;
      }
      const entryStat = await lstat(absFile);
      if (entryStat.isSymbolicLink() && !isPathInsideRoot(absFile, worktreePath)) {
        parts.push(
          `--- /dev/null\n+++ b/${entry.path}\n(skipped: symlink points outside worktree root)`,
        );
        continue;
      }
      const buf = await readFile(absFile);
      const isBinary = buf.subarray(0, 4096).includes(0);
      if (isBinary) {
        parts.push(`--- /dev/null\n+++ b/${entry.path}\nBinary file (${buf.length} bytes)`);
      } else {
        const formatted = formatUntrackedFileDiff(
          entry.path,
          buf.toString('utf8'),
          options?.file ? undefined : UNTRACKED_PREVIEW_LINE_LIMIT,
        );
        if (formatted.omittedLines > 0) untrackedTruncated = true;
        parts.push(formatted.text);
      }
    } catch {
      parts.push(`--- /dev/null\n+++ b/${entry.path}\n(unable to read untracked file)`);
    }
  }

  let combined = parts.join('\n\n');
  let truncated = untrackedTruncated;
  if (combined.length > maxChars) {
    combined = `${combined.slice(0, maxChars)}\n... [diff truncated at ${maxChars} chars]`;
    truncated = true;
  }

  const statLines = [
    statOut.trim(),
    untrackedFiles.length > 0 ? `${untrackedFiles.length} untracked file(s)` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    changedFiles,
    statText:
      statLines || (changedFiles.length === 0 ? 'No changes.' : `${changedFiles.length} file(s) changed`),
    diffPreview: combined,
    truncated,
  };
}

export interface CapturedWorktreeDiffData {
  changedFiles: ChangedFileEntry[];
  statText: string;
  fileDiffs: Record<string, string>;
  truncated: boolean;
}

async function buildUntrackedDiffForSnapshot(
  worktreePath: string,
  entryPath: string,
): Promise<{ text: string; truncated: boolean }> {
  const absFile = path.join(worktreePath, entryPath);
  if (!isPathInsideRoot(absFile, worktreePath)) {
    return {
      text: `--- /dev/null\n+++ b/${entryPath}\n(skipped: path escapes worktree root)`,
      truncated: false,
    };
  }
  try {
    const entryStat = await lstat(absFile);
    if (entryStat.isSymbolicLink() && !isPathInsideRoot(absFile, worktreePath)) {
      return {
        text: `--- /dev/null\n+++ b/${entryPath}\n(skipped: symlink points outside worktree root)`,
        truncated: false,
      };
    }
    const buf = await readFile(absFile);
    const isBinary = buf.subarray(0, 4096).includes(0);
    if (isBinary) {
      return {
        text: `--- /dev/null\n+++ b/${entryPath}\nBinary file (${buf.length} bytes)`,
        truncated: false,
      };
    }
    const formatted = formatUntrackedFileDiff(entryPath, buf.toString('utf8'));
    if (formatted.text.length > MAX_SNAPSHOT_SINGLE_FILE_CHARS) {
      return {
        text: `${formatted.text.slice(0, MAX_SNAPSHOT_SINGLE_FILE_CHARS)}${SNAPSHOT_FILE_TRUNCATION_MARKER}`,
        truncated: true,
      };
    }
    return { text: formatted.text, truncated: false };
  } catch {
    return {
      text: `--- /dev/null\n+++ b/${entryPath}\n(unable to read untracked file)`,
      truncated: false,
    };
  }
}

/**
 * Captures the complete pre-merge diff for snapshot persistence: per-file unified
 * diffs indexed by normalized relative path, with untracked files captured in full
 * (no 300-line overview preview cut). Overall size capping is enforced by TaskStore.
 */
export async function captureWorktreeDiffData(
  worktreePath: string,
  options?: { baseSha?: string; baselineSha?: string; timeoutMs?: number },
): Promise<CapturedWorktreeDiffData> {
  const baseRef = options?.baselineSha ?? options?.baseSha ?? 'HEAD';
  const timeoutMs = options?.timeoutMs;

  const { stdout: porcelain } = await runGit(['status', '--porcelain=v1', '-uall'], worktreePath, {
    timeoutMs,
  });
  const changedFiles = parsePorcelainStatus(porcelain);
  const seenPaths = new Set(changedFiles.map((f) => f.path));

  if (baseRef !== 'HEAD') {
    try {
      const { stdout: committedNames } = await runGit(
        ['diff', '--name-status', baseRef, 'HEAD'],
        worktreePath,
        { timeoutMs },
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
      // Ignore if baseRef is unavailable in the worktree history.
    }
  }

  const { stdout: statOut } = await runGit(['diff', '--stat', baseRef], worktreePath, {
    timeoutMs,
  });
  const { stdout: trackedDiff } = await runGit(['diff', baseRef], worktreePath, { timeoutMs });

  const fileDiffs = splitGitDiffByFile(trackedDiff);
  let truncated = false;
  for (const entry of changedFiles) {
    if (entry.status !== 'untracked') continue;
    const built = await buildUntrackedDiffForSnapshot(worktreePath, entry.path);
    if (built.truncated) truncated = true;
    fileDiffs[normalizeDiffFilePath(entry.path)] = built.text;
  }

  const untrackedFiles = changedFiles.filter((f) => f.status === 'untracked');
  const statLines = [
    statOut.trim(),
    untrackedFiles.length > 0 ? `${untrackedFiles.length} untracked file(s)` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const statText =
    statLines || (changedFiles.length === 0 ? 'No changes.' : `${changedFiles.length} file(s) changed`);

  return {
    changedFiles: changedFiles.map((entry) => ({
      ...entry,
      path: normalizeDiffFilePath(entry.path),
    })),
    statText,
    fileDiffs,
    truncated,
  };
}

export async function removeWorktree(
  info: WorktreeInfo,
  options?: RemoveWorktreeOptions,
): Promise<void> {
  const timeoutMs = options?.timeoutMs;

  // 1. Safely unlink hydrated junctions/symlinks & remove exclude block BEFORE git/fs removal
  await cleanupWorktreeHydration(info, timeoutMs);

  // 2. Remove the git worktree directory
  if (existsSync(info.worktreePath)) {
    try {
      await runGit(['worktree', 'remove', '--force', info.worktreePath], info.repoRoot, {
        timeoutMs,
      });
    } catch {
      await rm(info.worktreePath, { recursive: true, force: true }).catch(() => undefined);
      await runGit(['worktree', 'prune'], info.repoRoot, { timeoutMs }).catch(() => undefined);
    }
  } else {
    await runGit(['worktree', 'prune'], info.repoRoot, { timeoutMs }).catch(() => undefined);
  }

  // 3. Only delete temporary agent-commander/* branches automatically unless explicitly requested
  if (options?.keepBranch) {
    return;
  }
  const shouldDeleteBranch =
    options?.deleteBranch === true ||
    (!info.customBranch && isTemporaryCommanderBranch(info.branch));

  if (shouldDeleteBranch && info.branch) {
    await runGit(['branch', '-D', info.branch], info.repoRoot, { timeoutMs }).catch(
      () => undefined,
    );
  }
}
