import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import yaml from 'js-yaml';
import {
  buildDshLlmOverlay,
  isDshAcpCommand,
  resolveDshTargetProfile,
} from '../src/server/config/dsh-overlay.js';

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

describe('dsh-overlay', () => {
  it('detects dsh ACP commands cleanly while skipping explicit --patch configs', () => {
    expect(
      isDshAcpCommand({
        id: 'dsh',
        name: 'DSH',
        protocol: 'acp',
        command: 'dsh',
        args: ['--profile', 'acp'],
        enabled: true,
      }),
    ).toBe(true);
    expect(
      isDshAcpCommand({
        id: 'custom-dsh',
        name: 'DSH Win',
        protocol: 'acp',
        command: 'C:\\npm\\dsh.cmd',
        args: ['--profile', 'acp'],
        enabled: true,
      }),
    ).toBe(true);
    expect(
      isDshAcpCommand({
        id: 'dsh',
        name: 'DSH patched',
        protocol: 'acp',
        command: 'dsh',
        args: ['--profile', 'acp', '--patch', './my.yml'],
        enabled: true,
      }),
    ).toBe(false);
    expect(resolveDshTargetProfile(['--profile', 'acp'])).toBe('acp');
    expect(resolveDshTargetProfile(['--profile=custom'])).toBe('custom');
  });

  it('extracts llm-pi-ai and deepseek rows across sibling profiles, ignores !!js & UI rows, and merges providers', async () => {
    const root = await makeTempDir('ac-overlay-');
    const dataDir = path.join(root, 'data');
    const dshHome = path.join(root, 'dsh-home');

    await mkdir(path.join(dshHome, 'profiles', 'tui'), { recursive: true });
    await mkdir(path.join(dshHome, 'profiles', 'web'), { recursive: true });

    await writeFile(
      path.join(dshHome, 'profiles', 'tui', 'cordis.patch.yml'),
      `
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      legacy:
        apiKeyEnv: LEGACY_KEY
        api: openai-completions
        baseURL: https://legacy.example/v1
        models:
          - id: m1
            name: m1
`,
      'utf8',
    );

    await writeFile(
      path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'),
      `
- id: connection
  name: '@deepseek-ai/dsh-client-connection'
  config:
    trustedHosts: !!js "[ 'localhost', ...ctx.webStartup.trustedHosts ]"
- id: ui-chat
  name: '@deepseek-ai/dsh-client-ui-chat'
  config:
    transcriptView: standard
- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  config:
    baseURL: https://api.deepseek.com/anthropic
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      qiyuan:
        apiKeyEnv: QIYUAN_API_KEY
        api: openai-completions
        baseURL: https://api.qiyuanapi.cc/v1
        models:
          - id: deepseek-v4.1
            name: deepseek-v4.1
- id: llm-deepseek-account
  name: '@deepseek-ai/dsh-llm-deepseek-account'
  config:
    modelOverrides:
      deepseek-v4-pro:
        name: DeepSeek-V4-Pro
`,
      'utf8',
    );

    const res1 = await buildDshLlmOverlay({ dataDir, dshHome });
    expect(res1.overlayPath).toBeTruthy();
    expect(existsSync(res1.overlayPath!)).toBe(true);
    expect(res1.providerIds).toEqual(['legacy', 'qiyuan']);
    expect(res1.sourceProfiles).toEqual(['tui', 'web']);

    const overlayParsed = yaml.load(await readFile(res1.overlayPath!, 'utf8')) as Array<{
      id: string;
      config?: Record<string, unknown>;
    }>;
    expect(overlayParsed.map((r) => r.id)).toEqual([
      'llm-pi-ai',
      'llm-deepseek',
      'llm-deepseek-account',
    ]);
    expect(overlayParsed.some((r) => r.id === 'ui-chat' || r.id === 'connection')).toBe(false);

    // Mutate web patch and verify hash changes
    await writeFile(
      path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'),
      `
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      qiyuan:
        apiKeyEnv: QIYUAN_API_KEY
        api: openai-completions
        baseURL: https://api.qiyuanapi.cc/v1
        models:
          - id: deepseek-v4.1
            name: deepseek-v4.1
          - id: gemini-4-neon
            name: gemini-4-neon
`,
      'utf8',
    );

    const res2 = await buildDshLlmOverlay({ dataDir, dshHome });
    expect(res2.hash).not.toBe(res1.hash);
  });

  it('returns empty result when no sibling LLM rows exist', async () => {
    const root = await makeTempDir('ac-overlay-empty-');
    const res = await buildDshLlmOverlay({
      dataDir: path.join(root, 'data'),
      dshHome: path.join(root, 'missing-dsh'),
    });
    expect(res.hash).toBe('empty');
    expect(res.overlayPath).toBeUndefined();
    expect(res.providerIds).toEqual([]);
  });
});
