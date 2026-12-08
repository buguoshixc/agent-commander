import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface QoderDesktopDiscoveryResult {
  runtimePath: string;
  edition: 'cn' | 'global';
  configDir?: string;
  source: string;
}

export interface QoderDesktopDiscoveryOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  registryAppDirs?: string[];
  skipRegistry?: boolean;
}

export const QODER_DESKTOP_COMMAND = 'qoder-desktop';
export const QODER_CLI_COMMANDS = ['qodercli', 'qoderclicn'] as const;

const QODER_CN_SDK = '@qoder-ai/qoder-cn-agent-sdk';
const QODER_GLOBAL_SDK = '@qoder-ai/qoder-agent-sdk';
const WORKER_RUNTIME = 'dist/_worker/qoder-worker-runtime.obf.mjs';

const DESKTOP_RUNTIME_CANDIDATES: Array<{
  edition: 'cn' | 'global';
  relativePath: string;
}> = [
  {
    edition: 'cn',
    relativePath: `resources/app.asar.unpacked/node_modules/${QODER_CN_SDK}/${WORKER_RUNTIME}`,
  },
  {
    edition: 'global',
    relativePath: `resources/app.asar.unpacked/node_modules/${QODER_GLOBAL_SDK}/${WORKER_RUNTIME}`,
  },
  {
    edition: 'cn',
    relativePath: `Contents/Resources/app.asar.unpacked/node_modules/${QODER_CN_SDK}/${WORKER_RUNTIME}`,
  },
  {
    edition: 'global',
    relativePath: `Contents/Resources/app.asar.unpacked/node_modules/${QODER_GLOBAL_SDK}/${WORKER_RUNTIME}`,
  },
];

const UNINSTALL_REGISTRY_KEYS = [
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
];

const REGISTRY_VALUE_RE =
  /^\s*(InstallLocation|DisplayIcon|UninstallString)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/i;

let registryAppDirsCache: string[] | undefined;
let registryAppDirsPromise: Promise<string[]> | undefined;

export function clearQoderDiscoveryCache(): void {
  registryAppDirsCache = undefined;
  registryAppDirsPromise = undefined;
}

function getEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (typeof direct === 'string' && direct.trim()) {
    return direct.trim();
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function stripKnownExtension(value: string): string {
  return value.replace(/\.(?:exe|cmd|bat)$/i, '');
}

function commandBasename(command: string): string {
  const trimmed = command.trim().replace(/^["']|["']$/g, '');
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return stripKnownExtension(base);
}

export function isQoderDesktopCommand(command: string): boolean {
  const base = commandBasename(command).toLowerCase();
  return base === QODER_DESKTOP_COMMAND || base === 'qoder-cn-desktop';
}

export function isQoderCliCommand(command: string): boolean {
  const base = commandBasename(command).toLowerCase();
  return (QODER_CLI_COMMANDS as readonly string[]).includes(base);
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function expandHome(value: string, homeDir: string): string {
  if (value === '~') {
    return homeDir;
  }
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(homeDir, value.slice(2));
  }
  return value;
}

export function resolveQoderDesktopRuntimeFromAppDir(
  appDir: string,
  preferEdition?: 'cn' | 'global',
): { runtimePath: string; edition: 'cn' | 'global' } | undefined {
  if (!appDir) {
    return undefined;
  }

  const candidates =
    preferEdition === 'global'
      ? [...DESKTOP_RUNTIME_CANDIDATES].sort((a, b) =>
          a.edition === b.edition ? 0 : a.edition === 'global' ? -1 : 1,
        )
      : DESKTOP_RUNTIME_CANDIDATES;

  for (const candidate of candidates) {
    const runtimePath = path.join(appDir, candidate.relativePath);
    if (isExistingFile(runtimePath)) {
      return { runtimePath, edition: candidate.edition };
    }
  }
  return undefined;
}

export function inferQoderEditionFromRuntimePath(filePath: string): 'cn' | 'global' | undefined {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  if (
    normalized.includes('qoder-cn-agent-sdk') ||
    normalized.includes('qoderclicn') ||
    normalized.includes('qoder cn') ||
    normalized.includes('qoder cli cn')
  ) {
    return 'cn';
  }
  if (
    normalized.includes('qoder-agent-sdk') ||
    normalized.includes('qodercli') ||
    normalized.includes('qoder cli')
  ) {
    return 'global';
  }
  return undefined;
}

function hasCnConfigEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    getEnv(env, 'QODERCN_CONFIG_DIR') ||
      getEnv(env, 'QODERCN_CLI_HOME') ||
      getEnv(env, 'QODERCN_CONFIG_DIR_NAME') ||
      getEnv(env, 'QODER_CN_DIR'),
  );
}

function resolveCnConfigDir(env: NodeJS.ProcessEnv, homeDir: string): string | undefined {
  const cnConfigDir = getEnv(env, 'QODERCN_CONFIG_DIR');
  if (cnConfigDir) {
    return expandHome(cnConfigDir, homeDir);
  }

  const sharedConfigDir = getEnv(env, 'QODER_CONFIG_DIR');
  if (sharedConfigDir) {
    const expanded = expandHome(sharedConfigDir, homeDir);
    // QODER_CONFIG_DIR is shared by both editions. A plain `~/.qoder` belongs
    // to the Global edition; any other explicit path is treated as CN's own.
    const baseName =
      expanded
        .replace(/\\/g, '/')
        .replace(/\/+$/, '')
        .split('/')
        .pop()
        ?.toLowerCase() ?? '';
    if (baseName !== '.qoder') {
      return expanded;
    }
  }

  const cnCliHome = getEnv(env, 'QODERCN_CLI_HOME');
  if (cnCliHome) {
    const configName = getEnv(env, 'QODERCN_CONFIG_DIR_NAME') ?? '.qoder-cn';
    return path.join(expandHome(cnCliHome, homeDir), configName);
  }

  const defaultName = getEnv(env, 'QODERCN_CONFIG_DIR_NAME') ?? '.qoder-cn';
  const defaultDir = path.join(homeDir, defaultName);
  if (hasCnConfigEnv(env) || isExistingDirectory(defaultDir)) {
    return defaultDir;
  }
  return undefined;
}

function resolveGlobalConfigDir(env: NodeJS.ProcessEnv, homeDir: string): string | undefined {
  const sharedConfigDir = getEnv(env, 'QODER_CONFIG_DIR');
  if (sharedConfigDir) {
    return expandHome(sharedConfigDir, homeDir);
  }

  const cliHome = getEnv(env, 'QODER_CLI_HOME');
  if (cliHome) {
    const configName = getEnv(env, 'QODER_CONFIG_DIR_NAME') ?? '.qoder';
    return path.join(expandHome(cliHome, homeDir), configName);
  }

  const defaultName = getEnv(env, 'QODER_CONFIG_DIR_NAME') ?? '.qoder';
  const defaultDir = path.join(homeDir, defaultName);
  const hasExplicitEnv = Boolean(
    getEnv(env, 'QODER_CONFIG_DIR') ||
      getEnv(env, 'QODER_CLI_HOME') ||
      getEnv(env, 'QODER_CONFIG_DIR_NAME'),
  );
  if (hasExplicitEnv || isExistingDirectory(defaultDir)) {
    return defaultDir;
  }
  return undefined;
}

export function resolveDefaultQoderConfigDir(
  edition?: 'cn' | 'global',
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string | undefined {
  const effectiveEdition = edition ?? (hasCnConfigEnv(env) ? 'cn' : 'global');
  return effectiveEdition === 'cn'
    ? resolveCnConfigDir(env, homeDir)
    : resolveGlobalConfigDir(env, homeDir);
}

function resolveEditionForRuntime(
  runtimePath: string,
  env: NodeJS.ProcessEnv,
): 'cn' | 'global' {
  return inferQoderEditionFromRuntimePath(runtimePath) ?? (hasCnConfigEnv(env) ? 'cn' : 'global');
}

function buildDiscoveryResult(
  runtimePath: string,
  edition: 'cn' | 'global',
  source: string,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): QoderDesktopDiscoveryResult {
  const configDir = resolveDefaultQoderConfigDir(edition, env, homeDir);
  return {
    runtimePath,
    edition,
    ...(configDir ? { configDir } : {}),
    source,
  };
}

function windowsStandardAppDirs(env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  const localAppData = getEnv(env, 'LOCALAPPDATA');
  if (localAppData) {
    dirs.push(path.join(localAppData, 'Programs', 'Qoder CN'));
    dirs.push(path.join(localAppData, 'Programs', 'Qoder'));
  }
  const programFiles = getEnv(env, 'PROGRAMFILES') ?? getEnv(env, 'PROGRAMW6432');
  if (programFiles) {
    dirs.push(path.join(programFiles, 'Qoder CN'));
    dirs.push(path.join(programFiles, 'Qoder'));
  }
  dirs.push('C:\\Qoder CN', 'D:\\Qoder CN', 'C:\\Qoder', 'D:\\Qoder');
  return dirs;
}

function standardAppDirs(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string[] {
  if (platform === 'win32') {
    return windowsStandardAppDirs(env);
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Qoder CN.app',
      '/Applications/Qoder.app',
      path.join(homeDir, 'Applications', 'Qoder CN.app'),
      path.join(homeDir, 'Applications', 'Qoder.app'),
    ];
  }
  return [
    '/opt/Qoder CN',
    '/opt/Qoder',
    '/usr/lib/qoder-cn',
    '/usr/lib/qoder',
    path.join(homeDir, '.local', 'share', 'Qoder CN'),
    path.join(homeDir, '.local', 'share', 'Qoder'),
  ];
}

function expandWindowsEnv(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/%([^%]+)%/g, (match, name: string) => getEnv(env, name) ?? match);
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function extractRegistryPath(value: string): string | undefined {
  let candidate = value.trim();
  if (!candidate) {
    return undefined;
  }

  if (candidate.startsWith('"')) {
    const end = candidate.indexOf('"', 1);
    if (end > 1) {
      candidate = candidate.slice(1, end);
    }
  } else {
    const executableMatch = candidate.match(/^(.+?\.(?:exe|com|bat|cmd|msi|ico))(?:\s|,|$)/i);
    candidate = executableMatch?.[1] ?? candidate.split(/\s+/)[0] ?? candidate;
  }

  // DisplayIcon may carry an icon index, e.g. "C:\Qoder\icon.ico",0
  candidate = candidate.replace(/,\s*-?\d+$/, '').trim();
  return candidate || undefined;
}

function extractRegistryCandidateDirs(output: string, env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(REGISTRY_VALUE_RE);
    if (!match || !match[1] || !match[2]) {
      continue;
    }
    const valueName = match[1].toLowerCase();
    const rawValue = expandWindowsEnv(stripQuotes(match[2]), env);

    if (valueName === 'installlocation') {
      if (rawValue) {
        dirs.push(rawValue);
      }
      continue;
    }

    const executablePath = extractRegistryPath(rawValue);
    if (executablePath) {
      dirs.push(path.dirname(executablePath));
    }
  }
  return dirs;
}

function dedupeDirectories(dirs: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const dir of dirs) {
    if (!dir) {
      continue;
    }
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(dir);
    }
  }
  return result;
}

function queryWindowsRegistryAppDirs(env: NodeJS.ProcessEnv): Promise<string[]> {
  return Promise.all(
    UNINSTALL_REGISTRY_KEYS.map(
      (key) =>
        new Promise<string[]>((resolve) => {
          execFile(
            'reg.exe',
            ['query', key, '/s', '/f', 'Qoder'],
            { timeout: 3000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
            (_error, stdout) => {
              resolve(stdout ? extractRegistryCandidateDirs(stdout, env) : []);
            },
          );
        }),
    ),
  ).then((groups) => dedupeDirectories(groups.flat()));
}

async function getWindowsRegistryAppDirs(env: NodeJS.ProcessEnv): Promise<string[]> {
  if (registryAppDirsCache !== undefined) {
    return registryAppDirsCache;
  }
  if (!registryAppDirsPromise) {
    registryAppDirsPromise = queryWindowsRegistryAppDirs(env)
      .then((dirs) => {
        registryAppDirsCache = dirs;
        return dirs;
      })
      .finally(() => {
        registryAppDirsPromise = undefined;
      });
  }
  return registryAppDirsPromise;
}

export async function discoverQoderDesktopRuntime(
  options: QoderDesktopDiscoveryOptions = {},
): Promise<QoderDesktopDiscoveryResult | undefined> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();

  // a) Direct worker runtime overrides.
  for (const key of ['QODER_DESKTOP_RUNTIME', 'QODER_WORKER_RUNTIME'] as const) {
    const value = getEnv(env, key);
    if (!value) {
      continue;
    }
    const runtimePath = expandHome(value, homeDir);
    if (isExistingFile(runtimePath)) {
      const edition = resolveEditionForRuntime(runtimePath, env);
      return buildDiscoveryResult(runtimePath, edition, key, env, homeDir);
    }
  }

  // b) App directory overrides.
  for (const key of ['QODER_DESKTOP_DIR', 'QODER_CN_DIR', 'QODER_APP_PATH'] as const) {
    const value = getEnv(env, key);
    if (!value) {
      continue;
    }
    const appDir = expandHome(value, homeDir);
    const found = resolveQoderDesktopRuntimeFromAppDir(
      appDir,
      key === 'QODER_CN_DIR' ? 'cn' : undefined,
    );
    if (found) {
      return buildDiscoveryResult(found.runtimePath, found.edition, key, env, homeDir);
    }
  }

  // c) Walk up from the configured node runtime (often nested in resources/).
  const nodeRuntime = getEnv(env, 'QODER_NODE_RUNTIME');
  if (nodeRuntime) {
    let current = path.dirname(expandHome(nodeRuntime, homeDir));
    for (let level = 0; level < 6; level += 1) {
      const found = resolveQoderDesktopRuntimeFromAppDir(current);
      if (found) {
        return buildDiscoveryResult(
          found.runtimePath,
          found.edition,
          'QODER_NODE_RUNTIME',
          env,
          homeDir,
        );
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }

  // d) Platform standard install locations.
  for (const appDir of dedupeDirectories(standardAppDirs(platform, env, homeDir))) {
    const found = resolveQoderDesktopRuntimeFromAppDir(appDir);
    if (found) {
      return buildDiscoveryResult(found.runtimePath, found.edition, 'standard-install', env, homeDir);
    }
  }

  // e) Windows Uninstall registry (cached so reg.exe runs at most once).
  if (!options.skipRegistry) {
    const registryDirs = options.registryAppDirs
      ? options.registryAppDirs
      : platform === 'win32'
        ? await getWindowsRegistryAppDirs(env)
        : [];
    for (const appDir of dedupeDirectories(registryDirs)) {
      const found = resolveQoderDesktopRuntimeFromAppDir(appDir);
      if (found) {
        return buildDiscoveryResult(found.runtimePath, found.edition, 'registry', env, homeDir);
      }
    }
  }

  return undefined;
}
