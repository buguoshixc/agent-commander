import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AdapterRegistry } from '../src/server/adapters/registry.js';
import { resolveDefaultDataDir } from '../src/server/config/store.js';
import type { ConfigStore } from '../src/server/config/store.js';
import { createCommanderMcpServer, PANEL_URI } from '../src/server/mcp/server.js';
import type { TaskManager } from '../src/server/tasks/manager.js';
import type { DashboardState } from '../src/shared/types.js';

const FIXED_HOME = path.join(os.tmpdir(), 'ac-qoder-home-fixture');
const PLAIN_MODULE_DIR = path.join(FIXED_HOME, 'dist', 'server');
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeDashboardState(): DashboardState {
  return {
    settings: {
      commanderEnabled: true,
      defaultPermission: 'workspace-write',
      defaultAgentId: 'dsh',
      autoWorktree: true,
      defaultWaitMs: 120000,
      agents: [],
    },
    agents: [],
    tasks: [],
    pendingApprovals: [],
    serverTime: 0,
  };
}

describe('resolveDefaultDataDir', () => {
  it('keeps zero-argument calls working', () => {
    const resolved = resolveDefaultDataDir();
    expect(typeof resolved).toBe('string');
    expect(resolved.length).toBeGreaterThan(0);
    expect(path.isAbsolute(resolved)).toBe(true);
  });

  it('prefers AGENT_COMMANDER_DATA_DIR over host-provided plugin dirs', () => {
    const explicit = path.join(os.tmpdir(), 'ac-explicit-data');
    const resolved = resolveDefaultDataDir({
      env: {
        AGENT_COMMANDER_DATA_DIR: explicit,
        PLUGIN_DATA: path.join(os.tmpdir(), 'ac-antigravity-plugin-data'),
        QODER_PLUGIN_DATA: path.join(os.tmpdir(), 'ac-qoder-plugin-data'),
      },
      homeDir: FIXED_HOME,
      moduleDir: PLAIN_MODULE_DIR,
    });
    expect(resolved).toBe(path.resolve(explicit));
  });

  it('uses PLUGIN_DATA when launched by Antigravity', () => {
    const pluginData = path.join(os.tmpdir(), 'ac-antigravity-plugin-data');
    const resolved = resolveDefaultDataDir({
      env: { PLUGIN_DATA: pluginData },
      homeDir: FIXED_HOME,
      moduleDir: PLAIN_MODULE_DIR,
    });
    expect(resolved).toBe(path.resolve(pluginData));
  });

  it('uses QODER_PLUGIN_DATA when only the Qoder variable is injected', () => {
    const qoderPluginData = path.join(os.tmpdir(), 'ac-qoder-plugin-data');
    const resolved = resolveDefaultDataDir({
      env: { QODER_PLUGIN_DATA: qoderPluginData },
      homeDir: FIXED_HOME,
      moduleDir: PLAIN_MODULE_DIR,
    });
    expect(resolved).toBe(path.resolve(qoderPluginData));
  });

  it('treats unexpanded ${PLUGIN_DATA} templates as unset and falls back to Antigravity defaults', () => {
    const resolved = resolveDefaultDataDir({
      env: {
        PLUGIN_DATA: '${PLUGIN_DATA}',
        QODER_PLUGIN_DATA: '${QODER_PLUGIN_DATA}',
      },
      homeDir: FIXED_HOME,
      moduleDir: PLAIN_MODULE_DIR,
    });
    expect(resolved).toBe(
      path.join(FIXED_HOME, '.gemini', 'config', 'plugin-data', 'agent-commander'),
    );
  });

  it('defaults to the Antigravity plugin-data directory', () => {
    const resolved = resolveDefaultDataDir({
      env: {},
      homeDir: FIXED_HOME,
      moduleDir: PLAIN_MODULE_DIR,
    });
    expect(resolved).toBe(
      path.join(FIXED_HOME, '.gemini', 'config', 'plugin-data', 'agent-commander'),
    );
  });

  it('resolves under QODER_CONFIG_DIR when hostHint is qoder', () => {
    const qoderConfigDir = path.join(os.tmpdir(), 'qoder-config');
    const resolved = resolveDefaultDataDir({
      hostHint: 'qoder',
      env: { QODER_CONFIG_DIR: qoderConfigDir },
      homeDir: FIXED_HOME,
      moduleDir: PLAIN_MODULE_DIR,
    });
    expect(resolved).toBe(
      path.join(qoderConfigDir, 'plugins', 'data', 'agent-commander'),
    );
  });

  it('supports QODERCN_CONFIG_DIR and skips unexpanded config templates', () => {
    const qoderCnConfigDir = path.join(os.tmpdir(), 'qoder-cn-config');
    const resolved = resolveDefaultDataDir({
      hostHint: 'qoder',
      env: {
        QODER_CONFIG_DIR: '${QODER_CONFIG_DIR}',
        QODERCN_CONFIG_DIR: qoderCnConfigDir,
      },
      homeDir: FIXED_HOME,
      moduleDir: PLAIN_MODULE_DIR,
    });
    expect(resolved).toBe(
      path.join(qoderCnConfigDir, 'plugins', 'data', 'agent-commander'),
    );
  });

  it('detects Qoder from QODER_HOME even without --host', () => {
    const qoderHome = path.join(os.tmpdir(), 'qoder-home');
    const resolved = resolveDefaultDataDir({
      env: { QODER_HOME: qoderHome },
      homeDir: FIXED_HOME,
      moduleDir: PLAIN_MODULE_DIR,
    });
    expect(resolved).toBe(path.join(qoderHome, 'plugins', 'data', 'agent-commander'));
  });

  it('supports QODER_CLI_HOME + QODER_CONFIG_DIR_NAME', () => {
    const qoderCliHome = path.join(os.tmpdir(), 'qoder-cli-home');
    const resolved = resolveDefaultDataDir({
      hostHint: 'qoder',
      env: { QODER_CLI_HOME: qoderCliHome, QODER_CONFIG_DIR_NAME: '.qoder-cn' },
      homeDir: FIXED_HOME,
      moduleDir: PLAIN_MODULE_DIR,
    });
    expect(resolved).toBe(
      path.join(qoderCliHome, '.qoder-cn', 'plugins', 'data', 'agent-commander'),
    );
  });

  it('extracts the Qoder root from a plugin cache module directory', () => {
    const moduleDir = path.join(
      FIXED_HOME,
      '.qoder-cn',
      'plugins',
      'cache',
      'local',
      'agent-commander',
      '0.1.0',
      'dist',
      'server',
    );
    const expected = path.join(
      FIXED_HOME,
      '.qoder-cn',
      'plugins',
      'data',
      'agent-commander',
    );

    // hostHint and moduleDir detection must both land on the same root.
    expect(
      resolveDefaultDataDir({ hostHint: 'qoder', env: {}, homeDir: FIXED_HOME, moduleDir }),
    ).toBe(expected);
    expect(resolveDefaultDataDir({ env: {}, homeDir: FIXED_HOME, moduleDir })).toBe(expected);
  });

  it('falls back to an existing ~/.qoder-cn when ~/.qoder is absent', async () => {
    const tempHome = await makeTempDir('ac-qoder-home-');
    await mkdir(path.join(tempHome, '.qoder-cn'), { recursive: true });

    const resolved = resolveDefaultDataDir({
      hostHint: 'qoder',
      env: {},
      homeDir: tempHome,
      moduleDir: path.join(tempHome, 'dist', 'server'),
    });
    expect(resolved).toBe(
      path.join(tempHome, '.qoder-cn', 'plugins', 'data', 'agent-commander'),
    );
  });

  it('prefers ~/.qoder when both Qoder roots exist', async () => {
    const tempHome = await makeTempDir('ac-qoder-home-both-');
    await mkdir(path.join(tempHome, '.qoder-cn'), { recursive: true });
    await mkdir(path.join(tempHome, '.qoder'), { recursive: true });

    const resolved = resolveDefaultDataDir({
      hostHint: 'qoder',
      env: {},
      homeDir: tempHome,
      moduleDir: path.join(tempHome, 'dist', 'server'),
    });
    expect(resolved).toBe(
      path.join(tempHome, '.qoder', 'plugins', 'data', 'agent-commander'),
    );
  });
});

describe('Qoder MCP Apps server surface', () => {
  let client: Client;
  let server: McpServer;

  beforeEach(async () => {
    const state = makeDashboardState();
    const configStore = {
      getSettings: () => state.settings,
    } as unknown as ConfigStore;
    const registry = {
      listRuntimeInfo: async () => [],
    } as unknown as AdapterRegistry;
    const taskManager = {
      getDashboardState: async () => ({ ...state, serverTime: Date.now() }),
      listTasks: () => [],
      listPendingApprovals: () => [],
    } as unknown as TaskManager;

    server = createCommanderMcpServer({ configStore, registry, taskManager });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);

    client = new Client(
      { name: 'qoder-mcp-test-client', version: '0.1.0' },
      { capabilities: {} },
    );
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  });

  it('exposes open_commander_panel with both Antigravity and Qoder entrypoints', async () => {
    const { tools } = await client.listTools();
    const openPanel = tools.find((tool) => tool.name === 'open_commander_panel');
    expect(openPanel).toBeDefined();
    expect(openPanel?.title).toBe('Agent Commander');
    expect(openPanel?.annotations?.readOnlyHint).toBe(true);

    const meta = openPanel?._meta as unknown as Record<string, unknown>;
    expect(meta['com.google.antigravity/ui']).toEqual({
      entrypoints: [
        { type: 'aux_pane', title: 'Agent Commander' },
        { type: 'global', title: 'Agent Commander' },
      ],
    });
    expect(meta['qoder/ui']).toEqual({
      entrypoints: [{ type: 'global' }, { type: 'thread' }],
    });
  });

  it('exposes app_commander_settings as an app-only Qoder settings entrypoint with an empty input schema', async () => {
    const { tools } = await client.listTools();
    const settingsTool = tools.find((tool) => tool.name === 'app_commander_settings');
    expect(settingsTool).toBeDefined();
    expect(settingsTool?.title).toBe('Agent Commander Settings');
    expect(settingsTool?.annotations?.readOnlyHint).toBe(true);

    const meta = settingsTool?._meta as unknown as Record<string, unknown>;
    const uiMeta = meta['ui'] as Record<string, unknown>;
    expect(uiMeta['visibility']).toEqual(['app']);
    expect(uiMeta['resourceUri']).toBe(PANEL_URI);
    expect(meta['qoder/ui']).toEqual({ entrypoints: [{ type: 'settings' }] });

    const inputSchema = settingsTool?.inputSchema as unknown as
      | Record<string, unknown>
      | undefined;
    expect(inputSchema?.['type']).toBe('object');
  });

  it('serves the panel resource with Qoder display-mode metadata on the content item', async () => {
    const resources = await client.listResources();
    const listedPanel = resources.resources.find((resource) => resource.uri === PANEL_URI);
    expect(listedPanel).toBeDefined();
    const listedMeta = listedPanel?._meta as unknown as Record<string, unknown> | undefined;
    expect(listedMeta?.['ui']).toMatchObject({ prefersBorder: false });

    const read = await client.readResource({ uri: PANEL_URI });
    const content = read.contents[0] as unknown as Record<string, unknown> | undefined;
    expect(content).toBeDefined();
    expect(content?.['mimeType']).toBe('text/html;profile=mcp-app');
    expect(typeof content?.['text']).toBe('string');

    const contentMeta = content?.['_meta'] as unknown as Record<string, unknown> | undefined;
    expect(contentMeta?.['ui']).toMatchObject({ prefersBorder: false });
    expect(contentMeta?.['qoder/ui']).toEqual({
      availableDisplayModes: ['inline', 'fullscreen'],
      preferredDisplayMode: 'fullscreen',
    });
  });

  it('returns the agents dashboard tab when app_commander_settings is called with {}', async () => {
    const result = await client.callTool({ name: 'app_commander_settings', arguments: {} });
    expect(result.isError).not.toBe(true);

    const structured = result.structuredContent as Record<string, unknown> | undefined;
    expect(structured?.['initialTab']).toBe('agents');
    expect(structured?.['settings']).toBeTruthy();
    expect(structured?.['agents']).toEqual([]);

    const blocks = Array.isArray(result.content) ? result.content : [];
    const text = blocks
      .map((block: unknown) =>
        block && typeof block === 'object' && 'text' in block && typeof (block as { text?: unknown }).text === 'string'
          ? (block as { text: string }).text
          : '',
      )
      .join(' ');
    expect(text).toContain('Agent Commander settings');
  });
});
