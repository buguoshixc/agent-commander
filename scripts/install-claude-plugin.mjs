#!/usr/bin/env node
/**
 * Thin repository wrapper around dist/claude-plugin/scripts/install.mjs.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installerPath = path.join(rootDir, 'dist', 'claude-plugin', 'scripts', 'install.mjs');

if (!existsSync(installerPath)) {
  console.error(
    `[install:claude] Packaged installer not found: ${installerPath}\n` +
      'Run `npm run build:claude` (or `npm run build:release`) first.',
  );
  process.exit(1);
}

const result = spawnSync(process.execPath, [installerPath, ...process.argv.slice(2)], {
  cwd: process.cwd(),
  stdio: 'inherit',
  env: process.env,
  windowsHide: true,
});

if (result.error) {
  console.error(`[install:claude] ERROR: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
