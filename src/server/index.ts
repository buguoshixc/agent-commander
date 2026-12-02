import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AdapterRegistry } from './adapters/registry.js';
import { ConfigStore } from './config/store.js';
import { createCommanderMcpServer } from './mcp/server.js';
import { TaskManager } from './tasks/manager.js';

function parseDataDirArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg.startsWith('--data-dir=')) {
      return arg.slice('--data-dir='.length);
    }
    if (arg === '--data-dir' && argv[i + 1]) {
      return argv[i + 1];
    }
  }
  return undefined;
}

async function main(): Promise<void> {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  const configStore = new ConfigStore(dataDir);
  await configStore.load();

  const registry = new AdapterRegistry(configStore);
  const taskManager = new TaskManager(configStore, registry);
  await taskManager.load();

  const mcpServer = createCommanderMcpServer({
    configStore,
    registry,
    taskManager,
  });

  const transport = new StdioServerTransport();
  let shuttingDown = false;

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    await registry.dispose().catch(() => undefined);
    await mcpServer.close().catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  process.stdin.on('close', () => void shutdown());

  await mcpServer.connect(transport);
  process.stderr.write(`[agent-commander] MCP server connected (dataDir=${configStore.dataDir})\n`);
}

main().catch((err) => {
  process.stderr.write(
    `[agent-commander] Fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});
