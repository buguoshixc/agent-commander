import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_AGENT_PRESETS,
  detectCommand,
  resolveSpawnSpec,
} from '../src/server/config/presets.js';
import {
  clearQoderDiscoveryCache,
  discoverQoderDesktopRuntime,
  inferQoderEditionFromRuntimePath,
  isQoderCliCommand,
  isQoderDesktopCommand,
  resolveDefaultQoderConfigDir,
  resolveQoderDesktopRuntimeFromAppDir,
} from '../src/server/config/qoder-discovery.js';

const CN_RUNTIME_REL =
  'resources/app.asar.unpacked/node_modules/@qoder-ai/qoder-cn-agent-sdk/dist/_worker/qoder-worker-runtime.obf.mjs';
const GLOBAL_RUNTIME_REL =
  'resources/app.asar.unpacked/node_modules/@qoder-ai/qoder-agent-sdk/dist/_worker/qoder-worker-runtime.obf.mjs';
const CN_MAC_RUNTIME_REL =
  'Contents/Resources/app.asar.unpacked/node_modules/@qoder-ai/qoder-cn-agent-sdk/dist/_worker/qoder-worker-runtime.obf.mjs';
const GLOBAL_MAC_RUNTIME_REL =
  'Contents/Resources/app.asar.unpacked/node_modules/@qoder-ai/qoder-agent-sdk/dist/_worker/qoder-worker-runtime.obf.mjs';

const tempRoots: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeRuntime(appDir: string, relativePath: string): string {
  const runtimePath = path.join(appDir, relativePath);
  mkdirSync(path.dirname(runtimePath), { recursive: true });
  writeFileSync(runtimePath, '// mock qoder worker runtime\n', 'utf8');
  return runtimePath;
}

function setEnv(key: string, value: string): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
  process.env[key] = value;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
  clearQoderDiscoveryCache();
});

describe('qoder command helpers', () => {
  it('recognizes desktop and CLI command names case-insensitively', () => {
    expect(isQoderDesktopCommand('qoder-desktop')).toBe(true);
    expect(isQoderDesktopCommand('Qoder-CN-Desktop')).toBe(true);
    expect(isQoderDesktopCommand('qodercli')).toBe(false);

    expect(isQoderCliCommand('qodercli')).toBe(true);
    expect(isQoderCliCommand('QoderCLI.CMD')).toBe(true);
    expect(isQoderCliCommand('qoderclicn.exe')).toBe(true);
    expect(isQoderCliCommand('qoder-desktop')).toBe(false);
  });

  it('infers the edition from runtime paths', () => {
    expect(inferQoderEditionFromRuntimePath(CN_RUNTIME_REL)).toBe('cn');
    expect(inferQoderEditionFromRuntimePath('C:\\Qoder CN\\qoderclicn.exe')).toBe('cn');
    expect(inferQoderEditionFromRuntimePath(GLOBAL_RUNTIME_REL)).toBe('global');
    expect(inferQoderEditionFromRuntimePath('C:\\Qoder\\qodercli.exe')).toBe('global');
    expect(inferQoderEditionFromRuntimePath('/tmp/some-runtime.mjs')).toBeUndefined();
  });
});

describe('resolveQoderDesktopRuntimeFromAppDir', () => {
  it('finds CN and Global Windows layouts', () => {
    const cnDir = tempDir('qoder-cn-win-');
    const cnRuntime = writeRuntime(cnDir, CN_RUNTIME_REL);
    expect(resolveQoderDesktopRuntimeFromAppDir(cnDir)).toEqual({
      runtimePath: cnRuntime,
      edition: 'cn',
    });

    const globalDir = tempDir('qoder-global-win-');
    const globalRuntime = writeRuntime(globalDir, GLOBAL_RUNTIME_REL);
    expect(resolveQoderDesktopRuntimeFromAppDir(globalDir)).toEqual({
      runtimePath: globalRuntime,
      edition: 'global',
    });
  });

  it('finds macOS Contents/Resources layouts and honors the preferred edition', () => {
    const appDir = tempDir('qoder-mac-');
    const cnRuntime = writeRuntime(appDir, CN_MAC_RUNTIME_REL);
    const globalRuntime = writeRuntime(appDir, GLOBAL_MAC_RUNTIME_REL);

    expect(resolveQoderDesktopRuntimeFromAppDir(appDir, 'cn')).toEqual({
      runtimePath: cnRuntime,
      edition: 'cn',
    });
    expect(resolveQoderDesktopRuntimeFromAppDir(appDir, 'global')).toEqual({
      runtimePath: globalRuntime,
      edition: 'global',
    });
  });

  it('returns undefined when the bundle has no worker runtime', () => {
    expect(resolveQoderDesktopRuntimeFromAppDir(tempDir('qoder-empty-'))).toBeUndefined();
  });
});

describe('discoverQoderDesktopRuntime', () => {
  it('uses direct runtime env overrides and resolves the config directory', async () => {
    const appDir = tempDir('qoder-env-runtime-');
    const runtimePath = writeRuntime(appDir, CN_RUNTIME_REL);
    const configDir = path.join(tempDir('qoder-config-'), '.qoder-cn');

    const found = await discoverQoderDesktopRuntime({
      env: {
        QODER_DESKTOP_RUNTIME: runtimePath,
        QODERCN_CONFIG_DIR: configDir,
      },
      platform: 'linux',
      homeDir: appDir,
      skipRegistry: true,
    });

    expect(found).toEqual({
      runtimePath,
      edition: 'cn',
      configDir,
      source: 'QODER_DESKTOP_RUNTIME',
    });
  });

  it('uses app directory env overrides and injected registry app dirs', async () => {
    const appDir = tempDir('qoder-app-env-');
    const runtimePath = writeRuntime(appDir, GLOBAL_RUNTIME_REL);

    const fromEnv = await discoverQoderDesktopRuntime({
      env: { QODER_DESKTOP_DIR: appDir },
      platform: 'linux',
      homeDir: tempDir('qoder-home-'),
      skipRegistry: true,
    });
    expect(fromEnv?.runtimePath).toBe(runtimePath);
    expect(fromEnv?.edition).toBe('global');
    expect(fromEnv?.source).toBe('QODER_DESKTOP_DIR');

    clearQoderDiscoveryCache();
    const fromRegistry = await discoverQoderDesktopRuntime({
      env: {},
      platform: 'linux',
      homeDir: tempDir('qoder-home-'),
      registryAppDirs: [appDir],
    });
    expect(fromRegistry?.runtimePath).toBe(runtimePath);
    expect(fromRegistry?.source).toBe('registry');
  });

  it('finds runtimes in platform standard install directories', async () => {
    const localAppData = tempDir('qoder-localappdata-');
    const appDir = path.join(localAppData, 'Programs', 'Qoder CN');
    const runtimePath = writeRuntime(appDir, CN_RUNTIME_REL);

    const found = await discoverQoderDesktopRuntime({
      env: {
        LOCALAPPDATA: localAppData,
        PROGRAMFILES: path.join(localAppData, 'Program Files'),
      },
      platform: 'win32',
      homeDir: tempDir('qoder-home-'),
      skipRegistry: true,
    });

    expect(found?.runtimePath).toBe(runtimePath);
    expect(found?.edition).toBe('cn');
    expect(found?.source).toBe('standard-install');
  });

  it('walks up from QODER_NODE_RUNTIME to find the desktop app bundle', async () => {
    const appDir = tempDir('qoder-node-runtime-');
    const runtimePath = writeRuntime(appDir, CN_RUNTIME_REL);
    const nodeRuntime = path.join(appDir, 'resources', 'bin', 'node.exe');

    const found = await discoverQoderDesktopRuntime({
      env: { QODER_NODE_RUNTIME: nodeRuntime },
      platform: 'linux',
      homeDir: tempDir('qoder-home-'),
      skipRegistry: true,
    });

    expect(found?.runtimePath).toBe(runtimePath);
    expect(found?.source).toBe('QODER_NODE_RUNTIME');
  });
});

describe('resolveDefaultQoderConfigDir', () => {
  it('follows CN and Global config directory priorities', () => {
    const homeDir = tempDir('qoder-home-');
    expect(
      resolveDefaultQoderConfigDir(
        'cn',
        {
          QODERCN_CONFIG_DIR: path.join(homeDir, 'cn-config'),
          QODER_CONFIG_DIR: path.join(homeDir, 'shared-config'),
        },
        homeDir,
      ),
    ).toBe(path.join(homeDir, 'cn-config'));

    expect(
      resolveDefaultQoderConfigDir(
        'cn',
        {
          QODERCN_CLI_HOME: path.join(homeDir, 'cn-cli-home'),
          QODERCN_CONFIG_DIR_NAME: 'profiles',
        },
        homeDir,
      ),
    ).toBe(path.join(homeDir, 'cn-cli-home', 'profiles'));

    expect(
      resolveDefaultQoderConfigDir('global', { QODER_CONFIG_DIR: path.join(homeDir, 'global') }, homeDir),
    ).toBe(path.join(homeDir, 'global'));

    expect(
      resolveDefaultQoderConfigDir(
        'global',
        {
          QODER_CLI_HOME: path.join(homeDir, 'cli-home'),
          QODER_CONFIG_DIR_NAME: '.qoder',
        },
        homeDir,
      ),
    ).toBe(path.join(homeDir, 'cli-home', '.qoder'));

    expect(
      resolveDefaultQoderConfigDir('cn', { QODERCN_CONFIG_DIR_NAME: 'custom-cn' }, homeDir),
    ).toBe(path.join(homeDir, 'custom-cn'));
    expect(
      resolveDefaultQoderConfigDir('global', { QODER_CONFIG_DIR_NAME: 'custom-global' }, homeDir),
    ).toBe(path.join(homeDir, 'custom-global'));
    expect(resolveDefaultQoderConfigDir('global', {}, homeDir)).toBeUndefined();
  });
});

describe('Qoder presets and command resolution', () => {
  it('registers Qoder Desktop and Qoder CLI built-in presets', () => {
    const desktop = BUILTIN_AGENT_PRESETS.find((preset) => preset.id === 'qoder-desktop');
    const cli = BUILTIN_AGENT_PRESETS.find((preset) => preset.id === 'qoder-cli');

    expect(desktop).toMatchObject({
      protocol: 'acp',
      command: 'qoder-desktop',
      args: ['--acp'],
      enabled: true,
      builtin: true,
    });
    expect(cli).toMatchObject({
      protocol: 'acp',
      command: 'qodercli',
      args: ['--acp'],
      enabled: true,
      builtin: true,
    });
    expect(BUILTIN_AGENT_PRESETS[0]?.id).toBe('dsh');
  });

  it('detects the bundled Qoder Desktop runtime and spawns it with node', async () => {
    const appDir = tempDir('qoder-desktop-');
    const runtimePath = writeRuntime(appDir, CN_RUNTIME_REL);
    const configDir = path.join(tempDir('qoder-desktop-config-'), '.qoder-cn');
    const emptyPath = tempDir('qoder-empty-path-');

    setEnv('PATH', emptyPath);
    setEnv('QODER_DESKTOP_DIR', appDir);
    setEnv('QODERCN_CONFIG_DIR', configDir);

    const detection = await detectCommand('qoder-desktop');
    expect(detection).toEqual({ installed: true, resolvedExecutable: runtimePath });

    const spec = await resolveSpawnSpec('qoder-desktop', ['--acp']);
    expect(spec.executable).toBe(process.execPath);
    expect(spec.args).toEqual([runtimePath, '--acp', '--config-dir', configDir]);
    expect(spec.resolvedFrom).toBe('QODER_DESKTOP_DIR');
  });

  it('falls back from qodercli to qoderclicn on PATH', async () => {
    const binDir = tempDir('qoder-cli-bin-');
    // findExecutableOnPath resolves PATHEXT in its preferred uppercase order.
    const fallbackName = process.platform === 'win32' ? 'qoderclicn.CMD' : 'qoderclicn';
    const fallbackPath = path.join(binDir, fallbackName);
    writeFileSync(fallbackPath, '@echo off\r\n', 'utf8');
    if (process.platform !== 'win32') {
      chmodSync(fallbackPath, 0o755);
    }

    setEnv('PATH', binDir);
    setEnv('PATHEXT', '.CMD;.EXE;.BAT;.COM');

    const detection = await detectCommand('qodercli');
    expect(detection.installed).toBe(true);
    expect(detection.resolvedExecutable).toBe(fallbackPath);

    const spec = await resolveSpawnSpec('qodercli', ['--acp']);
    expect(spec.executable).toBe(fallbackPath);
    expect(spec.args).toEqual(['--acp']);
  });
});
