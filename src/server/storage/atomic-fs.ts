import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const RETRYABLE_RENAME_ERROR_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
export const DEFAULT_RENAME_MAX_ATTEMPTS = 6;
export const DEFAULT_RENAME_BASE_DELAY_MS = 15;

export interface AtomicWriteOptions {
  maxRenameAttempts?: number;
  retryBaseDelayMs?: number;
  renameFn?: (oldPath: string, newPath: string) => Promise<void>;
}

export interface AtomicWriteJsonOptions extends AtomicWriteOptions {
  pretty?: boolean;
}

export interface CleanupOrphanTmpOptions {
  recursive?: boolean;
  minAgeMs?: number;
  now?: number;
  skipDirs?: ReadonlySet<string>;
}

export interface CleanupOrphanTmpResult {
  removed: string[];
  errors: string[];
}

const DEFAULT_SKIP_DIRS = new Set(['worktrees', '.git', 'node_modules']);

/**
 * Matches temporary files produced by atomic write helpers:
 * - `<name>.tmp.<pid>.<ts>.<rand>`
 * - `<name>.tmp-<pid>-<rand>`
 * - `<name>.tmp`
 */
const ORPHAN_TMP_NAME_RE = /\.tmp(?:[.-][A-Za-z0-9._-]+)?$/;

export function isOrphanTmpFileName(fileName: string): boolean {
  return ORPHAN_TMP_NAME_RE.test(fileName);
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
    if (typeof maybeUnref === 'function') {
      maybeUnref.call(timer);
    }
  });
}

/**
 * Atomically replace `targetPath` with `tmpPath`, retrying transient Windows
 * sharing/antivirus lock errors (`EPERM`, `EACCES`, `EBUSY`).
 */
export async function atomicRenameWithRetry(
  tmpPath: string,
  targetPath: string,
  options?: AtomicWriteOptions,
): Promise<void> {
  const maxAttempts = Math.max(1, options?.maxRenameAttempts ?? DEFAULT_RENAME_MAX_ATTEMPTS);
  const baseDelayMs = Math.max(0, options?.retryBaseDelayMs ?? DEFAULT_RENAME_BASE_DELAY_MS);
  const renameImpl = options?.renameFn ?? rename;

  let attempt = 0;
  for (;;) {
    try {
      await renameImpl(tmpPath, targetPath);
      return;
    } catch (error) {
      attempt += 1;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (attempt >= maxAttempts || !code || !RETRYABLE_RENAME_ERROR_CODES.has(code)) {
        throw error;
      }
      await delay(baseDelayMs * attempt);
    }
  }
}

/**
 * Write UTF-8 text via same-directory `.tmp` file + atomic rename with Windows
 * retry semantics. Cleans up the `.tmp` file if the write or rename fails.
 */
export async function atomicWriteText(
  filePath: string,
  content: string,
  options?: AtomicWriteOptions,
): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;
  const tmpPath = `${filePath}.tmp.${suffix}`;

  try {
    await writeFile(tmpPath, content, 'utf8');
    await atomicRenameWithRetry(tmpPath, filePath, options);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Write JSON atomically via `atomicWriteText`.
 */
export async function atomicWriteJson(
  filePath: string,
  data: unknown,
  options?: AtomicWriteJsonOptions,
): Promise<void> {
  const content =
    options?.pretty === false ? `${JSON.stringify(data)}\n` : `${JSON.stringify(data, null, 2)}\n`;
  await atomicWriteText(filePath, content, options);
}

/**
 * Sweep orphaned `.tmp` files left behind by interrupted atomic writes.
 * Safe to invoke on startup; missing directories are silently ignored.
 */
export async function cleanupOrphanTmpFiles(
  dir: string,
  options?: CleanupOrphanTmpOptions,
): Promise<CleanupOrphanTmpResult> {
  const removed: string[] = [];
  const errors: string[] = [];
  const recursive = options?.recursive === true;
  const minAgeMs = Math.max(0, options?.minAgeMs ?? 0);
  const now = options?.now ?? Date.now();
  const skipDirs = options?.skipDirs ?? DEFAULT_SKIP_DIRS;

  const visit = async (currentDir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return;
      }
      errors.push(`${currentDir}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (recursive && !skipDirs.has(entry.name)) {
          await visit(fullPath);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (!isOrphanTmpFileName(entry.name)) continue;

      if (minAgeMs > 0) {
        try {
          const info = await stat(fullPath);
          if (now - info.mtimeMs < minAgeMs) continue;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code === 'ENOENT') continue;
          errors.push(`${fullPath}: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
      }

      try {
        await unlink(fullPath);
        removed.push(fullPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code !== 'ENOENT') {
          errors.push(`${fullPath}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  };

  await visit(dir);
  return { removed, errors };
}
