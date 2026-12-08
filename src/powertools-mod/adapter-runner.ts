import path from 'node:path';
import type { AgentConfig, ModelOption, ReasoningOption, UsageInfo } from '../shared/types.js';
import { AcpAdapter } from '../server/adapters/acp-adapter.js';
import { CliAdapter } from '../server/adapters/cli-adapter.js';
import type { AdapterProbeResult, ExternalAgentAdapter } from '../server/adapters/types.js';
import { type CommandDetectionResult, detectCommand } from '../server/config/presets.js';
import {
  type CompanionPermissionTier,
  evaluateCompanionPermission,
} from '../server/permissions/policy.js';
import {
  COMPANION_MAX_DIAGNOSTIC_CHARS,
  COMPANION_MAX_MODELS,
  COMPANION_MAX_THINKING_CHARS,
  encodeAgentDefaultSlug,
  encodeAgentModelSlug,
  extractWorkspaceRelativePath,
  formatAgentShortLabel,
  isValidCompanionModelSlug,
  isValidCompanionSessionId,
  type NdjsonEvent,
  normalizeCompanionEfforts,
  parseCompanionTargetModel,
  type ProbeModelEntry,
  type ProbeRequest,
  type ProbeResponse,
  type RunRequest,
  sanitizeCompanionLabel,
} from './adapter-protocol.js';
import {
  type CachedProbeEntry,
  CompanionSessionStore,
  type LoadedAgentCatalog,
  loadReadOnlyAgentConfigs,
  ProbeCacheStore,
  resolveCompanionModDataDir,
} from './session-store.js';

export const DEFAULT_PROBE_BUDGET_MS = 2400;
export const DEFAULT_MAX_LIVE_PROBES = 2;

export interface CompanionRunnerDeps {
  dataDir?: string;
  agentCommanderDataDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  version?: string;
  probeBudgetMs?: number;
  maxLiveProbes?: number;
  loadCatalog?: () => LoadedAgentCatalog;
  detectCommandFn?: (
    command: string,
    fallbackCommands?: string[],
  ) => Promise<CommandDetectionResult>;
  createAdapter?: (config: AgentConfig, dataDir: string) => ExternalAgentAdapter;
  now?: () => number;
  emit?: (event: NdjsonEvent) => void;
  signal?: AbortSignal;
}

function defaultCreateAdapter(config: AgentConfig, dataDir: string): ExternalAgentAdapter {
  return config.protocol === 'acp'
    ? new AcpAdapter(config, undefined, dataDir)
    : new CliAdapter(config);
}

function resolveRequestedPermission(raw: unknown): CompanionPermissionTier {
  if (
    raw === 'read-only' ||
    raw === 'workspace-write' ||
    raw === 'workspace-exec' ||
    raw === 'full-access'
  ) {
    return raw;
  }
  return 'read-only';
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; name?: unknown };
  return record.code === 'ABORT_ERR' || record.name === 'AbortError';
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toCompanionUsage(u: UsageInfo): {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
  contextWindow?: number;
} {
  const used = Math.max(0, Math.floor(Number(u.used) || 0));
  const size = Math.max(0, Math.floor(Number(u.size) || 0));
  const hasSplit =
    u.inputTokens !== undefined ||
    u.outputTokens !== undefined ||
    u.cachedInputTokens !== undefined;
  const inputTokens = hasSplit
    ? Math.max(0, Math.floor(Number(u.inputTokens) || 0))
    : used;
  const outputTokens = hasSplit
    ? Math.max(0, Math.floor(Number(u.outputTokens) || 0))
    : 0;
  const cachedInputTokens = hasSplit
    ? Math.max(0, Math.floor(Number(u.cachedInputTokens) || 0))
    : 0;
  const totalTokens = used > 0 ? used : inputTokens + outputTokens + cachedInputTokens;
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    totalTokens,
    ...(size >= 1024 ? { contextWindow: size } : {}),
  };
}

async function probeSingleAgentBounded(
  config: AgentConfig,
  dataDir: string,
  createAdapter: (config: AgentConfig, dataDir: string) => ExternalAgentAdapter,
  timeoutMs: number,
): Promise<AdapterProbeResult | undefined> {
  const adapter = createAdapter(config, dataDir);
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;

  const probePromise = adapter.probe(undefined, true).catch((error) => ({
    installed: true,
    connected: false,
    models: [] as ModelOption[],
    reasoningOptions: [] as ReasoningOption[],
    error: formatErrorMessage(error),
    probedAt: Date.now(),
  }));

  const timeoutPromise = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      void adapter.dispose().catch(() => undefined);
      resolve(undefined);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });

  try {
    const result = await Promise.race([probePromise, timeoutPromise]);
    if (timedOut) {
      void probePromise.catch(() => undefined);
      return undefined;
    }
    return result;
  } finally {
    if (timer) clearTimeout(timer);
    await adapter.dispose().catch(() => undefined);
  }
}

function findMatchingModelOption(models: ModelOption[], requested: string): ModelOption | undefined {
  const needle = requested.trim();
  if (!needle) return undefined;
  const exact = models.find((m) => m.value === needle);
  if (exact) return exact;
  const lower = needle.toLowerCase();
  return models.find((m) => m.name.toLowerCase() === lower || m.value.toLowerCase() === lower);
}

function buildProbeEntriesForAgent(
  config: AgentConfig,
  probeData: Pick<
    CachedProbeEntry,
    'models' | 'currentModel' | 'reasoningOptions' | 'currentReasoningEffort' | 'error'
  > | null,
): ProbeModelEntry[] {
  const entries: ProbeModelEntry[] = [];
  const shortLabel = formatAgentShortLabel(config);
  const supportedEfforts = normalizeCompanionEfforts(probeData?.reasoningOptions ?? []);
  const rawDefaultEffort = probeData?.currentReasoningEffort?.trim().toLowerCase() ?? '';
  const defaultEffort = supportedEfforts.includes(rawDefaultEffort) ? rawDefaultEffort : '';

  const baseDesc = probeData?.error
    ? sanitizeCompanionLabel(probeData.error, 200)
    : sanitizeCompanionLabel(config.description || config.name, 200);

  entries.push({
    model: encodeAgentDefaultSlug(config.id),
    displayName: sanitizeCompanionLabel(`${shortLabel} (Default)`, 80),
    ...(baseDesc ? { description: baseDesc } : {}),
    ...(supportedEfforts.length > 0 ? { supportedEfforts } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
  });

  for (const opt of probeData?.models ?? []) {
    const slug = encodeAgentModelSlug(config.id, opt);
    if (!isValidCompanionModelSlug(slug)) continue;
    const desc = sanitizeCompanionLabel(opt.description || opt.provider || '', 200);
    entries.push({
      model: slug,
      displayName: sanitizeCompanionLabel(`${shortLabel} - ${opt.name}`, 80),
      ...(desc ? { description: desc } : {}),
      ...(supportedEfforts.length > 0 ? { supportedEfforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    });
  }

  return entries;
}

export async function runProbeAction(
  _req: ProbeRequest,
  deps: CompanionRunnerDeps = {},
): Promise<ProbeResponse> {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir;
  const dataDir = deps.dataDir ?? resolveCompanionModDataDir(env, homeDir);
  const now = deps.now ?? (() => Date.now());
  const detectCommandFn = deps.detectCommandFn ?? detectCommand;
  const createAdapter = deps.createAdapter ?? defaultCreateAdapter;
  const probeBudgetMs = Math.max(100, deps.probeBudgetMs ?? DEFAULT_PROBE_BUDGET_MS);
  const maxLiveProbes = Math.max(0, deps.maxLiveProbes ?? DEFAULT_MAX_LIVE_PROBES);

  const catalog = deps.loadCatalog
    ? deps.loadCatalog()
    : loadReadOnlyAgentConfigs({
        env,
        homeDir,
        agentCommanderDataDir: deps.agentCommanderDataDir,
      });

  const enabledAgents = catalog.agents.filter((a) => a.enabled);
  const detections = await Promise.all(
    enabledAgents.map(async (config) => ({
      config,
      detection: await detectCommandFn(config.command, config.fallbackCommands).catch(
        (): CommandDetectionResult => ({ installed: false }),
      ),
    })),
  );

  const installedItems = detections.filter((item) => item.detection.installed);
  if (installedItems.length === 0) {
    return {
      available: false,
      error:
        'No supported ACP/CLI agents found on PATH (dsh, qoder-desktop, qodercli, claude, codex, gemini, codebuddy, qwen, kimi, cursor-agent/agent, copilot, opencode).',
    };
  }

  const probeCache = new ProbeCacheStore(dataDir);
  const cachedMap = await probeCache.getAllFresh(now());
  const resolvedProbeById = new Map<string, CachedProbeEntry>();

  const uncachedAcpTargets: Array<{ config: AgentConfig; resolvedExecutable?: string }> = [];
  for (const { config, detection } of installedItems) {
    const cached = cachedMap.get(config.id);
    if (cached) {
      resolvedProbeById.set(config.id, cached);
      continue;
    }
    if (config.protocol === 'acp' && uncachedAcpTargets.length < maxLiveProbes) {
      uncachedAcpTargets.push({ config, resolvedExecutable: detection.resolvedExecutable });
    }
  }

  if (uncachedAcpTargets.length > 0) {
    const liveEntries: CachedProbeEntry[] = [];
    await Promise.all(
      uncachedAcpTargets.map(async ({ config, resolvedExecutable }) => {
        const live = await probeSingleAgentBounded(config, dataDir, createAdapter, probeBudgetMs);
        if (!live) {
          return;
        }
        const entry: CachedProbeEntry = {
          agentId: config.id,
          installed: live.installed,
          resolvedExecutable: live.resolvedExecutable ?? resolvedExecutable,
          models: live.models,
          currentModel: live.currentModel,
          reasoningOptions: live.reasoningOptions,
          currentReasoningEffort: live.currentReasoningEffort,
          ...(live.error ? { error: live.error } : {}),
          probedAt: now(),
        };
        resolvedProbeById.set(config.id, entry);
        liveEntries.push(entry);
      }),
    );

    if (liveEntries.length > 0) {
      await probeCache.setMany(liveEntries).catch(() => undefined);
    }
  }

  const models: ProbeModelEntry[] = [];
  const seenSlugs = new Set<string>();
  for (const { config } of installedItems) {
    const entries = buildProbeEntriesForAgent(config, resolvedProbeById.get(config.id) ?? null);
    for (const entry of entries) {
      if (models.length >= COMPANION_MAX_MODELS) break;
      if (seenSlugs.has(entry.model)) continue;
      seenSlugs.add(entry.model);
      models.push(entry);
    }
    if (models.length >= COMPANION_MAX_MODELS) break;
  }

  const preferredAgent =
    installedItems.find((item) => item.config.id === catalog.defaultAgentId)?.config ??
    installedItems[0]!.config;

  return {
    available: true,
    version: sanitizeCompanionLabel(deps.version ?? '0.2.0', 48),
    defaultModel: encodeAgentDefaultSlug(preferredAgent.id),
    models,
  };
}

export async function runWarmupAction(deps: CompanionRunnerDeps = {}): Promise<{
  probedAgents: Array<{ agentId: string; modelsCount: number; error?: string }>;
}> {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir;
  const dataDir = deps.dataDir ?? resolveCompanionModDataDir(env, homeDir);
  const now = deps.now ?? (() => Date.now());
  const detectCommandFn = deps.detectCommandFn ?? detectCommand;
  const createAdapter = deps.createAdapter ?? defaultCreateAdapter;
  const probeBudgetMs = Math.max(1000, deps.probeBudgetMs ?? 12_000);

  const catalog = deps.loadCatalog
    ? deps.loadCatalog()
    : loadReadOnlyAgentConfigs({
        env,
        homeDir,
        agentCommanderDataDir: deps.agentCommanderDataDir,
      });

  const enabledAcp = catalog.agents.filter((a) => a.enabled && a.protocol === 'acp');
  const probeCache = new ProbeCacheStore(dataDir);
  const cachedToSave: CachedProbeEntry[] = [];
  const summary: Array<{ agentId: string; modelsCount: number; error?: string }> = [];

  for (const config of enabledAcp) {
    const det = await detectCommandFn(config.command, config.fallbackCommands).catch(
      (): CommandDetectionResult => ({ installed: false }),
    );
    if (!det.installed) continue;

    const live = await probeSingleAgentBounded(config, dataDir, createAdapter, probeBudgetMs);
    if (!live) {
      summary.push({ agentId: config.id, modelsCount: 0, error: 'probe timed out' });
      continue;
    }

    const entry: CachedProbeEntry = {
      agentId: config.id,
      installed: live.installed,
      resolvedExecutable: live.resolvedExecutable,
      models: live.models,
      currentModel: live.currentModel,
      reasoningOptions: live.reasoningOptions,
      currentReasoningEffort: live.currentReasoningEffort,
      ...(live.error ? { error: live.error } : {}),
      probedAt: now(),
    };
    cachedToSave.push(entry);
    summary.push({
      agentId: config.id,
      modelsCount: live.models.length,
      ...(live.error ? { error: live.error } : {}),
    });
  }

  if (cachedToSave.length > 0) {
    await probeCache.setMany(cachedToSave);
  }
  return { probedAgents: summary };
}

export async function runExecAction(
  req: RunRequest,
  deps: CompanionRunnerDeps = {},
): Promise<{ ok: boolean; exitCode: number }> {
  const emit = deps.emit ?? ((event: NdjsonEvent) => process.stdout.write(`${JSON.stringify(event)}\n`));
  const fail = (code: string, message: string): { ok: false; exitCode: number } => {
    emit({
      type: 'error',
      code,
      message: sanitizeCompanionLabel(message, COMPANION_MAX_DIAGNOSTIC_CHARS) || 'Companion adapter failed',
    });
    return { ok: false, exitCode: 1 };
  };

  const promptText = typeof req.prompt === 'string' ? req.prompt.trim() : '';
  if (!promptText) {
    return fail('prompt-required', 'Prompt must be a non-empty string');
  }

  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir;
  const dataDir = deps.dataDir ?? resolveCompanionModDataDir(env, homeDir);
  const now = deps.now ?? (() => Date.now());
  const detectCommandFn = deps.detectCommandFn ?? detectCommand;
  const createAdapter = deps.createAdapter ?? defaultCreateAdapter;

  const cwd = path.resolve(typeof req.cwd === 'string' && req.cwd.trim() ? req.cwd.trim() : process.cwd());
  const ephemeral = req.ephemeral === true;
  const permission = resolveRequestedPermission(req.permission);

  const catalog = deps.loadCatalog
    ? deps.loadCatalog()
    : loadReadOnlyAgentConfigs({
        env,
        homeDir,
        agentCommanderDataDir: deps.agentCommanderDataDir,
      });

  const sessionStore = new CompanionSessionStore(dataDir);
  const probeCache = new ProbeCacheStore(dataDir);
  const knownAgentIds = catalog.agents.map((a) => a.id);
  const enabledAgents = catalog.agents.filter((a) => a.enabled);
  const fallbackAgentId = enabledAgents.some((a) => a.id === catalog.defaultAgentId)
    ? catalog.defaultAgentId
    : (enabledAgents[0]?.id ?? 'dsh');

  const requestedSessionId = typeof req.sessionId === 'string' ? req.sessionId.trim() : '';
  let rawSessionId: string | undefined;
  let publicSessionId = '';
  let targetConfig: AgentConfig | undefined;
  let requestedModel: string | undefined;

  if (requestedSessionId) {
    if (!isValidCompanionSessionId(requestedSessionId)) {
      return fail('invalid-session-id', `Invalid companion sessionId: ${requestedSessionId}`);
    }
    const saved = await sessionStore.get(requestedSessionId);
    if (!saved) {
      return fail('invalid-session-id', `Companion session not found or expired: ${requestedSessionId}`);
    }
    targetConfig = catalog.agents.find((a) => a.id === saved.agentId);
    if (!targetConfig || !targetConfig.enabled) {
      return fail('agent-unavailable', `Agent "${saved.agentId}" is disabled or missing`);
    }
    rawSessionId = saved.rawSessionId;
    publicSessionId = saved.sessionId;
    if (typeof req.model === 'string' && req.model.trim()) {
      const parsed = parseCompanionTargetModel(req.model, knownAgentIds, saved.agentId);
      if (parsed.agentId === saved.agentId && parsed.model) {
        requestedModel = parsed.model;
      }
    }
  } else {
    const parsed = parseCompanionTargetModel(req.model, knownAgentIds, fallbackAgentId);
    targetConfig = catalog.agents.find((a) => a.id === parsed.agentId);
    if (!targetConfig) {
      return fail('unknown-agent', `Unknown agent target: ${parsed.agentId}`);
    }
    if (!targetConfig.enabled) {
      return fail('agent-disabled', `Agent "${targetConfig.id}" is disabled in Agent Commander settings`);
    }
    requestedModel = parsed.model;
    publicSessionId = ephemeral ? '' : CompanionSessionStore.generateSessionId();
  }

  const detection = await detectCommandFn(
    targetConfig.command,
    targetConfig.fallbackCommands,
  ).catch(
    (): CommandDetectionResult => ({ installed: false }),
  );
  if (!detection.installed) {
    return fail(
      'agent-not-installed',
      `External agent "${targetConfig.name}" (${targetConfig.command}) is not installed on PATH`,
    );
  }

  const isFirstTurn = !requestedSessionId;
  const systemPrompt = typeof req.systemPrompt === 'string' ? req.systemPrompt.trim() : '';
  const effectivePrompt =
    isFirstTurn && systemPrompt ? `${systemPrompt}\n\n${req.prompt}` : String(req.prompt);

  if (deps.signal?.aborted) {
    return fail('ABORT_ERR', 'Operation aborted before start');
  }

  const adapter = createAdapter(targetConfig, dataDir);
  let activeRawSessionId = rawSessionId ?? '';
  let activeModelSlug =
    requestedModel && isValidCompanionModelSlug(`${targetConfig.id}/${requestedModel}`)
      ? `${targetConfig.id}/${requestedModel}`
      : encodeAgentDefaultSlug(targetConfig.id);
  let initEmitted = false;
  let thoughtBuffer = '';
  const tools = new Map<string, { name: string; path: string }>();
  let lastUsage:
    | {
        inputTokens: number;
        outputTokens: number;
        cachedInputTokens: number;
        totalTokens: number;
      }
    | undefined;

  const ensureInit = () => {
    if (initEmitted) return;
    initEmitted = true;
    emit({
      type: 'init',
      ...(!ephemeral && publicSessionId ? { sessionId: publicSessionId } : {}),
      model: activeModelSlug,
    });
  };

  const flushThoughts = () => {
    if (!thoughtBuffer.trim()) {
      thoughtBuffer = '';
      return;
    }
    const clean = thoughtBuffer.trim().slice(0, COMPANION_MAX_THINKING_CHARS);
    thoughtBuffer = '';
    emit({ type: 'thinking', text: clean });
  };

  const updateActiveModelFromOptions = (models?: ModelOption[], currentModel?: string) => {
    if (!targetConfig || !currentModel) return;
    const matched = models ? findMatchingModelOption(models, currentModel) : undefined;
    const slug = matched
      ? encodeAgentModelSlug(targetConfig.id, matched)
      : encodeAgentModelSlug(targetConfig.id, { value: currentModel, name: currentModel });
    if (isValidCompanionModelSlug(slug)) {
      activeModelSlug = slug;
    }
  };

  const onAbort = () => {
    if (activeRawSessionId) {
      void adapter.cancel(activeRawSessionId).catch(() => undefined);
    }
    void adapter.dispose().catch(() => undefined);
  };
  deps.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const result = await adapter.runTurn(
      {
        cwd,
        prompt: effectivePrompt,
        sessionId: rawSessionId,
        model: requestedModel,
        reasoningEffort:
          typeof req.reasoningEffort === 'string' && req.reasoningEffort.trim()
            ? req.reasoningEffort.trim()
            : undefined,
        permission,
      },
      {
        onSessionCreated: (sid) => {
          activeRawSessionId = sid;
          ensureInit();
          emit({ type: 'phase', phase: 'thinking' });
        },
        onConfigOptions: (models, currentModel) => {
          updateActiveModelFromOptions(models, currentModel);
        },
        onThought: (chunk) => {
          if (typeof chunk !== 'string' || !chunk) return;
          if (thoughtBuffer.length < COMPANION_MAX_THINKING_CHARS) {
            thoughtBuffer += chunk.slice(0, COMPANION_MAX_THINKING_CHARS - thoughtBuffer.length);
          }
        },
        onToolCall: (activity) => {
          ensureInit();
          flushThoughts();
          const toolName =
            sanitizeCompanionLabel(activity.title || activity.kind || 'tool', 64) || 'tool';
          const relPath = extractWorkspaceRelativePath(cwd, activity.rawInput);
          tools.set(activity.callId, { name: toolName, path: relPath });
          emit({
            type: 'tool_start',
            id: activity.callId,
            name: toolName,
            ...(relPath ? { path: relPath } : {}),
          });
        },
        onToolResult: (callId, status, outputPreview) => {
          const prev = tools.get(callId);
          emit({
            type: 'tool_end',
            id: callId,
            ok: status === 'completed',
            ...(prev?.path ? { path: prev.path } : {}),
            ...(outputPreview
              ? { output: outputPreview.slice(0, COMPANION_MAX_DIAGNOSTIC_CHARS) }
              : {}),
          });
        },
        onText: (chunk) => {
          if (typeof chunk !== 'string' || !chunk) return;
          ensureInit();
          flushThoughts();
          emit({ type: 'delta', text: chunk });
        },
        onUsage: (u) => {
          const formatted = toCompanionUsage(u);
          const { contextWindow, ...counts } = formatted;
          lastUsage = counts;
          emit({
            type: 'usage',
            ...counts,
            ...(contextWindow ? { contextWindow } : {}),
          });
        },
        onPermissionRequest: async (permReq) => {
          const evaluation = evaluateCompanionPermission({
            tier: permission,
            workspaceRoot: cwd,
            toolName: permReq.toolName,
            rawInput: permReq.rawInput,
          });
          return evaluation.action === 'allow' ? 'allow' : 'deny';
        },
      },
    );

    if (deps.signal?.aborted) {
      return fail('ABORT_ERR', 'Operation aborted');
    }

    ensureInit();
    flushThoughts();
    updateActiveModelFromOptions(result.models, result.currentModel);

    if (result.usage) {
      const { contextWindow: _cw, ...counts } = toCompanionUsage(result.usage);
      lastUsage = counts;
    }

    const finalRawSessionId = result.sessionId || activeRawSessionId;
    if (!ephemeral && publicSessionId && finalRawSessionId) {
      await sessionStore.save(
        {
          sessionId: publicSessionId,
          agentId: targetConfig.id,
          rawSessionId: finalRawSessionId,
          model: activeModelSlug,
          cwd,
          updatedAt: now(),
        },
        { ephemeral: false },
      );

      if (result.models && result.models.length > 0) {
        await probeCache
          .setMany([
            {
              agentId: targetConfig.id,
              installed: true,
              models: result.models,
              currentModel: result.currentModel,
              reasoningOptions: result.reasoningOptions ?? [],
              currentReasoningEffort: result.currentReasoningEffort,
              probedAt: now(),
            },
          ])
          .catch(() => undefined);
      }
    }

    emit({
      type: 'done',
      text: result.outputText,
      model: activeModelSlug,
      ...(!ephemeral && publicSessionId ? { sessionId: publicSessionId } : {}),
      ...(lastUsage ? { usage: lastUsage } : {}),
    });

    return { ok: true, exitCode: 0 };
  } catch (error) {
    if (isAbortError(error, deps.signal)) {
      return fail('ABORT_ERR', 'Companion adapter execution aborted');
    }
    const msg = formatErrorMessage(error);
    if (/does not support session\/resume/i.test(msg)) {
      return fail('resume-unsupported', msg);
    }
    return fail('agent-execution-failed', msg);
  } finally {
    deps.signal?.removeEventListener('abort', onAbort);
    await adapter.dispose().catch(() => undefined);
  }
}
