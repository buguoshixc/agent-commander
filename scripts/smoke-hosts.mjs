#!/usr/bin/env node
/**
 * End-to-end smoke verifier for the packaged Claude Code, Codex, and OpenCode plugins.
 *
 * For each host it:
 *  1. Exercises dist/<host>-plugin/scripts/install.mjs in an isolated temp directory:
 *     --dry-run, real install, idempotent re-install (preserving unrelated user config),
 *     and --uninstall (restoring unrelated config and preserving data directories).
 *  2. Launches dist/<host>-plugin/dist/server/index.mjs --host=<host> --data-dir=<temp>
 *     over MCP stdio and verifies the compact 10-tool surface, cross-host preset filtering,
 *     open_commander_panel() returning a Localhost Web Control Panel URL, and the panel's
 *     token-protected HTML/API endpoints.
 *
 * Requires `npm run build:release` (or the individual build:* scripts) first.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PANEL_BRIDGE_MARKER = '__AC_WEB_BRIDGE__';
const PROTOCOL_VERSION = '2025-06-18';
const UI_MIME_TYPE = 'text/html;profile=mcp-app';
const REQUEST_TIMEOUT_MS = 90_000;

const COMPACT_MODEL_TOOLS = [
  'list_agents',
  'dispatch_task',
  'wait_task',
  'manage_task',
  'dispatch_workflow',
  'wait_workflow',
  'manage_workflow',
  'manage_worktree',
  'resolve_approval',
  'open_commander_panel',
];

const HOSTS = [
  { host: 'claude', folder: 'claude-plugin' },
  { host: 'codex', folder: 'codex-plugin' },
  { host: 'opencode', folder: 'opencode-plugin' },
];

function log(message) {
  console.log(`[smoke:hosts] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

function assertTrue(condition, label, detail) {
  if (!condition) {
    fail(`${label}${detail ? ` (${detail})` : ''}`);
  }
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    fail(`${label}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
  }
}

function assertDeepEqual(actual, expected, label) {
  try {
    assert.deepStrictEqual(actual, expected);
  } catch (error) {
    fail(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function assertIncludes(text, needle, label) {
  assertTrue(
    typeof text === 'string' && text.includes(needle),
    label,
    `missing ${JSON.stringify(needle)}`,
  );
}

function assertNotIncludes(text, needle, label) {
  assertTrue(
    typeof text === 'string' && !text.includes(needle),
    label,
    `unexpected ${JSON.stringify(needle)}`,
  );
}

function countOccurrences(text, needle) {
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(needle, index)) >= 0) {
    count += 1;
    index += needle.length;
  }
  return count;
}

async function assertFileExists(filePath, label) {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    fail(`Missing ${label}: ${filePath}`);
  }
  assertTrue(info.isFile(), `${label} is a regular file`, filePath);
}

async function assertPathAbsent(targetPath, label) {
  if (existsSync(targetPath)) {
    fail(`Expected ${label} to be absent: ${targetPath}`);
  }
}

async function readTextFile(filePath, label) {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    fail(`Unable to read ${label}: ${filePath}`);
  }
}

async function readJsonFile(filePath, label) {
  const text = await readTextFile(filePath, label);
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`${label} is not valid JSON (${filePath}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

function httpCall(url, options = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.setTimeout(30_000, () => {
      req.destroy(new Error(`HTTP request timed out: ${url}`));
    });
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function parseJsonResponse(result, label) {
  try {
    return JSON.parse(result.text);
  } catch (error) {
    fail(
      `${label}: expected JSON response, received status=${result.status} body=${result.text.slice(0, 300)} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

function redactPanelUrl(value) {
  if (typeof value !== 'string') return String(value);
  try {
    const url = new URL(value);
    if (url.searchParams.has('token')) {
      url.searchParams.set('token', '<redacted>');
    }
    return url.toString();
  } catch {
    return '<invalid-url>';
  }
}

function sanitizedChildEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of [
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_PLUGIN_ROOT',
    'CLAUDE_PLUGIN_DATA',
    'CODEX_HOME',
    'CODEX_PLUGIN_ROOT',
    'OPENCODE_CONFIG_DIR',
    'XDG_CONFIG_HOME',
    'AGENT_COMMANDER_HOST',
    'AGENT_COMMANDER_WEB_UI',
    'AGENT_COMMANDER_NO_OPEN_BROWSER',
  ]) {
    delete env[key];
  }
  return { ...env, ...extra };
}

function runInstaller(hostSpec, args, label) {
  const installerPath = path.join(hostSpec.dir, 'scripts', 'install.mjs');
  if (!existsSync(installerPath)) {
    fail(
      `Missing packaged installer: ${installerPath}\nRun \`npm run build:release\` before \`npm run smoke:hosts\`.`,
    );
  }
  const result = spawnSync(process.execPath, [installerPath, ...args], {
    cwd: hostSpec.dir,
    env: sanitizedChildEnv(),
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.error) {
    fail(`${label}: installer failed to launch: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(
      `${label}: installer exited with ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
  return result;
}

async function testClaudeInstaller(hostSpec, tempRoot) {
  const configDir = path.join(tempRoot, 'claude-config');
  const claudeJsonPath = path.join(tempRoot, '.claude.json');
  const pluginDir = path.join(configDir, 'plugins', 'agent-commander');
  const skillDir = path.join(configDir, 'skills', 'agent-commander');
  const skillPath = path.join(skillDir, 'SKILL.md');
  const commandPath = path.join(configDir, 'commands', 'commander.md');
  const dataDir = path.join(configDir, 'plugins', 'data', 'agent-commander');
  const sentinelPath = path.join(dataDir, 'sentinel.json');
  const sentinelContent = '{"sentinel":"claude","keep":true}\n';

  const originalConfig = {
    theme: 'dark',
    mcpServers: {
      other: { command: 'echo', args: ['hello'] },
    },
    projects: {
      '/tmp/demo': { allowedTools: ['Read'] },
    },
  };
  const originalConfigText = `${JSON.stringify(originalConfig, null, 2)}\n`;

  await mkdir(dataDir, { recursive: true });
  await writeFile(claudeJsonPath, originalConfigText, 'utf8');
  await writeFile(sentinelPath, sentinelContent, 'utf8');

  const baseArgs = ['--config-dir', configDir, '--claude-json', claudeJsonPath];

  // --dry-run must not write anything.
  const dryRun = runInstaller(hostSpec, [...baseArgs, '--dry-run'], 'claude dry-run');
  assertTrue(/dry.?run/i.test(dryRun.stdout), 'claude dry-run reports dry-run');
  assertEqual(await readTextFile(claudeJsonPath, 'claude ~/.claude.json'), originalConfigText, 'dry-run preserves ~/.claude.json');
  await assertPathAbsent(pluginDir, 'claude plugin runtime dir after dry-run');
  await assertPathAbsent(skillPath, 'claude skill after dry-run');
  await assertPathAbsent(commandPath, 'claude command after dry-run');

  // Real install.
  const installResult = runInstaller(hostSpec, baseArgs, 'claude install');
  assertIncludes(installResult.stdout, 'claude --plugin-dir', 'claude install prints --plugin-dir hint');
  const config = await readJsonFile(claudeJsonPath, 'claude ~/.claude.json');
  const commander = config.mcpServers?.commander;
  assertTrue(Boolean(commander), 'claude install writes mcpServers.commander');
  assertEqual(commander.command, 'node', 'claude mcp command');
  assertTrue(Array.isArray(commander.args) && commander.args.length === 2, 'claude mcp args length');
  const expectedServerPath = path.join(pluginDir, 'dist', 'server', 'index.mjs');
  assertTrue(path.isAbsolute(commander.args[0]), 'claude mcp server path is absolute');
  assertEqual(path.resolve(commander.args[0]), path.resolve(expectedServerPath), 'claude mcp server path');
  assertEqual(commander.args[1], '--host=claude', 'claude mcp host arg');
  assertDeepEqual(commander.env, { NODE_USE_ENV_PROXY: '0' }, 'claude mcp env');
  assertDeepEqual(config.theme, originalConfig.theme, 'claude pre-existing top-level key preserved');
  assertDeepEqual(config.mcpServers.other, originalConfig.mcpServers.other, 'claude pre-existing MCP server preserved');
  assertDeepEqual(config.projects, originalConfig.projects, 'claude pre-existing projects key preserved');

  await assertFileExists(path.join(pluginDir, '.claude-plugin', 'plugin.json'), 'claude plugin manifest');
  await assertFileExists(expectedServerPath, 'claude plugin server bundle');
  await assertFileExists(path.join(pluginDir, 'dist', 'ui', 'commander.html'), 'claude plugin UI bundle');
  await assertFileExists(path.join(pluginDir, 'scripts', 'install.mjs'), 'claude installed installer');
  await assertFileExists(skillPath, 'claude installed SKILL.md');
  await assertFileExists(commandPath, 'claude installed commander.md');
  const skillText = await readTextFile(skillPath, 'claude skill');
  assertIncludes(skillText, 'name: agent-commander', 'claude skill frontmatter name');
  assertNotIncludes(skillText, 'antigravity-subagent', 'claude skill has no antigravity-subagent noise');
  assertNotIncludes(skillText, 'invoke_subagent', 'claude skill has no invoke_subagent noise');
  assertIncludes(await readTextFile(commandPath, 'claude command'), '/commander', 'claude command content');
  assertEqual(await readTextFile(sentinelPath, 'claude data sentinel'), sentinelContent, 'claude plugins/data sentinel untouched');

  // Idempotent re-install must preserve unrelated config and keep data intact.
  runInstaller(hostSpec, baseArgs, 'claude reinstall');
  const configAfterReinstall = await readJsonFile(claudeJsonPath, 'claude ~/.claude.json after reinstall');
  assertDeepEqual(configAfterReinstall, config, 'claude reinstall is idempotent');
  assertEqual(await readTextFile(sentinelPath, 'claude data sentinel after reinstall'), sentinelContent, 'claude reinstall preserves data');

  // Uninstall restores unrelated config and removes installed files.
  runInstaller(hostSpec, [...baseArgs, '--uninstall'], 'claude uninstall');
  const configAfterUninstall = await readJsonFile(claudeJsonPath, 'claude ~/.claude.json after uninstall');
  assertTrue(!configAfterUninstall.mcpServers?.commander, 'claude uninstall removes mcpServers.commander');
  assertDeepEqual(configAfterUninstall, originalConfig, 'claude uninstall preserves all unrelated keys');
  await assertPathAbsent(pluginDir, 'claude plugin runtime dir after uninstall');
  await assertPathAbsent(skillDir, 'claude skill dir after uninstall');
  await assertPathAbsent(commandPath, 'claude command after uninstall');
  await assertFileExists(sentinelPath, 'claude data sentinel after uninstall');
  assertEqual(await readTextFile(sentinelPath, 'claude data sentinel final'), sentinelContent, 'claude uninstall never touches plugins/data');

  // Project-scoped install/uninstall.
  const projectDir = path.join(tempRoot, 'claude-project');
  const projectMcpPath = path.join(projectDir, '.mcp.json');
  const projectSkillPath = path.join(projectDir, '.claude', 'skills', 'agent-commander', 'SKILL.md');
  const projectCommandPath = path.join(projectDir, '.claude', 'commands', 'commander.md');
  const projectRuntimeDir = path.join(projectDir, '.claude', 'plugins', 'agent-commander');
  await mkdir(projectDir, { recursive: true });
  const projectOriginalConfig = { mcpServers: { other: { command: 'echo' } } };
  await writeFile(projectMcpPath, `${JSON.stringify(projectOriginalConfig, null, 2)}\n`, 'utf8');

  runInstaller(hostSpec, ['--project', projectDir, '--dry-run'], 'claude project dry-run');
  await assertPathAbsent(projectSkillPath, 'claude project skill after dry-run');
  runInstaller(hostSpec, ['--project', projectDir], 'claude project install');
  const projectMcp = await readJsonFile(projectMcpPath, 'claude project .mcp.json');
  assertTrue(Boolean(projectMcp.mcpServers?.commander), 'claude project writes mcpServers.commander');
  assertDeepEqual(projectMcp.mcpServers.other, projectOriginalConfig.mcpServers.other, 'claude project preserves other MCP servers');
  assertEqual(
    path.resolve(projectMcp.mcpServers.commander.args[0]),
    path.resolve(path.join(projectRuntimeDir, 'dist', 'server', 'index.mjs')),
    'claude project MCP path',
  );
  assertEqual(projectMcp.mcpServers.commander.args[1], '--host=claude', 'claude project MCP host arg');
  await assertFileExists(projectSkillPath, 'claude project skill');
  await assertFileExists(projectCommandPath, 'claude project command');
  await assertFileExists(path.join(projectRuntimeDir, 'dist', 'server', 'index.mjs'), 'claude project server bundle');

  runInstaller(hostSpec, ['--project', projectDir, '--uninstall'], 'claude project uninstall');
  const projectMcpAfter = await readJsonFile(projectMcpPath, 'claude project .mcp.json after uninstall');
  assertTrue(!projectMcpAfter.mcpServers?.commander, 'claude project uninstall removes commander');
  assertDeepEqual(projectMcpAfter.mcpServers.other, projectOriginalConfig.mcpServers.other, 'claude project uninstall preserves other MCP servers');
  await assertPathAbsent(projectRuntimeDir, 'claude project runtime dir after uninstall');
  await assertPathAbsent(projectSkillPath, 'claude project skill after uninstall');
  await assertPathAbsent(projectCommandPath, 'claude project command after uninstall');
}

async function testCodexInstaller(hostSpec, tempRoot) {
  const codexHome = path.join(tempRoot, 'codex-home');
  const configPath = path.join(codexHome, 'config.toml');
  const pluginDir = path.join(codexHome, 'plugins', 'agent-commander');
  const skillDir = path.join(codexHome, 'skills', 'agent-commander');
  const skillPath = path.join(skillDir, 'SKILL.md');
  const dataDir = path.join(codexHome, 'plugins', 'data', 'agent-commander');
  const sentinelPath = path.join(dataDir, 'sentinel.json');
  const sentinelContent = '{"sentinel":"codex","keep":true}\n';

  const originalToml = `# User Codex config
model = "gpt-5"
approval_policy = "on-request"
notes = """keep
these lines"""

[profiles.fast]
# keep profile comment
model = "o3"

[mcp_servers.other]
command = "other-cmd"
args = ["x"]
`;

  await mkdir(dataDir, { recursive: true });
  await writeFile(configPath, originalToml, 'utf8');
  await writeFile(sentinelPath, sentinelContent, 'utf8');

  const baseArgs = ['--codex-home', codexHome];

  // --dry-run must not write anything.
  const dryRun = runInstaller(hostSpec, [...baseArgs, '--dry-run'], 'codex dry-run');
  assertTrue(/dry.?run/i.test(dryRun.stdout), 'codex dry-run reports dry-run');
  assertEqual(await readTextFile(configPath, 'codex config.toml'), originalToml, 'codex dry-run preserves config.toml');
  await assertPathAbsent(pluginDir, 'codex plugin runtime dir after dry-run');
  await assertPathAbsent(skillPath, 'codex skill after dry-run');

  // Real install.
  runInstaller(hostSpec, baseArgs, 'codex install');
  const configText = await readTextFile(configPath, 'codex config.toml');
  assertIncludes(configText, '[mcp_servers.commander]', 'codex config has commander section');
  assertIncludes(configText, '[mcp_servers.commander.env]', 'codex config has commander env section');
  assertIncludes(configText, 'command = "node"', 'codex config command');
  assertIncludes(configText, 'startup_timeout_sec = 30', 'codex config startup timeout');
  assertIncludes(configText, 'tool_timeout_sec = 180', 'codex config tool timeout');
  assertIncludes(configText, 'NODE_USE_ENV_PROXY = "0"', 'codex config env');
  assertIncludes(configText, '"--host=codex"', 'codex config host arg');

  const expectedForwardServer = path
    .resolve(pluginDir, 'dist', 'server', 'index.mjs')
    .replace(/\\/g, '/');
  const argsLine = configText
    .split(/\r?\n/)
    .find((line) => line.trim().startsWith('args = ') && line.includes('--host=codex'));
  assertTrue(Boolean(argsLine), 'codex config has args line');
  assertIncludes(argsLine, JSON.stringify(expectedForwardServer), 'codex config args use forward-slash absolute server path');
  assertTrue(!argsLine.includes('\\'), 'codex config args line has no backslash escapes', argsLine);

  assertIncludes(configText, '# User Codex config', 'codex config preserves top comment');
  assertIncludes(configText, 'model = "gpt-5"', 'codex config preserves top-level key');
  assertIncludes(configText, 'approval_policy = "on-request"', 'codex config preserves top-level approval_policy');
  assertIncludes(configText, 'notes = """keep', 'codex config preserves multiline string');
  assertIncludes(configText, 'these lines"""', 'codex config preserves multiline string end');
  assertIncludes(configText, '[profiles.fast]', 'codex config preserves other section');
  assertIncludes(configText, '# keep profile comment', 'codex config preserves section comment');
  assertIncludes(configText, 'model = "o3"', 'codex config preserves other section key');
  assertIncludes(configText, '[mcp_servers.other]', 'codex config preserves other MCP section');
  assertIncludes(configText, 'command = "other-cmd"', 'codex config preserves other MCP command');
  assertEqual(countOccurrences(configText, '[mcp_servers.commander]'), 1, 'codex config has one commander section');
  assertEqual(countOccurrences(configText, '[mcp_servers.commander.env]'), 1, 'codex config has one commander env section');

  await assertFileExists(path.join(pluginDir, '.codex-plugin', 'plugin.json'), 'codex plugin manifest');
  await assertFileExists(path.join(pluginDir, 'dist', 'server', 'index.mjs'), 'codex plugin server bundle');
  await assertFileExists(path.join(pluginDir, 'dist', 'ui', 'commander.html'), 'codex plugin UI bundle');
  await assertFileExists(skillPath, 'codex installed SKILL.md');
  const skillText = await readTextFile(skillPath, 'codex skill');
  assertIncludes(skillText, 'name: agent-commander', 'codex skill frontmatter name');
  assertNotIncludes(skillText, 'antigravity-subagent', 'codex skill has no antigravity-subagent noise');
  assertNotIncludes(skillText, 'invoke_subagent', 'codex skill has no invoke_subagent noise');
  assertEqual(await readTextFile(sentinelPath, 'codex data sentinel'), sentinelContent, 'codex plugins/data sentinel untouched');

  // Idempotent re-install.
  runInstaller(hostSpec, baseArgs, 'codex reinstall');
  const configTextAfterReinstall = await readTextFile(configPath, 'codex config.toml after reinstall');
  assertEqual(configTextAfterReinstall, configText, 'codex reinstall is idempotent');
  assertEqual(countOccurrences(configTextAfterReinstall, '[mcp_servers.commander]'), 1, 'codex reinstall keeps one commander section');
  assertEqual(await readTextFile(sentinelPath, 'codex data sentinel after reinstall'), sentinelContent, 'codex reinstall preserves data');

  // Uninstall restores comments/top-level/other sections and removes installed files.
  runInstaller(hostSpec, [...baseArgs, '--uninstall'], 'codex uninstall');
  const configAfterUninstall = await readTextFile(configPath, 'codex config.toml after uninstall');
  assertTrue(!configAfterUninstall.includes('[mcp_servers.commander'), 'codex uninstall removes commander sections');
  assertEqual(configAfterUninstall, originalToml, 'codex uninstall restores original config.toml');
  await assertPathAbsent(pluginDir, 'codex plugin runtime dir after uninstall');
  await assertPathAbsent(skillDir, 'codex skill dir after uninstall');
  await assertFileExists(sentinelPath, 'codex data sentinel after uninstall');
  assertEqual(await readTextFile(sentinelPath, 'codex data sentinel final'), sentinelContent, 'codex uninstall never touches plugins/data');
}

async function testOpenCodeInstaller(hostSpec, tempRoot) {
  const configDir = path.join(tempRoot, 'opencode-config');
  const configPath = path.join(configDir, 'opencode.json');
  const pluginDir = path.join(configDir, 'plugins', 'agent-commander');
  const skillDir = path.join(configDir, 'skills', 'agent-commander');
  const skillPath = path.join(skillDir, 'SKILL.md');
  const commandPath = path.join(configDir, 'commands', 'commander.md');
  const dataDir = path.join(configDir, 'plugin-data', 'agent-commander');
  const sentinelPath = path.join(dataDir, 'sentinel.json');
  const sentinelContent = '{"sentinel":"opencode","keep":true}\n';

  const originalJsonc = `{
  // user comment outside strings must be ignored while parsing
  "$schema": "https://opencode.ai/config.json",
  "model": "openai/gpt-5",
  "theme": "dark",
  "note": "keep // this slashes inside a string",
  "mcp": {
    "servers": {
      "other": {
        "type": "local",
        "command": ["echo", "hi"],
      },
    },
  },
}
`;
  const originalConfig = {
    $schema: 'https://opencode.ai/config.json',
    model: 'openai/gpt-5',
    theme: 'dark',
    note: 'keep // this slashes inside a string',
    mcp: {
      servers: {
        other: {
          type: 'local',
          command: ['echo', 'hi'],
        },
      },
    },
  };

  await mkdir(dataDir, { recursive: true });
  await writeFile(configPath, originalJsonc, 'utf8');
  await writeFile(sentinelPath, sentinelContent, 'utf8');

  const baseArgs = ['--config-dir', configDir];

  // --dry-run must not write anything.
  const dryRun = runInstaller(hostSpec, [...baseArgs, '--dry-run'], 'opencode dry-run');
  assertTrue(/dry.?run/i.test(dryRun.stdout), 'opencode dry-run reports dry-run');
  assertEqual(await readTextFile(configPath, 'opencode opencode.json'), originalJsonc, 'opencode dry-run preserves opencode.json');
  await assertPathAbsent(pluginDir, 'opencode plugin runtime dir after dry-run');
  await assertPathAbsent(skillPath, 'opencode skill after dry-run');
  await assertPathAbsent(commandPath, 'opencode command after dry-run');

  // Real install.
  runInstaller(hostSpec, baseArgs, 'opencode install');
  const config = await readJsonFile(configPath, 'opencode opencode.json');
  const entry = config.mcp?.servers?.commander;
  assertTrue(Boolean(entry), 'opencode install writes mcp.servers.commander');
  assertEqual(entry.type, 'local', 'opencode mcp type');
  assertTrue(Array.isArray(entry.command) && entry.command.length === 3, 'opencode mcp command length');
  assertEqual(entry.command[0], 'node', 'opencode mcp command executable');
  const expectedServerPath = path.join(pluginDir, 'dist', 'server', 'index.mjs');
  assertEqual(path.resolve(entry.command[1]), path.resolve(expectedServerPath), 'opencode mcp server path');
  assertEqual(entry.command[2], '--host=opencode', 'opencode mcp host arg');
  assertDeepEqual(entry.environment, { NODE_USE_ENV_PROXY: '0' }, 'opencode mcp environment');
  assertEqual(entry.disabled, false, 'opencode mcp disabled flag');
  assertDeepEqual(entry.timeout, { startup: 30000, execution: 180000 }, 'opencode mcp v2 timeout');
  assertTrue(!('enabled' in entry), 'opencode v2 entry has no legacy enabled flag');
  assertDeepEqual(config.$schema, originalConfig.$schema, 'opencode preserves $schema');
  assertDeepEqual(config.model, originalConfig.model, 'opencode preserves model');
  assertDeepEqual(config.theme, originalConfig.theme, 'opencode preserves theme');
  assertDeepEqual(config.note, originalConfig.note, 'opencode preserves string containing slashes');
  assertDeepEqual(config.mcp.servers.other, originalConfig.mcp.servers.other, 'opencode preserves other MCP server');

  await assertFileExists(path.join(pluginDir, 'opencode-plugin.json'), 'opencode plugin manifest');
  await assertFileExists(expectedServerPath, 'opencode plugin server bundle');
  await assertFileExists(path.join(pluginDir, 'dist', 'ui', 'commander.html'), 'opencode plugin UI bundle');
  await assertFileExists(skillPath, 'opencode installed SKILL.md');
  await assertFileExists(commandPath, 'opencode installed commander.md');
  const skillText = await readTextFile(skillPath, 'opencode skill');
  assertIncludes(skillText, 'name: agent-commander', 'opencode skill frontmatter name');
  assertNotIncludes(skillText, 'antigravity-subagent', 'opencode skill has no antigravity-subagent noise');
  assertNotIncludes(skillText, 'invoke_subagent', 'opencode skill has no invoke_subagent noise');
  const commandText = await readTextFile(commandPath, 'opencode command');
  assertIncludes(commandText, 'description:', 'opencode command frontmatter description');
  assertIncludes(commandText, '$ARGUMENTS', 'opencode command uses $ARGUMENTS');
  assertEqual(await readTextFile(sentinelPath, 'opencode data sentinel'), sentinelContent, 'opencode plugin-data sentinel untouched');

  // Idempotent re-install.
  runInstaller(hostSpec, baseArgs, 'opencode reinstall');
  const configAfterReinstall = await readJsonFile(configPath, 'opencode opencode.json after reinstall');
  assertDeepEqual(configAfterReinstall, config, 'opencode reinstall is idempotent');
  assertEqual(await readTextFile(sentinelPath, 'opencode data sentinel after reinstall'), sentinelContent, 'opencode reinstall preserves data');

  // Uninstall restores unrelated config and removes installed files.
  runInstaller(hostSpec, [...baseArgs, '--uninstall'], 'opencode uninstall');
  const configAfterUninstall = await readJsonFile(configPath, 'opencode opencode.json after uninstall');
  assertTrue(!configAfterUninstall.mcp?.servers?.commander, 'opencode uninstall removes mcp.servers.commander');
  assertTrue(!configAfterUninstall.mcp?.commander, 'opencode uninstall removes legacy mcp.commander');
  assertDeepEqual(configAfterUninstall, originalConfig, 'opencode uninstall preserves all unrelated keys');
  await assertPathAbsent(pluginDir, 'opencode plugin runtime dir after uninstall');
  await assertPathAbsent(skillDir, 'opencode skill dir after uninstall');
  await assertPathAbsent(commandPath, 'opencode command after uninstall');
  await assertFileExists(sentinelPath, 'opencode data sentinel after uninstall');
  assertEqual(await readTextFile(sentinelPath, 'opencode data sentinel final'), sentinelContent, 'opencode uninstall never touches plugin-data');

  // Legacy OpenCode v1 schema.
  const legacyDir = path.join(tempRoot, 'opencode-legacy');
  const legacyConfigPath = path.join(legacyDir, 'opencode.json');
  runInstaller(hostSpec, ['--config-dir', legacyDir, '--legacy-schema'], 'opencode legacy install');
  const legacyConfig = await readJsonFile(legacyConfigPath, 'opencode legacy opencode.json');
  const legacyEntry = legacyConfig.mcp?.commander;
  assertTrue(Boolean(legacyEntry), 'opencode legacy install writes flat mcp.commander');
  assertEqual(legacyEntry.type, 'local', 'opencode legacy type');
  assertEqual(legacyEntry.enabled, true, 'opencode legacy enabled flag');
  assertEqual(legacyEntry.timeout, 180000, 'opencode legacy numeric timeout');
  assertEqual(legacyEntry.command[2], '--host=opencode', 'opencode legacy host arg');
  assertDeepEqual(legacyEntry.environment, { NODE_USE_ENV_PROXY: '0' }, 'opencode legacy environment');
  assertTrue(!legacyConfig.mcp?.servers, 'opencode legacy schema does not write mcp.servers');
  runInstaller(hostSpec, ['--config-dir', legacyDir, '--uninstall'], 'opencode legacy uninstall');
  const legacyAfterUninstall = await readJsonFile(legacyConfigPath, 'opencode legacy opencode.json after uninstall');
  assertTrue(!legacyAfterUninstall.mcp?.commander, 'opencode legacy uninstall removes mcp.commander');

  // Project-scoped install/uninstall.
  const projectDir = path.join(tempRoot, 'opencode-project');
  const projectConfigPath = path.join(projectDir, 'opencode.json');
  const projectSkillPath = path.join(projectDir, '.opencode', 'skills', 'agent-commander', 'SKILL.md');
  const projectCommandPath = path.join(projectDir, '.opencode', 'commands', 'commander.md');
  const projectRuntimeDir = path.join(projectDir, '.opencode', 'plugins', 'agent-commander');
  await mkdir(projectDir, { recursive: true });
  await writeFile(projectConfigPath, '{\n  // project config\n  "theme": "dark",\n}\n', 'utf8');

  runInstaller(hostSpec, ['--project', projectDir, '--dry-run'], 'opencode project dry-run');
  await assertPathAbsent(projectSkillPath, 'opencode project skill after dry-run');
  await assertPathAbsent(projectRuntimeDir, 'opencode project runtime after dry-run');
  runInstaller(hostSpec, ['--project', projectDir], 'opencode project install');
  const projectConfig = await readJsonFile(projectConfigPath, 'opencode project opencode.json');
  assertEqual(projectConfig.theme, 'dark', 'opencode project preserves unrelated key');
  const projectEntry = projectConfig.mcp?.servers?.commander;
  assertTrue(Boolean(projectEntry), 'opencode project writes mcp.servers.commander');
  assertEqual(
    path.resolve(projectEntry.command[1]),
    path.resolve(path.join(projectRuntimeDir, 'dist', 'server', 'index.mjs')),
    'opencode project MCP path',
  );
  assertEqual(projectEntry.command[2], '--host=opencode', 'opencode project host arg');
  await assertFileExists(projectSkillPath, 'opencode project skill');
  await assertFileExists(projectCommandPath, 'opencode project command');
  await assertFileExists(path.join(projectRuntimeDir, 'dist', 'server', 'index.mjs'), 'opencode project server bundle');

  runInstaller(hostSpec, ['--project', projectDir, '--uninstall'], 'opencode project uninstall');
  const projectConfigAfter = await readJsonFile(projectConfigPath, 'opencode project opencode.json after uninstall');
  assertEqual(projectConfigAfter.theme, 'dark', 'opencode project uninstall preserves unrelated key');
  assertTrue(!projectConfigAfter.mcp?.servers?.commander, 'opencode project uninstall removes commander');
  await assertPathAbsent(projectRuntimeDir, 'opencode project runtime dir after uninstall');
  await assertPathAbsent(projectSkillPath, 'opencode project skill after uninstall');
  await assertPathAbsent(projectCommandPath, 'opencode project command after uninstall');
}

class StdioRpcClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
    this.exitError = undefined;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.handleStdout(chunk));
    child.stdin.on('error', () => undefined);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-20_000);
    });
    child.on('error', (error) => this.failAll(error));
    child.on('exit', (code, signal) => {
      this.failAll(new Error(`MCP server exited unexpectedly (code=${code}, signal=${signal})`));
    });
  }

  failAll(error) {
    this.exitError ??= error;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  handleStdout(chunk) {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      newlineIndex = this.buffer.indexOf('\n');
      if (line) this.handleLine(line);
    }
  }

  handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;

    if (typeof message.method === 'string' && message.id !== undefined) {
      this.send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `Unsupported client method: ${message.method}` },
      });
      return;
    }
    if (message.id === undefined) return;

    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      entry.reject(new Error(`${entry.method} failed: ${message.error.message} (code ${message.error.code})`));
    } else {
      entry.resolve(message.result);
    }
  }

  send(payload) {
    if (this.exitError) throw this.exitError;
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    child.stdin.end();
  } catch {
    // stdin may already be closed
  }
  const killTimer = setTimeout(() => {
    try {
      child.kill();
    } catch {
      // already gone
    }
  }, 3_000);
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 6_000))]);
  clearTimeout(killTimer);
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}

function responseText(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  return blocks
    .map((block) =>
      block && typeof block === 'object' && typeof block.text === 'string' ? block.text : '',
    )
    .join('\n');
}

async function testPackagedServer(hostSpec, tempRoot) {
  const serverPath = path.join(hostSpec.dir, 'dist', 'server', 'index.mjs');
  if (!existsSync(serverPath)) {
    fail(
      `Missing packaged server: ${serverPath}\nRun \`npm run build:release\` before \`npm run smoke:hosts\`.`,
    );
  }
  const dataDir = path.join(tempRoot, `server-data-${hostSpec.host}`);
  await mkdir(dataDir, { recursive: true });

  log(`Launching ${path.relative(rootDir, serverPath)} --host=${hostSpec.host} --data-dir=${dataDir}`);
  const child = spawn(
    process.execPath,
    [serverPath, `--host=${hostSpec.host}`, `--data-dir=${dataDir}`],
    {
      cwd: hostSpec.dir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: sanitizedChildEnv({
        AGENT_COMMANDER_NO_OPEN_BROWSER: '1',
        NODE_USE_ENV_PROXY: '0',
      }),
    },
  );
  const client = new StdioRpcClient(child);
  let panelUrlForLog = '';

  try {
    const initialize = await client.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {
        extensions: {
          'io.modelcontextprotocol/ui': { mimeTypes: [UI_MIME_TYPE] },
        },
      },
      clientInfo: { name: `agent-commander-${hostSpec.host}-smoke`, version: '0.1.0' },
    });
    assertTrue(typeof initialize?.protocolVersion === 'string', 'initialize returns a protocolVersion');
    assertEqual(initialize?.serverInfo?.name, 'agent-commander', 'initialize serverInfo.name');
    client.notify('notifications/initialized');
    log(`  [ok] initialize (protocol ${initialize.protocolVersion})`);

    const toolsResult = await client.request('tools/list', {});
    const tools = Array.isArray(toolsResult?.tools) ? toolsResult.tools : [];
    const toolsByName = new Map(tools.map((tool) => [tool?.name, tool]));
    const modelVisibleNames = tools
      .filter((tool) => {
        const visibility = tool?._meta?.ui?.visibility;
        return !(Array.isArray(visibility) && visibility.includes('app'));
      })
      .map((tool) => tool?.name);
    assertEqual(modelVisibleNames.length, 10, 'tools/list exposes 10 compact model-visible tools');
    assertDeepEqual(
      [...modelVisibleNames].sort(),
      [...COMPACT_MODEL_TOOLS].sort(),
      'tools/list compact model-visible tool names',
    );
    const appStateTool = toolsByName.get('app_get_state');
    assertTrue(Boolean(appStateTool), 'tools/list exposes app_get_state for the Web Control Panel');
    assertDeepEqual(
      appStateTool?._meta?.ui?.visibility,
      ['app'],
      'app_get_state is app-only',
    );
    log(`  [ok] tools/list (${modelVisibleNames.length} compact tools + app-only tools)`);

    // list_agents: antigravity-subagent must not be listed as available/installed on this host.
    const listAgents = await client.request('tools/call', {
      name: 'list_agents',
      arguments: {},
    });
    assertTrue(!listAgents?.isError, 'list_agents call succeeds');
    const listStructured = listAgents?.structuredContent ?? {};
    const availableAgents = Array.isArray(listStructured.agents) ? listStructured.agents : [];
    assertTrue(
      !availableAgents.some((agent) => agent?.id === 'antigravity-subagent'),
      'list_agents does not list antigravity-subagent as available',
    );
    assertNotIncludes(
      responseText(listAgents),
      '- antigravity-subagent',
      'list_agents text does not list antigravity-subagent',
    );

    const listAllAgents = await client.request('tools/call', {
      name: 'list_agents',
      arguments: { includeUnavailable: true },
    });
    assertTrue(!listAllAgents?.isError, 'list_agents includeUnavailable call succeeds');
    const allAgents = Array.isArray(listAllAgents?.structuredContent?.agents)
      ? listAllAgents.structuredContent.agents
      : [];
    const hostPreset = allAgents.find((agent) => agent?.id === 'antigravity-subagent');
    if (hostPreset) {
      assertTrue(hostPreset.installed !== true, 'antigravity-subagent is not installed on this host');
      assertTrue(hostPreset.connected !== true, 'antigravity-subagent is not connected on this host');
    }
    log(
      `  [ok] list_agents (available=${availableAgents.length}, unavailableCount=${listStructured.unavailableCount})`,
    );

    // open_commander_panel starts the Localhost Web Control Panel and returns panelUrl.
    const panelCall = await client.request('tools/call', {
      name: 'open_commander_panel',
      arguments: { tab: 'workers' },
    });
    assertTrue(
      !panelCall?.isError,
      'open_commander_panel call succeeds',
      JSON.stringify(panelCall?.content ?? null).slice(0, 300),
    );
    const panelStructured = panelCall?.structuredContent ?? {};
    const panelUrl = panelStructured.panelUrl;
    assertTrue(
      typeof panelUrl === 'string' && panelUrl.startsWith('http://127.0.0.1:'),
      'open_commander_panel returns structuredContent.panelUrl on 127.0.0.1',
      redactPanelUrl(panelUrl),
    );
    assertEqual(panelStructured.hostPlatform, hostSpec.host, 'open_commander_panel hostPlatform');
    const parsedUrl = new URL(panelUrl);
    panelUrlForLog = redactPanelUrl(panelUrl);
    const token = parsedUrl.searchParams.get('token') ?? '';
    assertTrue(token.length > 0, 'panelUrl carries a token query parameter');

    // GET panelUrl -> 200 HTML containing the injected bridge payload.
    const panelGet = await httpCall(panelUrl);
    assertEqual(panelGet.status, 200, 'GET panelUrl status');
    assertTrue(
      String(panelGet.headers['content-type'] ?? '').includes('text/html'),
      'GET panelUrl content-type is HTML',
      String(panelGet.headers['content-type']),
    );
    assertIncludes(panelGet.text, PANEL_BRIDGE_MARKER, 'panel HTML contains __AC_WEB_BRIDGE__');
    assertIncludes(panelGet.text, token, 'panel HTML embeds the session token');

    // GET without token -> 403.
    const noTokenGet = await httpCall(`${parsedUrl.origin}/`);
    assertEqual(noTokenGet.status, 403, 'GET panel without token returns 403');

    const apiUrl = `${parsedUrl.origin}/api/tool`;
    const validHeaders = {
      'Content-Type': 'application/json',
      'X-AC-Token': token,
      Origin: parsedUrl.origin,
    };

    // POST /api/tool with valid token + app_get_state -> 200 JSON with settings.
    const statePost = await httpCall(apiUrl, {
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ name: 'app_get_state', arguments: {} }),
    });
    assertEqual(statePost.status, 200, 'POST /api/tool app_get_state status');
    const stateBody = parseJsonResponse(statePost, 'POST /api/tool app_get_state');
    assertTrue(
      Boolean(stateBody?.structuredContent?.settings),
      'POST /api/tool app_get_state returns structuredContent.settings',
      JSON.stringify(stateBody).slice(0, 300),
    );

    // POST /api/tool with a bad token -> 403.
    const badTokenPost = await httpCall(apiUrl, {
      method: 'POST',
      headers: { ...validHeaders, 'X-AC-Token': '0'.repeat(64) },
      body: JSON.stringify({ name: 'app_get_state', arguments: {} }),
    });
    assertEqual(badTokenPost.status, 403, 'POST /api/tool with bad token returns 403');

    // POST /api/tool with non-app_* tool -> 403.
    const nonAppPost = await httpCall(apiUrl, {
      method: 'POST',
      headers: validHeaders,
      body: JSON.stringify({ name: 'list_agents', arguments: {} }),
    });
    assertEqual(nonAppPost.status, 403, 'POST /api/tool with non-app_* tool returns 403');

    log(`  [ok] Localhost Web Control Panel (${panelUrlForLog})`);
    log(`  [ok] GET panel=200 HTML, GET without token=403, POST app_get_state=200, bad token=403, non-app tool=403`);
  } catch (error) {
    const stderr = client?.stderr?.trim();
    if (stderr) {
      console.error(`[smoke:hosts] ${hostSpec.host} server stderr:\n${stderr}`);
    }
    throw error;
  } finally {
    await stopChild(child);
  }
}

async function main() {
  for (const spec of HOSTS) {
    spec.dir = path.join(rootDir, 'dist', spec.folder);
    if (!existsSync(spec.dir)) {
      fail(
        `Missing packaged plugin directory: ${spec.dir}\nRun \`npm run build:release\` before \`npm run smoke:hosts\`.`,
      );
    }
  }

  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'ac-hosts-smoke-'));
  try {
    for (const spec of HOSTS) {
      log(`=== ${spec.host} ===`);
      log('1) installer lifecycle (--dry-run -> install -> idempotent reinstall -> --uninstall)');
      if (spec.host === 'claude') {
        await testClaudeInstaller(spec, tempRoot);
      } else if (spec.host === 'codex') {
        await testCodexInstaller(spec, tempRoot);
      } else {
        await testOpenCodeInstaller(spec, tempRoot);
      }
      log('  [ok] installer lifecycle');
      log('2) packaged MCP server + Localhost Web Control Panel');
      await testPackagedServer(spec, tempRoot);
    }
    log('ALL HOST SMOKE TESTS PASSED');
  } finally {
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
      () => undefined,
    );
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(`[smoke:hosts] SMOKE TEST FAILED: ${message}`);
  process.exit(1);
});
