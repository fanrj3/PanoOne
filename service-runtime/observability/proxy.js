import { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { mkdirSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Ajv from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { getContext, withContext, UUID } from "./context.js";
import { sanitize, normalizeError, redactText } from "./redaction.js";
import { diagnosticsDirectory, initializeDirectories, appendEmergency, atomicJsonSync, acquireProcessLease, noteMaintenanceIssue, maintenanceWarnings, clearMaintenanceIssue } from "./storage.js";
import { baseBundle, listReports, reportPath } from "./reports.js";
import { createLoggingBudget, WRITE_ACK_TIMEOUT_MS } from "./budget.js";
import { LogPolicy } from "./policy.js";
import { defaultSettings, loggingSettings } from "./settings.js";
import { SERVER_VERSION } from "../util/version.js";

const live = new Set();
const writeMethods = new Set(["recordEvent", "flushLogs", "close", "noteUnconfirmedRange"]);
process.once("beforeExit", () => { void Promise.all([...live].map((logger) => logger.close())); });

export function createWorkerLogger(options = {}) {
  const root = resolve(options.root ?? diagnosticsDirectory());
  const component = options.component ?? "controller";
  const inherited = (name) => { const value = process.env[name]; if (value && !UUID.test(value)) throw new Error(`${name} 必须为 UUID`); return value; };
  const identity = { hostId: initializeDirectories(root), runId: inherited("PANOON_LOG_RUN_ID") ?? randomUUID(),
    processInstanceId: inherited("PANOON_LOG_PROCESS_ID") ?? randomUUID(), parentProcessInstanceId: inherited("PANOON_LOG_PARENT_PROCESS_ID") ?? null,
    pid: process.pid, component, version: options.version ?? SERVER_VERSION, buildId: options.buildId ?? process.env.PANOON_BUILD_ID ?? "", startedAt: new Date().toISOString(), leaseProtocol: "os-v1" };
  const directory = join(root, "runs", identity.runId, "processes", identity.processInstanceId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const releaseLease = acquireProcessLease(join(directory, "process.lock"));
  const runPath = join(root, "runs", identity.runId, "run.json");
  if (!existsSync(runPath)) atomicJsonSync(runPath, { identity, state: "running" });
  atomicJsonSync(join(directory, "process.json"), { identity, state: "running", lastPersistedSequence: 0,
    updatedAt: new Date().toISOString(), unconfirmedRange: null });
  const budget = createLoggingBudget(directory);
  const schema = options.schema ?? JSON.parse(readFileSync(new URL("./runtime-event.schema.json", import.meta.url), "utf8"));
  const ajv = new Ajv({ strict: false, allErrors: true }); addFormats(ajv);
  const validate = ajv.compile(schema);
  const failureState = new SharedArrayBuffer(4);
  const worker = new Worker(new URL("./logger-worker.js", import.meta.url), { workerData: { ...options, root, identity, schema, failureState }, execArgv: [],
    // Recovery and report collection share this isolate with the schema validator.
    resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 8 } });
  const pending = new Map();
  let sequence = 1;
  let nextId = 0;
  let queuedBytes = 0;
  let waitingBytes = 0;
  let waitingEvents = 0;
  let closing = false;
  let closed = false;
  let closePromise;
  let failure = null;
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const policy = new LogPolicy();
  let settings = { ...defaultSettings };
  let policyWork = Promise.resolve();
  const policyTimer = setInterval(() => {
    policyWork = policyWork.then(async () => {
      try { settings = await loggingSettings(root); clearMaintenanceIssue(root, "settings"); }
      catch (error) { noteMaintenanceIssue(root, "settings", error); }
      for (const item of policy.drain(false)) await persist(item);
    }).catch(fail);
  }, 1000);
  policyTimer.unref();

  function eventValue(level, event, message, data, context, reason, code, transfer = {}) {
    const limits = transfer.contentLimits ?? { truncated: false, fields: [] };
    const error = reason === undefined ? null : sanitize(transfer.normalizedError ? reason : normalizeError(reason, code, event), limits, "error");
    const item = { schemaVersion: 1, eventId: transfer.metadata?.eventId ?? randomUUID(), timestamp: transfer.metadata?.timestamp ?? new Date().toISOString(), monotonicMs: transfer.metadata?.monotonicMs ?? process.uptime() * 1000, sequence: ++sequence,
      level, component, event, message: sanitize(message, limits, "message"), ...Object.fromEntries(["hostId", "runId", "processInstanceId", "parentProcessInstanceId", "pid"].map((key) => [key, identity[key]])),
      producerId: identity.processInstanceId, context: sanitize({ ...getContext(), ...context }, limits, "context"), data: sanitize(data, limits, "data"), error, contentLimits: limits };
    const bytes = () => Buffer.byteLength(JSON.stringify(item));
    if (bytes() > 255 * 1024) {
      limits.originalBytes = bytes(); limits.truncated = true; limits.fields.push("data:sizeLimit"); item.data = { summary: "<SIZE_LIMIT>" };
      while (item.error?.causes.length && bytes() > 255 * 1024) {
        item.error.causes.pop(); item.error.details.omittedCauseCount = Number(item.error.details.omittedCauseCount ?? 0) + 1;
      }
      limits.retainedBytes = bytes();
    }
    if (!validate(item)) throw Object.assign(new Error(`日志格式无效：${ajv.errorsText(validate.errors)}`), { code: "LOG_SCHEMA_INVALID" });
    if (bytes() > 256 * 1024) throw Object.assign(new Error("日志事件超过 256 KiB"), { code: "LOG_EVENT_TOO_LARGE" });
    return item;
  }

  function emergency(reason, code = "PROCESS_UNHANDLED_EXCEPTION") {
    const event = eventValue("fatal", "process.unhandled_exception", "进程异常终止", {}, {}, reason, code);
    appendEmergency(join(directory, "fatal.jsonl"), event);
    const path = join(directory, "process.json");
    const state = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { identity, lastPersistedSequence: 0 };
    state.state = "abnormal";
    state.unconfirmedRange = { afterSequence: state.lastPersistedSequence, lastAcceptedSequence: null, sequenceKind: "writerSequence",
      producerAcceptedRange: { producerId: identity.processInstanceId, toSequence: sequence }, reason: "进程异常终止，文件写入的未确认末尾未知" };
    atomicJsonSync(path, state);
    const incident = { incidentId: event.error.incidentId, reportId: randomUUID(), revision: 1, occurrenceCount: 1, firstSeenAt: event.timestamp,
      lastSeenAt: event.timestamp, lastSeenAtMillis: Date.now(), runId: identity.runId, context: event.context, originalError: event.error, state: "ready", exportError: null };
    const bundle = baseBundle(identity, "fatal", { ...incident, revision: 0 });
    bundle.events = [event]; bundle.processes = [state]; bundle.runs = [{ identity, state: "abnormal" }];
    bundle.collection = { scope: "incident", requestedRange: { incidentId: incident.incidentId }, includedRange: { eventId: event.eventId },
      sources: [{ processInstanceId: identity.processInstanceId, status: "emergency", lastPersistedSequence: state.lastPersistedSequence, readEventCount: 1 }],
      omittedEventCount: null, omittedBytes: null, omissions: [{ reason: "pending", message: "进程异常期间保存紧急报告，历史事件等待后续收集" }], completeForRequestedScope: false };
    const filename = `panoon-diagnostics-${Date.now()}-${incident.reportId}.json`; incident.reportFile = filename;
    atomicJsonSync(join(root, "incidents", `${incident.incidentId}.json`), incident);
    atomicJsonSync(join(root, "reports", filename), { bundle, uiContext: {} });
    atomicJsonSync(join(root, "reports", `${incident.reportId}.index`), { reportId: incident.reportId, filename, revision: 1, generatedAt: event.timestamp,
      incidentId: incident.incidentId, completeForRequestedScope: false });
    return { incidentId: incident.incidentId, reportId: incident.reportId };
  }

  function fail(error) {
    failure = redactText(error.message); readyReject(error);
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); } pending.clear();
    if (!Atomics.load(new Int32Array(failureState), 0)) {
      try { emergency(error, "LOG_WRITE_FAILED"); } catch (error) { process.stderr.write(`PanoOn EMERGENCY_WRITE_FAILED: ${redactText(error.message)}\n`); }
    }
    process.stderr.write(`PanoOn LOG_WRITE_FAILED: ${failure}\n`); process.exit(74);
  }
  worker.on("error", fail);
  worker.on("exit", (code) => { if (!closing) fail(Object.assign(new Error(`日志 Worker 异常退出：${code}`), { code: "LOG_WRITER_EXITED" })); });
  worker.on("message", (message) => { void acknowledge(message).catch(fail); });
  async function acknowledge(message) {
    if (message.type === "ready") { settings = await loggingSettings(root); readyResolve(); if (!pending.size) worker.unref(); return; }
    const item = pending.get(message.id); if (!item) return;
    clearTimeout(item.timer); pending.delete(message.id); queuedBytes -= item.bytes;
    await budget.release(item.bytes);
    if (message.error) {
      const error = Object.assign(new Error(message.error.message), { code: message.error.code, cause: message.error });
      if (writeMethods.has(item.method)) { fail(error); return; }
      item.reject(error);
    }
    else item.resolve(message.value);
    if (!pending.size && !closing) worker.unref();
  }

  async function send(method, args, allowClosing = false, reservedBytes) {
    if (failure || closing && !allowClosing) throw new Error(failure ?? "运行日志已经关闭");
    const bytes = reservedBytes ?? Buffer.byteLength(JSON.stringify(args)) * 2 + 512;
    if (pending.size + waitingEvents >= 4096 || queuedBytes + waitingBytes + bytes > 8 * 1024 * 1024) {
      const error = Object.assign(new Error("日志队列已经达到容量限制", { cause: args[5] }), { code: "LOG_BACKPRESSURE_TIMEOUT" });
      if (writeMethods.has(method)) fail(error);
      throw error;
    }
    waitingBytes += bytes; waitingEvents += 1;
    try {
      if (!reservedBytes) await budget.reserve(bytes);
      await ready;
      const deadline = performance.now() + 5000;
      while (pending.size >= 4095 || queuedBytes + bytes > 8 * 1024 * 1024 - 512 * 1024) {
        if (performance.now() >= deadline) {
          const error = Object.assign(new Error("日志队列等待超过 5 秒"), { code: "LOG_BACKPRESSURE_TIMEOUT" });
          if (writeMethods.has(method)) fail(error);
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally { waitingBytes -= bytes; waitingEvents -= 1; }
    const id = ++nextId;
    const acknowledgment = new SharedArrayBuffer(4);
    worker.ref(); queuedBytes += bytes;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const state = Atomics.load(new Int32Array(acknowledgment), 0);
        if (state === 1) return;
        const error = Object.assign(new Error(`日志 Worker 未确认 ${method}，当前${state === 2 ? "正在执行" : "等待执行"}`), { code: "LOG_ACK_TIMEOUT" });
        if (writeMethods.has(method)) fail(error);
        else reject(error);
      }, method === "close" || method === "createDiagnosticsReport" ? WRITE_ACK_TIMEOUT_MS * 2
        : writeMethods.has(method) ? WRITE_ACK_TIMEOUT_MS : 5000);
      pending.set(id, { resolve, reject, bytes, timer, method }); worker.postMessage({ id, method, args, acknowledgment });
    });
  }

  async function persist(value, reservedBytes) {
    if (value.generated) value = eventValue(value.level, value.event, value.message, value.data, value.context,
      value.error ?? undefined, "OPERATION_FAILED", { normalizedError: true });
    const metadata = { eventId: value.eventId, timestamp: value.timestamp, monotonicMs: value.monotonicMs, sequence: value.sequence, contentLimits: value.contentLimits };
    const saved = await send("recordEvent", [value.level, value.event, value.message, value.data, value.context, value.error ?? undefined,
      "OPERATION_FAILED", { normalizedError: true, metadata, policyApplied: true }], false, reservedBytes);
    policy.confirmed(saved);
    return saved;
  }

  const logger = { identity, root, directory, validate, ready, emergency, isClosed: () => closing || closed,
    createThreadLease: (context) => ({ ...budget.allocateThread(), identity, root, context }),
    adoptThreadEvent: (slot, bytes) => budget.adopt(slot, bytes),
    noteUnconfirmedRange: (range) => send("noteUnconfirmedRange", [range]),
    markChildStopped: (processId, pid, outcome) => send("markChildStopped", [processId, pid, outcome]),
    async recordEvent(level, event, message, data = {}, context = {}, reason, code = "OPERATION_FAILED", transfer = {}) {
      const debug = settings.level === "debug" || process.env.PANOON_LOG_LEVEL === "debug" && process.uptime() < 1800;
      if (level === "debug" && !debug) { if (transfer.reservedBytes) await budget.release(transfer.reservedBytes); return { accepted: false, reason: "level" }; }
      const value = eventValue(level, event, message, data, context, reason, code, transfer);
      const events = policy.observe(value, debug);
      let result = value, reservationUsed = false;
      for (const item of events) {
        const original = item.eventId === value.eventId;
        const saved = await persist(item, original ? transfer.reservedBytes : undefined);
        if (original) { reservationUsed = true; result = saved; }
      }
      if (transfer.reservedBytes && !reservationUsed) await budget.release(transfer.reservedBytes);
      return policy.receipt(result);
    },
    recordCritical: (event, message, reason, code, data = {}, context = {}) => logger.recordEvent("error", event, message, data, context, reason, code),
    flushLogs: () => send("flushLogs", []),
    getLoggingStatus: async () => {
      const status = await send("getLoggingStatus", []);
      const used = budget.status();
      return { ...status, queuedBytes: used.bytes, queuedEvents: used.events, failure,
        maintenanceWarnings: [...status.maintenanceWarnings, ...maintenanceWarnings(root)] };
    },
    createDiagnosticsReport: async (scope, uiContext, remoteSources) => {
      for (const item of policy.drain(true)) await persist(item);
      return send("createDiagnosticsReport", [scope, uiContext, remoteSources]);
    },
    listDiagnosticsReports: (offset, limit) => listReports(root, offset, limit),
    getReportPath: (id) => reportPath(root, id),
    childEnvironment: () => ({ PANOON_DIAGNOSTICS_DIR: root, PANOON_LOG_DIRECTORY_ID: identity.hostId,
      PANOON_LOG_RUN_ID: identity.runId, PANOON_LOG_PROCESS_ID: randomUUID(),
      PANOON_LOG_PARENT_PROCESS_ID: identity.processInstanceId, PANOON_BUILD_ID: identity.buildId,
      PANOON_APP_VERSION: identity.version }),
    async operation(action, context, execute) {
      await ready;
      const parent = getContext();
      const operationId = context?.operationId ?? randomUUID();
      return withContext({ traceId: parent.traceId ?? randomUUID(), operationId,
        ...(parent.operationId && parent.operationId !== operationId ? { parentOperationId: parent.operationId } : {}), ...context }, async () => {
        await logger.recordEvent("info", "operation.started", "操作开始", { action });
        try { const result = await execute(); await logger.recordEvent("info", "operation.finished", "操作完成", { action, outcome: "completed" }); return result; }
        catch (error) { const event = await logger.recordCritical("operation.failed", "操作失败", error, "OPERATION_FAILED", { action, outcome: "failed" });
          if (error && typeof error === "object" && Object.isExtensible(error)) Object.defineProperty(error, "panoonDiagnostics", { value: { errorId: event.error.errorId, incidentId: event.error.incidentId }, configurable: true });
          throw error;
        }
      });
    },
    close(options = {}) {
      return closePromise ??= (async () => {
        clearInterval(policyTimer);
        await policyWork;
        await budget.waitForThreads();
        while (pending.size || waitingEvents) await new Promise((resolve) => setTimeout(resolve, 10));
        for (const item of policy.drain(true)) await persist(item);
        closing = true; sequence += 1;
        await send("close", [options], true); closed = true; releaseLease(); budget.close(); live.delete(logger); worker.unref();
      })();
    } };
  live.add(logger);
  return logger;
}
