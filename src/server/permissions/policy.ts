import os from 'node:os';
import path from 'node:path';
import type { PermissionTier } from '../../shared/types.js';

export type CompanionPermissionTier = 'read-only' | 'workspace-write' | 'workspace-exec' | 'full-access';

export interface PermissionEvaluationInput {
  tier: PermissionTier;
  workspaceRoot: string;
  toolName: string;
  rawInput?: unknown;
}

export interface CompanionPermissionEvaluationInput {
  tier: CompanionPermissionTier;
  workspaceRoot: string;
  toolName: string;
  rawInput?: unknown;
}

export interface PermissionEvaluation {
  action: 'allow' | 'ask';
  riskLevel: 'low' | 'medium' | 'high';
  reason: string;
  summary: string;
}

const READ_ONLY_TOOL_PATTERNS = [
  /^read$/i,
  /^read_file$/i,
  /^read_text_file$/i,
  /^read_image$/i,
  /^readfile$/i,
  /^view_file$/i,
  /^view_?file/i,
  /^glob$/i,
  /^glob_files$/i,
  /^grep$/i,
  /^search/i,
  /^find/i,
  /^list_dir$/i,
  /^list_?directory$/i,
  /^list_files$/i,
  /^ls$/i,
  /^web_search$/i,
  /^websearch$/i,
  /^web_fetch$/i,
  /^webfetch$/i,
  /^todo/i,
];

const WRITE_TOOL_PATTERNS = [
  /^write/i,
  /^writefile$/i,
  /^edit/i,
  /^multi_?edit$/i,
  /^notebook_?edit$/i,
  /^str_replace/i,
  /^patch/i,
  /^apply_?patch$/i,
  /^create_file/i,
  /^delete/i,
  /^deletefile$/i,
  /^remove/i,
  /^move/i,
  /^rename/i,
  /^mkdir/i,
  /^fs_write/i,
];

const EXEC_TOOL_PATTERNS = [
  /^bash$/i,
  /^pwsh$/i,
  /^powershell$/i,
  /^shell$/i,
  /^terminal/i,
  /^run_command$/i,
  /^run_?shell/i,
  /^exec$/i,
  /^execute/i,
  /^command$/i,
];

const HIGH_RISK_COMMAND_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+-[a-zA-Z]*[rf]|-[a-zA-Z]*(?:rf|fr)[a-zA-Z]*\b|--recursive\b)/i,
    reason: '检测到递归/强制删除命令 (rm -rf)',
  },
  {
    pattern: /\bRemove-Item\b[^;\n]*\b-Recurse\b/i,
    reason: '检测到 PowerShell 递归删除命令 (Remove-Item -Recurse)',
  },
  {
    pattern: /\b(?:rmdir|rd)\s+\/[sq]/i,
    reason: '检测到 Windows 递归目录删除命令 (rmdir /s)',
  },
  {
    pattern: /\bdel\s+(?:\/[sfq]\s+)*\/s\b/i,
    reason: '检测到 Windows 递归文件删除命令 (del /s)',
  },
  {
    pattern: /\bgit\s+push\b/i,
    reason: '检测到远程推送操作 (git push)',
  },
  {
    pattern: /\bgit\s+reset\s+--hard\b/i,
    reason: '检测到破坏性 Git 重置命令 (git reset --hard)',
  },
  {
    pattern: /\bgit\s+clean\s+-[a-zA-Z]*f/i,
    reason: '检测到破坏性 Git 清理命令 (git clean -f)',
  },
  {
    pattern: /\bgit\s+checkout\s+--\s+\./i,
    reason: '检测到覆盖全部工作区修改命令 (git checkout -- .)',
  },
  {
    pattern: /\bgit\s+branch\s+-D\b/,
    reason: '检测到强制删除分支命令 (git branch -D)',
  },
  {
    pattern: /(?:^|[;&|]\s*)sudo\b/i,
    reason: '检测到提权命令 (sudo)',
  },
  {
    pattern: /\b(?:npm|pnpm|yarn)\s+(?:install|i|add)\b[^;\n]*(?:\s-g\b|\s--global\b)/i,
    reason: '检测到全局包安装命令',
  },
  {
    pattern: /\b(?:winget|choco|scoop)\s+(?:install|uninstall|upgrade)\b/i,
    reason: '检测到系统级软件管理命令',
  },
  {
    pattern: /\b(?:reg\s+(?:delete|add)|shutdown|format|diskpart|bcdedit)\b/i,
    reason: '检测到高危系统配置或磁盘命令',
  },
  {
    pattern: /\b(?:curl|wget|irm|iwr)\b[^|;\n]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex)\b/i,
    reason: '检测到远程脚本管道执行命令',
  },
  {
    pattern: /\bInvoke-Expression\b|(?:^|[;&|\s])iex\s+/i,
    reason: '检测到 PowerShell 动态执行命令 (Invoke-Expression / iex)',
  },
];

const SAFE_READ_COMMAND_PREFIXES = [
  'git status',
  'git diff',
  'git log',
  'git show',
  'git branch',
  'git rev-parse',
  'ls',
  'dir',
  'pwd',
  'cat',
  'type',
  'head',
  'tail',
  'wc',
  'get-childitem',
  'get-content',
  'select-string',
  'which',
  'where',
  'echo',
  'node -v',
  'node --version',
  'npm -v',
  'git --version',
];

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathInsideRoot(root: string, target: string): boolean {
  const normRoot = normalizeForCompare(root);
  const normTarget = normalizeForCompare(path.resolve(root, target));
  const rel = path.relative(normRoot, normTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isSensitivePath(root: string, target: string): string | undefined {
  const resolved = path.resolve(root, target);
  const normalizedSlashes = resolved.replace(/\\/g, '/').toLowerCase();
  const homeSlashes = os.homedir().replace(/\\/g, '/').toLowerCase();

  if (normalizedSlashes.includes('/.git/hooks') || normalizedSlashes.endsWith('/.git/config')) {
    return '目标路径涉及受保护的 .git/hooks 或 .git/config';
  }
  const sensitiveUserDirs = ['/.ssh', '/.aws', '/.gnupg', '/.kube'];
  for (const dir of sensitiveUserDirs) {
    if (normalizedSlashes.startsWith(`${homeSlashes}${dir}`)) {
      return `目标路径涉及用户敏感凭据目录 (${dir.slice(1)})`;
    }
  }
  if (
    normalizedSlashes.startsWith('c:/windows') ||
    normalizedSlashes.startsWith('/etc/') ||
    normalizedSlashes === '/etc' ||
    normalizedSlashes.startsWith('/usr/')
  ) {
    return '目标路径涉及系统目录';
  }
  return undefined;
}

export function isCompanionSensitivePath(root: string, target: string): string | undefined {
  const baseSensitive = isSensitivePath(root, target);
  if (baseSensitive) {
    return baseSensitive;
  }

  const resolved = path.resolve(root, target);
  const normalizedSlashes = resolved.replace(/\\/g, '/').toLowerCase();
  const homeSlashes = os.homedir().replace(/\\/g, '/').toLowerCase();
  const baseName = path.posix.basename(normalizedSlashes);

  if (
    normalizedSlashes === `${homeSlashes}/.gemini/antigravity` ||
    normalizedSlashes.startsWith(`${homeSlashes}/.gemini/antigravity/`)
  ) {
    return '目标路径涉及 Antigravity / Powertools 私有配置数据目录 (~/.gemini/antigravity)';
  }
  if (baseName === '.env' || baseName.startsWith('.env.')) {
    return `目标路径涉及敏感环境变量文件 (${path.basename(resolved)})`;
  }
  return undefined;
}

function findSensitiveCommandReference(command: string, workspaceRoot: string): string | undefined {
  const normalized = command.replace(/\\/g, '/');
  if (/(?:^|[\s"'=])(?:\S*\/)?\.git\/(?:hooks(?:\/|$)|config(?=$|[\s"'&;|]))/i.test(normalized)) {
    return '命令涉及受保护的 .git/hooks 或 .git/config';
  }
  if (/(?:~|\/)\.gemini\/antigravity(?:\/|$|[\s"'&;|])/i.test(normalized)) {
    return '命令涉及受保护的 ~/.gemini/antigravity 目录';
  }
  if (/(?:~|\/)\.(?:ssh|aws|gnupg|kube)(?:\/|$|[\s"'&;|])/i.test(normalized)) {
    return '命令涉及用户敏感凭据目录';
  }
  if (/(?:^|[\s"'=/])\.env(?:\.[a-zA-Z0-9_-]+)?(?=$|[\s"'&;|])/i.test(normalized)) {
    return '命令涉及敏感环境变量文件 (.env)';
  }

  // Also check explicit path tokens inside the command
  const pathTokens = command.match(/(?:[a-zA-Z]:[\\/][^\s"'`;&|<>]+|(?:^|\s)\/[a-zA-Z0-9._-]+(?:\/[^\s"'`;&|<>]+)*)/g);
  if (pathTokens) {
    for (const rawToken of pathTokens) {
      const candidate = rawToken.trim();
      if (/^\/[a-zA-Z]{1,2}$/.test(candidate)) continue;
      const sensitive = isCompanionSensitivePath(workspaceRoot, candidate);
      if (sensitive) {
        return sensitive;
      }
    }
  }
  return undefined;
}

function extractStringsByKeys(value: unknown, keys: Set<string>, out: string[], depth = 0): void {
  if (depth > 4 || value == null) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      extractStringsByKeys(item, keys, out, depth + 1);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (keys.has(k.toLowerCase())) {
        if (typeof v === 'string' && v.trim()) {
          out.push(v.trim());
        } else if (Array.isArray(v)) {
          for (const item of v) {
            if (typeof item === 'string' && item.trim()) {
              out.push(item.trim());
            }
          }
        }
      }
      if (typeof v === 'object' && v !== null) {
        extractStringsByKeys(v, keys, out, depth + 1);
      }
    }
  }
}

const PATH_KEYS = new Set([
  'path',
  'file_path',
  'filepath',
  'target',
  'target_file',
  'targetfile',
  'destination',
  'dest',
  'src',
  'source',
  'cwd',
  'directory',
  'dir',
  'files',
  'paths',
]);

const COMMAND_KEYS = new Set(['command', 'cmd', 'commandline', 'script', 'command_line']);

export function extractTargetPaths(rawInput: unknown): string[] {
  const paths: string[] = [];
  extractStringsByKeys(rawInput, PATH_KEYS, paths);
  return [...new Set(paths)];
}

export function extractCommandText(rawInput: unknown): string | undefined {
  if (typeof rawInput === 'string' && rawInput.trim()) {
    return rawInput.trim();
  }
  const cmds: string[] = [];
  extractStringsByKeys(rawInput, COMMAND_KEYS, cmds);
  if (cmds.length > 0) {
    return cmds.join(' && ');
  }
  return undefined;
}

function isSafeReadOnlyCommand(command: string): boolean {
  if (/[><`]|(\$\()/.test(command)) {
    return false;
  }
  const segments = command
    .split(/\s*(?:&&|\|\||;|\|)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) {
    return false;
  }
  return segments.every((segment) => {
    const lower = segment.toLowerCase();
    return SAFE_READ_COMMAND_PREFIXES.some(
      (prefix) => lower === prefix || lower.startsWith(`${prefix} `),
    );
  });
}

function findOutsideDestructivePath(command: string, workspaceRoot: string): string | undefined {
  const hasWriteOrDeleteVerb =
    /\b(?:rm|del|rmdir|rd|mv|cp|Remove-Item|Move-Item|Copy-Item|Set-Content|Out-File|chmod|chown)\b/i.test(
      command,
    ) || /(?:^|[^>])>{1,2}\s*\S/.test(command);
  if (!hasWriteOrDeleteVerb) {
    return undefined;
  }

  // Match Windows absolute paths (C:\... or C:/...) or Unix root paths (/foo/bar)
  const pathTokens = command.match(/(?:[a-zA-Z]:[\\/][^\s"'`;&|<>]+|(?:^|\s)\/[a-zA-Z0-9._-]+(?:\/[^\s"'`;&|<>]+)*)/g);
  if (!pathTokens) {
    return undefined;
  }
  for (const token of pathTokens) {
    const candidate = token.trim();
    // Ignore flags like /s /f /q on Windows commands
    if (/^\/[a-zA-Z]{1,2}$/.test(candidate)) {
      continue;
    }
    if (!isPathInsideRoot(workspaceRoot, candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function matchesAny(value: string, patterns: RegExp[]): boolean {
  return patterns.some((re) => re.test(value));
}

function truncateText(text: string, maxLen = 140): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 3)}...`;
}

export function evaluatePermission(input: PermissionEvaluationInput): PermissionEvaluation {
  const tool = input.toolName.trim() || 'unknown_tool';
  const targetPaths = extractTargetPaths(input.rawInput);
  const commandText = extractCommandText(input.rawInput);

  // 1. Read-only tools
  if (matchesAny(tool, READ_ONLY_TOOL_PATTERNS)) {
    for (const p of targetPaths) {
      const sensitive = isSensitivePath(input.workspaceRoot, p);
      if (sensitive) {
        return {
          action: 'ask',
          riskLevel: 'high',
          reason: sensitive,
          summary: `${tool}: ${truncateText(p)}`,
        };
      }
      if (!isPathInsideRoot(input.workspaceRoot, p) && input.tier !== 'full-access') {
        return {
          action: 'allow',
          riskLevel: 'low',
          reason: '只读工具读取工作区外常规路径自动放行',
          summary: `${tool}: ${truncateText(p)}`,
        };
      }
    }
    return {
      action: 'allow',
      riskLevel: 'low',
      reason: '只读工具自动放行',
      summary: targetPaths[0] ? `${tool}: ${truncateText(targetPaths[0])}` : tool,
    };
  }

  // 2. Shell / command execution tools
  if (matchesAny(tool, EXEC_TOOL_PATTERNS) || (commandText && !matchesAny(tool, WRITE_TOOL_PATTERNS))) {
    const cmd = commandText ?? JSON.stringify(input.rawInput ?? '');
    const summary = `${tool}: ${truncateText(cmd)}`;

    for (const rule of HIGH_RISK_COMMAND_PATTERNS) {
      if (rule.pattern.test(cmd)) {
        return {
          action: 'ask',
          riskLevel: 'high',
          reason: rule.reason,
          summary,
        };
      }
    }

    const outsidePath = findOutsideDestructivePath(cmd, input.workspaceRoot);
    if (outsidePath) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: `命令涉及工作区外路径 (${outsidePath})`,
        summary,
      };
    }

    if (input.tier === 'read-only') {
      if (isSafeReadOnlyCommand(cmd)) {
        return {
          action: 'allow',
          riskLevel: 'low',
          reason: '只读安全查询命令自动放行',
          summary,
        };
      }
      return {
        action: 'ask',
        riskLevel: 'medium',
        reason: '当前权限等级为「只读 (read-only)」，执行命令需要确认',
        summary,
      };
    }

    return {
      action: 'allow',
      riskLevel: 'low',
      reason: `在 ${input.tier} 权限下自动放行常规命令`,
      summary,
    };
  }

  // 3. Write / edit / delete tools
  if (matchesAny(tool, WRITE_TOOL_PATTERNS)) {
    const targetSummary = targetPaths.length > 0 ? targetPaths.map((p) => truncateText(p, 80)).join(', ') : tool;
    const summary = `${tool}: ${targetSummary}`;

    if (input.tier === 'read-only') {
      return {
        action: 'ask',
        riskLevel: 'medium',
        reason: '当前权限等级为「只读 (read-only)」，文件写入操作需要确认',
        summary,
      };
    }

    for (const p of targetPaths) {
      const sensitive = isSensitivePath(input.workspaceRoot, p);
      if (sensitive) {
        return {
          action: 'ask',
          riskLevel: 'high',
          reason: sensitive,
          summary,
        };
      }
      if (input.tier === 'workspace-write' && !isPathInsideRoot(input.workspaceRoot, p)) {
        return {
          action: 'ask',
          riskLevel: 'high',
          reason: `写入目标越出当前工作区/Worktree 边界 (${p})`,
          summary,
        };
      }
    }

    return {
      action: 'allow',
      riskLevel: 'low',
      reason: `在 ${input.tier} 权限下工作区内文件修改自动放行`,
      summary,
    };
  }

  // 4. Unknown tools
  if (input.tier === 'full-access') {
    return {
      action: 'allow',
      riskLevel: 'medium',
      reason: '完全权限模式下放行扩展工具调用',
      summary: tool,
    };
  }

  return {
    action: 'ask',
    riskLevel: 'medium',
    reason: `未分类工具「${tool}」在当前权限等级 (${input.tier}) 下需要确认`,
    summary: tool,
  };
}

export function evaluateCompanionPermission(
  input: CompanionPermissionEvaluationInput,
): PermissionEvaluation {
  const tool = input.toolName.trim() || 'unknown_tool';
  const targetPaths = extractTargetPaths(input.rawInput);
  const commandText = extractCommandText(input.rawInput);

  if (input.tier === 'full-access') {
    return {
      action: 'allow',
      riskLevel: 'medium',
      reason: '完全权限模式 (full-access) 下放行扩展操作',
      summary: targetPaths[0]
        ? `${tool}: ${truncateText(targetPaths[0])}`
        : commandText
          ? `${tool}: ${truncateText(commandText)}`
          : tool,
    };
  }

  for (const p of targetPaths) {
    const sensitive = isCompanionSensitivePath(input.workspaceRoot, p);
    if (sensitive) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: sensitive,
        summary: `${tool}: ${truncateText(p)}`,
      };
    }
  }

  if (commandText) {
    const sensitiveCmd = findSensitiveCommandReference(commandText, input.workspaceRoot);
    if (sensitiveCmd) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: sensitiveCmd,
        summary: `${tool}: ${truncateText(commandText)}`,
      };
    }
  }

  if (input.tier === 'workspace-exec') {
    return evaluatePermission({
      tier: 'workspace-write',
      workspaceRoot: input.workspaceRoot,
      toolName: input.toolName,
      rawInput: input.rawInput,
    });
  }

  // read-only and workspace-write headless tiers
  if (matchesAny(tool, READ_ONLY_TOOL_PATTERNS)) {
    if (input.tier === 'read-only') {
      for (const p of targetPaths) {
        if (!isPathInsideRoot(input.workspaceRoot, p)) {
          return {
            action: 'ask',
            riskLevel: 'high',
            reason: `只读模式禁止读取工作区外路径 (${p})`,
            summary: `${tool}: ${truncateText(p)}`,
          };
        }
      }
    }
    return {
      action: 'allow',
      riskLevel: 'low',
      reason: '只读工具自动放行',
      summary: targetPaths[0] ? `${tool}: ${truncateText(targetPaths[0])}` : tool,
    };
  }

  if (matchesAny(tool, EXEC_TOOL_PATTERNS) || (commandText && !matchesAny(tool, WRITE_TOOL_PATTERNS))) {
    const cmd = commandText ?? JSON.stringify(input.rawInput ?? '');
    const summary = `${tool}: ${truncateText(cmd)}`;

    for (const rule of HIGH_RISK_COMMAND_PATTERNS) {
      if (rule.pattern.test(cmd)) {
        return {
          action: 'ask',
          riskLevel: 'high',
          reason: rule.reason,
          summary,
        };
      }
    }

    const outsidePath = findOutsideDestructivePath(cmd, input.workspaceRoot);
    if (outsidePath) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: `命令涉及工作区外路径 (${outsidePath})`,
        summary,
      };
    }

    if (isSafeReadOnlyCommand(cmd)) {
      return {
        action: 'allow',
        riskLevel: 'low',
        reason: '只读安全查询命令自动放行',
        summary,
      };
    }

    return {
      action: 'ask',
      riskLevel: 'medium',
      reason: `当前伴生权限 (${input.tier}) 不允许执行非只读终端命令`,
      summary,
    };
  }

  if (matchesAny(tool, WRITE_TOOL_PATTERNS)) {
    const targetSummary =
      targetPaths.length > 0 ? targetPaths.map((p) => truncateText(p, 80)).join(', ') : tool;
    const summary = `${tool}: ${targetSummary}`;

    if (input.tier === 'read-only') {
      return {
        action: 'ask',
        riskLevel: 'medium',
        reason: '当前权限等级为「只读 (read-only)」，禁止文件写入操作',
        summary,
      };
    }

    for (const p of targetPaths) {
      if (!isPathInsideRoot(input.workspaceRoot, p)) {
        return {
          action: 'ask',
          riskLevel: 'high',
          reason: `写入目标越出当前工作区边界 (${p})`,
          summary,
        };
      }
    }

    return {
      action: 'allow',
      riskLevel: 'low',
      reason: '在 workspace-write 权限下工作区内文件修改自动放行',
      summary,
    };
  }

  return {
    action: 'ask',
    riskLevel: 'medium',
    reason: `未分类工具「${tool}」在伴生权限等级 (${input.tier}) 下禁止自动执行`,
    summary: tool,
  };
}
