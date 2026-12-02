import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CliAdapter } from '../src/server/adapters/cli-adapter.js';
import type { AgentConfig } from '../src/shared/types.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ac-cli-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('CliAdapter', () => {
  it('executes mock ndjson CLI via stdin, parses events, and supports resume', async () => {
    const dir = await makeTempDir();
    const scriptPath = path.join(dir, 'mock-cli.mjs');
    await writeFile(
      scriptPath,
      `
import fs from 'node:fs';
const args = process.argv.slice(2);
const stdinText = fs.readFileSync(0, 'utf8').trim();
const resumeIdx = args.indexOf('--session-id');
const sessionId = resumeIdx >= 0 ? args[resumeIdx + 1] : 'ses_cli_1';
console.log(JSON.stringify({ type: 'session', sessionId }));
console.log(JSON.stringify({ type: 'tool_call', callId: 'c1', tool: 'read', arguments: { path: 'a.txt' } }));
console.log(JSON.stringify({ type: 'tool_result', callId: 'c1', output: 'ok', exitCode: 0 }));
console.log(JSON.stringify({ type: 'text', delta: 'Echo: ' + stdinText }));
console.log(JSON.stringify({ type: 'final', sessionId, text: 'Final: ' + stdinText }));
`,
      'utf8',
    );

    const cfg: AgentConfig = {
      id: 'mock-cli',
      name: 'Mock CLI',
      protocol: 'cli',
      command: process.execPath,
      args: [scriptPath],
      enabled: true,
      cliOptions: {
        promptVia: 'stdin',
        argsTemplate: ['--json'],
        resumeArgsTemplate: ['--json', '--session-id', '{{sessionId}}'],
        outputFormat: 'ndjson',
      },
    };

    const adapter = new CliAdapter(cfg);
    const toolEvents: string[] = [];
    const res1 = await adapter.runTurn(
      { cwd: dir, prompt: 'hello world' },
      {
        onToolCall: (act) => toolEvents.push(`call:${act.title}`),
        onToolResult: (id, status) => toolEvents.push(`res:${id}:${status}`),
        onPermissionRequest: async () => 'allow',
      },
    );

    expect(res1.sessionId).toBe('ses_cli_1');
    expect(res1.outputText).toBe('Final: hello world');
    expect(toolEvents).toEqual(['call:read', 'res:c1:completed']);

    const res2 = await adapter.runTurn(
      { cwd: dir, prompt: 'round 2', sessionId: 'ses_cli_1' },
      { onPermissionRequest: async () => 'allow' },
    );
    expect(res2.sessionId).toBe('ses_cli_1');
    expect(res2.outputText).toBe('Final: round 2');
  });

  it('executes plain text CLI via argument template and handles cancellation', async () => {
    const dir = await makeTempDir();
    const scriptPath = path.join(dir, 'mock-text-cli.mjs');
    await writeFile(
      scriptPath,
      `
const args = process.argv.slice(2);
if (args.includes('SLEEP')) {
  setTimeout(() => console.log('late'), 5000);
} else {
  console.log('TEXT:' + args.join('|'));
}
`,
      'utf8',
    );

    const cfg: AgentConfig = {
      id: 'mock-text',
      name: 'Mock Text CLI',
      protocol: 'cli',
      command: process.execPath,
      args: [scriptPath],
      enabled: true,
      cliOptions: {
        promptVia: 'arg',
        argsTemplate: ['-p', '{{prompt}}', '--model', '{{model}}'],
        outputFormat: 'text',
      },
    };

    const adapter = new CliAdapter(cfg);
    const res = await adapter.runTurn(
      { cwd: dir, prompt: 'ping' },
      { onPermissionRequest: async () => 'allow' },
    );
    // Notice --model should be omitted when model is undefined!
    expect(res.outputText).toBe('TEXT:-p|ping');

    let sid = '';
    const slowPromise = adapter.runTurn(
      { cwd: dir, prompt: 'SLEEP' },
      {
        onSessionCreated: (s) => {
          sid = s;
        },
        onPermissionRequest: async () => 'allow',
      },
    );
    await new Promise((r) => setTimeout(r, 60));
    await adapter.cancel(sid);
    const cancelled = await slowPromise;
    expect(cancelled.stopReason).toBe('cancelled');
  });
});
