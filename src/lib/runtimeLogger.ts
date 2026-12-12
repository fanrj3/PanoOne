import { invoke, isTauri } from "@tauri-apps/api/core";
import type { DiagnosticsContext, RuntimeError, RuntimeLogEvent, RuntimeLogLevel } from "./runtimeLogTypes";
import { normalizeRuntimeError, redactLogText, sanitizeLogValue } from "./runtimeLogRedaction";
import { isWebRuntime, webRuntimeAuthenticated } from "./webRuntime";
import { runtimeBuildId } from "./buildInfo";
import { v4 as randomUUID } from "uuid";
import { LogPolicy, type PolicyEvent } from "../../service-runtime/observability/policy.js";

const producerId = randomUUID();
const offlineRunId = randomUUID();
const started = performance.now();
let sequence = 0;
let deliveredSequence = 0;
let recentBytes = 0;
let debugExpiresAtMillis = 0;
const policy = new LogPolicy();
let bytes = 0;
let failure: string | null = null;
let probeFailure: string | null = null;
let deliveryFailure: string | null = null;
let pending: Promise<void> | null = null;
let installed = false;
const queue: RuntimeLogEvent[] = [];
const recent: RuntimeLogEvent[] = [];

function announce(error: string | null) {
  failure = error;
  window.dispatchEvent(new CustomEvent("panoon-logging-status", { detail: { failure, probeFailure, deliveryFailure, queuedEvents: queue.length, queuedBytes: bytes } }));
}

export function recordRuntimeEvent(level: RuntimeLogLevel, event: string, message: string, data: Record<string, unknown> = {}, context: DiagnosticsContext = {}, error: RuntimeError | null = null) {
  const windowId = new URLSearchParams(location.search).get("window") ?? "main";
  const fields: string[] = [];
  const item = sanitizeLogValue({ schemaVersion: 1, eventId: randomUUID(), timestamp: new Date().toISOString(), monotonicMs: Math.max(0, performance.now() - started),
    sequence: ++sequence, level, component: "frontend", event, message, hostId: offlineRunId, runId: offlineRunId,
    processInstanceId: offlineRunId, producerId, pid: 1, parentProcessInstanceId: null,
    context: { windowId, ...context }, data, error, contentLimits: { truncated: false, fields: [] } }, fields) as RuntimeLogEvent;
  item.contentLimits = { truncated: fields.length > 0, fields };
  const size = new TextEncoder().encode(JSON.stringify(item)).byteLength;
  if (size > 256 * 1024) throw new Error("日志事件超过容量限制");
  recent.push(item); recentBytes += size;
  while (recent.length > 256 || recentBytes > 512 * 1024) recentBytes -= new TextEncoder().encode(JSON.stringify(recent.shift())).byteLength;
  for (const value of policy.observe(item, Date.now() < debugExpiresAtMillis)) enqueuePolicyEvent(value);
  if (level === "error" || level === "fatal") void flushRuntimeLogs().catch(() => {});
  return item;
}

function enqueuePolicyEvent(value: PolicyEvent) {
  const item = { ...value, schemaVersion: 1, eventId: value.generated ? randomUUID() : value.eventId,
    timestamp: value.timestamp ?? new Date().toISOString(), monotonicMs: value.monotonicMs ?? performance.now() - started,
    sequence: ++deliveredSequence, component: "frontend", hostId: offlineRunId, runId: offlineRunId,
    processInstanceId: offlineRunId, producerId, pid: 1, parentProcessInstanceId: null,
    contentLimits: value.contentLimits ?? { truncated: false, fields: [] } } as RuntimeLogEvent & { generated?: boolean };
  delete item.generated;
  const size = new TextEncoder().encode(JSON.stringify(item)).byteLength;
  if (queue.length >= 512 || bytes + size > 2 * 1024 * 1024) {
    announce("LOG_BACKPRESSURE_TIMEOUT");
    throw new Error("日志队列已达到容量限制");
  }
  queue.push(item); bytes += size;
}

export function reportRuntimeError(reason: unknown, code: string, origin: string, context: DiagnosticsContext = {}) {
  const error = normalizeRuntimeError(reason, code, origin);
  recordRuntimeEvent("error", "operation.failed", error.message, { action: origin }, context, error);
  return error;
}

export function flushRuntimeLogs(): Promise<void> {
  if (isWebRuntime() && !webRuntimeAuthenticated()) return Promise.resolve();
  if (!isTauri() || queue.length === 0) return Promise.resolve();
  if (pending) return pending;
  const batch: RuntimeLogEvent[] = [];
  let batchBytes = 0;
  for (const item of queue) {
    const size = new TextEncoder().encode(JSON.stringify(item)).byteLength;
    if (batch.length >= 100 || batchBytes + size > 256 * 1024 - 2) break;
    batch.push(item); batchBytes += size;
  }
  pending = invoke<{ confirmedEventIds: string[] }>("append_frontend_log_events", { events: batch }).then((result) => {
    const confirmed = new Set(result.confirmedEventIds);
    for (let index = queue.length - 1; index >= 0; index -= 1) if (confirmed.has(queue[index].eventId)) queue.splice(index, 1);
    bytes = queue.reduce((sum, item) => sum + new TextEncoder().encode(JSON.stringify(item)).byteLength, 0);
    deliveryFailure = null;
    announce(null);
  }).catch((error: unknown) => { deliveryFailure = redactLogText(error instanceof Error ? error.message : String(error)); announce(deliveryFailure); throw error; }).finally(() => { pending = null; });
  return pending;
}

export function installRuntimeLogger() {
  if (installed) return;
  installed = true;
  window.addEventListener("error", (event) => { if (!failure) reportRuntimeError(event.error ?? event.message, "FRONTEND_GLOBAL_ERROR", "window"); });
  window.addEventListener("unhandledrejection", (event) => { if (!failure) reportRuntimeError(event.reason, "FRONTEND_UNHANDLED_REJECTION", "promise"); });
  window.addEventListener("pagehide", () => { for (const item of policy.drain(true)) enqueuePolicyEvent(item); void flushRuntimeLogs().catch(() => {}); });
  setInterval(() => { for (const item of policy.drain(false)) enqueuePolicyEvent(item); void flushRuntimeLogs().catch(() => {}); }, 250);
  let settingsPending = false;
  const refreshSettings = async () => {
    if (document.hidden || settingsPending || !isTauri() || isWebRuntime() && !webRuntimeAuthenticated()) return;
    settingsPending = true;
    try {
      // Normal logging only needs the level, never a recursive disk inventory.
      const { settings } = await invoke<{ settings: { level: string; debugExpiresAtMillis: number } }>("get_logging_status", { settingsOnly: true });
      debugExpiresAtMillis = settings.level === "debug" ? settings.debugExpiresAtMillis : 0;
      probeFailure = null;
    } catch (error) { probeFailure = redactLogText(error instanceof Error ? error.message : String(error)); announce(probeFailure); }
    finally { settingsPending = false; }
  };
  void refreshSettings(); setInterval(() => { void refreshSettings(); }, 5000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void refreshSettings(); });
  const windowId = new URLSearchParams(location.search).get("window") ?? "main";
  recordRuntimeEvent("info", "application.started", "窗口启动", { action: windowId, buildId: runtimeBuildId });
}

export const runtimeLoggingFailure = () => failure;
export const runtimeLogSnapshot = () => ({ events: [...recent], pendingEventCount: queue.length, failure, probeFailure, deliveryFailure });
