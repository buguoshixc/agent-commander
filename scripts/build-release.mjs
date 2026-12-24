#!/usr/bin/env node
/**
 * Unified multi-platform release build.
 *
 * Runs scripts/build.mjs, then every package builder:
 *   antigravity, qoder, claude-code, codex, opencode, powertools
 * Guarantees every dist/*.zip has a matching .zip.sha256 checksum and writes
 * dist/release-manifest.json with artifact sizes and SHA-256 digests.
 */
import { spawn } from 'node:child_process';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeSha256File } from './lib/zip.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'dist');
const PACKAGE_ORDER = [
  { script: 'scripts/build-antigravity-plugin.mjs', edition: 'antigravity', prefix: 'agent-commander-antigravity-' },
  { script: 'scripts/build-qoder-plugin.mjs', edition: 'qoder', prefix: 'agent-commander-qoder-' },
  { script: 'scripts/build-claude-plugin.mjs', edition: 'claude-code', prefix: 'agent-commander-claude-code-' },
  { script: 'scripts/build-codex-plugin.mjs', edition: 'codex', prefix: 'agent-commander-codex-' },
  { script: 'scripts/build-opencode-plugin.mjs', edition: 'opencode', prefix: 'agent-commander-opencode-' },
  { script: 'scripts/build-powertools-mod.mjs', edition: 'powertools', prefix: 'agy-powertools-mods-agent-commander-' },
];

function log(message) {
  console.log(`[build:release] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

function runNodeScript(scriptRelative) {
  const scriptPath = path.join(rootDir, scriptRelative);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      cwd: rootDir,
      stdio: 'inherit',
      env: process.env,
      windowsHide: true,
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${scriptRelative} exited with ${signal ? `signal ${signal}` : `code ${code}`}`));
      }
    });
  });
}

function detectEdition(filename) {
  const match = PACKAGE_ORDER.find((entry) => filename.startsWith(entry.prefix));
  return match ? match.edition : 'unknown';
}

async function main() {
  log('Building server, UI, and Powertools adapter bundle...');
  await runNodeScript('scripts/build.mjs');

  for (const spec of PACKAGE_ORDER) {
    log(`Building ${spec.edition} package...`);
    await runNodeScript(spec.script);
  }

  const distEntries = await readdir(distDir, { withFileTypes: true });
  const zipFiles = distEntries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.zip'))
    .map((entry) => entry.name)
    .sort();

  if (zipFiles.length === 0) {
    fail('No .zip archives were produced in dist/.');
  }

  const artifacts = [];
  for (const filename of zipFiles) {
    const zipPath = path.join(distDir, filename);
    const checksum = await writeSha256File(zipPath);
    const checksumContent = await readFile(checksum.checksumPath, 'utf8');
    const expectedChecksumLine = `${checksum.sha256}  ${filename}\n`;
    if (checksumContent !== expectedChecksumLine) {
      fail(`Checksum file format mismatch for ${filename}.`);
    }
    const info = await stat(zipPath);
    artifacts.push({
      edition: detectEdition(filename),
      name: filename,
      file: filename,
      path: `dist/${filename}`,
      size: info.size,
      bytes: info.size,
      sha256: checksum.sha256,
      checksumFile: `${filename}.sha256`,
      checksumPath: `dist/${filename}.sha256`,
    });
  }

  const missingEditions = PACKAGE_ORDER.map((entry) => entry.edition).filter(
    (edition) => !artifacts.some((artifact) => artifact.edition === edition),
  );
  if (missingEditions.length > 0) {
    fail(`Release build is missing archives for edition(s): ${missingEditions.join(', ')}`);
  }

  const artifactOrder = new Map(PACKAGE_ORDER.map((entry, index) => [entry.edition, index]));
  artifacts.sort((a, b) => {
    const orderA = artifactOrder.get(a.edition) ?? Number.MAX_SAFE_INTEGER;
    const orderB = artifactOrder.get(b.edition) ?? Number.MAX_SAFE_INTEGER;
    return orderA !== orderB ? orderA - orderB : a.name.localeCompare(b.name);
  });

  const pkg = JSON.parse(await readFile(path.join(rootDir, 'package.json'), 'utf8'));
  const manifest = {
    name: pkg.name ?? 'agent-commander',
    version: pkg.version ?? '0.0.0',
    artifacts,
  };
  const manifestPath = path.join(distDir, 'release-manifest.json');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  for (const artifact of artifacts) {
    const sizeKib = (artifact.size / 1024).toFixed(1);
    log(
      `Artifact: ${artifact.file} (${artifact.edition}, ${sizeKib} KiB, sha256=${artifact.sha256.slice(0, 12)}...)`,
    );
  }
  log(`Wrote ${path.relative(rootDir, manifestPath)} with ${artifacts.length} checksummed artifact(s).`);
  log('RELEASE BUILD COMPLETE');
}

main().catch((error) => {
  console.error(`[build:release] ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
