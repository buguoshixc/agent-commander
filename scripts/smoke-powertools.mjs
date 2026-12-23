#!/usr/bin/env node
/**
 * End-to-end smoke test for the built Powertools companion mod package.
 * Verifies manifest compliance, probe < 4000ms under Powertools stripped env,
 * and fast-fail behavior on invalid sessionId during run.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MOD_ID = 'agy-powertools-mods-agent-commander';
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageDir = path.join(rootDir, 'dist', MOD_ID);
const adapterPath = path.join(packageDir, 'dist', 'adapter.mjs');

function buildPowertoolsChildEnv(tempDataDir) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || v === null) continue;
    if (/^(?:ANTIGRAVITY_|AGY_POWERTOOLS_|AGY_SWITCH_|AGY_UPDATE_|AGY_RELAUNCH_|ELECTRON_)/i.test(k)) {
      continue;
    }
    if (k.toUpperCase() === 'NODE_OPTIONS') continue;
    env[k] = v;
  }
  env.ELECTRON_RUN_AS_NODE = '1';
  env.NO_COLOR = '1';
  env.AGY_MOD_AGENT_COMMANDER_DATA_DIR = tempDataDir;
  return env;
}

function runAdapter(action, payload, env, timeoutMs = 4500) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [adapterPath, action], {
      cwd: path.dirname(adapterPath),
      env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {}
      reject(new Error(`Adapter "${action}" exceeded ${timeoutMs}ms timeout. stderr=${stderr}`));
    }, timeoutMs);

    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: code ?? -1,
        stdout,
        stderr,
        durationMs: Date.now() - started,
      });
    });

    child.stdin.end(`${JSON.stringify(payload)}\n`, 'utf8');
  });
}

async function main() {
  assert.ok(existsSync(adapterPath), `Missing built adapter at ${adapterPath}. Run npm run build:powertools first.`);

  const pluginJson = JSON.parse(await readFile(path.join(packageDir, 'plugin.json'), 'utf8'));
  const adapterJson = JSON.parse(await readFile(path.join(packageDir, 'subagent-adapter.json'), 'utf8'));
  assert.equal(pluginJson.name, MOD_ID);
  assert.equal(adapterJson.schemaVersion, 1);
  assert.equal(adapterJson.id, 'agent-commander');
  assert.equal(adapterJson.runtime, 'node');
  assert.equal(adapterJson.entry, 'dist/adapter.mjs');
  assert.equal(
    adapterJson.capabilities?.quota,
    true,
    'subagent-adapter.json must declare capabilities.quota: true',
  );

  const tempDataDir = await mkdtemp(path.join(os.tmpdir(), 'ac-powertools-smoke-'));
  try {
    const env = buildPowertoolsChildEnv(tempDataDir);

    // 1. Probe smoke test (must complete well under Powertools 4000ms ceiling)
    const probeRes = await runAdapter(
      'probe',
      {
        protocolVersion: 1,
        action: 'probe',
        adapterId: 'agent-commander',
        modId: MOD_ID,
      },
      env,
      4000,
    );
    assert.equal(probeRes.code, 0, `probe exited ${probeRes.code}, stderr=${probeRes.stderr}`);
    assert.ok(probeRes.durationMs < 3900, `probe took too long: ${probeRes.durationMs}ms`);

    const probeJson = JSON.parse(probeRes.stdout.trim());
    assert.equal(typeof probeJson.available, 'boolean');
    if (probeJson.available) {
      assert.ok(Array.isArray(probeJson.models) && probeJson.models.length > 0, 'available probe must list models');
      for (const m of probeJson.models) {
        assert.ok(typeof m.model === 'string' && m.model.length > 0 && m.model.length <= 160);
        assert.ok(!m.model.startsWith('-'));
        assert.ok(!m.model.includes('::'));
      }
    } else {
      assert.ok(typeof probeJson.error === 'string' && probeJson.error.length > 0);
    }
    console.log(
      `[smoke:powertools] probe ok in ${probeRes.durationMs}ms (available=${probeJson.available}, models=${probeJson.models?.length ?? 0})`,
    );

    // 2. Invalid sessionId fast-fail test
    const badRunRes = await runAdapter(
      'run',
      {
        protocolVersion: 1,
        action: 'run',
        adapterId: 'agent-commander',
        modId: MOD_ID,
        prompt: 'hello',
        cwd: rootDir,
        permission: 'read-only',
        sessionId: 'ac_nonexistent_session_1234',
      },
      env,
      4000,
    );
    assert.notEqual(badRunRes.code, 0, 'invalid sessionId must exit non-zero');
    const errEvent = JSON.parse(badRunRes.stdout.trim().split(/\r?\n/).pop() || '{}');
    assert.equal(errEvent.type, 'error');
    assert.equal(errEvent.code, 'invalid-session-id');
    console.log('[smoke:powertools] invalid-session-id fast-fail check passed');

    // 3. Companion Quota Protocol v1 smoke test
    const quotaRes = await runAdapter(
      'quota',
      {
        protocolVersion: 1,
        action: 'quota',
        adapterId: 'agent-commander',
        modId: MOD_ID,
      },
      env,
      3000,
    );
    assert.equal(quotaRes.code, 0, `quota exited ${quotaRes.code}, stderr=${quotaRes.stderr}`);
    assert.ok(
      quotaRes.durationMs < 2500,
      `quota took too long: ${quotaRes.durationMs}ms`,
    );
    assert.ok(
      Buffer.byteLength(quotaRes.stdout, 'utf8') < 128 * 1024,
      'quota response must stay under 128 KiB',
    );
    const quotaStdout = quotaRes.stdout.trim();
    assert.equal(
      quotaStdout.split(/\r?\n/).length,
      1,
      'quota response must be single-line JSON',
    );
    const quotaJson = JSON.parse(quotaStdout);
    assert.equal(typeof quotaJson.available, 'boolean');
    if (quotaJson.available) {
      assert.ok(
        typeof quotaJson.label === 'string' &&
          quotaJson.label.length > 0 &&
          quotaJson.label.length <= 40,
        'quota label must be 1..40 chars',
      );
      assert.ok(
        Array.isArray(quotaJson.pills) &&
          quotaJson.pills.length > 0 &&
          quotaJson.pills.length <= 4,
        'available quota response must include 1..4 pills',
      );
      const seenIds = new Set();
      for (const pill of quotaJson.pills) {
        assert.ok(typeof pill.id === 'string' && pill.id.length > 0 && pill.id.length <= 48);
        assert.ok(!seenIds.has(pill.id), `duplicate quota pill id: ${pill.id}`);
        seenIds.add(pill.id);
        assert.ok(
          typeof pill.window === 'string' && pill.window.length > 0 && pill.window.length <= 16,
        );
        assert.ok(
          typeof pill.label === 'string' && pill.label.length > 0 && pill.label.length <= 24,
        );
        assert.ok(
          typeof pill.labelEn === 'string' && pill.labelEn.length > 0 && pill.labelEn.length <= 24,
        );
        assert.ok(
          typeof pill.remainingFraction === 'number' &&
            Number.isFinite(pill.remainingFraction) &&
            pill.remainingFraction >= 0 &&
            pill.remainingFraction <= 1,
        );
        assert.ok(
          typeof pill.usedCredits === 'number' &&
            Number.isFinite(pill.usedCredits) &&
            pill.usedCredits >= 0,
        );
        assert.ok(
          typeof pill.totalCredits === 'number' &&
            Number.isFinite(pill.totalCredits) &&
            pill.totalCredits >= 0,
        );
        assert.ok(['ok', 'warning', 'critical'].includes(pill.tone));
        assert.ok(
          typeof pill.detail === 'string' && pill.detail.length > 0 && pill.detail.length <= 240,
        );
        if (pill.resetsAt !== undefined) {
          assert.ok(Number.isInteger(pill.resetsAt) && pill.resetsAt > 0);
        }
        for (const text of [pill.id, pill.window, pill.label, pill.labelEn, pill.detail]) {
          assert.ok(
            !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(text),
            'quota pill must not contain control characters',
          );
          assert.ok(
            !/[\u00b7\u2022\u2027\u30fb]/u.test(text),
            'quota pill must not contain forbidden middle dots',
          );
        }
      }
    }
    console.log(
      `[smoke:powertools] quota ok in ${quotaRes.durationMs}ms (available=${quotaJson.available}, pills=${quotaJson.pills?.length ?? 0})`,
    );
  } finally {
    await rm(tempDataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`[smoke:powertools] FAILED: ${error instanceof Error ? error.stack || error.message : String(error)}`);
  process.exit(1);
});
