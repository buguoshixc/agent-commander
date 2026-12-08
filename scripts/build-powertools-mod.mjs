#!/usr/bin/env node
/**
 * Builds and validates the Agy Powertools Companion Mod package:
 *   dist/agy-powertools-mods-agent-commander/
 *   dist/agy-powertools-mods-agent-commander-<version>.zip
 */
import { copyFile, lstat, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const MOD_ID = 'agy-powertools-mods-agent-commander';
const MOD_ID_RE = /^agy-powertools-mods-[a-z0-9][a-z0-9-]{0,47}$/;
const ADAPTER_ID_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
const RESERVED_ADAPTER_IDS = new Set([
  'codex',
  'claude',
  'api',
  'cli',
  'auto',
  'default',
  'ext',
  'adapter',
  'mod',
  'system',
  'builtin',
]);
const MANIFEST_MAX_BYTES = 32 * 1024;
const FORBIDDEN_SEGMENTS = new Set(['.DS_Store', '__MACOSX', 'node_modules', '.env']);
const REQUIRED_ZIP_ENTRIES = [
  'plugin.json',
  'subagent-adapter.json',
  'README.md',
  'LICENSE',
  'dist/adapter.mjs',
];

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'dist');
const sourceModDir = path.join(rootDir, 'powertools-mod');
const adapterBundlePath = path.join(distDir, 'powertools-mod-bundle', 'adapter.mjs');
const licensePath = path.join(rootDir, 'LICENSE');
const packageDir = path.join(distDir, MOD_ID);

function log(message) {
  console.log(`[build:powertools] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

async function requireRegularFile(filePath, hint) {
  let lst;
  try {
    lst = await lstat(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      fail(`Missing build input: ${filePath}${hint ? `\n${hint}` : ''}`);
    }
    throw error;
  }
  if (lst.isSymbolicLink()) {
    fail(`Refusing symlink input: ${filePath}`);
  }
  if (!lst.isFile()) {
    fail(`Expected a regular file: ${filePath}`);
  }
  return lst;
}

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
      fail(`Refusing to package symlink: ${relPath}`);
    }
    if (item.isDirectory()) {
      collected.push({ type: 'dir', path: `${relPath}/`, absPath: destPath });
      await copyTree(srcPath, destPath, collected, relPath);
      continue;
    }
    if (!item.isFile()) {
      fail(`Unsupported file type in companion package: ${relPath}`);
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
}

async function assemblePackage() {
  await requireRegularFile(
    adapterBundlePath,
    'Run `npm run build` before `node scripts/build-powertools-mod.mjs`.',
  );
  await requireRegularFile(licensePath, 'Root LICENSE file is required for registry submission.');

  await rm(packageDir, { recursive: true, force: true });
  const collected = [];

  await copyTree(sourceModDir, packageDir, collected);

  // Copy LICENSE at package root
  const destLicense = path.join(packageDir, 'LICENSE');
  await copyFile(licensePath, destLicense);
  const licenseInfo = await stat(destLicense);
  collected.push({
    type: 'file',
    path: 'LICENSE',
    absPath: destLicense,
    size: licenseInfo.size,
    mtime: licenseInfo.mtime,
  });

  // Copy bundled adapter.mjs into dist/adapter.mjs
  const destAdapter = path.join(packageDir, 'dist', 'adapter.mjs');
  await mkdir(path.dirname(destAdapter), { recursive: true });
  await copyFile(adapterBundlePath, destAdapter);
  const adapterInfo = await stat(destAdapter);
  collected.push({ type: 'dir', path: 'dist/', absPath: path.dirname(destAdapter) });
  collected.push({
    type: 'file',
    path: 'dist/adapter.mjs',
    absPath: destAdapter,
    size: adapterInfo.size,
    mtime: adapterInfo.mtime,
  });

  // Sort entries stably (directories and parents before children)
  collected.sort((a, b) => a.path.localeCompare(b.path));
  return collected;
}

async function validateCompanionPackage(collected) {
  for (const entry of collected) {
    const segments = entry.path.replace(/\/+$/, '').split('/');
    for (const segment of segments) {
      if (FORBIDDEN_SEGMENTS.has(segment) || segment.startsWith('.env.')) {
        fail(`Forbidden artifact in companion package: ${entry.path}`);
      }
    }
  }

  for (const required of REQUIRED_ZIP_ENTRIES) {
    if (!collected.some((e) => e.type === 'file' && e.path === required)) {
      fail(`Missing required companion package file: ${required}`);
    }
  }

  const pluginJsonPath = path.join(packageDir, 'plugin.json');
  const pluginStat = await requireRegularFile(pluginJsonPath);
  if (pluginStat.size > MANIFEST_MAX_BYTES) {
    fail(`plugin.json exceeds ${MANIFEST_MAX_BYTES} bytes (${pluginStat.size})`);
  }
  const pluginManifest = JSON.parse(await readFile(pluginJsonPath, 'utf8'));
  if (!MOD_ID_RE.test(pluginManifest?.name ?? '')) {
    fail(`plugin.json "name" must match ${MOD_ID_RE}: got "${pluginManifest?.name}"`);
  }
  if (pluginManifest.name !== MOD_ID) {
    fail(`plugin.json "name" ("${pluginManifest.name}") must equal directory "${MOD_ID}"`);
  }
  if (typeof pluginManifest.version !== 'string' || !pluginManifest.version.trim()) {
    fail('plugin.json must declare a non-empty version string.');
  }

  const adapterJsonPath = path.join(packageDir, 'subagent-adapter.json');
  const adapterStat = await requireRegularFile(adapterJsonPath);
  if (adapterStat.size > MANIFEST_MAX_BYTES) {
    fail(`subagent-adapter.json exceeds ${MANIFEST_MAX_BYTES} bytes (${adapterStat.size})`);
  }
  const adapterManifest = JSON.parse(await readFile(adapterJsonPath, 'utf8'));
  if (adapterManifest?.schemaVersion !== 1) {
    fail(`subagent-adapter.json schemaVersion must be 1, got ${adapterManifest?.schemaVersion}`);
  }
  const adapterId = typeof adapterManifest?.id === 'string' ? adapterManifest.id.trim() : '';
  if (!ADAPTER_ID_RE.test(adapterId) || RESERVED_ADAPTER_IDS.has(adapterId)) {
    fail(`Invalid or reserved subagent-adapter.json id: "${adapterId}"`);
  }
  if (adapterManifest?.runtime !== 'node') {
    fail(`subagent-adapter.json runtime must be "node", got "${adapterManifest?.runtime}"`);
  }
  const entry = typeof adapterManifest?.entry === 'string' ? adapterManifest.entry.trim() : '';
  if (
    !entry ||
    entry.startsWith('/') ||
    entry.includes('\\') ||
    entry.includes('..') ||
    !/\.(?:mjs|cjs|js)$/i.test(entry)
  ) {
    fail(`Invalid subagent-adapter.json entry path: "${entry}"`);
  }
  const entryAbs = path.join(packageDir, ...entry.replace(/^\.\//, '').split('/'));
  await requireRegularFile(entryAbs, `Declared subagent-adapter.json entry missing: ${entry}`);

  return { pluginManifest, adapterManifest };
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

async function buildZipArchive(entries) {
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
      if (deflated.length < data.length) {
        method = 8;
        payload = deflated;
      }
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
    centralHeader.writeUInt16LE(0x0314, 4);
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
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

async function verifyZipArchive(zipPath) {
  const buffer = await readFile(zipPath);
  let eocdPos = -1;
  const lowest = Math.max(0, buffer.length - 22 - 0xffff);
  for (let pos = buffer.length - 22; pos >= lowest; pos -= 1) {
    if (buffer.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buffer.length) {
        eocdPos = pos;
        break;
      }
    }
  }
  if (eocdPos < 0) fail('ZIP verification failed: EOCD not found.');

  const totalEntries = buffer.readUInt16LE(eocdPos + 10);
  const centralOffset = buffer.readUInt32LE(eocdPos + 16);
  const names = [];
  let cursor = centralOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compSize = buffer.readUInt32LE(cursor + 20);
    const uncompSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLen);
    names.push(name);

    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const payload = buffer.subarray(dataStart, dataStart + compSize);
    const content = method === 8 ? inflateRawSync(payload) : payload;
    if (content.length !== uncompSize) {
      fail(`ZIP verification failed: size mismatch for ${name}`);
    }
    if (crc32(content) !== crc) {
      fail(`ZIP verification failed: CRC32 mismatch for ${name}`);
    }
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  for (const required of REQUIRED_ZIP_ENTRIES) {
    if (!names.includes(required)) {
      fail(`ZIP verification failed: missing required entry ${required}`);
    }
  }

  return { names, bytes: buffer.length };
}

async function removeStaleArchives() {
  const items = await readdir(distDir, { withFileTypes: true });
  for (const item of items) {
    if (item.isFile() && item.name.startsWith(`${MOD_ID}-`) && item.name.endsWith('.zip')) {
      await rm(path.join(distDir, item.name), { force: true });
    }
  }
}

async function main() {
  const collected = await assemblePackage();
  const { pluginManifest, adapterManifest } = await validateCompanionPackage(collected);

  await removeStaleArchives();
  const zipPath = path.join(distDir, `${MOD_ID}-${pluginManifest.version}.zip`);
  const archive = await buildZipArchive(collected);
  await writeFile(zipPath, archive);
  const verification = await verifyZipArchive(zipPath);

  log(`Companion Mod directory: ${path.relative(rootDir, packageDir)}`);
  log(`Adapter ID: ${adapterManifest.id} -> ${adapterManifest.entry}`);
  log(`Archive verified: ${path.relative(rootDir, zipPath)} (${verification.names.length} entries, ${(verification.bytes / 1024).toFixed(1)} KiB)`);
}

main().catch((error) => {
  console.error(`[build:powertools] ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
