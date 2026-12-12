import { threadId } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { getContext, withContext } from "./context.js";
import { sanitize, normalizeError, redactText } from "./redaction.js";
import { openLoggingBudget, WRITE_ACK_TIMEOUT_MS } from "./budget.js";

export function createThreadLogger(configuration) {
  const { port, identity, root, context, finalError } = configuration;
  const budget = openLoggingBudget(configuration.budget);
  const pending = new Map();
  const state = new Int32Array(finalError, 0, 2);
  let next = 0;
  const fail = (error) => { process.stderr.write(`PanoOn LOG_WRITE_FAILED: ${redactText(error.message)}\n`); throw error; };
  port.on("message", ({ id, value, error }) => {
    const entry = pending.get(id); if (!entry) throw new Error("Worker 日志确认标识无效");
    clearTimeout(entry.timer); pending.delete(id);
    if (!pending.size) port.unref();
    if (error) entry.reject(Object.assign(new Error(error.message), { code: error.code, panoonDiagnostics: error }));
    else entry.resolve(value);
  });
  port.unref();
  process.on("uncaughtExceptionMonitor", (error) => {
    const value = normalizeError(error, "WORKER_THREAD_FAILED", "worker-thread");
    const bytes = new Uint8Array(finalError);
    bytes.set(Buffer.from(value.errorId), 8); bytes.set(Buffer.from(value.incidentId), 44);
    const view = new DataView(finalError); view.setFloat64(80, process.uptime() * 1000); view.setFloat64(88, Date.now());
    Atomics.store(state, 0, 1);
  });
  const logger = { identity, root, ready: Promise.resolve(), isClosed: () => false,
    async recordEvent(level, event, message, data = {}, supplied = {}, reason, code = "OPERATION_FAILED") {
      const limits = { truncated: false, fields: [] };
      const payload = { level, event, message: sanitize(message, limits), data: sanitize({ ...data, source: `worker-thread:${threadId}` }, limits),
        context: sanitize({ ...context, ...getContext(), ...supplied }, limits, "context"),
        error: reason === undefined ? null : sanitize(normalizeError(reason, code, event), limits, "error"), code,
        metadata: { eventId: randomUUID(), timestamp: new Date().toISOString(), monotonicMs: process.uptime() * 1000 }, contentLimits: limits };
      const size = () => Buffer.byteLength(JSON.stringify(payload));
      if (size() > 254 * 1024) {
        limits.originalBytes = size(); limits.truncated = true; limits.fields.push("data:sizeLimit"); payload.data = { source: `worker-thread:${threadId}`, summary: "<SIZE_LIMIT>" };
        while (payload.error?.causes.length && size() > 254 * 1024) {
          payload.error.causes.pop(); payload.error.details.omittedCauseCount = Number(payload.error.details.omittedCauseCount ?? 0) + 1;
        }
        limits.retainedBytes = size();
      }
      if (size() > 255 * 1024) throw Object.assign(new Error("Worker 日志事件超过 256 KiB"), { code: "LOG_EVENT_TOO_LARGE" });
      const bytes = size() * 4 + 4096;
      await budget.reserve(bytes);
      const id = ++next; Atomics.store(state, 1, id); port.ref();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => fail(Object.assign(new Error("Worker 日志确认超过 120 秒"), { code: "LOG_ACK_TIMEOUT" })), WRITE_ACK_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer }); port.postMessage({ id, bytes, payload });
      });
    },
    recordCritical: (event, message, reason, code, data, supplied) => logger.recordEvent("error", event, message, data, supplied, reason, code),
    async operation(action, supplied, execute) {
      const parent = { ...context, ...getContext() };
      const operationId = supplied?.operationId ?? randomUUID();
      return withContext({ ...parent, traceId: parent.traceId ?? randomUUID(), operationId,
        ...(parent.operationId && parent.operationId !== operationId ? { parentOperationId: parent.operationId } : {}), ...supplied }, async () => {
        await logger.recordEvent("info", "operation.started", "操作开始", { action });
        try { const value = await execute(); await logger.recordEvent("info", "operation.finished", "操作完成", { action, outcome: "completed" }); return value; }
        catch (error) {
          const event = await logger.recordCritical("operation.failed", "操作失败", error, "OPERATION_FAILED", { action, outcome: "failed" });
          if (error && typeof error === "object" && Object.isExtensible(error)) Object.defineProperty(error, "panoonDiagnostics", { value: event.error, configurable: true });
          throw error;
        }
      });
    },
  };
  return logger;
}
