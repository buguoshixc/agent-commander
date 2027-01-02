import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { APP_VERSION } from '../src/shared/version.js';

const ROOT_DIR = path.resolve('.');
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function runNode(args: string[], cwd = ROOT_DIR) {
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(fullPath)));
    } else {
      files.push(fullPath);
    }
  }
  return files.sort();
}

async function copyClaudePluginWithStub(): Promise<string> {
  const tempRoot = await makeTempDir('ac-installer-');
  const pluginDir = path.join(tempRoot, 'claude-plugin');
  await cp(path.join(ROOT_DIR, 'claude-plugin'), pluginDir, { recursive: true, force: true });
  await mkdir(path.join(pluginDir, 'dist', 'server'), { recursive: true });
  await writeFile(path.join(pluginDir, 'dist', 'server', 'index.mjs'), '// stub server\n', 'utf8');
  return pluginDir;
}

describe('version sync guard', () => {
  it('passes check-version-sync and keeps APP_VERSION in sync with package.json', async () => {
    const result = runNode(['scripts/check-version-sync.mjs']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('OK');

    const pkg = JSON.parse(
      await readFile(path.join(ROOT_DIR, 'package.json'), 'utf8'),
    ) as { version: string };
    expect(APP_VERSION).toBe(pkg.version);
    expect(result.stdout).toContain(pkg.version);
  });
});

describe('standalone plugin installer safety', () => {
  it('rejects installing project files into a subdirectory of the extracted package without deleting it', async () => {
    const pluginDir = await copyClaudePluginWithStub();
    const nestedProject = path.join(pluginDir, 'nested-project');
    const result = runNode(
      [path.join(pluginDir, 'scripts', 'install.mjs'), '--project', nestedProject],
      pluginDir,
    );
    expect(result.status).not.toBe(0);
    const output = `${result.stdout}\n${result.stderr}`;
    expect(output).toContain(
      'Refusing to install into a subdirectory of the extracted plugin package',
    );
    expect(output).toContain(nestedProject);

    expect(existsSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'))).toBe(true);
    expect(existsSync(path.join(pluginDir, 'skills', 'agent-commander', 'SKILL.md'))).toBe(true);
    expect(existsSync(path.join(pluginDir, 'dist', 'server', 'index.mjs'))).toBe(true);
    expect(existsSync(path.join(pluginDir, 'scripts', 'install.mjs'))).toBe(true);
  });

  it('treats case-varied same-directory paths as identical on Windows without deleting the package', async () => {
    if (process.platform !== 'win32') return;
    const tempRoot = await makeTempDir('ac-installer-case-');
    const projectDir = path.join(tempRoot, 'case-project');
    const packageDir = path.join(projectDir, '.claude', 'plugins', 'agent-commander');
    await mkdir(path.dirname(packageDir), { recursive: true });
    await cp(path.join(ROOT_DIR, 'claude-plugin'), packageDir, {
      recursive: true,
      force: true,
    });
    await mkdir(path.join(packageDir, 'dist', 'server'), { recursive: true });
    await writeFile(path.join(packageDir, 'dist', 'server', 'index.mjs'), '// stub server\n', 'utf8');
    const sentinel = path.join(packageDir, 'sentinel-keep.txt');
    await writeFile(sentinel, 'keep', 'utf8');

    const caseVariedProject = path.join(tempRoot, 'CASE-PROJECT');
    const result = runNode(
      [path.join(packageDir, 'scripts', 'install.mjs'), '--project', caseVariedProject],
      tempRoot,
    );
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(existsSync(sentinel)).toBe(true);
    expect(existsSync(path.join(packageDir, '.claude-plugin', 'plugin.json'))).toBe(true);
    expect(existsSync(path.join(packageDir, 'scripts', 'install.mjs'))).toBe(true);
  });
});

describe('antigravity plugin installer runtime whitelist', () => {
  it('copies only runtime dist artifacts and cleans stale files from the target dist directory', async () => {
    const installerUrl = pathToFileURL(
      path.join(ROOT_DIR, 'scripts', 'install-plugin.mjs'),
    ).href;
    const installerModule = (await import(installerUrl)) as {
      installPlugin: (options?: {
        rootDir?: string;
        pluginSrcDir?: string;
        distSrcDir?: string;
        targetDir?: string;
      }) => Promise<string>;
    };

    const tempRoot = await makeTempDir('ac-antigravity-install-');
    const sourceRoot = path.join(tempRoot, 'source');
    const targetDir = path.join(tempRoot, 'target');

    await mkdir(path.join(sourceRoot, 'plugin'), { recursive: true });
    await writeFile(
      path.join(sourceRoot, 'plugin', 'plugin.json'),
      '{"name":"agent-commander"}\n',
      'utf8',
    );
    await writeFile(path.join(sourceRoot, 'plugin', 'mcp_config.json'), '{}\n', 'utf8');

    const sourceDist = path.join(sourceRoot, 'dist');
    await mkdir(path.join(sourceDist, 'server'), { recursive: true });
    await mkdir(path.join(sourceDist, 'ui'), { recursive: true });
    await mkdir(path.join(sourceDist, 'hooks'), { recursive: true });
    await writeFile(path.join(sourceDist, 'server', 'index.mjs'), '// runtime server\n', 'utf8');
    await writeFile(path.join(sourceDist, 'ui', 'commander.html'), '<!doctype html>\n', 'utf8');
    await writeFile(
      path.join(sourceDist, 'hooks', 'swarm-guard.mjs'),
      '// runtime guard\n',
      'utf8',
    );

    // Platform packages, companion mod bundles, and archives must be excluded.
    await mkdir(path.join(sourceDist, 'qoder-plugin', 'scripts'), { recursive: true });
    await writeFile(
      path.join(sourceDist, 'qoder-plugin', 'scripts', 'install.mjs'),
      '// qoder\n',
      'utf8',
    );
    await mkdir(path.join(sourceDist, 'claude-plugin'), { recursive: true });
    await mkdir(path.join(sourceDist, 'antigravity-plugin'), { recursive: true });
    await mkdir(path.join(sourceDist, 'powertools-mod'), { recursive: true });
    await writeFile(
      path.join(sourceDist, 'antigravity-plugin', 'plugin.json'),
      '{}\n',
      'utf8',
    );
    await writeFile(
      path.join(sourceDist, 'powertools-mod', 'adapter.mjs'),
      '// adapter\n',
      'utf8',
    );
    await writeFile(
      path.join(sourceDist, 'agent-commander-qoder-0.13.0.zip'),
      'zip\n',
      'utf8',
    );
    await writeFile(path.join(sourceDist, 'release-manifest.json'), '{}\n', 'utf8');

    // Pre-existing stale target dist content must be removed, while data outside dist survives.
    await mkdir(path.join(targetDir, 'dist', 'qoder-plugin'), { recursive: true });
    await mkdir(path.join(targetDir, 'dist', 'server'), { recursive: true });
    await writeFile(path.join(targetDir, 'dist', 'qoder-plugin', 'stale.js'), '// stale\n', 'utf8');
    await writeFile(path.join(targetDir, 'dist', 'server', 'stale.mjs'), '// stale\n', 'utf8');
    await writeFile(path.join(targetDir, 'dist', 'old.zip'), 'zip\n', 'utf8');
    await mkdir(path.join(targetDir, 'data'), { recursive: true });
    await writeFile(path.join(targetDir, 'data', 'keep.txt'), 'keep\n', 'utf8');

    const installedDir = await installerModule.installPlugin({ rootDir: sourceRoot, targetDir });
    expect(installedDir).toBe(targetDir);

    const targetDist = path.join(targetDir, 'dist');
    const installedFiles = (await listFilesRecursive(targetDist))
      .map((file) => path.relative(targetDist, file).replace(/\\/g, '/'))
      .sort();
    expect(installedFiles).toEqual([
      'hooks/swarm-guard.mjs',
      'server/index.mjs',
      'ui/commander.html',
    ]);
    expect(await readFile(path.join(targetDist, 'server', 'index.mjs'), 'utf8')).toBe(
      '// runtime server\n',
    );
    expect(await readFile(path.join(targetDist, 'ui', 'commander.html'), 'utf8')).toBe(
      '<!doctype html>\n',
    );
    expect(await readFile(path.join(targetDist, 'hooks', 'swarm-guard.mjs'), 'utf8')).toBe(
      '// runtime guard\n',
    );
    expect(existsSync(path.join(targetDist, 'qoder-plugin'))).toBe(false);
    expect(existsSync(path.join(targetDist, 'old.zip'))).toBe(false);
    expect(existsSync(path.join(targetDist, 'server', 'stale.mjs'))).toBe(false);
    expect(existsSync(path.join(targetDir, 'data', 'keep.txt'))).toBe(true);
    expect(existsSync(path.join(targetDir, 'plugin.json'))).toBe(true);
  });

  it('imports and runs a CRLF copy of the installer (windows-latest checkout)', async () => {
    const tempRoot = await makeTempDir('ac-antigravity-install-crlf-');
    const crlfScriptPath = path.join(tempRoot, 'install-plugin.crlf.mjs');
    const source = await readFile(path.join(ROOT_DIR, 'scripts', 'install-plugin.mjs'), 'utf8');
    const crlfSource = source.replace(/\r\n?/g, '\n').replace(/\n/g, '\r\n');
    expect(crlfSource).toContain('\r\n');
    await writeFile(crlfScriptPath, crlfSource, 'utf8');

    const installerModule = (await import(pathToFileURL(crlfScriptPath).href)) as {
      installPlugin: (options?: {
        rootDir?: string;
        pluginSrcDir?: string;
        distSrcDir?: string;
        targetDir?: string;
      }) => Promise<string>;
    };

    const sourceRoot = path.join(tempRoot, 'source');
    await mkdir(path.join(sourceRoot, 'plugin'), { recursive: true });
    await writeFile(
      path.join(sourceRoot, 'plugin', 'plugin.json'),
      '{"name":"agent-commander"}\r\n',
      'utf8',
    );
    const sourceDist = path.join(sourceRoot, 'dist');
    for (const dir of ['server', 'ui', 'hooks']) {
      await mkdir(path.join(sourceDist, dir), { recursive: true });
    }
    await writeFile(path.join(sourceDist, 'server', 'index.mjs'), '// runtime server\r\n', 'utf8');
    await writeFile(
      path.join(sourceDist, 'ui', 'commander.html'),
      '<!doctype html>\r\n',
      'utf8',
    );
    await writeFile(
      path.join(sourceDist, 'hooks', 'swarm-guard.mjs'),
      '// runtime guard\r\n',
      'utf8',
    );

    const targetDir = path.join(tempRoot, 'target');
    await expect(
      installerModule.installPlugin({ rootDir: sourceRoot, targetDir }),
    ).resolves.toBe(targetDir);
    expect(await readFile(path.join(targetDir, 'dist', 'server', 'index.mjs'), 'utf8')).toBe(
      '// runtime server\r\n',
    );
  });
});
