import type { AgentConfig, AgentRuntimeInfo } from '../../shared/types.js';
import type { ConfigStore } from '../config/store.js';
import { AcpAdapter } from './acp-adapter.js';
import { CliAdapter } from './cli-adapter.js';
import type { AdapterProbeResult, ExternalAgentAdapter } from './types.js';

export type AdapterFactory = (config: AgentConfig, dataDir: string) => ExternalAgentAdapter;

function defaultAdapterFactory(config: AgentConfig, dataDir: string): ExternalAgentAdapter {
  return config.protocol === 'acp'
    ? new AcpAdapter(config, undefined, dataDir)
    : new CliAdapter(config);
}

export class AdapterRegistry {
  private readonly adapters = new Map<string, ExternalAgentAdapter>();
  private readonly lastProbes = new Map<string, AdapterProbeResult>();
  private readonly factory: AdapterFactory;

  constructor(
    private readonly configStore: ConfigStore,
    factory?: AdapterFactory,
  ) {
    this.factory = factory ?? defaultAdapterFactory;
  }

  getAdapter(agentId?: string): ExternalAgentAdapter {
    const settings = this.configStore.getSettings();
    const targetId = agentId ?? settings.defaultAgentId;
    const config = settings.agents.find((a) => a.id === targetId);
    if (!config) {
      throw new Error(`Unknown agentId: ${targetId}`);
    }
    if (!config.enabled) {
      throw new Error(`Agent "${targetId}" is currently disabled in Agent Commander settings.`);
    }

    const existing = this.adapters.get(targetId);
    if (existing && JSON.stringify(existing.config) === JSON.stringify(config)) {
      return existing;
    }

    if (existing) {
      void existing.dispose().catch(() => undefined);
    }
    const created = this.factory(config, this.configStore.dataDir);
    this.adapters.set(targetId, created);
    return created;
  }

  async syncFromConfig(): Promise<void> {
    const settings = this.configStore.getSettings();
    const validIds = new Set(settings.agents.map((a) => a.id));

    for (const [id, adapter] of this.adapters.entries()) {
      const cfg = settings.agents.find((a) => a.id === id);
      if (!validIds.has(id) || !cfg || !cfg.enabled || JSON.stringify(adapter.config) !== JSON.stringify(cfg)) {
        this.adapters.delete(id);
        await adapter.dispose().catch(() => undefined);
      }
    }
  }

  async listRuntimeInfo(options?: {
    cwd?: string;
    forceProbe?: boolean;
    probeDisabled?: boolean;
  }): Promise<AgentRuntimeInfo[]> {
    const settings = this.configStore.getSettings();
    const results: AgentRuntimeInfo[] = [];

    for (const cfg of settings.agents) {
      if (!cfg.enabled && !options?.probeDisabled) {
        const prev = this.lastProbes.get(cfg.id);
        results.push({
          id: cfg.id,
          name: cfg.name,
          description: cfg.description,
          protocol: cfg.protocol,
          enabled: cfg.enabled,
          builtin: Boolean(cfg.builtin),
          command: cfg.command,
          ...(cfg.fallbackCommands?.length
            ? { fallbackCommands: [...cfg.fallbackCommands] }
            : {}),
          args: [...cfg.args],
          installed: prev?.installed ?? false,
          resolvedExecutable: prev?.resolvedExecutable,
          connected: false,
          models: prev?.models ?? [],
          currentModel: prev?.currentModel,
          reasoningOptions: prev?.reasoningOptions ?? [],
          currentReasoningEffort: prev?.currentReasoningEffort,
          lastProbeAt: prev?.probedAt,
          probeError: prev?.error,
        });
        continue;
      }

      let adapter = this.adapters.get(cfg.id);
      if (!adapter || JSON.stringify(adapter.config) !== JSON.stringify(cfg)) {
        if (adapter) {
          await adapter.dispose().catch(() => undefined);
        }
        adapter = this.factory(cfg, this.configStore.dataDir);
        this.adapters.set(cfg.id, adapter);
      }

      const preferredModel =
        cfg.id === settings.defaultAgentId ? settings.defaultModel : undefined;
      const probe = await adapter.probe(options?.cwd, options?.forceProbe, preferredModel);
      this.lastProbes.set(cfg.id, probe);

      results.push({
        id: cfg.id,
        name: cfg.name,
        description: cfg.description,
        protocol: cfg.protocol,
        enabled: cfg.enabled,
        builtin: Boolean(cfg.builtin),
        command: cfg.command,
        ...(cfg.fallbackCommands?.length
          ? { fallbackCommands: [...cfg.fallbackCommands] }
          : {}),
        args: [...cfg.args],
        installed: probe.installed,
        resolvedExecutable: probe.resolvedExecutable,
        connected: probe.connected,
        models: probe.models,
        currentModel: probe.currentModel,
        reasoningOptions: probe.reasoningOptions,
        currentReasoningEffort: probe.currentReasoningEffort,
        lastProbeAt: probe.probedAt,
        probeError: probe.error,
      });
    }

    return results;
  }

  async dispose(): Promise<void> {
    const all = [...this.adapters.values()];
    this.adapters.clear();
    await Promise.all(all.map((adapter) => adapter.dispose().catch(() => undefined)));
  }
}
