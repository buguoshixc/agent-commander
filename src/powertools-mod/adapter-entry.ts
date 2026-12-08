import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runExecAction, runProbeAction, runWarmupAction } from './adapter-runner.js';

function readAdapterVersion(): string {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../plugin.json', '../../plugin.json', '../../package.json']) {
    const candidate = path.resolve(dir, rel);
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Ignore unreadable manifest
    }
  }
  return '0.2.0';
}

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) {
    return '';
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

function emitLine(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function main(): Promise<void> {
  const cliAction = (process.argv[2] ?? '').trim().toLowerCase();
  const version = readAdapterVersion();

  if (cliAction === 'warmup') {
    const result = await runWarmupAction({ version });
    emitLine({ ok: true, ...result });
    return;
  }

  const rawStdin = await readStdinText();
  let req: Record<string, unknown> = {};
  if (rawStdin) {
    try {
      const parsed = JSON.parse(rawStdin) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        req = parsed as Record<string, unknown>;
      }
    } catch (error) {
      emitLine({
        type: 'error',
        code: 'invalid-request-json',
        message: `Invalid JSON request on stdin: ${error instanceof Error ? error.message : String(error)}`,
      });
      process.exitCode = 1;
      return;
    }
  }

  const action =
    cliAction || (typeof req.action === 'string' ? req.action.trim().toLowerCase() : '');

  if (action === 'probe') {
    const res = await runProbeAction(req, { version });
    emitLine(res);
    return;
  }

  if (action === 'run') {
    const controller = new AbortController();
    const handleSignal = () => {
      if (!controller.signal.aborted) {
        controller.abort('terminated');
      }
    };
    process.on('SIGTERM', handleSignal);
    process.on('SIGINT', handleSignal);
    try {
      const outcome = await runExecAction(req, {
        version,
        signal: controller.signal,
        emit: emitLine,
      });
      process.exitCode = outcome.exitCode;
    } finally {
      process.off('SIGTERM', handleSignal);
      process.off('SIGINT', handleSignal);
    }
    return;
  }

  emitLine({
    type: 'error',
    code: 'unsupported-action',
    message: `Unsupported companion adapter action: ${action || '(empty)'}`,
  });
  process.exitCode = 1;
}

main().catch((error) => {
  emitLine({
    type: 'error',
    code: 'adapter-fatal',
    message: error instanceof Error ? error.message : String(error),
  });
  process.exitCode = 1;
});
