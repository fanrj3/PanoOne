import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getLogger } from "./observability/logger.js";
import { normalizeError, sanitize, redactText } from "./observability/redaction.js";
import { installFixtureFetch } from "./test-fixture-origin.js";

const guardsKey = Symbol.for("panoon.processErrorGuards");

export function installProcessErrorGuards() {
  if (process[guardsKey]) return false;
  process[guardsKey] = true;
  let reporting = false;
  let logger;
  const report = (error, origin, message) => {
    if (reporting) process.exit(1);
    reporting = true;
    const cause = sanitize(normalizeError(error, "PROCESS_UNHANDLED_EXCEPTION", origin));
    process.stderr.write(`[panoon-service] ${message}: ${cause.stack ?? cause.message}\n`);
    if (!logger) {
      process.stderr.write("PanoOn LOG_INITIALIZE_FAILED: 运行日志初始化失败，无法保存诊断文件\n");
      process.exit(74);
    }
    try {
      const identifiers = logger.emergency(error);
      process.stderr.write(`[panoon-service] 进程异常终止 incidentId=${identifiers.incidentId} reportId=${identifiers.reportId}\n`);
    } catch (failure) { process.stderr.write(`PanoOn EMERGENCY_WRITE_FAILED: ${redactText(failure.message)}\n`); }
    process.exit(1);
  };
  process.on("unhandledRejection", (error) => report(error, "unhandledRejection", "未处理的 Promise 拒绝"));
  process.on("uncaughtException", (error) => report(error, "uncaughtException", "未捕获异常"));
  logger = getLogger();
  return true;
}

const direct = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (direct) installProcessErrorGuards();
// Goldens only: PANOONE_TEST_FIXTURE_ORIGIN sends source requests to a loopback fixture server.
if (direct) installFixtureFetch();
const runtime = await import("./server-runtime.js");
export const createServer = runtime.createServer;
export const createAreaJobJournalWriter = runtime.createAreaJobJournalWriter;
export const collectAreaMetadata = runtime.collectAreaMetadata;
export const sampleSpatialResults = runtime.sampleSpatialResults;
if (direct) runtime.startService();
