#!/usr/bin/env node
/**
 * Builds the Claude Code plugin package.
 *
 * Inputs:  claude-plugin/ (plugin sources), dist/server/index.mjs, dist/ui/commander.html, LICENSE
 * Outputs: dist/claude-plugin/, dist/agent-commander-claude-code-<version>.zip, .zip.sha256
 */
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertNoForbiddenArtifacts,
  collectTree,
  copyTree,
  validateSingleFileUi,
  validateSkillsDir,
  writeSha256File,
  writeZipArchive,
} from './lib/zip.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'dist');
const sourceDir = path.join(rootDir, 'claude-plugin');
const packageDir = path.join(distDir, 'claude-plugin');
const serverBundlePath = path.join(distDir, 'server', 'index.mjs');
const uiBundlePath = path.join(distDir, 'ui', 'commander.html');
const licensePath = path.join(rootDir, 'LICENSE');
const ARCHIVE_PREFIX = 'agent-commander-claude-code-';
const REQUIRED_ENTRIES = [
  '.claude-plugin/plugin.json',
  '.mcp.json',
  'assets/logo.svg',
  'skills/agent-commander/SKILL.md',
  'commands/commander.md',
  'scripts/install.mjs',
  'dist/server/index.mjs',
  'dist/ui/commander.html',
  'README.md',
  'LICENSE',
];

function log(message) {
  console.log(`[build:claude] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

async function requireFile(filePath, hint) {
  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      fail(`Missing build input: ${filePath}${hint ? `\n${hint}` : ''}`);
    }
    throw error;
  }
  if (!info.isFile()) fail(`Expected a file but found something else: ${filePath}`);
}

async function readJson(filePath, label) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') fail(`${label} is missing: ${filePath}`);
    throw error;
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (error) {
    fail(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function removeStaleArchives() {
  await mkdir(distDir, { recursive: true });
  const items = await readdir(distDir, { withFileTypes: true });
  for (const item of items) {
    if (
      item.isFile() &&
      item.name.startsWith(ARCHIVE_PREFIX) &&
      (item.name.endsWith('.zip') || item.name.endsWith('.zip.sha256'))
    ) {
      await rm(path.join(distDir, item.name), { force: true });
      log(`Removed stale archive: ${item.name}`);
    }
  }
}

async function validatePackage(entries, manifest) {
  const entrySet = new Set(entries.filter((entry) => entry.type === 'file').map((entry) => entry.path));
  for (const required of REQUIRED_ENTRIES) {
    if (!entrySet.has(required)) fail(`Missing required package file: ${required}`);
  }

  if (manifest?.name !== 'agent-commander') {
    fail(`.claude-plugin/plugin.json must declare "name": "agent-commander".`);
  }
  if (manifest?.displayName !== 'Agent Commander') {
    fail('.claude-plugin/plugin.json must declare "displayName": "Agent Commander".');
  }
  if (typeof manifest.version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(manifest.version)) {
    fail(`.claude-plugin/plugin.json has an unusable version: ${JSON.stringify(manifest.version)}.`);
  }
  if (typeof manifest.description !== 'string' || !manifest.description.trim()) {
    fail('.claude-plugin/plugin.json must declare a non-empty description.');
  }
  if (!manifest.author || typeof manifest.author.name !== 'string' || !manifest.author.name.trim()) {
    fail('.claude-plugin/plugin.json must declare author.name.');
  }
  for (const [key, expected] of [
    ['skills', './skills/'],
    ['commands', './commands/'],
    ['mcpServers', './.mcp.json'],
  ]) {
    if (manifest[key] !== expected) {
      fail(`.claude-plugin/plugin.json must declare "${key}": "${expected}" (got ${JSON.stringify(manifest[key])}).`);
    }
  }

  const mcpConfig = await readJson(path.join(packageDir, '.mcp.json'), '.mcp.json');
  const commander = mcpConfig?.mcpServers?.commander;
  if (!commander || typeof commander !== 'object' || Array.isArray(commander)) {
    fail('.mcp.json must declare mcpServers.commander.');
  }
  if (commander.command !== 'node') {
    fail('.mcp.json: mcpServers.commander.command must be "node".');
  }
  const expectedArgs = ['${CLAUDE_PLUGIN_ROOT}/dist/server/index.mjs', '--host=claude'];
  if (JSON.stringify(commander.args) !== JSON.stringify(expectedArgs)) {
    fail(`.mcp.json: mcpServers.commander.args must be ${JSON.stringify(expectedArgs)}.`);
  }
  if (commander.env?.NODE_USE_ENV_PROXY !== '0') {
    fail('.mcp.json: mcpServers.commander.env.NODE_USE_ENV_PROXY must be "0".');
  }

  const skills = await validateSkillsDir(path.join(packageDir, 'skills'));
  const uiHtml = await readFile(path.join(packageDir, 'dist', 'ui', 'commander.html'), 'utf8');
  validateSingleFileUi(uiHtml, { label: 'dist/ui/commander.html' });

  return { skills };
}

async function main() {
  await requireFile(
    serverBundlePath,
    'Run `npm run build` (scripts/build.mjs) before building the Claude Code plugin package.',
  );
  await requireFile(
    uiBundlePath,
    'Run `npm run build` (scripts/build.mjs) before building the Claude Code plugin package.',
  );
  await requireFile(licensePath, 'Root LICENSE file is required.');
  if (!existsSync(sourceDir)) fail(`Missing source directory: ${sourceDir}`);

  const manifest = await readJson(path.join(sourceDir, '.claude-plugin', 'plugin.json'), '.claude-plugin/plugin.json');
  await rm(packageDir, { recursive: true, force: true });
  await copyTree(sourceDir, packageDir, []);

  await mkdir(path.join(packageDir, 'dist', 'server'), { recursive: true });
  await mkdir(path.join(packageDir, 'dist', 'ui'), { recursive: true });
  await cp(serverBundlePath, path.join(packageDir, 'dist', 'server', 'index.mjs'));
  await cp(uiBundlePath, path.join(packageDir, 'dist', 'ui', 'commander.html'));
  await cp(licensePath, path.join(packageDir, 'LICENSE'));

  const entries = await collectTree(packageDir);
  assertNoForbiddenArtifacts(entries);
  const { skills } = await validatePackage(entries, manifest);

  await removeStaleArchives();
  const zipName = `${ARCHIVE_PREFIX}${manifest.version}.zip`;
  const zipPath = path.join(distDir, zipName);
  const verification = await writeZipArchive(zipPath, entries, { requiredEntries: REQUIRED_ENTRIES });
  const checksum = await writeSha256File(zipPath);

  const files = entries.filter((entry) => entry.type === 'file');
  const packagedBytes = files.reduce((total, entry) => total + (entry.size ?? 0), 0);
  log(
    `Package directory: ${path.relative(rootDir, packageDir)} (${files.length} files, ${(packagedBytes / 1024).toFixed(1)} KiB)`,
  );
  log(
    `Archive: ${path.relative(rootDir, zipPath)} (${verification.names.length} entries, ${(verification.bytes / 1024).toFixed(1)} KiB)`,
  );
  log(`Checksum: ${path.relative(rootDir, checksum.checksumPath)} (${checksum.sha256})`);
  log(`Validated: ${skills.length} skill(s), single-file UI, deterministic DFS ZIP entries`);
}

main().catch((error) => {
  console.error(`[build:claude] ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
