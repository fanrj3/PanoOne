import { getContext } from "./context.js";

const health = new Map();
const timer = setInterval(() => {
  for (const [logger, values] of health) {
    if (logger.isClosed?.()) { health.delete(logger); continue; }
    if (!values.count) continue;
    void logger.recordEvent("info", "network.health.summary", "健康检查统计", { ...values, windowMs: 1000 });
    health.set(logger, { count: 0, successCount: 0, failedCount: 0, minimumDurationMs: null, maximumDurationMs: 0, lastStatus: null });
  }
}, 1000);
timer.unref();

export async function observeIncoming(request, response, logger, execute) {
  const endpointName = new URL(request.url, "http://localhost").pathname;
  const context = getContext();
  const started = performance.now();
  const frequent = endpointName === "/health" || endpointName.endsWith("/heartbeat");
  if (!frequent) await logger.recordEvent("info", "network.request.started", "收到请求", { method: request.method, endpointName }, context);
  let completed = false;
  const finish = (outcome) => {
    if (completed) return;
    completed = true;
    const durationMs = Math.max(0, performance.now() - started);
    const statusCode = response.statusCode;
    if (frequent && statusCode < 400) {
      const previous = health.get(logger) ?? { count: 0, successCount: 0, failedCount: 0, minimumDurationMs: null, maximumDurationMs: 0, lastStatus: null };
      previous.count += 1; previous.successCount += 1;
      previous.minimumDurationMs = Math.min(previous.minimumDurationMs ?? durationMs, durationMs);
      previous.maximumDurationMs = Math.max(previous.maximumDurationMs, durationMs); previous.lastStatus = statusCode;
      health.set(logger, previous); return;
    }
    void logger.recordEvent("info", "network.request.finished", "控制服务请求结束", { method: request.method, endpointName,
      statusCode, durationMs, bytesRead: request.panoonBytesRead ?? 0, bytesWritten: response.panoonBytesWritten ?? null, outcome }, context);
  };
  response.once("finish", () => finish("completed"));
  response.once("close", () => finish(response.writableFinished ? "completed" : "disconnected"));
  return execute();
}
