import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AgentConfig, CliAdapterOptions } from '../../shared/types.js';
import { detectCommand, resolveSpawnSpec } from '../config/presets.js';
import type {
  AdapterProbeResult,
  AdapterTurnCallbacks,
  AdapterTurnRequest,
  AdapterTurnResult,
  ExternalAgentAdapter,
} from './types.js';

function renderTemplateArgs(
  template: string[],
  vars: Record<string, string | undefined>,
): string[] {
  const rendered: string[] = [];
  for (const token of template) {
    // Drop flag pairs whose placeholder resolves empty (e.g. optional --model {{model}})
    const matches = [...token.matchAll(/\{\{([a-zA-Z0-9_]+)\}\}/g)];
    if (matches.length > 0 && matches.every((m) => !vars[m[1] ?? ''])) {
      if (rendered.length > 0 && /^--?[a-zA-Z0-9_-]+$/.test(rendered[rendered.length - 1] ?? '')) {
        rendered.pop();
      }
      continue;
    }
    const replaced = token.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_all, key: string) => vars[key] ?? '');
    rendered.push(replaced);
  }
  return rendered;
}

async function killProcessTree(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('close', () => resolve());
      killer.on('error', () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      });
    });
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
}

export class CliAdapter implements ExternalAgentAdapter {
  readonly config: AgentConfig;
  private readonly activeProcesses = new Map<string, ChildProcessWithoutNullStreams>();
  private readonly cancelledSessions = new Set<string>();

  constructor(config: AgentConfig) {
    this.config = config;
  }

  isConnected(): boolean {
    return this.activeProcesses.size > 0;
  }

  async probe(): Promise<AdapterProbeResult> {
    const detection = await detectCommand(this.config.command);
    return {
      installed: detection.installed,
      resolvedExecutable: detection.resolvedExecutable,
      connected: this.isConnected(),
      models: [],
      reasoningOptions: [],
      probedAt: Date.now(),
    };
  }

  async runTurn(
    request: AdapterTurnRequest,
    callbacks: AdapterTurnCallbacks,
  ): Promise<AdapterTurnResult> {
    const cliOptions: CliAdapterOptions = this.config.cliOptions ?? {
      promptVia: 'stdin',
      argsTemplate: [],
      outputFormat: 'text',
    };

    const sessionId = request.sessionId ?? `cli-${randomUUID()}`;
    const template =
      request.sessionId && cliOptions.resumeArgsTemplate
        ? cliOptions.resumeArgsTemplate
        : cliOptions.argsTemplate;

    const absCwd = path.resolve(request.cwd);
    const renderedArgs = renderTemplateArgs(template, {
      prompt: request.prompt,
      cwd: absCwd,
      model: request.model,
      reasoningEffort: request.reasoningEffort,
      sessionId: request.sessionId ?? sessionId,
    });

    const fullArgs = [...this.config.args, ...renderedArgs];
    const spec = await resolveSpawnSpec(this.config.command, fullArgs);

    callbacks.onSessionCreated?.(sessionId);

    const child = spawn(spec.executable, spec.args, {
      cwd: absCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      env: {
        ...process.env,
        ...(this.config.env ?? {}),
      },
    });

    this.activeProcesses.set(sessionId, child);
    this.cancelledSessions.delete(sessionId);

    if (cliOptions.promptVia === 'stdin') {
      child.stdin.write(request.prompt);
    }
    child.stdin.end();

    let resolvedSessionId = sessionId;
    let outputText = '';
    let thoughtSummary = '';
    let stderrText = '';
    let finalTextFromNdjson: string | undefined;
    let stopReason = 'end_turn';
    let ndjsonError: string | undefined;
    let stdoutCarry = '';

    child.stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf8');
    });

    const processLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const evt = JSON.parse(trimmed) as Record<string, unknown>;
        const type = typeof evt.type === 'string' ? evt.type : '';
        if (type === 'session') {
          const sidField = cliOptions.sessionIdField ?? 'sessionId';
          const sid = evt[sidField];
          if (typeof sid === 'string' && sid) {
            resolvedSessionId = sid;
            this.activeProcesses.set(resolvedSessionId, child);
            callbacks.onSessionCreated?.(resolvedSessionId);
          }
        } else if (type === 'text') {
          const delta =
            typeof evt.delta === 'string'
              ? evt.delta
              : typeof evt.text === 'string'
                ? evt.text
                : '';
          if (delta) {
            outputText += delta;
            callbacks.onText?.(delta);
          }
        } else if (type === 'thinking') {
          const delta =
            typeof evt.delta === 'string'
              ? evt.delta
              : typeof evt.text === 'string'
                ? evt.text
                : '';
          if (delta) {
            thoughtSummary += delta;
            callbacks.onThought?.(delta);
          }
        } else if (type === 'tool_call') {
          const callId = String(evt.callId ?? evt.id ?? randomUUID());
          const title = String(evt.tool ?? evt.name ?? 'tool');
          callbacks.onToolCall?.({
            callId,
            title,
            status: 'in_progress',
            rawInput: evt.arguments,
            startedAt: Date.now(),
          });
        } else if (type === 'tool_result') {
          const callId = String(evt.callId ?? evt.id ?? '');
          const exitCode = typeof evt.exitCode === 'number' ? evt.exitCode : 0;
          const isErr = Boolean(evt.error) || exitCode !== 0;
          const preview =
            typeof evt.output === 'string'
              ? evt.output
              : evt.error
                ? JSON.stringify(evt.error)
                : undefined;
          callbacks.onToolResult?.(callId, isErr ? 'failed' : 'completed', preview);
        } else if (type === 'final') {
          if (typeof evt.text === 'string') {
            finalTextFromNdjson = evt.text;
          }
          if (typeof evt.sessionId === 'string' && evt.sessionId) {
            resolvedSessionId = evt.sessionId;
          }
        } else if (type === 'error') {
          ndjsonError = typeof evt.message === 'string' ? evt.message : JSON.stringify(evt);
        }
      } catch {
        outputText += `${line}\n`;
        callbacks.onText?.(`${line}\n`);
      }
    };

    if (cliOptions.outputFormat === 'ndjson') {
      child.stdout.on('data', (chunk: Buffer) => {
        const text = stdoutCarry + chunk.toString('utf8');
        const lines = text.split(/\r?\n/);
        stdoutCarry = lines.pop() ?? '';
        for (const line of lines) {
          processLine(line);
        }
      });
    } else {
      child.stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        outputText += text;
        callbacks.onText?.(text);
      });
    }

    const exitCode = await new Promise<number>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code ?? 1));
    }).finally(() => {
      this.activeProcesses.delete(sessionId);
      this.activeProcesses.delete(resolvedSessionId);
    });

    if (cliOptions.outputFormat === 'ndjson' && stdoutCarry.trim()) {
      processLine(stdoutCarry);
    }

    if (this.cancelledSessions.has(sessionId) || this.cancelledSessions.has(resolvedSessionId)) {
      stopReason = 'cancelled';
    } else if (ndjsonError) {
      throw new Error(ndjsonError);
    } else if (exitCode !== 0) {
      throw new Error(
        `CLI agent "${this.config.id}" exited with code ${exitCode}${
          stderrText.trim() ? `: ${stderrText.trim()}` : ''
        }`,
      );
    }

    const finalText = (finalTextFromNdjson ?? outputText).trim();
    return {
      sessionId: resolvedSessionId,
      stopReason,
      outputText: finalText,
      ...(thoughtSummary.trim() ? { thoughtSummary: thoughtSummary.trim() } : {}),
    };
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelledSessions.add(sessionId);
    const child = this.activeProcesses.get(sessionId);
    if (child) {
      await killProcessTree(child);
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.cancel(sessionId);
  }

  async dispose(): Promise<void> {
    const procs = [...new Set(this.activeProcesses.values())];
    this.activeProcesses.clear();
    await Promise.all(procs.map((p) => killProcessTree(p)));
  }
}
