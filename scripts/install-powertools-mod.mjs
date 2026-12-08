#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MOD_ID = 'agy-powertools-mods-agent-commander';
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourcePackageDir = path.join(rootDir, 'dist', MOD_ID);

function parseArgs(argv) {
  let pluginsDir = path.join(os.homedir(), '.gemini', 'config', 'plugins');
  let dryRun = false;
  let uninstall = false;
  let warmup = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--uninstall') {
      uninstall = true;
    } else if (arg === '--warmup') {
      warmup = true;
    } else if (arg === '--plugins-dir') {
      const next = argv[i + 1];
      if (!next) throw new Error('--plugins-dir requires a path argument');
      pluginsDir = path.resolve(next);
      i += 1;
    } else if (arg.startsWith('--plugins-dir=')) {
      pluginsDir = path.resolve(arg.slice('--plugins-dir='.length));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { pluginsDir, dryRun, uninstall, warmup };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const targetDir = path.join(opts.pluginsDir, MOD_ID);

  if (path.basename(targetDir) === 'agy-powertools') {
    throw new Error('Refusing to overwrite agy-powertools core directory.');
  }

  if (opts.uninstall) {
    console.log(`[install:powertools] Uninstall target: ${targetDir}`);
    if (opts.dryRun) {
      console.log('[install:powertools] Dry run enabled; no files removed.');
      return;
    }
    if (existsSync(targetDir)) {
      await rm(targetDir, { recursive: true, force: true });
      console.log(`[install:powertools] Removed companion mod: ${targetDir}`);
    } else {
      console.log('[install:powertools] Companion mod not present; nothing to remove.');
    }
    return;
  }

  const adapterEntry = path.join(sourcePackageDir, 'dist', 'adapter.mjs');
  const pluginJson = path.join(sourcePackageDir, 'plugin.json');
  const adapterJson = path.join(sourcePackageDir, 'subagent-adapter.json');
  if (!existsSync(adapterEntry) || !existsSync(pluginJson) || !existsSync(adapterJson)) {
    throw new Error(
      `Companion mod build missing in ${sourcePackageDir}. Run \`npm run build:powertools\` first.`,
    );
  }

  console.log(`[install:powertools] Source: ${sourcePackageDir}`);
  console.log(`[install:powertools] Target: ${targetDir}`);

  if (opts.dryRun) {
    console.log('[install:powertools] Dry run enabled; no files written.');
    return;
  }

  await mkdir(opts.pluginsDir, { recursive: true });
  await rm(targetDir, { recursive: true, force: true });
  await cp(sourcePackageDir, targetDir, { recursive: true, force: true });
  console.log(`[install:powertools] Installed ${MOD_ID} to: ${targetDir}`);

  if (opts.warmup) {
    const installedAdapter = path.join(targetDir, 'dist', 'adapter.mjs');
    console.log('[install:powertools] Warming up ACP model cache...');
    const res = spawnSync(process.execPath, [installedAdapter, 'warmup'], {
      stdio: 'inherit',
      windowsHide: true,
    });
    if (res.status !== 0) {
      console.warn(`[install:powertools] Warmup exited with status ${res.status}`);
    }
  }

  console.log(
    '[install:powertools] Next: Open Antigravity -> Powertools -> Settings -> Advanced -> Companion Plugins, and toggle "Enable as Subagent Backend" on Agent Commander ACP Bridge.',
  );
}

main().catch((error) => {
  console.error(`[install:powertools] ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
