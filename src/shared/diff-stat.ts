import type { ChangedFileEntry } from './types.js';

export interface DiffStatCounts {
  fileCount: number;
  insertions: number;
  deletions: number;
}

export function parseDiffStatCounts(
  statText: string | undefined,
  fallbackFileCount = 0,
): DiffStatCounts {
  const text = statText ?? '';
  const fileMatch = /(\d+)\s+files?\s+changed/.exec(text);
  const insertMatch = /(\d+)\s+insertions?\(\+\)/.exec(text);
  const deleteMatch = /(\d+)\s+deletions?\(-\)/.exec(text);
  let fileCount = fallbackFileCount;
  if (fileMatch) fileCount = Math.max(fileCount, Number(fileMatch[1]));
  return {
    fileCount,
    insertions: insertMatch ? Number(insertMatch[1]) : 0,
    deletions: deleteMatch ? Number(deleteMatch[1]) : 0,
  };
}

/**
 * Builds the single-line aggregated change summary used by MCP text responses,
 * structured merge payloads, and host reporting guidance.
 */
export function formatDiffStatSummary(
  changedFiles: readonly ChangedFileEntry[] | undefined,
  statText?: string,
): string | undefined {
  const files = changedFiles ?? [];
  const trimmed = (statText ?? '').trim();
  if (files.length === 0 && (!trimmed || /^no changes\.?$/i.test(trimmed))) return undefined;
  const counts = parseDiffStatCounts(trimmed, files.length);
  if (counts.fileCount === 0) {
    const singleLine = trimmed.replace(/\s+/g, ' ');
    return singleLine || undefined;
  }
  return `${counts.fileCount} file(s) changed, +${counts.insertions} / -${counts.deletions}`;
}
