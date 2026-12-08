export type PermissionTier = 'read-only' | 'workspace-write' | 'full-access';

export type CliPermissionTier = 'read-only' | 'workspace-write' | 'workspace-exec' | 'full-access';

export type CliNdjsonDialect = 'dsh' | 'claude' | 'codex' | 'gemini' | 'generic';

export type IsolationMode = 'auto' | 'worktree' | 'none';

export type AgentProtocol = 'acp' | 'cli';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface CliAdapterOptions {
  promptVia: 'arg' | 'stdin';
  argsTemplate: string[];
  resumeArgsTemplate?: string[];
  outputFormat: 'text' | 'ndjson';
  ndjsonDialect?: CliNdjsonDialect;
  sessionIdField?: string;
  permissionArgs?: Partial<Record<CliPermissionTier, string[]>>;
}

export interface AgentConfig {
  id: string;
  name: string;
  description?: string;
  protocol: AgentProtocol;
  command: string;
  fallbackCommands?: string[];
  args: string[];
  env?: Record<string, string>;
  enabled: boolean;
  builtin?: boolean;
  cliOptions?: CliAdapterOptions;
}

export interface ModelOption {
  value: string;
  name: string;
  provider?: string;
  description?: string;
}

export interface ReasoningOption {
  value: string;
  name: string;
  description?: string;
}

export interface AgentRuntimeInfo {
  id: string;
  name: string;
  description?: string;
  protocol: AgentProtocol;
  enabled: boolean;
  builtin: boolean;
  command: string;
  fallbackCommands?: string[];
  args: string[];
  installed: boolean;
  resolvedExecutable?: string;
  connected: boolean;
  models: ModelOption[];
  currentModel?: string;
  reasoningOptions: ReasoningOption[];
  currentReasoningEffort?: string;
  lastProbeAt?: number;
  probeError?: string;
}

export interface CommanderSettings {
  commanderEnabled: boolean;
  defaultPermission: PermissionTier;
  defaultAgentId: string;
  defaultModel?: string;
  defaultReasoningEffort?: string;
  autoWorktree: boolean;
  defaultWaitMs: number;
  agents: AgentConfig[];
}

export interface ToolActivity {
  callId: string;
  title: string;
  kind?: string;
  status: 'in_progress' | 'completed' | 'failed' | 'waiting_approval';
  rawInput?: unknown;
  outputPreview?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface PendingApproval {
  approvalId: string;
  taskId: string;
  agentId: string;
  toolName: string;
  summary: string;
  rawInput?: unknown;
  reason: string;
  riskLevel: 'low' | 'medium' | 'high';
  createdAt: number;
}

export interface WorktreeInfo {
  repoRoot: string;
  worktreePath: string;
  branch: string;
  baseSha: string;
  baseBranch: string;
  baseDirty: boolean;
}

export interface ChangedFileEntry {
  path: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'unknown';
}

export interface DiffSummary {
  changedFiles: ChangedFileEntry[];
  statText: string;
  diffPreview: string;
  truncated: boolean;
}

export interface UsageInfo {
  used: number;
  size: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
}

export interface TaskRecord {
  taskId: string;
  sessionId?: string;
  agentId: string;
  agentName: string;
  model?: string;
  reasoningEffort?: string;
  permission: PermissionTier;
  prompt: string;
  requestedCwd: string;
  effectiveCwd: string;
  isolation: IsolationMode;
  isolationFallbackReason?: string;
  worktree?: WorktreeInfo;
  worktreeState?: 'active' | 'merged' | 'discarded' | 'conflict';
  status: TaskStatus;
  stopReason?: string;
  outputText: string;
  thoughtSummary?: string;
  error?: string;
  toolActivities: ToolActivity[];
  pendingApprovals: PendingApproval[];
  diffSummary?: DiffSummary;
  usage?: UsageInfo;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

export interface DashboardState {
  settings: CommanderSettings;
  agents: AgentRuntimeInfo[];
  tasks: TaskRecord[];
  pendingApprovals: PendingApproval[];
  serverTime: number;
}
