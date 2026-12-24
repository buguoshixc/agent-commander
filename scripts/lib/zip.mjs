/**
 * Shared pure-Node helpers for packaging release archives.
 *
 * The ZIP writer/reader is dependency-free on purpose: OS zip tools disagree on
 * dotfiles, path separators, and wrapper directories, while plugin archives must
 * stay flat, POSIX-path, and reproducible in DFS order.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

export const FORBIDDEN_SEGMENTS = new Set(['.DS_Store', '__MACOSX', 'node_modules', '.env']);
export const DEFAULT_MAX_UI_BYTES = 20_000_000;

function fail(message) {
  throw new Error(message);
}

function compareNames(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Copies a directory tree into `destDir`, refusing symlinks and special files,
 * and records entries in deterministic DFS order into `collected`.
 */
export async function copyTree(srcDir, destDir, collected = [], relBase = '') {
  await mkdir(destDir, { recursive: true });
  const items = (await readdir(srcDir, { withFileTypes: true })).sort((a, b) =>
    compareNames(a.name, b.name),
  );

  for (const item of items) {
    const relPath = relBase ? `${relBase}/${item.name}` : item.name;
    const srcPath = path.join(srcDir, item.name);
    const destPath = path.join(destDir, item.name);

    if (item.isSymbolicLink()) {
      fail(`Refusing to package a symlink: ${relPath}`);
    }
    if (item.isDirectory()) {
      collected.push({ type: 'dir', path: `${relPath}/`, absPath: destPath });
      await copyTree(srcPath, destPath, collected, relPath);
      continue;
    }
    if (!item.isFile()) {
      fail(`Unsupported file type in package tree: ${relPath}`);
    }
    await copyFile(srcPath, destPath);
    const info = await stat(destPath);
    collected.push({
      type: 'file',
      path: relPath,
      absPath: destPath,
      size: info.size,
      mtime: info.mtime,
    });
  }

  return collected;
}

/**
 * Walks an already-assembled package directory and returns its entries in
 * deterministic DFS order (sorted siblings, parents before children).
 */
export async function collectTree(rootDir, collected = [], relBase = '') {
  const items = (await readdir(rootDir, { withFileTypes: true })).sort((a, b) =>
    compareNames(a.name, b.name),
  );

  for (const item of items) {
    const relPath = relBase ? `${relBase}/${item.name}` : item.name;
    const absPath = path.join(rootDir, item.name);

    if (item.isSymbolicLink()) {
      fail(`Refusing to package a symlink: ${relPath}`);
    }
    if (item.isDirectory()) {
      collected.push({ type: 'dir', path: `${relPath}/`, absPath });
      await collectTree(absPath, collected, relPath);
      continue;
    }
    if (!item.isFile()) {
      fail(`Unsupported file type in package tree: ${relPath}`);
    }
    const info = await stat(absPath);
    collected.push({
      type: 'file',
      path: relPath,
      absPath,
      size: info.size,
      mtime: info.mtime,
    });
  }

  return collected;
}

export function assertNoForbiddenArtifacts(entries) {
  for (const entry of entries) {
    const entryPath = typeof entry === 'string' ? entry : entry?.path;
    if (typeof entryPath !== 'string' || !entryPath) {
      fail('Invalid package entry while checking forbidden artifacts.');
    }
    const segments = entryPath.replace(/\/+$/, '').split('/');
    for (const segment of segments) {
      if (FORBIDDEN_SEGMENTS.has(segment) || segment.startsWith('.env.')) {
        fail(`Forbidden artifact in plugin package: ${entryPath}`);
      }
    }
  }
}

/**
 * Validates that a bundled UI is a single self-contained HTML document:
 * bounded size, no external scripts, and no external stylesheets.
 */
export function validateSingleFileUi(html, options = {}) {
  if (Buffer.isBuffer(html)) {
    html = html.toString('utf8');
  } else if (typeof html === 'string' && !html.includes('<') && existsSync(html)) {
    html = readFileSync(html, 'utf8');
  }
  if (typeof html !== 'string') {
    fail('validateSingleFileUi expects the bundled HTML string.');
  }
  const normalizedOptions =
    typeof options === 'number'
      ? { maxBytes: options }
      : typeof options === 'string'
        ? { label: options }
        : options ?? {};
  const maxBytes = normalizedOptions.maxBytes ?? DEFAULT_MAX_UI_BYTES;
  const label = normalizedOptions.label ?? 'Bundled UI HTML';
  const bytes = Buffer.byteLength(html, 'utf8');

  if (bytes >= maxBytes) {
    fail(`${label} is ${bytes} bytes, which exceeds the ${maxBytes} byte limit.`);
  }
  if (/<script\b[^>]*\bsrc\s*=/i.test(html)) {
    fail(`${label} references an external script (found a <script src=...> tag).`);
  }
  if (/<link\b[^>]*\brel\s*=\s*["']?stylesheet/i.test(html)) {
    fail(`${label} references an external stylesheet (found <link rel="stylesheet">).`);
  }

  return { bytes, maxBytes };
}

/**
 * Minimal dependency-free frontmatter reader: top-level `key: value` pairs plus
 * `>`/`|` block scalars. Nested YAML is rejected rather than silently ignored.
 */
export function parseFrontmatter(text, label = 'frontmatter') {
  const normalized = String(text).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines[0]?.trim() !== '---') {
    fail(`${label}: YAML frontmatter must start on the first line with "---".`);
  }
  const closingIndex = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (closingIndex < 0) {
    fail(`${label}: YAML frontmatter is not terminated by a "---" line.`);
  }

  const fields = {};
  const frontmatterLines = lines.slice(1, closingIndex);

  for (let i = 0; i < frontmatterLines.length; i += 1) {
    const line = frontmatterLines[i] ?? '';
    if (!line.trim() || line.trimStart().startsWith('#')) {
      continue;
    }
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) {
      fail(`${label}: unsupported YAML frontmatter line: "${line}".`);
    }
    const key = match[1];
    let value = (match[2] ?? '').trim();

    if (value === '>' || value === '>-' || value === '|' || value === '|-') {
      const folded = value.startsWith('>');
      const block = [];
      while (i + 1 < frontmatterLines.length) {
        const next = frontmatterLines[i + 1] ?? '';
        if (!next.trim()) {
          block.push('');
          i += 1;
          continue;
        }
        if (!/^\s+\S/.test(next)) {
          break;
        }
        block.push(next.trim());
        i += 1;
      }
      const meaningful = block.filter((entry) => entry.length > 0);
      value = folded ? meaningful.join(' ') : meaningful.join('\n');
    } else if (
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1)
    ) {
      value = value.slice(1, -1);
    }

    fields[key] = value;
  }

  return fields;
}

/**
 * Validates every `<skill>/SKILL.md` directory under a skills directory (or a
 * package directory containing `skills/`).
 */
export async function validateSkillsDir(dirPath) {
  let skillsDir = path.resolve(dirPath);
  const directInfo = await stat(skillsDir).catch((error) => {
    if (error?.code === 'ENOENT') {
      fail(`Skills directory is missing: ${skillsDir}`);
    }
    throw error;
  });
  if (!directInfo.isDirectory()) {
    fail(`Expected a directory for skills: ${skillsDir}`);
  }

  if (path.basename(skillsDir) !== 'skills') {
    const nested = path.join(skillsDir, 'skills');
    const nestedInfo = await stat(nested).catch(() => undefined);
    if (nestedInfo?.isDirectory()) {
      skillsDir = nested;
    }
  }

  const skillDirs = (await readdir(skillsDir, { withFileTypes: true }))
    .filter((item) => item.isDirectory())
    .sort((a, b) => compareNames(a.name, b.name));
  if (skillDirs.length === 0) {
    fail(`${skillsDir} contains no skill directories.`);
  }

  for (const item of skillDirs) {
    const rel = `${item.name}/SKILL.md`;
    const skillPath = path.join(skillsDir, item.name, 'SKILL.md');
    let text;
    try {
      text = await readFile(skillPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        fail(`Skill directory "${item.name}" has no SKILL.md (expected ${rel}).`);
      }
      throw error;
    }

    const frontmatter = parseFrontmatter(text, rel);
    if (frontmatter.name !== item.name) {
      fail(
        `${rel}: frontmatter name "${frontmatter.name ?? ''}" does not match directory "${item.name}".`,
      );
    }
    if (!frontmatter.description?.trim()) {
      fail(`${rel}: frontmatter is missing a non-empty "description".`);
    }
    if (frontmatter.descriptionZh !== undefined && !frontmatter.descriptionZh.trim()) {
      fail(`${rel}: "descriptionZh" is present but empty.`);
    }
  }

  return skillDirs.map((item) => `${item.name}/SKILL.md`);
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date) {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime =
    (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  return { dosDate, dosTime };
}

export function assertSafeZipPath(name, { allowDirectory = true } = {}) {
  if (typeof name !== 'string' || !name) {
    fail('ZIP verification failed: empty entry name.');
  }
  if (name.includes('\\')) {
    fail(`ZIP verification failed: entry uses a backslash separator: ${name}`);
  }
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    fail(`ZIP verification failed: entry uses an absolute path: ${name}`);
  }
  const isDirectory = name.endsWith('/');
  if (isDirectory && !allowDirectory) {
    fail(`ZIP verification failed: unexpected directory entry: ${name}`);
  }
  const trimmed = isDirectory ? name.slice(0, -1) : name;
  if (!trimmed) {
    fail(`ZIP verification failed: entry has an empty path: ${name}`);
  }
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '..' || segment === '.' || segment === '')) {
    fail(`ZIP verification failed: entry has an unsafe path: ${name}`);
  }
}

function compareZipEntryPaths(a, b) {
  const segA = a.replace(/\/+$/, '').split('/');
  const segB = b.replace(/\/+$/, '').split('/');
  const length = Math.min(segA.length, segB.length);
  for (let index = 0; index < length; index += 1) {
    const cmp = compareNames(segA[index], segB[index]);
    if (cmp !== 0) return cmp;
  }
  if (segA.length !== segB.length) return segA.length - segB.length;
  return compareNames(a, b);
}

/**
 * Sorts entries into deterministic DFS order: siblings lexicographic, parents
 * before their children, and directories before same-prefix files.
 */
export function sortZipEntries(entries) {
  return [...entries].sort((a, b) => compareZipEntryPaths(a.path, b.path));
}

function normalizeZipEntries(entries) {
  const seen = new Set();
  const normalized = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') {
      fail('ZIP entry must be an object.');
    }
    const isDir = entry.type === 'dir' || entry.type === 'directory';
    if (!isDir && entry.type !== 'file') {
      fail(`Unsupported ZIP entry type for ${entry.path ?? '<unknown>'}: ${entry.type}`);
    }
    let entryPath = entry.path;
    if (typeof entryPath !== 'string' || !entryPath) {
      fail('ZIP entry is missing a path.');
    }
    entryPath = entryPath.replace(/\\/g, '/');
    if (isDir) {
      entryPath = entryPath.endsWith('/') ? entryPath : `${entryPath}/`;
    } else if (entryPath.endsWith('/')) {
      fail(`File ZIP entry must not end with a slash: ${entryPath}`);
    }
    assertSafeZipPath(entryPath);
    if (seen.has(entryPath)) {
      fail(`ZIP entry is duplicated: ${entryPath}`);
    }
    seen.add(entryPath);
    normalized.push({ ...entry, type: isDir ? 'dir' : 'file', path: entryPath });
  }
  return sortZipEntries(normalized);
}

/**
 * Builds a ZIP archive buffer from file/dir entries. Entries are sorted into
 * deterministic DFS order and validated for safe forward-slash POSIX paths.
 */
export async function buildZipArchive(entries) {
  const normalizedEntries = normalizeZipEntries(entries);
  if (normalizedEntries.length > 0xffff) {
    fail(
      `Refusing to build a ZIP with ${normalizedEntries.length} entries (ZIP64 is not supported here).`,
    );
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of normalizedEntries) {
    const isDir = entry.type === 'dir';
    const nameBytes = Buffer.from(entry.path, 'utf8');
    const data = isDir
      ? Buffer.alloc(0)
      : entry.data !== undefined
        ? Buffer.from(entry.data)
        : await readFile(entry.absPath);

    let method = 0;
    let payload = data;
    if (!isDir && data.length > 0) {
      const deflated = deflateRawSync(data, { level: 9 });
      // Storing tiny or incompressible entries avoids inflate work for extractors.
      if (deflated.length < data.length) {
        method = 8;
        payload = deflated;
      }
    }

    if (offset > 0xffffffff || payload.length > 0xffffffff || data.length > 0xffffffff) {
      fail('Archive exceeds the 4 GiB ZIP limit; ZIP64 is not supported by this packaging helper.');
    }

    const { dosDate, dosTime } = toDosDateTime(entry.mtime ?? new Date());
    const flags = /[^\x20-\x7E]/.test(entry.path) ? 0x0800 : 0;
    const crc = crc32(data);
    const unixMode = isDir ? 0o040755 : 0o100644;
    const externalAttributes = (((unixMode << 16) >>> 0) | (isDir ? 0x10 : 0)) >>> 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBytes, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4); // made by UNIX, spec 2.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttributes, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBytes);

    offset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  if (offset > 0xffffffff || centralDirectory.length > 0xffffffff) {
    fail('Archive exceeds the 4 GiB ZIP limit; ZIP64 is not supported by this packaging helper.');
  }

  const endOfCentralDirectory = Buffer.alloc(22);
  endOfCentralDirectory.writeUInt32LE(0x06054b50, 0);
  endOfCentralDirectory.writeUInt16LE(0, 4);
  endOfCentralDirectory.writeUInt16LE(0, 6);
  endOfCentralDirectory.writeUInt16LE(normalizedEntries.length, 8);
  endOfCentralDirectory.writeUInt16LE(normalizedEntries.length, 10);
  endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12);
  endOfCentralDirectory.writeUInt32LE(offset, 16);
  endOfCentralDirectory.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, endOfCentralDirectory]);
}

function findEndOfCentralDirectory(buffer) {
  if (buffer.length < 22) {
    fail('ZIP verification failed: archive is too small to contain an EOCD record.');
  }
  const lowest = Math.max(0, buffer.length - 22 - 0xffff);
  for (let position = buffer.length - 22; position >= lowest; position -= 1) {
    if (buffer.readUInt32LE(position) !== 0x06054b50) {
      continue;
    }
    const commentLength = buffer.readUInt16LE(position + 20);
    if (position + 22 + commentLength === buffer.length) {
      return position;
    }
  }
  fail('ZIP verification failed: end-of-central-directory record not found.');
}

/**
 * Round-trip verifies a ZIP archive: safe POSIX paths, central/local header
 * consistency, raw-deflate inflation sizes, and CRC32 digests for every entry.
 */
export async function verifyZipArchive(zipPathOrBuffer, options = {}) {
  const buffer = Buffer.isBuffer(zipPathOrBuffer)
    ? zipPathOrBuffer
    : await readFile(zipPathOrBuffer);
  const normalizedOptions = Array.isArray(options)
    ? { requiredEntries: options }
    : options ?? {};
  const requiredEntries = normalizedOptions.requiredEntries ?? [];

  const eocd = findEndOfCentralDirectory(buffer);
  const entriesOnDisk = buffer.readUInt16LE(eocd + 8);
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);

  if (entriesOnDisk !== totalEntries) {
    fail(`ZIP verification failed: ${entriesOnDisk} entries on disk vs ${totalEntries} in total.`);
  }
  if (centralOffset + centralSize > buffer.length) {
    fail('ZIP verification failed: central directory extends past end of file.');
  }

  const names = [];
  const seen = new Set();
  let cursor = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > buffer.length) {
      fail(`ZIP verification failed: truncated central directory header #${index + 1}.`);
    }
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
      fail(`ZIP verification failed: bad central directory header for entry #${index + 1}.`);
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLength + extraLength + commentLength > buffer.length) {
      fail(`ZIP verification failed: central directory entry #${index + 1} is truncated.`);
    }
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);

    assertSafeZipPath(name);
    if (seen.has(name)) {
      fail(`ZIP verification failed: duplicate entry "${name}".`);
    }
    seen.add(name);
    names.push(name);

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      fail(`ZIP verification failed: missing local header for ${name}.`);
    }
    const localMethod = buffer.readUInt16LE(localOffset + 8);
    if (localMethod !== method) {
      fail(`ZIP verification failed: compression method mismatch for ${name}.`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    if (localOffset + 30 + localNameLength + localExtraLength > buffer.length) {
      fail(`ZIP verification failed: local header for ${name} is truncated.`);
    }
    const localName = buffer.toString(
      'utf8',
      localOffset + 30,
      localOffset + 30 + localNameLength,
    );
    if (localName !== name) {
      fail(`ZIP verification failed: local header name "${localName}" != central name "${name}".`);
    }

    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > buffer.length) {
      fail(`ZIP verification failed: payload for ${name} extends past end of file.`);
    }
    const payload = buffer.subarray(dataStart, dataStart + compressedSize);
    let content;
    if (method === 8) {
      content = inflateRawSync(payload);
    } else if (method === 0) {
      content = payload;
    } else {
      fail(`ZIP verification failed: unsupported compression method ${method} for ${name}.`);
    }
    if (content.length !== uncompressedSize) {
      fail(
        `ZIP verification failed: ${name} inflates to ${content.length} bytes, expected ${uncompressedSize}.`,
      );
    }
    if (crc32(content) !== crc) {
      fail(`ZIP verification failed: CRC32 mismatch for ${name}.`);
    }

    cursor += 46 + nameLength + extraLength + commentLength;
  }

  if (cursor !== centralOffset + centralSize) {
    fail('ZIP verification failed: central directory size does not match its records.');
  }

  for (const required of requiredEntries) {
    if (!names.includes(required)) {
      fail(
        `ZIP verification failed: required root entry "${required}" is missing from the archive.`,
      );
    }
  }

  return { names, bytes: buffer.length, entryCount: names.length };
}

/**
 * Builds, writes, and round-trip verifies a ZIP archive.
 */
export async function writeZipArchive(zipPath, entries, options = {}) {
  const archive = await buildZipArchive(entries);
  await mkdir(path.dirname(zipPath), { recursive: true });
  await writeFile(zipPath, archive);
  return verifyZipArchive(zipPath, options);
}

/**
 * Writes `<zipPath>.sha256` in standard `<hex>  <basename>\n` format.
 */
export async function writeSha256File(zipPath) {
  const buffer = await readFile(zipPath);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const checksumPath = `${zipPath}.sha256`;
  const basename = path.basename(zipPath);
  await writeFile(checksumPath, `${sha256}  ${basename}\n`, 'utf8');
  return { sha256, checksumPath };
}
