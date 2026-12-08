#!/usr/bin/env node
/**
 * Builds the Qoder / Qoder CN plugin package.
 *
 * Inputs:  qoder-plugin/ (plugin sources), dist/server/index.mjs, dist/ui/commander.html
 * Outputs: dist/qoder-plugin/ (self-contained plugin directory) and
 *          dist/agent-commander-qoder-<version>.zip (pure Node ZIP writer, no OS zip tool)
 *
 * The ZIP is written by hand (node:zlib + CRC32) on purpose: `zip`/`Compress-Archive`
 * disagree on dotfiles, path separators, and whether a wrapper directory is added.
 * Plugin archives must carry `.qoder-plugin/plugin.json` and `.mcp.json` at the root.
 */
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'dist');
const sourcePluginDir = path.join(rootDir, 'qoder-plugin');
const serverBundlePath = path.join(distDir, 'server', 'index.mjs');
const uiBundlePath = path.join(distDir, 'ui', 'commander.html');
const packageDir = path.join(distDir, 'qoder-plugin');

const MAX_UI_BYTES = 20_000_000;
const FORBIDDEN_SEGMENTS = new Set(['.DS_Store', '__MACOSX', 'node_modules', '.env']);
const REQUIRED_ZIP_ENTRIES = [
  '.qoder-plugin/plugin.json',
  '.mcp.json',
  'dist/server/index.mjs',
  'dist/ui/commander.html',
];

function log(message) {
  console.log(`[build:qoder] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

async function requireFile(filePath, hint) {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      fail(`Expected a file but found something else: ${filePath}`);
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      fail(`Missing build input: ${filePath}${hint ? `\n${hint}` : ''}`);
    }
    throw error;
  }
}

async function requireDir(dirPath, hint) {
  try {
    const info = await stat(dirPath);
    if (!info.isDirectory()) {
      fail(`Expected a directory but found something else: ${dirPath}`);
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      fail(`Missing directory: ${dirPath}${hint ? `\n${hint}` : ''}`);
    }
    throw error;
  }
}

async function readJsonFile(filePath, label) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      fail(`${label} is missing: ${filePath}`);
    }
    throw error;
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (error) {
    fail(`${label} is not valid JSON (${filePath}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Copies a directory tree and records every entry in DFS order (parents before
 * children) so the ZIP keeps a stable, extractor-friendly layout.
 */
async function copyTree(srcDir, destDir, collected, relBase = '') {
  await mkdir(destDir, { recursive: true });
  const items = (await readdir(srcDir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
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
      fail(`Unsupported file type in plugin package: ${relPath}`);
    }
    await copyFile(srcPath, destPath);
    const info = await stat(destPath);
    collected.push({ type: 'file', path: relPath, absPath: destPath, size: info.size, mtime: info.mtime });
  }
}

async function assemblePackage() {
  await requireFile(
    serverBundlePath,
    'Run `npm run build` (scripts/build.mjs) before `npm run build:qoder`.',
  );
  await requireFile(
    uiBundlePath,
    'Run `npm run build` (scripts/build.mjs) before `npm run build:qoder`.',
  );
  await requireDir(sourcePluginDir, 'The qoder-plugin/ source directory is part of this repository.');

  await rm(packageDir, { recursive: true, force: true });

  const collected = [];
  await copyTree(sourcePluginDir, packageDir, collected);

  for (const [srcPath, relDest] of [
    [serverBundlePath, 'dist/server/index.mjs'],
    [uiBundlePath, 'dist/ui/commander.html'],
  ]) {
    const destPath = path.join(packageDir, ...relDest.split('/'));
    await mkdir(path.dirname(destPath), { recursive: true });
    await copyFile(srcPath, destPath);
    const info = await stat(destPath);
    collected.push({ type: 'file', path: relDest, absPath: destPath, size: info.size, mtime: info.mtime });
  }

  return collected;
}

function normalizeDeclaredPaths(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value
      .filter((item) => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function toPackageRelative(declaredPath) {
  const posix = declaredPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return posix.replace(/\/+$/, '');
}

function assertDeclaredPathExists(collected, declaredPath, key, expectedKind) {
  const rel = toPackageRelative(declaredPath);
  if (!rel) {
    return;
  }
  const dirEntry = `${rel}/`;
  const hasDir = collected.some((entry) => entry.type === 'dir' && entry.path === dirEntry);
  const hasFile = collected.some((entry) => entry.type === 'file' && entry.path === rel);

  if (expectedKind === 'file' && !hasFile) {
    fail(`.qoder-plugin/plugin.json declares "${key}": "${declaredPath}", but that file is missing from the package.`);
  }
  if (expectedKind === 'dir' && !hasDir && !hasFile) {
    fail(`.qoder-plugin/plugin.json declares "${key}": "${declaredPath}", but that directory is missing from the package.`);
  }
  if (expectedKind === 'any' && !hasDir && !hasFile) {
    fail(`.qoder-plugin/plugin.json declares "${key}": "${declaredPath}", but it is missing from the package.`);
  }
}

/**
 * Minimal dependency-free frontmatter reader: top-level `key: value` pairs plus
 * `>`/`|` block scalars. Nested YAML is rejected rather than silently ignored.
 */
function parseFrontmatter(text, label) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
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

async function validateSkills() {
  const skillsDir = path.join(packageDir, 'skills');
  await requireDir(skillsDir, 'qoder-plugin/skills/ must exist.');

  const skillDirs = (await readdir(skillsDir, { withFileTypes: true })).filter((item) =>
    item.isDirectory(),
  );
  if (skillDirs.length === 0) {
    fail('qoder-plugin/skills/ contains no skill directories.');
  }

  for (const item of skillDirs) {
    const rel = `skills/${item.name}/SKILL.md`;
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
      fail(`${rel}: frontmatter name "${frontmatter.name ?? ''}" does not match directory "${item.name}".`);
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

async function validatePackage(collected) {
  const pluginJsonPath = path.join(packageDir, '.qoder-plugin', 'plugin.json');
  const mcpJsonPath = path.join(packageDir, '.mcp.json');

  const manifest = await readJsonFile(pluginJsonPath, '.qoder-plugin/plugin.json');
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    fail('.qoder-plugin/plugin.json must contain a JSON object.');
  }
  for (const key of ['name', 'version', 'description']) {
    if (typeof manifest[key] !== 'string' || !manifest[key].trim()) {
      fail(`.qoder-plugin/plugin.json must declare a non-empty string "${key}".`);
    }
  }
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(manifest.version)) {
    fail(`.qoder-plugin/plugin.json "version" is not a usable archive version: "${manifest.version}".`);
  }

  for (const [key, expectedKind] of [
    ['logo', 'file'],
    ['skills', 'dir'],
    ['commands', 'dir'],
    ['mcpServers', 'file'],
  ]) {
    const declared = normalizeDeclaredPaths(manifest[key]);
    if (declared.length === 0) {
      fail(`.qoder-plugin/plugin.json must declare "${key}".`);
    }
    for (const declaredPath of declared) {
      assertDeclaredPathExists(collected, declaredPath, key, expectedKind);
    }
  }

  const mcpConfig = await readJsonFile(mcpJsonPath, '.mcp.json');
  const commander = mcpConfig?.mcpServers?.commander;
  if (!commander || typeof commander !== 'object' || Array.isArray(commander)) {
    fail('.mcp.json must declare a top-level "mcpServers.commander" object.');
  }
  if (typeof commander.command !== 'string' || !commander.command.trim()) {
    fail('.mcp.json: "mcpServers.commander.command" must be a non-empty string.');
  }
  if (!Array.isArray(commander.args) || commander.args.some((arg) => typeof arg !== 'string')) {
    fail('.mcp.json: "mcpServers.commander.args" must be an array of strings.');
  }
  for (const arg of commander.args) {
    const marker = '${QODER_PLUGIN_ROOT}/';
    if (!arg.startsWith(marker)) {
      continue;
    }
    const rel = toPackageRelative(arg.slice(marker.length));
    if (!collected.some((entry) => entry.type === 'file' && entry.path === rel)) {
      fail(`.mcp.json references "${arg}", but "${rel}" is missing from the package.`);
    }
  }

  const skills = await validateSkills();

  const uiRel = 'dist/ui/commander.html';
  const uiEntry = collected.find((entry) => entry.type === 'file' && entry.path === uiRel);
  if (!uiEntry) {
    fail(`Missing packaged UI bundle: ${uiRel}`);
  }
  if (uiEntry.size >= MAX_UI_BYTES) {
    fail(`Packaged UI bundle is ${uiEntry.size} bytes, which exceeds the ${MAX_UI_BYTES} byte limit.`);
  }
  const html = await readFile(path.join(packageDir, 'dist', 'ui', 'commander.html'), 'utf8');
  if (/<script\b[^>]*\bsrc\s*=/i.test(html)) {
    fail(`${uiRel} references an external script (found a <script src=...> tag).`);
  }
  if (/<link\b[^>]*\brel\s*=\s*["']?stylesheet/i.test(html)) {
    fail(`${uiRel} references an external stylesheet (found <link rel="stylesheet">).`);
  }

  if (!collected.some((entry) => entry.type === 'file' && entry.path === 'dist/server/index.mjs')) {
    fail('Missing packaged server bundle: dist/server/index.mjs');
  }

  log(`Validated package: ${skills.length} skill(s), UI ${(uiEntry.size / 1024).toFixed(1)} KiB`);
  return { manifest, mcpConfig };
}

function assertNoForbiddenArtifacts(collected) {
  for (const entry of collected) {
    const segments = entry.path.replace(/\/+$/, '').split('/');
    for (const segment of segments) {
      if (FORBIDDEN_SEGMENTS.has(segment) || segment.startsWith('.env.')) {
        fail(`Forbidden artifact in plugin package: ${entry.path}`);
      }
    }
  }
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

function crc32(buffer) {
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

function assertSafeZipPath(name) {
  if (!name) {
    fail('ZIP verification failed: empty entry name.');
  }
  if (name.includes('\\')) {
    fail(`ZIP verification failed: entry uses a backslash separator: ${name}`);
  }
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    fail(`ZIP verification failed: entry uses an absolute path: ${name}`);
  }
  const segments = name.replace(/\/+$/, '').split('/');
  if (segments.some((segment) => segment === '..' || segment === '.' || segment === '')) {
    fail(`ZIP verification failed: entry has an unsafe path: ${name}`);
  }
}

async function buildZipArchive(entries) {
  if (entries.length > 0xffff) {
    fail(`Refusing to build a ZIP with ${entries.length} entries (ZIP64 is not supported here).`);
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const isDir = entry.type === 'dir';
    const nameBytes = Buffer.from(entry.path, 'utf8');
    const data = isDir ? Buffer.alloc(0) : await readFile(entry.absPath);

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
      fail('Archive exceeds the 4 GiB ZIP limit; ZIP64 is not supported by this packaging script.');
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
    fail('Archive exceeds the 4 GiB ZIP limit; ZIP64 is not supported by this packaging script.');
  }

  const endOfCentralDirectory = Buffer.alloc(22);
  endOfCentralDirectory.writeUInt32LE(0x06054b50, 0);
  endOfCentralDirectory.writeUInt16LE(0, 4);
  endOfCentralDirectory.writeUInt16LE(0, 6);
  endOfCentralDirectory.writeUInt16LE(entries.length, 8);
  endOfCentralDirectory.writeUInt16LE(entries.length, 10);
  endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12);
  endOfCentralDirectory.writeUInt32LE(offset, 16);
  endOfCentralDirectory.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, endOfCentralDirectory]);
}

function findEndOfCentralDirectory(buffer) {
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

async function verifyZipArchive(zipPath) {
  const buffer = await readFile(zipPath);
  const eocd = findEndOfCentralDirectory(buffer);
  const entriesOnDisk = buffer.readUInt16LE(eocd + 8);
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);

  if (entriesOnDisk !== totalEntries) {
    fail(`ZIP verification failed: ${entriesOnDisk} entries on disk vs ${totalEntries} in total.`);
  }

  const names = [];
  const seen = new Set();
  let cursor = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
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
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);

    assertSafeZipPath(name);
    if (seen.has(name)) {
      fail(`ZIP verification failed: duplicate entry "${name}".`);
    }
    seen.add(name);
    names.push(name);

    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      fail(`ZIP verification failed: missing local header for ${name}.`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const localName = buffer.toString('utf8', localOffset + 30, localOffset + 30 + localNameLength);
    if (localName !== name) {
      fail(`ZIP verification failed: local header name "${localName}" != central name "${name}".`);
    }

    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const payload = buffer.subarray(dataStart, dataStart + compressedSize);
    const content = method === 8 ? inflateRawSync(payload) : payload;
    if (content.length !== uncompressedSize) {
      fail(`ZIP verification failed: ${name} inflates to ${content.length} bytes, expected ${uncompressedSize}.`);
    }
    if (crc32(content) !== crc) {
      fail(`ZIP verification failed: CRC32 mismatch for ${name}.`);
    }

    cursor += 46 + nameLength + extraLength + commentLength;
  }

  if (cursor !== centralOffset + centralSize) {
    fail('ZIP verification failed: central directory size does not match its records.');
  }

  for (const required of REQUIRED_ZIP_ENTRIES) {
    if (!names.includes(required)) {
      fail(`ZIP verification failed: required root entry "${required}" is missing from the archive.`);
    }
  }

  return { names, bytes: buffer.length };
}

async function removeStaleArchives() {
  const items = await readdir(distDir, { withFileTypes: true });
  for (const item of items) {
    if (
      item.isFile() &&
      item.name.startsWith('agent-commander-qoder-') &&
      item.name.endsWith('.zip')
    ) {
      await rm(path.join(distDir, item.name), { force: true });
      log(`Removed stale archive: ${item.name}`);
    }
  }
}

async function main() {
  const collected = await assemblePackage();
  assertNoForbiddenArtifacts(collected);
  const { manifest } = await validatePackage(collected);

  await removeStaleArchives();
  const zipPath = path.join(distDir, `agent-commander-qoder-${manifest.version}.zip`);
  const archive = await buildZipArchive(collected);
  await writeFile(zipPath, archive);

  const verification = await verifyZipArchive(zipPath);
  const packagedBytes = collected
    .filter((entry) => entry.type === 'file')
    .reduce((total, entry) => total + entry.size, 0);

  log(`Package directory: ${path.relative(rootDir, packageDir)} (${collected.filter((e) => e.type === 'file').length} files, ${(packagedBytes / 1024).toFixed(1)} KiB)`);
  log(`Archive: ${path.relative(rootDir, zipPath)} (${verification.names.length} entries, ${(verification.bytes / 1024).toFixed(1)} KiB)`);
  log(`Root entries verified: ${REQUIRED_ZIP_ENTRIES.join(', ')}`);
}

main().catch((error) => {
  console.error(`[build:qoder] ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
