import { createRuntimeLogger } from "../vendor/runtime-logging/logger.js";
import { diagnosticsDir, VERSION } from "./config.mjs";

let logger = null;

export function getLogger() {
  if (logger) return logger;
  logger = createRuntimeLogger({
    inProcess: true,
    root: diagnosticsDir,
    component: "mcp",
    version: VERSION,
    buildId: process.env.PANOON_BUILD_ID || "",
  });
  return logger;
}

export async function recordToolError(tool, error) {
  const log = getLogger();
  await log.ready;
  const event = await log.recordCritical("mcp.tool.failed", `工具 ${tool} 失败`, error, "MCP_TOOL_FAILED", {
    summary: { tool, code: error?.code || "INTERNAL" },
  });
  return { errorId: event.error.errorId, incidentId: event.error.incidentId };
}

export async function recordToolStart(tool, args) {
  const log = getLogger();
  await log.ready;
  await log.recordEvent("info", "mcp.tool.started", `工具 ${tool} 开始`, { action: tool, summary: { keys: Object.keys(args || {}) } });
}

export async function closeLogger() {
  await logger?.close();
}
