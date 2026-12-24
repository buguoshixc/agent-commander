import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import type {
  AdapterProbeResult,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from '../src/server/adapters/types.js';
import {
  AgentConfigSchema,
  AgentQuotaConfigSchema,
  ConfigStore,
  DEFAULT_SCHEDULING_SETTINGS,
  FallbackTargetSchema,
  PresetVerificationTierSchema,
  PricingConfigSchema,
  resolveAgentDefaultModel,
  SchedulingSettingsSchema,
} from '../src/server/config/store.js';
import { BUILTIN_AGENT_PRESETS } from '../src/server/config/presets.js';
import { AppSaveAgentInputSchema } from '../src/server/mcp/schemas.js';
import type { AgentConfig, AgentQuotaConfig } from '../src/shared/types.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ac-config-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function quota(agentId: string, overrides: Partial<AgentQuotaConfig> = {}): AgentQuotaConfig {
  return {
    agentId,
    dailyTokenLimit: 100000,
    monthlyTokenLimit: 2000000,
    dailyCostLimit: 5,
    monthlyCostLimit: 50,
    rpmLimit: 60,
    tpmLimit: 50000,
    warnThresholdPct: 80,
    enforcement: 'warn',
    pricing: {
      currency: 'USD',
      inputPerMillion: 1.5,
      outputPerMillion: 7.5,
      cachedInputPerMillion: 0.3,
    },
    ...overrides,
  };
}

describe('ConfigStore quotas', () => {
  it('persists quotas across saveAgentQuota, load, updateSettings, and saveAgent', async () => {
    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();

    const saved = await store.saveAgentQuota(quota('dsh', { enforcement: 'block' }));
    expect(saved.quotas?.dsh).toEqual(quota('dsh', { enforcement: 'block' }));

    const onDisk = JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8')) as {
      quotas?: Record<string, AgentQuotaConfig>;
    };
    expect(onDisk.quotas?.dsh).toEqual(quota('dsh', { enforcement: 'block' }));

    const reloaded = new ConfigStore(dir);
    const loaded = await reloaded.load();
    expect(loaded.quotas?.dsh).toEqual(quota('dsh', { enforcement: 'block' }));

    await reloaded.updateSettings({ defaultPermission: 'read-only' });
    const afterUpdate = reloaded.getSettings();
    expect(afterUpdate.defaultPermission).toBe('read-only');
    expect(afterUpdate.quotas?.dsh).toEqual(quota('dsh', { enforcement: 'block' }));

    const customAgent: AgentConfig = {
      id: 'custom-agent',
      name: 'Custom Agent',
      protocol: 'cli',
      command: 'node',
      args: [],
      enabled: true,
    };
    await reloaded.saveAgent(customAgent);
    expect(reloaded.getSettings().quotas?.dsh).toEqual(quota('dsh', { enforcement: 'block' }));
    const reloadedAgain = new ConfigStore(dir);
    expect((await reloadedAgain.load()).quotas?.dsh).toEqual(
      quota('dsh', { enforcement: 'block' }),
    );
  });

  it('removes agent quotas on deleteAgent and deleteAgentQuota', async () => {
    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();
    await store.saveAgent({
      id: 'temp-agent',
      name: 'Temp Agent',
      protocol: 'cli',
      command: 'node',
      args: [],
      enabled: true,
    });
    await store.saveAgentQuota(quota('dsh'));
    await store.saveAgentQuota(quota('temp-agent'));

    const afterOneDelete = await store.deleteAgentQuota('dsh');
    expect(afterOneDelete.quotas?.dsh).toBeUndefined();
    expect(afterOneDelete.quotas?.['temp-agent']).toEqual(quota('temp-agent'));

    const afterDeleteAgent = await store.deleteAgent('temp-agent');
    expect(afterDeleteAgent.quotas).toBeUndefined();
    expect(afterDeleteAgent.agents.some((a) => a.id === 'temp-agent')).toBe(false);

    const reloaded = new ConfigStore(dir);
    const loaded = await reloaded.load();
    expect(loaded.quotas).toBeUndefined();
  });

  it('validates quota and pricing schemas before persisting', async () => {
    expect(
      PricingConfigSchema.parse({
        currency: ' USD ',
        inputPerMillion: 0,
        outputPerMillion: 2.5,
      }),
    ).toEqual({ currency: 'USD', inputPerMillion: 0, outputPerMillion: 2.5 });

    expect(() => AgentQuotaConfigSchema.parse(quota('dsh', { dailyTokenLimit: -1 }))).toThrow();
    expect(() =>
      AgentQuotaConfigSchema.parse(quota('dsh', { monthlyCostLimit: Number.POSITIVE_INFINITY })),
    ).toThrow();
    expect(() => AgentQuotaConfigSchema.parse(quota('dsh', { warnThresholdPct: 0 }))).toThrow();
    expect(() => AgentQuotaConfigSchema.parse(quota('dsh', { warnThresholdPct: 101 }))).toThrow();
    expect(() =>
      AgentQuotaConfigSchema.parse(quota('dsh', { enforcement: 'deny' as never })),
    ).toThrow();
    expect(() =>
      PricingConfigSchema.parse({ currency: '  ', inputPerMillion: 1, outputPerMillion: 1 }),
    ).toThrow();

    const parsed = AgentQuotaConfigSchema.parse(
      quota('dsh', { pricing: { currency: ' EUR ', inputPerMillion: 1, outputPerMillion: 2 } }),
    );
    expect(parsed.pricing).toEqual({ currency: 'EUR', inputPerMillion: 1, outputPerMillion: 2 });

    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();
    await expect(store.saveAgentQuota(quota('dsh', { rpmLimit: -5 }))).rejects.toThrow();
    expect(store.getSettings().quotas).toBeUndefined();
  });

  it('preserves quotas loaded from config.json', async () => {
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, 'config.json'),
      JSON.stringify({
        quotas: {
          dsh: quota('dsh', { enforcement: 'block' }),
        },
      }),
      'utf8',
    );
    const store = new ConfigStore(dir);
    const loaded = await store.load();
    expect(loaded.quotas?.dsh).toEqual(quota('dsh', { enforcement: 'block' }));
  });
});

describe('ConfigStore scheduling', () => {
  it('returns default scheduling settings when none are saved', async () => {
    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();
    expect(store.getSchedulingSettings()).toEqual(DEFAULT_SCHEDULING_SETTINGS);
    expect(store.getSchedulingSettings()).not.toBe(DEFAULT_SCHEDULING_SETTINGS);
    expect(store.getSettings().scheduling).toBeUndefined();
  });

  it('persists and merges scheduling updates across reloads', async () => {
    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();

    const updated = await store.updateSchedulingSettings({
      maxConcurrentTasks: 2,
      perAgentMaxConcurrency: { dsh: 1 },
      fallbackChains: {
        dsh: [{ agentId: 'claude-acp', model: 'sonnet', reasoningEffort: 'high' }],
      },
    });
    expect(updated.scheduling).toEqual({
      maxConcurrentTasks: 2,
      perAgentMaxConcurrency: { dsh: 1 },
      rpmBackoffEnabled: true,
      rpmBackoffMaxWaitMs: 65_000,
      fallbackChains: {
        dsh: [{ agentId: 'claude-acp', model: 'sonnet', reasoningEffort: 'high' }],
      },
    });

    await store.updateSchedulingSettings({
      rpmBackoffMaxWaitMs: 5000,
      perAgentMaxConcurrency: { 'claude-acp': 2 },
      defaultTaskTimeoutMs: 90000,
    });
    await store.updateSettings({ defaultPermission: 'read-only' });

    const reloaded = new ConfigStore(dir);
    const loaded = await reloaded.load();
    expect(loaded.defaultPermission).toBe('read-only');
    expect(loaded.scheduling).toEqual({
      maxConcurrentTasks: 2,
      perAgentMaxConcurrency: { dsh: 1, 'claude-acp': 2 },
      rpmBackoffEnabled: true,
      rpmBackoffMaxWaitMs: 5000,
      defaultTaskTimeoutMs: 90000,
      fallbackChains: {
        dsh: [{ agentId: 'claude-acp', model: 'sonnet', reasoningEffort: 'high' }],
      },
    });
    expect(reloaded.getSchedulingSettings()).toEqual(loaded.scheduling);
  });

  it('validates scheduling settings before applying updates', async () => {
    expect(
      FallbackTargetSchema.parse({ agentId: 'dsh', model: 'm', reasoningEffort: 'high' }),
    ).toEqual({ agentId: 'dsh', model: 'm', reasoningEffort: 'high' });
    expect(() => FallbackTargetSchema.parse({ agentId: '' })).toThrow();
    expect(() =>
      SchedulingSettingsSchema.parse({ maxConcurrentTasks: 0 }),
    ).toThrow();
    expect(() =>
      SchedulingSettingsSchema.parse({
        maxConcurrentTasks: 4,
        perAgentMaxConcurrency: { dsh: 0 },
      }),
    ).toThrow();
    expect(() =>
      SchedulingSettingsSchema.parse({ rpmBackoffMaxWaitMs: -1 }),
    ).toThrow();

    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();
    await expect(
      store.updateSettings({ scheduling: { maxConcurrentTasks: 0 } }),
    ).rejects.toThrow();
    expect(store.getSettings().scheduling).toBeUndefined();
    expect(store.getSchedulingSettings()).toEqual(DEFAULT_SCHEDULING_SETTINGS);
  });

  it('persists enforceSettingsPermission, maxTaskTimeoutMs, defaultIdleTimeoutMs, and perAgentIdleTimeoutMs', async () => {
    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();
    expect(store.getSettings().enforceSettingsPermission).toBe(false);

    await store.updateSettings({
      defaultPermission: 'full-access',
      enforceSettingsPermission: true,
    });
    await store.updateSchedulingSettings({
      defaultTaskTimeoutMs: 7_200_000,
      maxTaskTimeoutMs: 14_400_000,
      defaultIdleTimeoutMs: 900_000,
      perAgentIdleTimeoutMs: { dsh: 0, 'claude-cli': 1_800_000 },
    });

    await expect(
      store.updateSchedulingSettings({
        defaultTaskTimeoutMs: 20_000_000,
      }),
    ).rejects.toThrow(/cannot exceed maxTaskTimeoutMs/i);

    const reloaded = new ConfigStore(dir);
    const loaded = await reloaded.load();
    expect(loaded.enforceSettingsPermission).toBe(true);
    expect(loaded.scheduling?.maxTaskTimeoutMs).toBe(14_400_000);
    expect(loaded.scheduling?.defaultIdleTimeoutMs).toBe(900_000);
    expect(loaded.scheduling?.perAgentIdleTimeoutMs).toEqual({
      dsh: 0,
      'claude-cli': 1_800_000,
    });

    // Clearing individual agent idle timeout and global ceiling via null
    await reloaded.updateSchedulingSettings({
      maxTaskTimeoutMs: null,
      defaultIdleTimeoutMs: null,
      perAgentIdleTimeoutMs: { 'claude-cli': null },
    });
    const afterClear = reloaded.getSchedulingSettings();
    expect(afterClear.maxTaskTimeoutMs).toBeUndefined();
    expect(afterClear.defaultIdleTimeoutMs).toBeUndefined();
    expect(afterClear.perAgentIdleTimeoutMs).toEqual({ dsh: 0 });
  });
});

describe('ConfigStore builtin preset merge', () => {
  it('merges all 43 builtin presets onto an older saved config, backfills claude-acp fallback alias, and validates opencode dialect', async () => {
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, 'config.json'),
      JSON.stringify({
        commanderEnabled: true,
        defaultPermission: 'workspace-write',
        defaultAgentId: 'claude-acp',
        autoWorktree: true,
        defaultWaitMs: 120000,
        agents: [
          {
            id: 'claude-acp',
            name: 'Claude Code (ACP)',
            description: 'Claude Code ACP adapter if installed on PATH.',
            protocol: 'acp',
            command: 'claude-code-acp',
            args: [],
            enabled: false,
            builtin: true,
          },
          {
            id: 'custom-opencode',
            name: 'Custom OpenCode',
            protocol: 'cli',
            command: 'opencode',
            args: [],
            enabled: true,
            cliOptions: {
              promptVia: 'arg',
              argsTemplate: ['run', '--format', 'json', '{{prompt}}'],
              outputFormat: 'ndjson',
              ndjsonDialect: 'opencode',
              sessionIdField: 'sessionID',
            },
          },
        ],
      }),
      'utf8',
    );

    const store = new ConfigStore(dir);
    const loaded = await store.load();
    expect(BUILTIN_AGENT_PRESETS).toHaveLength(43);
    expect(new Set(BUILTIN_AGENT_PRESETS.map((p) => p.id)).size).toBe(43);
    expect(loaded.agents).toHaveLength(BUILTIN_AGENT_PRESETS.length + 1);

    for (const preset of BUILTIN_AGENT_PRESETS) {
      expect(loaded.agents.some((a) => a.id === preset.id), preset.id).toBe(true);
    }

    const claude = loaded.agents.find((a) => a.id === 'claude-acp');
    expect(claude?.builtin).toBe(true);
    expect(claude?.enabled).toBe(false);
    expect(claude?.fallbackCommands).toEqual(['claude-agent-acp']);

    const custom = loaded.agents.find((a) => a.id === 'custom-opencode');
    expect(custom?.builtin).toBe(false);
    expect(custom?.cliOptions?.ndjsonDialect).toBe('opencode');

    const opencodeCliPreset = BUILTIN_AGENT_PRESETS.find((p) => p.id === 'opencode-cli');
    expect(opencodeCliPreset?.cliOptions?.ndjsonDialect).toBe('opencode');
    expect(opencodeCliPreset?.enabled).toBe(false);
    const parsedPreset = AgentConfigSchema.parse(structuredClone(opencodeCliPreset));
    expect(parsedPreset.cliOptions?.ndjsonDialect).toBe('opencode');

    expect(() =>
      AgentConfigSchema.parse({
        id: 'bad-dialect',
        name: 'Bad Dialect',
        protocol: 'cli',
        command: 'node',
        args: [],
        cliOptions: {
          promptVia: 'arg',
          argsTemplate: ['{{prompt}}'],
          outputFormat: 'ndjson',
          ndjsonDialect: 'bogus',
        },
      }),
    ).toThrow();
  });

  it('ships host subagent and Antigravity CLI presets and accepts protocol host in schemas', () => {
    const byId = new Map(BUILTIN_AGENT_PRESETS.map((preset) => [preset.id, preset]));

    const hostPreset = byId.get('antigravity-subagent');
    expect(hostPreset).toBeDefined();
    expect(hostPreset?.protocol).toBe('host');
    expect(hostPreset?.command).toBe('host');
    expect(hostPreset?.args).toEqual([]);
    expect(hostPreset?.enabled).toBe(true);
    expect(hostPreset?.builtin).toBe(true);
    expect(hostPreset?.description).toContain('invoke_subagent');
    expect(hostPreset?.description).toContain('complete_host_task');

    const agyAcp = byId.get('antigravity-acp');
    expect(agyAcp).toBeDefined();
    expect(agyAcp?.protocol).toBe('acp');
    expect(agyAcp?.command).toBe('agy');
    expect(agyAcp?.args).toEqual(['acp']);
    expect(agyAcp?.enabled).toBe(true);
    expect(agyAcp?.builtin).toBe(true);
    expect(agyAcp?.description?.toLowerCase()).toContain('sign-in');

    const agyCli = byId.get('antigravity-cli');
    expect(agyCli).toBeDefined();
    expect(agyCli?.protocol).toBe('cli');
    expect(agyCli?.command).toBe('agy');
    expect(agyCli?.enabled).toBe(false);
    expect(agyCli?.builtin).toBe(true);
    expect(agyCli?.cliOptions?.promptVia).toBe('arg');
    expect(agyCli?.cliOptions?.argsTemplate).toEqual([
      '-p',
      '{{prompt}}',
      '--model',
      '{{model}}',
      '--effort',
      '{{reasoningEffort}}',
      '{{permissionArgs}}',
    ]);
    expect(agyCli?.cliOptions?.outputFormat).toBe('text');
    expect(agyCli?.cliOptions?.resumeArgsTemplate).toBeUndefined();
    expect(agyCli?.cliOptions?.permissionArgs).toEqual({
      'read-only': ['--mode', 'plan'],
      'workspace-write': ['--mode', 'accept-edits'],
      'workspace-exec': ['--mode', 'accept-edits'],
      'full-access': ['--dangerously-skip-permissions'],
    });
    expect(AgentConfigSchema.parse(structuredClone(agyCli)).protocol).toBe('cli');
    expect(AgentConfigSchema.parse(structuredClone(hostPreset)).protocol).toBe('host');

    expect(() =>
      AgentConfigSchema.parse({
        id: 'bogus-protocol',
        name: 'Bogus',
        protocol: 'bogus',
        command: 'node',
        args: [],
      }),
    ).toThrow();

    const savedViaMcp = AppSaveAgentInputSchema.parse({
      id: 'custom-host',
      name: 'Custom Host',
      protocol: 'host',
      command: 'host',
      args: [],
      enabled: true,
    });
    expect(savedViaMcp.protocol).toBe('host');
    expect(() =>
      AppSaveAgentInputSchema.parse({
        id: 'bad-mcp-protocol',
        name: 'Bad',
        protocol: 'bogus',
      }),
    ).toThrow();
  });
});

describe('ConfigStore companion quota refresh signal (#790)', () => {
  it('writes only non-sensitive metadata on saveAgentQuota/deleteAgentQuota and bumps quotaRevision and mtime', async () => {
    const root = await makeTempDir();
    const dataDir = path.join(root, 'commander-data');
    const companionDir = path.join(root, 'companion-data');
    const signalPath = path.join(companionDir, 'settings.json');
    const store = new ConfigStore(dataDir, { companionSignalPath: signalPath });
    expect(store.companionSignalPath).toBe(path.resolve(signalPath));
    await store.load();
    expect(existsSync(signalPath)).toBe(false);

    const expectedKeys = [
      'configuredAgents',
      'quotaRevision',
      'quotaUpdatedAt',
      'schemaVersion',
      'source',
    ];
    await store.saveAgentQuota(quota('dsh'));
    expect(existsSync(signalPath)).toBe(true);
    const firstRaw = await readFile(signalPath, 'utf8');
    const first = JSON.parse(firstRaw) as Record<string, unknown>;
    expect(Object.keys(first).sort()).toEqual(expectedKeys);
    expect(first.schemaVersion).toBe(1);
    expect(first.source).toBe('agent-commander');
    expect(first.quotaRevision).toBe(1);
    expect(typeof first.quotaUpdatedAt).toBe('number');
    expect(first.quotaUpdatedAt as number).toBeGreaterThan(0);
    expect(first.configuredAgents).toEqual(['dsh']);
    // Signal must never expose quota limits, pricing, prompts, or credentials.
    expect(firstRaw).not.toContain('dailyTokenLimit');
    expect(firstRaw).not.toContain('inputPerMillion');
    expect(firstRaw).not.toContain('pricing');
    expect(firstRaw).not.toContain('USD');
    const configAfterFirst = JSON.parse(
      await readFile(path.join(dataDir, 'config.json'), 'utf8'),
    ) as { quotas?: Record<string, AgentQuotaConfig> };
    expect(configAfterFirst.quotas?.dsh).toEqual(quota('dsh'));
    const firstStat = await stat(signalPath);
    const firstUpdatedAt = first.quotaUpdatedAt as number;

    await new Promise((resolve) => setTimeout(resolve, 25));
    await store.saveAgentQuota(quota('claude-acp'));
    const second = JSON.parse(await readFile(signalPath, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(second).sort()).toEqual(expectedKeys);
    expect(second.quotaRevision).toBe(2);
    expect(second.configuredAgents).toEqual(['claude-acp', 'dsh']);
    expect(second.quotaUpdatedAt as number).toBeGreaterThan(firstUpdatedAt);
    const secondStat = await stat(signalPath);
    expect(secondStat.mtimeMs).toBeGreaterThan(firstStat.mtimeMs);

    await new Promise((resolve) => setTimeout(resolve, 25));
    await store.deleteAgentQuota('dsh');
    const third = JSON.parse(await readFile(signalPath, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(third).sort()).toEqual(expectedKeys);
    expect(third.quotaRevision).toBe(3);
    expect(third.configuredAgents).toEqual(['claude-acp']);
    const thirdStat = await stat(signalPath);
    expect(thirdStat.mtimeMs).toBeGreaterThan(secondStat.mtimeMs);

    await new Promise((resolve) => setTimeout(resolve, 25));
    await store.deleteAgentQuota('claude-acp');
    const fourthRaw = await readFile(signalPath, 'utf8');
    const fourth = JSON.parse(fourthRaw) as Record<string, unknown>;
    expect(Object.keys(fourth).sort()).toEqual(expectedKeys);
    expect(fourth.quotaRevision).toBe(4);
    expect(fourth.configuredAgents).toEqual([]);
    expect(fourthRaw).not.toContain('dailyTokenLimit');
    expect(fourthRaw).not.toContain('pricing');
    const fourthStat = await stat(signalPath);
    expect(fourthStat.mtimeMs).toBeGreaterThan(thirdStat.mtimeMs);
    const configAfterDelete = JSON.parse(
      await readFile(path.join(dataDir, 'config.json'), 'utf8'),
    ) as { quotas?: Record<string, AgentQuotaConfig> };
    expect(configAfterDelete.quotas).toBeUndefined();
  });

  it('does not write any signal when companionSignalPath is unset for temp directories', async () => {
    const root = await makeTempDir();
    const dataDir = path.join(root, 'temp-data');
    const tempHome = path.join(root, 'temp-home');
    const store = new ConfigStore(dataDir, { homeDir: tempHome });
    expect(store.companionSignalPath).toBeUndefined();
    await store.load();
    await store.saveAgentQuota(quota('dsh'));
    await store.deleteAgentQuota('dsh');
    expect(await readdir(dataDir)).toEqual(['config.json']);
    expect(existsSync(tempHome)).toBe(false);

    const nullDataDir = path.join(root, 'null-data');
    const nullStore = new ConfigStore(nullDataDir, { companionSignalPath: null });
    expect(nullStore.companionSignalPath).toBeUndefined();
    await nullStore.load();
    await nullStore.saveAgentQuota(quota('dsh'));
    await nullStore.deleteAgentQuota('dsh');
    expect(await readdir(nullDataDir)).toEqual(['config.json']);

    const blankDataDir = path.join(root, 'blank-data');
    const blankStore = new ConfigStore(blankDataDir, { companionSignalPath: '   ' });
    expect(blankStore.companionSignalPath).toBeUndefined();
  });

  it('auto-detects the companion signal path only for standard data dirs when the companion plugin exists', async () => {
    const homeDir = await makeTempDir();
    const standardDataDir = path.join(
      homeDir,
      '.gemini',
      'antigravity',
      'plugin_data',
      'agent-commander',
    );
    const companionDir = path.join(
      homeDir,
      '.gemini',
      'antigravity',
      'plugin_data',
      'agy-powertools-mods-agent-commander',
    );
    expect(new ConfigStore(standardDataDir, { homeDir }).companionSignalPath).toBeUndefined();

    await mkdir(companionDir, { recursive: true });
    const store = new ConfigStore(standardDataDir, { homeDir });
    expect(store.companionSignalPath).toBe(path.join(companionDir, 'settings.json'));
    await store.load();
    await store.saveAgentQuota(quota('dsh'));
    const signal = JSON.parse(
      await readFile(path.join(companionDir, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(signal.configuredAgents).toEqual(['dsh']);
  });
});

describe('ConfigStore per-agent default model & reasoning', () => {
  it('persists per-agent defaultModel/defaultReasoningEffort, syncs with defaultAgentId, and preserves across switches', async () => {
    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();

    // Update top-level defaultModel/defaultReasoningEffort while defaultAgentId is dsh
    const afterDshUpdate = await store.updateSettings({
      defaultModel: 'deepseek-reasoner',
      defaultReasoningEffort: 'high',
    });
    expect(afterDshUpdate.defaultAgentId).toBe('dsh');
    expect(afterDshUpdate.defaultModel).toBe('deepseek-reasoner');
    expect(afterDshUpdate.defaultReasoningEffort).toBe('high');
    expect(afterDshUpdate.agents.find((a) => a.id === 'dsh')?.defaultModel).toBe(
      'deepseek-reasoner',
    );
    expect(afterDshUpdate.agents.find((a) => a.id === 'dsh')?.defaultReasoningEffort).toBe('high');

    // Configure antigravity-subagent's own defaults via saveAgent without altering dsh
    const hostCfg = store.getAgent('antigravity-subagent')!;
    const afterHostSave = await store.saveAgent({
      ...hostCfg,
      defaultModel: 'Gemini Neon',
      defaultReasoningEffort: 'XHigh',
    });
    expect(afterHostSave.defaultAgentId).toBe('dsh');
    expect(afterHostSave.defaultModel).toBe('deepseek-reasoner');
    expect(afterHostSave.defaultReasoningEffort).toBe('high');
    expect(afterHostSave.agents.find((a) => a.id === 'antigravity-subagent')?.defaultModel).toBe(
      'Gemini Neon',
    );
    expect(
      afterHostSave.agents.find((a) => a.id === 'antigravity-subagent')?.defaultReasoningEffort,
    ).toBe('XHigh');

    // Switch defaultAgentId to antigravity-subagent -> top-level mirrors host defaults, dsh keeps its own
    const switchedToHost = await store.updateSettings({
      defaultAgentId: 'antigravity-subagent',
    });
    expect(switchedToHost.defaultAgentId).toBe('antigravity-subagent');
    expect(switchedToHost.defaultModel).toBe('Gemini Neon');
    expect(switchedToHost.defaultReasoningEffort).toBe('XHigh');
    expect(switchedToHost.agents.find((a) => a.id === 'dsh')?.defaultModel).toBe(
      'deepseek-reasoner',
    );
    expect(switchedToHost.agents.find((a) => a.id === 'dsh')?.defaultReasoningEffort).toBe('high');

    // Switch to an unconfigured agent (qoder-cli) -> top-level clears, neither dsh nor host loses theirs
    const switchedToQoder = await store.updateSettings({
      defaultAgentId: 'qoder-cli',
    });
    expect(switchedToQoder.defaultModel).toBeUndefined();
    expect(switchedToQoder.defaultReasoningEffort).toBeUndefined();
    expect(resolveAgentDefaultModel(switchedToQoder, 'qoder-cli')).toEqual({});
    expect(resolveAgentDefaultModel(switchedToQoder, 'dsh')).toEqual({
      defaultModel: 'deepseek-reasoner',
      defaultReasoningEffort: 'high',
    });
    expect(resolveAgentDefaultModel(switchedToQoder, 'antigravity-subagent')).toEqual({
      defaultModel: 'Gemini Neon',
      defaultReasoningEffort: 'XHigh',
    });

    // Switch back to dsh -> restores dsh's defaults cleanly
    const switchedBackToDsh = await store.updateSettings({ defaultAgentId: 'dsh' });
    expect(switchedBackToDsh.defaultModel).toBe('deepseek-reasoner');
    expect(switchedBackToDsh.defaultReasoningEffort).toBe('high');

    // Reload from disk and confirm everything persisted
    const reloaded = new ConfigStore(dir);
    const loaded = await reloaded.load();
    expect(loaded.defaultAgentId).toBe('dsh');
    expect(loaded.defaultModel).toBe('deepseek-reasoner');
    expect(loaded.defaultReasoningEffort).toBe('high');
    expect(loaded.agents.find((a) => a.id === 'antigravity-subagent')?.defaultModel).toBe(
      'Gemini Neon',
    );
    expect(
      loaded.agents.find((a) => a.id === 'antigravity-subagent')?.defaultReasoningEffort,
    ).toBe('XHigh');

    // Updating the active default agent via saveAgent syncs top-level defaultModel/defaultReasoningEffort
    const dshCfg = reloaded.getAgent('dsh')!;
    const afterClearDsh = await reloaded.saveAgent({
      ...dshCfg,
      defaultModel: undefined,
      defaultReasoningEffort: undefined,
    });
    expect(afterClearDsh.defaultModel).toBeUndefined();
    expect(afterClearDsh.defaultReasoningEffort).toBeUndefined();
    expect(afterClearDsh.agents.find((a) => a.id === 'dsh')?.defaultModel).toBeUndefined();
  });

  it('migrates legacy top-level defaultModel onto the default agent on load without leaking to others', async () => {
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, 'config.json'),
      JSON.stringify({
        commanderEnabled: true,
        defaultPermission: 'workspace-write',
        defaultAgentId: 'dsh',
        defaultModel: 'legacy-model',
        defaultReasoningEffort: 'medium',
        autoWorktree: true,
        defaultWaitMs: 120000,
        agents: [],
      }),
      'utf8',
    );
    const store = new ConfigStore(dir);
    const loaded = await store.load();
    expect(loaded.defaultModel).toBe('legacy-model');
    expect(loaded.defaultReasoningEffort).toBe('medium');
    expect(loaded.agents.find((a) => a.id === 'dsh')?.defaultModel).toBe('legacy-model');
    expect(loaded.agents.find((a) => a.id === 'dsh')?.defaultReasoningEffort).toBe('medium');
    expect(resolveAgentDefaultModel(loaded, 'antigravity-subagent')).toEqual({});
  });

  it('defaults toolProfile to compact, persists full/compact updates, and rejects invalid profiles', async () => {
    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    const initial = await store.load();
    expect(initial.toolProfile).toBe('compact');

    const switchedFull = await store.updateSettings({ toolProfile: 'full' });
    expect(switchedFull.toolProfile).toBe('full');

    const reloaded = new ConfigStore(dir);
    const loadedFull = await reloaded.load();
    expect(loadedFull.toolProfile).toBe('full');

    const switchedCompact = await reloaded.updateSettings({ toolProfile: 'compact' });
    expect(switchedCompact.toolProfile).toBe('compact');

    await expect(
      reloaded.updateSettings({ toolProfile: 'invalid' as never }),
    ).rejects.toThrow();
  });
});

class StubAdapter implements ExternalAgentAdapter {
  constructor(readonly config: AgentConfig) {}

  isConnected(): boolean {
    return true;
  }

  async probe(): Promise<AdapterProbeResult> {
    return {
      installed: true,
      connected: true,
      models: [],
      reasoningOptions: [],
      probedAt: Date.now(),
    };
  }

  async runTurn(): Promise<AdapterTurnResult> {
    throw new Error('StubAdapter.runTurn is not used in config-store tests');
  }

  async cancel(): Promise<void> {}

  async closeSession(): Promise<void> {}

  async dispose(): Promise<void> {}
}

describe('Preset verification tiers', () => {
  const expectedVerifiedIds = [
    'dsh',
    'antigravity-subagent',
    'dsh-headless',
    'qoder-desktop',
    'qoder-cli',
  ];
  const expectedAcpStandardIds = [
    'claude-acp',
    'codex-acp',
    'gemini-acp',
    'antigravity-acp',
    'codebuddy-acp',
    'qwen-acp',
    'kimi-acp',
    'cursor-acp',
    'copilot-acp',
    'opencode-acp',
    'kiro-acp',
    'junie-acp',
    'goose-acp',
    'auggie-acp',
    'vibe-acp',
    'cline-acp',
    'droid-acp',
    'amp-acp',
    'devin-acp',
    'openhands-acp',
  ];
  const expectedExperimentalIds = [
    'claude-cli',
    'codex-cli',
    'gemini-cli',
    'amp-cli',
    'aider-cli',
    'continue-cli',
    'crush-cli',
    'trae-cli',
    'antigravity-cli',
    'opencode-cli',
    'qwen-cli',
    'kimi-cli',
    'cursor-cli',
    'copilot-cli',
    'codebuddy-cli',
    'qoder-cli-headless',
    'droid-cli',
    'openhands-cli',
  ];

  it('tags all 43 built-in presets with valid verification tiers and protocol invariants', () => {
    expect(BUILTIN_AGENT_PRESETS).toHaveLength(43);
    expect(BUILTIN_AGENT_PRESETS).toHaveLength(
      expectedVerifiedIds.length +
        expectedAcpStandardIds.length +
        expectedExperimentalIds.length,
    );

    for (const preset of BUILTIN_AGENT_PRESETS) {
      expect(preset.verificationTier, preset.id).toBeDefined();
      expect(PresetVerificationTierSchema.safeParse(preset.verificationTier).success, preset.id).toBe(
        true,
      );
      expect(
        AgentConfigSchema.parse(structuredClone(preset)).verificationTier,
        preset.id,
      ).toBe(preset.verificationTier);
    }

    const verified = BUILTIN_AGENT_PRESETS.filter((p) => p.verificationTier === 'verified');
    const acpStandard = BUILTIN_AGENT_PRESETS.filter(
      (p) => p.verificationTier === 'acp-standard',
    );
    const experimental = BUILTIN_AGENT_PRESETS.filter(
      (p) => p.verificationTier === 'experimental',
    );

    expect(verified).toHaveLength(5);
    expect(acpStandard).toHaveLength(20);
    expect(experimental).toHaveLength(18);
    expect([...verified, ...acpStandard, ...experimental]).toHaveLength(43);

    expect(verified.map((p) => p.id).sort()).toEqual([...expectedVerifiedIds].sort());
    expect(acpStandard.map((p) => p.id).sort()).toEqual([...expectedAcpStandardIds].sort());
    expect(experimental.map((p) => p.id).sort()).toEqual([...expectedExperimentalIds].sort());

    for (const preset of acpStandard) {
      expect(preset.protocol, preset.id).toBe('acp');
    }
    for (const preset of experimental) {
      expect(preset.protocol, preset.id).toBe('cli');
    }
  });

  it('backfills verificationTier onto legacy saved built-ins while preserving customizations', async () => {
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, 'config.json'),
      JSON.stringify({
        defaultAgentId: 'dsh',
        agents: [
          {
            id: 'dsh',
            name: 'My Custom DSH',
            description: 'Customized built-in description',
            protocol: 'acp',
            command: 'dsh',
            args: ['--profile', 'acp'],
            enabled: false,
            builtin: true,
            defaultModel: 'custom-model',
          },
          {
            id: 'claude-acp',
            name: 'Claude Code (ACP)',
            protocol: 'acp',
            command: 'claude-code-acp',
            args: [],
            enabled: true,
            builtin: true,
          },
          {
            id: 'claude-cli',
            name: 'Claude Code (CLI)',
            protocol: 'cli',
            command: 'claude',
            args: [],
            enabled: true,
            builtin: true,
          },
          {
            id: 'custom-plain',
            name: 'Custom Plain',
            protocol: 'cli',
            command: 'node',
            args: ['-v'],
            enabled: true,
          },
          {
            id: 'custom-tiered',
            name: 'Custom Tiered',
            protocol: 'cli',
            command: 'node',
            args: [],
            enabled: true,
            verificationTier: 'experimental',
          },
        ],
      }),
      'utf8',
    );

    const store = new ConfigStore(dir);
    const loaded = await store.load();
    const byId = new Map(loaded.agents.map((a) => [a.id, a]));

    const dsh = byId.get('dsh');
    expect(dsh?.builtin).toBe(true);
    expect(dsh?.verificationTier).toBe('verified');
    expect(dsh?.name).toBe('My Custom DSH');
    expect(dsh?.description).toBe('Customized built-in description');
    expect(dsh?.enabled).toBe(false);
    expect(dsh?.defaultModel).toBe('custom-model');

    expect(byId.get('claude-acp')?.verificationTier).toBe('acp-standard');
    expect(byId.get('claude-cli')?.verificationTier).toBe('experimental');
    expect(byId.get('claude-cli')?.cliOptions?.promptVia).toBe('stdin');
    expect(byId.get('custom-plain')?.verificationTier).toBeUndefined();
    expect(byId.get('custom-tiered')?.verificationTier).toBe('experimental');
  });

  it('preserves built-in verificationTier in saveAgent and accepts optional tiers on custom agents', async () => {
    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();

    const dsh = store.getAgent('dsh')!;
    expect(dsh.verificationTier).toBe('verified');
    const { verificationTier: _omitted, ...dshWithoutTier } = dsh;
    const savedDsh = await store.saveAgent({
      ...dshWithoutTier,
      name: 'Renamed DSH',
      enabled: false,
    });
    const savedDshAgent = savedDsh.agents.find((a) => a.id === 'dsh');
    expect(savedDshAgent?.verificationTier).toBe('verified');
    expect(savedDshAgent?.name).toBe('Renamed DSH');
    expect(savedDshAgent?.enabled).toBe(false);

    const claudeAcp = store.getAgent('claude-acp')!;
    const savedAcp = await store.saveAgent({
      ...claudeAcp,
      verificationTier: 'experimental',
    });
    expect(savedAcp.agents.find((a) => a.id === 'claude-acp')?.verificationTier).toBe(
      'acp-standard',
    );

    const savedCustomTiered = await store.saveAgent({
      id: 'custom-tiered',
      name: 'Custom Tiered',
      protocol: 'cli',
      command: 'node',
      args: [],
      enabled: true,
      verificationTier: 'acp-standard',
    });
    expect(savedCustomTiered.agents.find((a) => a.id === 'custom-tiered')?.verificationTier).toBe(
      'acp-standard',
    );

    const savedCustomPlain = await store.saveAgent({
      id: 'custom-plain',
      name: 'Custom Plain',
      protocol: 'cli',
      command: 'node',
      args: [],
      enabled: true,
    });
    expect(
      savedCustomPlain.agents.find((a) => a.id === 'custom-plain')?.verificationTier,
    ).toBeUndefined();

    const parsedMcp = AppSaveAgentInputSchema.parse({
      id: 'custom-mcp-tier',
      name: 'Custom MCP Tier',
      protocol: 'cli',
      command: 'node',
      args: [],
      verificationTier: 'experimental',
    });
    expect(parsedMcp.verificationTier).toBe('experimental');
    expect(() =>
      AppSaveAgentInputSchema.parse({
        id: 'custom-mcp-bad-tier',
        name: 'Custom MCP Bad Tier',
        protocol: 'cli',
        command: 'node',
        verificationTier: 'bogus',
      }),
    ).toThrow();
    expect(() =>
      AgentConfigSchema.parse({
        id: 'custom-bad-tier',
        name: 'Custom Bad Tier',
        protocol: 'cli',
        command: 'node',
        args: [],
        verificationTier: 'bogus',
      }),
    ).toThrow();

    const reloaded = new ConfigStore(dir);
    const loaded = await reloaded.load();
    const byId = new Map(loaded.agents.map((a) => [a.id, a]));
    expect(byId.get('dsh')?.verificationTier).toBe('verified');
    expect(byId.get('dsh')?.name).toBe('Renamed DSH');
    expect(byId.get('claude-acp')?.verificationTier).toBe('acp-standard');
    expect(byId.get('custom-tiered')?.verificationTier).toBe('acp-standard');
    expect(byId.get('custom-plain')?.verificationTier).toBeUndefined();
  });

  it('propagates verificationTier onto AgentRuntimeInfo and ignores it in adapter config matching', async () => {
    const dir = await makeTempDir();
    const store = new ConfigStore(dir);
    await store.load();
    const createdAdapters: StubAdapter[] = [];
    const registry = new AdapterRegistry(store, (cfg) => {
      const adapter = new StubAdapter(cfg);
      createdAdapters.push(adapter);
      return adapter;
    });

    try {
      await store.saveAgent({
        id: 'custom-tiered',
        name: 'Custom Tiered',
        protocol: 'cli',
        command: 'node',
        args: [],
        enabled: true,
        verificationTier: 'experimental',
      });
      await store.saveAgent({
        id: 'custom-plain',
        name: 'Custom Plain',
        protocol: 'cli',
        command: 'node',
        args: [],
        enabled: true,
      });

      const runtimeInfo = await registry.listRuntimeInfo();
      const byId = new Map(runtimeInfo.map((info) => [info.id, info]));
      expect(byId.get('dsh')?.verificationTier).toBe('verified');
      expect(byId.get('claude-acp')?.verificationTier).toBe('acp-standard');
      expect(byId.get('claude-cli')?.verificationTier).toBe('experimental');
      expect(byId.get('custom-tiered')?.verificationTier).toBe('experimental');
      expect(byId.get('custom-plain')?.verificationTier).toBeUndefined();

      const tieredCreates = () =>
        createdAdapters.filter((adapter) => adapter.config.id === 'custom-tiered');
      expect(tieredCreates()).toHaveLength(1);
      const existingAdapter = registry.getAdapter('custom-tiered');
      expect(existingAdapter).toBe(tieredCreates()[0]);

      const customTiered = store.getAgent('custom-tiered')!;
      await store.saveAgent({
        ...customTiered,
        verificationTier: 'verified',
      });
      expect(registry.getAdapter('custom-tiered')).toBe(existingAdapter);
      expect(tieredCreates()).toHaveLength(1);

      const runtimeAfterTierChange = await registry.listRuntimeInfo();
      expect(
        runtimeAfterTierChange.find((info) => info.id === 'custom-tiered')?.verificationTier,
      ).toBe('verified');

      await store.saveAgent({
        ...customTiered,
        verificationTier: 'verified',
        name: 'Custom Tiered Renamed',
      });
      expect(registry.getAdapter('custom-tiered')).not.toBe(existingAdapter);
      expect(tieredCreates()).toHaveLength(2);
    } finally {
      await registry.dispose();
    }
  });
});
