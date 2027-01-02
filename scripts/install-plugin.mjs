#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { cp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Only ship the runtime artifacts referenced by plugin/mcp_config.json and
// plugin/hooks.json; platform plugin packages and archives must never leak into
// ~/.gemini/config/plugins/agent-commander/dist.
export const RUNTIME_DIST_FILES = [
  ['server', 'index.mjs'],
  ['ui', 'commander.html'],
  ['hooks', 'swarm-guard.mjs'],
];

async function defaultTargetDir() {
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agent-commander');
}

export async function installPlugin(options = {}) {
  const sourceRootDir = options.rootDir ?? rootDir;
  const pluginSrcDir = options.pluginSrcDir ?? path.join(sourceRootDir, 'plugin');
  const distSrcDir = options.distSrcDir ?? path.join(sourceRootDir, 'dist');
  const targetDir = options.targetDir ?? (await defaultTargetDir());

  const runtimeFiles = RUNTIME_DIST_FILES.map((segments) => ({
    segments,
    srcPath: path.join(distSrcDir, ...segments),
  }));
  const missing = runtimeFiles
    .filter((file) => !existsSync(file.srcPath))
    .map((file) => file.srcPath);
  if (missing.length > 0) {
    throw new Error(
      `Build outputs missing (${missing.join(', ')}). Run \`npm run build\` first.`,
    );
  }
  if (!existsSync(pluginSrcDir)) {
    throw new Error(`Plugin source directory missing: ${pluginSrcDir}`);
  }

  await mkdir(targetDir, { recursive: true });

  // Copy plugin metadata, rules, skills, assets, and mcp_config.json
  await cp(pluginSrcDir, targetDir, { recursive: true, force: true });

  // Cleanly replace target dist/ without touching any persistent plugin data directories
  const targetDistDir = path.join(targetDir, 'dist');
  if (existsSync(targetDistDir)) {
    await rm(targetDistDir, { recursive: true, force: true });
  }
  for (const file of runtimeFiles) {
    const destPath = path.join(targetDistDir, ...file.segments);
    await mkdir(path.dirname(destPath), { recursive: true });
    await cp(file.srcPath, destPath, { force: true });
  }

  return targetDir;
}

function isDirectExecution() {
  const entry = process.argv[1];
  if (!entry) return false;
  const scriptPath = fileURLToPath(import.meta.url);
  const resolvedEntry = path.resolve(entry);
  const resolvedScript = path.resolve(scriptPath);
  return process.platform === 'win32'
    ? resolvedEntry.toLowerCase() === resolvedScript.toLowerCase()
    : resolvedEntry === resolvedScript;
}

if (isDirectExecution()) {
  installPlugin()
    .then((targetDir) => {
      console.log(`Installed agent-commander plugin to: ${targetDir}`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
