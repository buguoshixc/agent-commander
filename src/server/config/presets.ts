import { constants as fsConstants, existsSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentConfig } from '../../shared/types.js';
import {
  discoverQoderDesktopRuntime,
  isQoderDesktopCommand,
} from './qoder-discovery.js';

export const BUILTIN_AGENT_PRESETS: AgentConfig[] = [
  // DeepSeek Harness (ACP) — verified locally (`dsh --profile acp`)
  {
    id: 'dsh',
    name: 'DeepSeek Harness (DSH)',
    description: 'Local DeepSeek Harness over persistent ACP JSON-RPC stdio (--profile acp).',
    protocol: 'acp',
    command: 'dsh',
    args: ['--profile', 'acp'],
    enabled: true,
    builtin: true,
  },
  // DeepSeek Harness Headless CLI — verified locally (`dsh --profile headless --json -`)
  {
    id: 'dsh-headless',
    name: 'DSH Headless CLI',
    description: 'DeepSeek Harness one-shot CLI fallback (--profile headless --json).',
    protocol: 'cli',
    command: 'dsh',
    args: [],
    enabled: false,
    builtin: true,
    cliOptions: {
      promptVia: 'stdin',
      argsTemplate: ['--profile', 'headless', '--json', '-'],
      resumeArgsTemplate: ['--profile', 'headless', '--json', '--session-id', '{{sessionId}}', '-'],
      outputFormat: 'ndjson',
      ndjsonDialect: 'dsh',
      sessionIdField: 'sessionId',
    },
  },
  // Qoder / Qoder CN Desktop (ACP) — verified locally via qoder-discovery
  {
    id: 'qoder-desktop',
    name: 'Qoder Desktop (ACP)',
    description: 'Local Qoder / Qoder CN Desktop bundled runtime over persistent ACP (--acp).',
    protocol: 'acp',
    command: 'qoder-desktop',
    args: ['--acp'],
    enabled: true,
    builtin: true,
  },
  // Qoder CLI / Qoder CN CLI (ACP) — verified per official CLI flags (`qodercli` / `qoderclicn --acp`)
  {
    id: 'qoder-cli',
    name: 'Qoder CLI (ACP)',
    description: 'Standalone Qoder CLI / Qoder CLI CN over persistent ACP (qodercli / qoderclicn --acp).',
    protocol: 'acp',
    command: 'qodercli',
    fallbackCommands: ['qoderclicn'],
    args: ['--acp'],
    enabled: true,
    builtin: true,
  },
  // Claude Code ACP adapter — preset per official ACP wrapper (`claude-code-acp`)
  {
    id: 'claude-acp',
    name: 'Claude Code (ACP)',
    description: 'Claude Code ACP adapter if installed on PATH.',
    protocol: 'acp',
    command: 'claude-code-acp',
    args: [],
    enabled: true,
    builtin: true,
  },
  // Claude Code native headless CLI — preset per official docs (`claude -p --output-format stream-json --verbose`, `--resume`, `--permission-mode`)
  {
    id: 'claude-cli',
    name: 'Claude Code (CLI)',
    description: 'Anthropic Claude Code native headless stream-json mode with session resume and permission mapping.',
    protocol: 'cli',
    command: 'claude',
    args: [],
    enabled: true,
    builtin: true,
    cliOptions: {
      promptVia: 'stdin',
      argsTemplate: [
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
      ],
      resumeArgsTemplate: [
        '-p',
        '--resume',
        '{{sessionId}}',
        '--output-format',
        'stream-json',
        '--verbose',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
      ],
      outputFormat: 'ndjson',
      ndjsonDialect: 'claude',
      sessionIdField: 'session_id',
      permissionArgs: {
        'read-only': ['--permission-mode', 'plan'],
        'workspace-write': ['--permission-mode', 'acceptEdits'],
        'workspace-exec': ['--permission-mode', 'acceptEdits', '--allowedTools', 'Bash'],
        'full-access': ['--permission-mode', 'bypassPermissions'],
      },
    },
  },
  // OpenAI Codex ACP adapter — preset per official ACP wrapper (`codex-acp`)
  {
    id: 'codex-acp',
    name: 'OpenAI Codex (ACP)',
    description: 'OpenAI Codex ACP adapter if installed on PATH.',
    protocol: 'acp',
    command: 'codex-acp',
    args: [],
    enabled: true,
    builtin: true,
  },
  // OpenAI Codex native headless CLI — preset per openai/codex docs (global `--ask-for-approval` / `--sandbox` precede `exec` and `exec resume`)
  {
    id: 'codex-cli',
    name: 'OpenAI Codex (CLI)',
    description: 'OpenAI Codex native headless mode (codex exec --json / exec resume) with sandbox and approval flags.',
    protocol: 'cli',
    command: 'codex',
    args: [],
    enabled: true,
    builtin: true,
    cliOptions: {
      promptVia: 'stdin',
      argsTemplate: [
        '--ask-for-approval',
        'never',
        '{{permissionArgs}}',
        'exec',
        '--json',
        '--skip-git-repo-check',
        '--model',
        '{{model}}',
        '-c',
        'model_reasoning_effort={{reasoningEffort}}',
        '-',
      ],
      resumeArgsTemplate: [
        '--ask-for-approval',
        'never',
        '{{permissionArgs}}',
        'exec',
        'resume',
        '--json',
        '--skip-git-repo-check',
        '--model',
        '{{model}}',
        '-c',
        'model_reasoning_effort={{reasoningEffort}}',
        '{{sessionId}}',
        '-',
      ],
      outputFormat: 'ndjson',
      ndjsonDialect: 'codex',
      sessionIdField: 'thread_id',
      permissionArgs: {
        'read-only': ['--sandbox', 'read-only'],
        'workspace-write': ['--sandbox', 'workspace-write'],
        'workspace-exec': ['--sandbox', 'workspace-write'],
        'full-access': ['--sandbox', 'danger-full-access'],
      },
    },
  },
  // Google Gemini CLI native ACP — preset per geminicli.com docs (`gemini --acp`; legacy `--experimental-acp`)
  {
    id: 'gemini-acp',
    name: 'Gemini CLI (ACP)',
    description: 'Google Gemini CLI over native ACP JSON-RPC stdio (gemini --acp; legacy versions may use --experimental-acp).',
    protocol: 'acp',
    command: 'gemini',
    args: ['--acp'],
    enabled: true,
    builtin: true,
  },
  // Google Gemini CLI headless CLI — upgraded per geminicli.com docs (`-p`, `--output-format stream-json`, `--resume`, `--approval-mode`)
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    description: 'Google Gemini CLI headless stream-json mode with session resume and approval tiers.',
    protocol: 'cli',
    command: 'gemini',
    args: [],
    enabled: true,
    builtin: true,
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: [
        '-p',
        '{{prompt}}',
        '--output-format',
        'stream-json',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
      ],
      resumeArgsTemplate: [
        '--resume',
        '{{sessionId}}',
        '-p',
        '{{prompt}}',
        '--output-format',
        'stream-json',
        '--model',
        '{{model}}',
        '{{permissionArgs}}',
      ],
      outputFormat: 'ndjson',
      ndjsonDialect: 'gemini',
      sessionIdField: 'session_id',
      permissionArgs: {
        'read-only': ['--approval-mode', 'plan'],
        'workspace-write': ['--approval-mode', 'auto_edit'],
        'workspace-exec': ['--approval-mode', 'auto_edit'],
        'full-access': ['--approval-mode', 'yolo'],
      },
    },
  },
  // Tencent CodeBuddy Code native ACP — preset per @tencent-ai/codebuddy-code docs (`codebuddy --acp`)
  {
    id: 'codebuddy-acp',
    name: 'CodeBuddy Code (ACP)',
    description: 'Tencent CodeBuddy Code CLI over native ACP JSON-RPC stdio (codebuddy --acp).',
    protocol: 'acp',
    command: 'codebuddy',
    args: ['--acp'],
    enabled: true,
    builtin: true,
  },
  // Alibaba Qwen Code native ACP — preset per QwenLM/qwen-code docs (`qwen --acp`; legacy `--experimental-acp`)
  {
    id: 'qwen-acp',
    name: 'Qwen Code (ACP)',
    description: 'Alibaba Qwen Code CLI over native ACP JSON-RPC stdio (qwen --acp; legacy versions may use --experimental-acp).',
    protocol: 'acp',
    command: 'qwen',
    args: ['--acp'],
    enabled: true,
    builtin: true,
  },
  // Moonshot AI Kimi Code CLI native ACP — preset per MoonshotAI/kimi-cli docs (`kimi acp`)
  {
    id: 'kimi-acp',
    name: 'Kimi Code CLI (ACP)',
    description: 'Moonshot AI Kimi Code CLI over native ACP JSON-RPC stdio (kimi acp).',
    protocol: 'acp',
    command: 'kimi',
    args: ['acp'],
    enabled: true,
    builtin: true,
  },
  // Cursor Agent CLI native ACP — preset per cursor.com/docs/cli (`cursor-agent acp` with `agent` alias fallback)
  {
    id: 'cursor-acp',
    name: 'Cursor Agent (ACP)',
    description: 'Cursor Agent CLI over native ACP JSON-RPC stdio (cursor-agent acp / agent acp).',
    protocol: 'acp',
    command: 'cursor-agent',
    fallbackCommands: ['agent'],
    args: ['acp'],
    enabled: true,
    builtin: true,
  },
  // GitHub Copilot CLI native ACP — preset per GitHub Copilot CLI ACP docs (`copilot --acp --stdio`)
  {
    id: 'copilot-acp',
    name: 'GitHub Copilot CLI (ACP)',
    description: 'GitHub Copilot CLI over native ACP JSON-RPC stdio (copilot --acp --stdio).',
    protocol: 'acp',
    command: 'copilot',
    args: ['--acp', '--stdio'],
    enabled: true,
    builtin: true,
  },
  // OpenCode native ACP — preset per OpenCode docs (`opencode acp`)
  {
    id: 'opencode-acp',
    name: 'OpenCode (ACP)',
    description: 'OpenCode agent running in ACP mode (`opencode acp`).',
    protocol: 'acp',
    command: 'opencode',
    args: ['acp'],
    enabled: true,
    builtin: true,
  },
];

export interface SpawnSpec {
  executable: string;
  args: string[];
  resolvedFrom?: string;
}

export interface CommandDetectionResult {
  installed: boolean;
  resolvedExecutable?: string;
}

async function isFileExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getCandidateExtensions(command: string): string[] {
  if (process.platform !== 'win32') {
    return [''];
  }
  if (path.extname(command)) {
    return [''];
  }
  const pathext = process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD';
  const parsed = pathext
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean);
  const preferred = ['.EXE', '.CMD', '.BAT', '.COM'];
  return [
    ...preferred.filter((ext) => parsed.some((p) => p.toUpperCase() === ext)),
    ...parsed.filter((p) => !preferred.includes(p.toUpperCase())),
  ];
}

export async function findExecutableOnPath(command: string): Promise<string | undefined> {
  const trimmed = command.trim();
  if (!trimmed) {
    return undefined;
  }

  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\') || path.isAbsolute(trimmed);
  const extensions = getCandidateExtensions(trimmed);

  if (hasSeparator) {
    const resolved = path.resolve(trimmed);
    for (const ext of extensions) {
      const candidate =
        !ext || resolved.toLowerCase().endsWith(ext.toLowerCase()) ? resolved : `${resolved}${ext}`;
      if (existsSync(candidate) && (await isFileExecutable(candidate))) {
        return candidate;
      }
    }
    return undefined;
  }

  const pathEnv = process.env.PATH ?? process.env.Path ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(
        dir,
        ext && !trimmed.toLowerCase().endsWith(ext.toLowerCase()) ? `${trimmed}${ext}` : trimmed,
      );
      if (existsSync(candidate) && (await isFileExecutable(candidate))) {
        return candidate;
      }
    }
  }

  return undefined;
}

/**
 * Resolve npm `.cmd` shims on Windows directly to `node <entry.js>` so child
 * processes run without cmd.exe shell framing or orphan process leaks.
 */
export async function resolveNpmCmdShim(cmdPath: string): Promise<string | undefined> {
  if (process.platform !== 'win32' || !cmdPath.toLowerCase().endsWith('.cmd')) {
    return undefined;
  }
  try {
    const content = await readFile(cmdPath, 'utf8');
    const dp0 = path.dirname(cmdPath);
    // Standard npm cmd shim invokes: "%_prog%"  "%dp0%\node_modules\...\bin.js" %*
    const match = content.match(/"%dp0%\\([^"]+\.(?:[cm]?js))"/i);
    if (!match || !match[1]) {
      return undefined;
    }
    const target = path.resolve(dp0, match[1]);
    if (existsSync(target)) {
      return target;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function resolveFallbackExecutable(
  command: string,
  fallbackCommands?: string[],
): Promise<string | undefined> {
  const primaryLower = command.trim().toLowerCase();
  const candidates: string[] = [];
  const seen = new Set<string>([primaryLower]);

  const pushCandidate = (candidate: string | undefined): void => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    candidates.push(trimmed);
  };

  for (const alias of fallbackCommands ?? []) {
    pushCandidate(alias);
  }
  if (primaryLower === 'qodercli') {
    pushCandidate('qoderclicn');
  }

  for (const candidate of candidates) {
    const resolved = await findExecutableOnPath(candidate);
    if (resolved) {
      return resolved;
    }
  }
  return undefined;
}

export async function detectCommand(
  command: string,
  fallbackCommands?: string[],
): Promise<CommandDetectionResult> {
  const found = await findExecutableOnPath(command);
  if (found) {
    const shimEntry = await resolveNpmCmdShim(found);
    return {
      installed: true,
      resolvedExecutable: shimEntry ?? found,
    };
  }

  if (isQoderDesktopCommand(command)) {
    const discovered = await discoverQoderDesktopRuntime();
    if (discovered) {
      return {
        installed: true,
        resolvedExecutable: discovered.runtimePath,
      };
    }
  }

  const fallback = await resolveFallbackExecutable(command, fallbackCommands);
  if (fallback) {
    const shimEntry = await resolveNpmCmdShim(fallback);
    return {
      installed: true,
      resolvedExecutable: shimEntry ?? fallback,
    };
  }

  return { installed: false };
}

function hasConfigDirArg(args: string[]): boolean {
  return args.some((arg) => arg === '--config-dir' || arg.startsWith('--config-dir='));
}

export async function resolveSpawnSpec(
  command: string,
  args: string[],
  fallbackCommands?: string[],
): Promise<SpawnSpec> {
  const found = await findExecutableOnPath(command);

  if (!found && isQoderDesktopCommand(command)) {
    const discovered = await discoverQoderDesktopRuntime();
    if (discovered) {
      const finalArgs = [...args];
      if (discovered.configDir && !hasConfigDirArg(finalArgs)) {
        finalArgs.push('--config-dir', discovered.configDir);
      }
      return {
        executable: process.execPath,
        args: [discovered.runtimePath, ...finalArgs],
        resolvedFrom: discovered.source,
      };
    }
  }

  const resolved = found ?? (await resolveFallbackExecutable(command, fallbackCommands));
  if (!resolved) {
    throw new Error(
      `Command not found on PATH: ${command}${
        fallbackCommands?.length ? ` (fallbacks: ${fallbackCommands.join(', ')})` : ''
      }`,
    );
  }
  const shimEntry = await resolveNpmCmdShim(resolved);
  if (shimEntry) {
    return {
      executable: process.execPath,
      args: [shimEntry, ...args],
      resolvedFrom: resolved,
    };
  }
  if (/\.(?:mjs|cjs|js)$/i.test(resolved)) {
    return {
      executable: process.execPath,
      args: [resolved, ...args],
    };
  }
  return {
    executable: resolved,
    args: [...args],
  };
}
