export type HostPlatform = 'antigravity' | 'qoder' | 'claude' | 'codex' | 'opencode';

const HOST_HINT_ALIASES: Record<string, HostPlatform> = {
  antigravity: 'antigravity',
  agy: 'antigravity',
  qoder: 'qoder',
  'qoder-cn': 'qoder',
  qodercn: 'qoder',
  claude: 'claude',
  'claude-code': 'claude',
  claudecode: 'claude',
  cc: 'claude',
  codex: 'codex',
  'codex-cli': 'codex',
  'openai-codex': 'codex',
  opencode: 'opencode',
  'open-code': 'opencode',
  oc: 'opencode',
};

interface HostDetectionRule {
  host: HostPlatform;
  envKeys: string[];
  moduleDirPattern: RegExp;
}

const HOST_DETECTION_RULES: HostDetectionRule[] = [
  {
    host: 'qoder',
    envKeys: [
      'QODER_CONFIG_DIR',
      'QODERCN_CONFIG_DIR',
      'QODER_HOME',
      'QODER_PLUGIN_ROOT',
      'QODER_PLUGIN_DATA',
    ],
    moduleDirPattern: /(?:^|\/)\.qoder(?:-cn)?\/plugins\/cache\//i,
  },
  {
    host: 'claude',
    envKeys: ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_CONFIG_DIR'],
    moduleDirPattern: /(?:^|\/)\.claude\/plugins\//i,
  },
  {
    host: 'codex',
    envKeys: ['CODEX_PLUGIN_ROOT', 'CODEX_HOME'],
    moduleDirPattern: /(?:^|\/)\.codex\/plugins\//i,
  },
  {
    host: 'opencode',
    envKeys: ['OPENCODE_CONFIG_DIR'],
    moduleDirPattern: /(?:^|\/)opencode\/plugins\//i,
  },
];

/**
 * Hosts may pass unexpanded `${VAR}` templates through env vars. Those must be
 * treated as unset instead of being interpreted as host hints or paths.
 */
function cleanHostSetting(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('${')) return undefined;
  return trimmed;
}

export function normalizeHostHint(raw?: string): HostPlatform | undefined {
  const cleaned = cleanHostSetting(raw);
  if (!cleaned) return undefined;
  return HOST_HINT_ALIASES[cleaned.toLowerCase()];
}

export function detectHostPlatform(
  options: {
    hostHint?: string;
    env?: NodeJS.ProcessEnv;
    moduleDir?: string;
  } = {},
): HostPlatform {
  const explicitHint = normalizeHostHint(options.hostHint);
  if (explicitHint) return explicitHint;

  const env = options.env ?? process.env;
  const envHint = normalizeHostHint(env.AGENT_COMMANDER_HOST);
  if (envHint) return envHint;

  const cleanedModuleDir = cleanHostSetting(options.moduleDir);
  const normalizedModuleDir = cleanedModuleDir?.replace(/\\/g, '/');

  for (const rule of HOST_DETECTION_RULES) {
    if (rule.envKeys.some((key) => cleanHostSetting(env[key]) !== undefined)) {
      return rule.host;
    }
    if (normalizedModuleDir && rule.moduleDirPattern.test(normalizedModuleDir)) {
      return rule.host;
    }
  }

  return 'antigravity';
}

export function supportsAntigravityHostSubagent(host: HostPlatform): boolean {
  return host === 'antigravity';
}

export function prefersWebPanelFallback(
  host: HostPlatform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const flag = env.AGENT_COMMANDER_WEB_UI?.trim().toLowerCase();
  if (flag === '1' || flag === 'true') return true;
  if (flag === '0' || flag === 'false') return false;
  return host === 'claude' || host === 'codex' || host === 'opencode';
}
