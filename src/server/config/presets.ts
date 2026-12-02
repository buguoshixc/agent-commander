import { constants as fsConstants, existsSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentConfig } from '../../shared/types.js';

export const BUILTIN_AGENT_PRESETS: AgentConfig[] = [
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
      sessionIdField: 'sessionId',
    },
  },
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
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    description: 'Google Gemini CLI non-interactive mode fallback.',
    protocol: 'cli',
    command: 'gemini',
    args: [],
    enabled: true,
    builtin: true,
    cliOptions: {
      promptVia: 'arg',
      argsTemplate: ['-p', '{{prompt}}'],
      outputFormat: 'text',
    },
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

export async function detectCommand(command: string): Promise<CommandDetectionResult> {
  const found = await findExecutableOnPath(command);
  if (!found) {
    return { installed: false };
  }
  const shimEntry = await resolveNpmCmdShim(found);
  return {
    installed: true,
    resolvedExecutable: shimEntry ?? found,
  };
}

export async function resolveSpawnSpec(command: string, args: string[]): Promise<SpawnSpec> {
  const found = await findExecutableOnPath(command);
  if (!found) {
    throw new Error(`Command not found on PATH: ${command}`);
  }
  const shimEntry = await resolveNpmCmdShim(found);
  if (shimEntry) {
    return {
      executable: process.execPath,
      args: [shimEntry, ...args],
      resolvedFrom: found,
    };
  }
  if (/\.(?:mjs|cjs|js)$/i.test(found)) {
    return {
      executable: process.execPath,
      args: [found, ...args],
    };
  }
  return {
    executable: found,
    args: [...args],
  };
}
