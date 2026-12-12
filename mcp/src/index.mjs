import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createMcpServer, REGISTERED_TOOLS } from "./server.mjs";
import { closeLogger, getLogger } from "./logging.mjs";
import { PluginToolCatalog } from "./plugin-tools.mjs";

// How long the first tool list waits for the plugin tools; later changes reach
// the client as notifications/tools/list_changed.
const PLUGIN_TOOLS_WAIT_MS = 2000;

export async function start() {
  const logger = getLogger();
  const pluginTools = new PluginToolCatalog({ reserved: REGISTERED_TOOLS.map((tool) => tool.name) });
  await Promise.race([pluginTools.start(), new Promise((resolve) => setTimeout(resolve, PLUGIN_TOOLS_WAIT_MS).unref())]);
  const handle = serveStdio(() => createMcpServer({ pluginTools }), {
    legacy: "serve",
    onerror: (error) => {
      process.stderr.write(`[panoon-mcp] ${error?.stack || error}\n`);
    },
  });
  const shutdown = async () => {
    try {
      pluginTools.close();
      await handle.close();
    } finally {
      await closeLogger();
      process.exit(0);
    }
  };
  // The event stream to the service must not keep the process alive once the client has gone.
  for (const event of ["end", "close"]) process.stdin.once(event, () => pluginTools.close());
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("beforeExit", () => { void closeLogger(); });
  void logger.ready;
  return handle;
}

void start();
