import { randomUUID } from "node:crypto";
import { isMainThread, workerData } from "node:worker_threads";
import { mkdirSync, existsSync, readFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import pino from "pino";
import { createStream } from "rotating-file-stream";
import Ajv from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { getContext, withContext, UUID } from "./context.js";
import { sanitize, normalizeError, redactText } from "./redaction.js";
import { diagnosticsDirectory, initializeDirectories, atomicJson, atomicJsonSync, appendEmergency, lockDirectory, tryLockDirectory, synchronizeFiles, directoryUsage, maintainLogs, acquireProcessLease, markChildStopped, noteMaintenanceIssue, maintenanceWarnings } from "./storage.js";
import { baseBundle, createReport, listReports, reportPath } from "./reports.js";
import { createWorkerLogger } from "./proxy.js";
import { recoverProcesses } from "./recovery.js";
import { defaultSettings, loggingSettings } from "./settings.js";
import { recordRotation } from "./rotation.js";
import { createThreadLogger } from "./thread-logger.js";
import { LogPolicy } from "./policy.js";
import { reserveEvents } from "./capacity.js";
import { SERVER_VERSION } from "../util/version.js";

export const LIMITS = Object.freeze({ eventBytes: 256 * 1024, fileBytes: 2 * 1024 * 1024, queueBytes: 8 * 1024 * 1024, queueEvents: 4096 });
let singleton = workerData?.panoonLogging ? createThreadLogger(workerData.panoonLogging) : undefined;

export function createRuntimeLogger(options = {}) {
  return options.inProcess ? createLocalRuntimeLogger(options) : createWorkerLogger(options);
}

function createLocalRuntimeLogger({ root = diagnosticsDirectory(), component = "controller", version = SERVER_VERSION, buildId = "", identity: suppliedIdentity, failureState,
  schema = JSON.parse(readFileSync(new URL("./runtime-event.schema.json", import.meta.url), "utf8")), fileBytes = LIMITS.fileBytes } = {}) {
  const hostId = suppliedIdentity?.hostId ?? initializeDirectories(root);
  const inherited = (key) => { const value = process.env[key]; if (value && !UUID.test(value)) throw new Error(`${key} 必须为 UUID`); return value; };
  const identity = suppliedIdentity ?? { hostId, runId: inherited("PANOON_LOG_RUN_ID") ?? randomUUID(), processInstanceId: inherited("PANOON_LOG_PROCESS_ID") ?? randomUUID(),
    parentProcessInstanceId: inherited("PANOON_LOG_PARENT_PROCESS_ID") ?? null, pid: process.pid, component, version, buildId,
    startedAt: new Date().toISOString(), leaseProtocol: "os-v1" };
  const run = join(root, "runs", identity.runId);
  const directory = join(run, "processes", identity.processInstanceId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const releaseLease = suppliedIdentity ? () => {} : acquireProcessLease(join(directory, "process.lock"));
  if (!existsSync(join(run, "run.json"))) atomicJsonSync(join(run, "run.json"), { identity, state: "running" });
  const ajv = new Ajv({ strict: false, allErrors: true });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  const internalProducerId = suppliedIdentity ? randomUUID() : identity.processInstanceId;
  let sequence = 0;
  let writerSequence = 0;
  let lastPersistedSequence = 0;
  let writtenSequence = 0;
  let queuedBytes = 0;
  let queuedEvents = 0;
  let failure = null;
  let closing = false;
  let flushing = null;
  let settings = { ...defaultSettings };
  let checkedStorage = 0;
  let maintenance = null;
  let tail = Promise.resolve();
  let serialized;
  let currentFileBytes = 0;
  let reservedBytes = 0;
  let nextCapacityCheck = 0;
  const policy = new LogPolicy();
  const serializer = pino({ base: null, timestamp: false, level: "debug", formatters: { level: (level) => ({ level }) } }, { write: (text) => { serialized = text; } });
  const output = createStream("events.jsonl", { path: directory, rotate: 7, mode: 0o600 });
  const fail = (error) => {
    failure = redactText(error?.message ?? error);
    try { logger.emergency(error, "LOG_WRITE_FAILED"); if (failureState) Atomics.store(new Int32Array(failureState), 0, 1); }
    catch (failure) { process.stderr.write(`PanoOn EMERGENCY_WRITE_FAILED: ${redactText(failure.message)}\n`); }
    process.stderr.write(`PanoOn LOG_WRITE_FAILED: ${failure}\n`); process.exit(74);
  };
  output.on("error", fail);
  output.on("warning", fail);
  const unconfirmedRanges = [];
  let omittedUnconfirmedRanges = 0;
  const processState = (state = "running") => ({ identity, state, lastPersistedSequence, updatedAt: new Date().toISOString(),
    unconfirmedRange: unconfirmedRanges.length ? { ranges: unconfirmedRanges, omittedRangeCount: omittedUnconfirmedRanges } : null });
  atomicJsonSync(join(directory, "process.json"), processState());
  const reports = new Map();
  const pendingReports = [];
  const reportTimes = new Map();
  const dirtyReports = new Set();
  let finalizingReports = false;
  let deferredReports = false;
  const reportCancellation = new AbortController();
  let activeReports = 0;
  async function drainReports() {
    while (!deferredReports && activeReports < 2 && pendingReports.length) {
      const index = pendingReports.findIndex((work) => finalizingReports || work.due <= Date.now());
      if (index < 0) break;
      const [work] = pendingReports.splice(index, 1);
      dirtyReports.delete(work.id);
      activeReports += 1;
      void createReport(logger, { scope: "incident", incidentId: work.id }, {}, [], { signal: reportCancellation.signal }).then(work.resolve, async (error) => {
        if (deferredReports && reportCancellation.signal.aborted) { work.resolve(null); return; }
        // Report failure handling must not wait on the same global incident
        // lock that may have caused the failure. A blocked archive is
        // recoverable on the next logger start; it must never terminate the
        // controller that owns live jobs.
        let release;
        try {
          release = await tryLockDirectory(join(root, "incidents.guard"));
          if (release) {
            const path = join(root, "incidents", `${work.id}.json`);
            const incident = JSON.parse(await readFile(path, "utf8"));
            await atomicJson(path, { ...incident, state: "failed", exportError: redactText(error.message) });
          } else {
            process.stderr.write(`PanoOn REPORT_EXPORT_DEFERRED: ${redactText(error.message)}\n`);
          }
        } catch (updateError) {
          process.stderr.write(`PanoOn REPORT_EXPORT_STATE_FAILED: ${redactText(updateError.message)}\n`);
        } finally { await release?.(); }
        process.stderr.write(`PanoOn REPORT_EXPORT_FAILED: ${redactText(error.message)}\n`);
        work.resolve(null);
      }).finally(() => {
        reportTimes.set(work.id, Date.now()); reports.delete(work.id); activeReports -= 1;
        if (!deferredReports && dirtyReports.has(work.id)) scheduleReport(work.id, finalizingReports);
        void drainReports();
      });
    }
  }
  function scheduleReport(id, force = false) {
    if (deferredReports) return;
    dirtyReports.add(id);
    if (force) { const waiting = pendingReports.find((work) => work.id === id); if (waiting) waiting.due = Date.now(); }
    if (!reports.has(id)) {
      if (reports.size >= 4096) throw new Error("错误报告队列达到容量限制");
      let resolve;
      const promise = new Promise((done) => { resolve = done; });
      reports.set(id, promise);
      pendingReports.push({ id, resolve, due: force ? Date.now() : Date.now() + 30000 });
      void drainReports();
    }
  }
  async function finalizeReports(context, all = false) {
    if (deferredReports) return;
    for (const name of await readdir(join(root, "incidents"))) {
      if (!name.endsWith(".json")) continue;
      const incident = JSON.parse(await readFile(join(root, "incidents", name), "utf8"));
      const related = context.jobId && context.jobId === incident.context.jobId || context.operationId && context.operationId === incident.context.operationId;
      const clean = incident.state === "ready" && typeof incident.archivedEventId === "string" && incident.archivedEventId === incident.lastEventId;
      if (!clean && incident.runId === identity.runId && (all || related)) scheduleReport(incident.incidentId, true);
    }
  }
  async function assignIncident(event) {
    const release = await lockDirectory(join(root, "incidents.guard"));
    try {
      const referencePath = join(root, "error-refs", `${event.error.errorId}.json`);
      let reference;
      try { reference = JSON.parse(await readFile(referencePath, "utf8")); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (reference) event.error.incidentId = reference.incidentId;
      const group = JSON.stringify([event.runId, event.context.jobId ?? null, event.context.jobId ? null : event.context.operationId ?? null, event.component, event.event,
        event.error.code, event.data.stage ?? null, event.data.endpointName ?? null]);
      let incident;
      if (!UUID.test(event.error.incidentId)) throw new Error("错误关联标识无效");
      try { incident = JSON.parse(await readFile(join(root, "incidents", `${event.error.incidentId}.json`), "utf8")); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      incident ??= { incidentId: event.error.incidentId, reportId: randomUUID(), revision: 0, occurrenceCount: 0,
        firstSeenAt: event.timestamp, runId: event.error.code === "PROCESS_ABNORMAL_EXIT" ? event.context.originRunId : event.runId,
        context: event.context, group: JSON.parse(group), originalError: event.error, triggerEvent: event, exportError: null, state: "pending" };
      event.error.incidentId = incident.incidentId;
      if (!reference && (!incident.occurrenceCount || incident.lastErrorId !== event.error.errorId && incident.originalError.errorId !== event.error.errorId)) incident.occurrenceCount += event.data.summary?.occurrences ?? 1;
      incident.lastErrorId = event.error.errorId;
      incident.lastSeenAt = event.timestamp;
      incident.lastSeenAtMillis = Date.now();
      incident.lastEventId = event.eventId;
      incident.lastEvent = event;
      if (incident.state === "ready" && incident.archivedEventId !== incident.lastEventId) incident.state = "pending";
      await atomicJson(join(root, "incidents", `${incident.incidentId}.json`), incident);
      await atomicJson(referencePath, { incidentId: incident.incidentId, runId: incident.runId, errorId: event.error.errorId });
    } finally { await release(); }
  }
  function makeEvent(level, event, message, data, context, error) {
    const limits = { truncated: false, fields: [] };
    const item = { schemaVersion: 1, eventId: randomUUID(), timestamp: new Date().toISOString(), monotonicMs: process.uptime() * 1000,
      sequence: ++sequence, level, component, event, message: sanitize(message, limits, "message"),
      hostId, runId: identity.runId, processInstanceId: identity.processInstanceId, producerId: internalProducerId,
      pid: process.pid, parentProcessInstanceId: identity.parentProcessInstanceId,
      context: sanitize({ ...getContext(), ...context }, limits, "context"), data: sanitize(data, limits, "data"), error: error ? sanitize(error, limits, "error") : null, contentLimits: limits };
    if (!validate(item)) throw Object.assign(new Error(`日志格式无效：${ajv.errorsText(validate.errors)}`), { code: "LOG_SCHEMA_INVALID" });
    const size = () => Buffer.byteLength(JSON.stringify(item));
    const originalBytes = size();
    if (originalBytes > LIMITS.eventBytes - 1024) {
      limits.truncated = true;
      limits.fields.push("data:sizeLimit");
      item.data = { summary: "<SIZE_LIMIT>" };
      while (item.error?.causes.length && size() > LIMITS.eventBytes - 1024) {
        item.error.causes.pop();
        item.error.details.omittedCauseCount = Number(item.error.details.omittedCauseCount ?? 0) + 1;
      }
      limits.originalBytes = originalBytes; limits.retainedBytes = size();
      limits.fields.push("error.causes:sizeLimit");
    }
    if (size() > LIMITS.eventBytes) throw Object.assign(new Error("日志事件超过 256 KiB"), { code: "LOG_EVENT_TOO_LARGE" });
    return item;
  }
  async function enqueue(event) {
    if (failure || closing) throw new Error(failure ?? "运行日志已经关闭");
    const estimate = Buffer.byteLength(JSON.stringify(event)) + 128;
    const deadline = performance.now() + 5000;
    while (queuedBytes + estimate > LIMITS.queueBytes || queuedEvents >= LIMITS.queueEvents) {
      if (performance.now() >= deadline) throw Object.assign(new Error("日志队列等待超过 5 秒"), { code: "LOG_BACKPRESSURE_TIMEOUT" });
      await Promise.race([tail, new Promise((resolve) => setTimeout(resolve, 10))]);
    }
    event.writerSequence = ++writerSequence;
    const { level, ...entry } = event;
    serializer[level](entry);
    const bytes = serialized;
    const size = Buffer.byteLength(bytes);
    queuedBytes += size; queuedEvents += 1;
    const write = tail.then(async () => {
      let release;
      try {
        if (reservedBytes < size && performance.now() >= nextCapacityCheck) {
          reservedBytes = await reserveEvents(root, directory, size);
          if (!reservedBytes) nextCapacityCheck = performance.now() + 1000;
        }
        if (reservedBytes < size) { writtenSequence = event.writerSequence; return; }
        release = await lockDirectory(join(directory, "snapshot.guard"));
        reservedBytes -= size;
        if (currentFileBytes > 0 && currentFileBytes + size > fileBytes) {
          await recordRotation(directory, join(directory, "events.jsonl.7"));
          await output.rotate(); currentFileBytes = 0;
        }
        await new Promise((resolve, reject) => output.write(bytes, (error) => error ? reject(error) : resolve()));
        currentFileBytes += size;
        writtenSequence = event.writerSequence;
      }
      finally { queuedBytes -= size; queuedEvents -= 1; if (release) await release(); }
    });
    tail = write.catch(fail);
    await write;
    return event;
  }
  async function persist(item) {
    if (item.generated) item = makeEvent(item.level, item.event, item.message, item.data, item.context, item.error);
    const critical = ["error", "fatal"].includes(item.level);
    if (critical) { await assignIncident(item); appendEmergency(join(directory, "emergency.jsonl"), item); policy.confirmed(item); }
    await enqueue(item);
    if (critical) { await logger.flushLogs(); scheduleReport(item.error.incidentId, item.level === "fatal"); }
    return item;
  }
  async function flushPolicy(force) {
    for (const item of policy.drain(force)) await persist(item);
  }
  const logger = { identity, root, directory, validate, flushPolicy,
    markChildStopped: (processId, pid, outcome) => markChildStopped(root, identity, processId, pid, outcome),
    async noteUnconfirmedRange(range) {
      if (unconfirmedRanges.length < 128) unconfirmedRanges.push(sanitize(range)); else omittedUnconfirmedRanges += 1;
      const release = await lockDirectory(join(directory, "snapshot.guard"));
      try { await atomicJson(join(directory, "process.json"), processState()); } finally { await release(); }
    },
    async recordEvent(level, event, message, data = {}, context = {}, reason, code = "OPERATION_FAILED", transfer = {}) {
      if (level === "debug" && settings.level !== "debug" && !(process.env.PANOON_LOG_LEVEL === "debug" && process.uptime() < 1800)) return { accepted: false, reason: "level" };
      let item = makeEvent(level, event, message, data, context, reason === undefined ? null : transfer.normalizedError ? reason : normalizeError(reason, code, event));
      if (transfer.metadata) { Object.assign(item, transfer.metadata); item.producerId = identity.processInstanceId; }
      const debug = settings.level === "debug" || process.env.PANOON_LOG_LEVEL === "debug" && process.uptime() < 1800;
      for (const value of transfer.policyApplied ? [item] : policy.observe(item, debug)) {
        const saved = await persist(value);
        if (saved.eventId === item.eventId) item = saved;
      }
      policy.receipt(item);
      if (event === "application.closed") await flushPolicy(true);
      if (["operation.finished", "application.closed"].includes(event)) await finalizeReports(item.context, event === "application.closed");
      return item;
    },
    recordCritical(event, message, reason, code, data = {}, context = {}) { return logger.recordEvent("error", event, message, data, context, reason, code); },
    async flushLogs() {
      const required = writerSequence;
      while (lastPersistedSequence < required) {
        if (!flushing) {
        flushing = (async () => {
          await tail;
          if (failure) throw new Error(failure);
          const release = await lockDirectory(join(directory, "snapshot.guard"));
          try {
            await synchronizeFiles(directory);
            lastPersistedSequence = writtenSequence;
            await atomicJson(join(directory, "process.json"), processState());
          } finally { await release(); }
          return lastPersistedSequence;
        })().catch(fail).finally(() => { flushing = null; });
        }
        await flushing;
      }
      return lastPersistedSequence;
    },
    async getLoggingStatus() { return { directory: root, runId: identity.runId, processInstanceId: identity.processInstanceId,
      queuedBytes, queuedEvents, lastPersistedSequence, failure, usageBytes: await directoryUsage(root), pendingReports: reports.size,
      activeReports, queuedReports: pendingReports.length, maintenanceWarnings: maintenanceWarnings(root) }; },
    createDiagnosticsReport: async (scope, uiContext, remoteSources) => { await flushPolicy(true); return createReport(logger, scope, uiContext, remoteSources); },
    listDiagnosticsReports: (offset, limit) => listReports(root, offset, limit),
    getReportPath: (id) => reportPath(root, id),
    childEnvironment: () => ({ PANOON_DIAGNOSTICS_DIR: root, PANOON_LOG_RUN_ID: identity.runId, PANOON_LOG_PROCESS_ID: randomUUID(), PANOON_LOG_PARENT_PROCESS_ID: identity.processInstanceId, PANOON_BUILD_ID: identity.buildId, PANOON_APP_VERSION: identity.version }),
    async operation(action, context, execute) {
      await logger.ready;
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
    emergency(reason, code = "PROCESS_UNHANDLED_EXCEPTION") {
      const event = makeEvent("fatal", "process.unhandled_exception", "进程异常终止", {}, {}, normalizeError(reason, code, component));
      appendEmergency(join(directory, "emergency.jsonl"), event);
      const incident = { incidentId: event.error.incidentId, reportId: randomUUID(), revision: 1, occurrenceCount: 1,
        firstSeenAt: event.timestamp, lastSeenAt: event.timestamp, lastSeenAtMillis: Date.now(), runId: identity.runId,
        context: event.context, originalError: event.error, exportError: null, state: "ready" };
      const bundle = baseBundle(identity, "fatal", { ...incident, revision: 0 });
      bundle.events = [event];
      bundle.processes = [processState("abnormal")];
      bundle.runs = [{ identity, state: "abnormal" }];
      bundle.collection = { scope: "incident", requestedRange: { incidentId: incident.incidentId }, includedRange: { eventId: event.eventId },
        sources: [{ processInstanceId: identity.processInstanceId, status: "emergency", readEventCount: 1, lastPersistedSequence }],
        omittedEventCount: null, omittedBytes: null, omissions: [{ reason: "pending", message: "进程异常期间保存紧急报告，历史事件等待后续收集" }], completeForRequestedScope: false };
      const filename = `panoon-diagnostics-${Date.now()}-${incident.reportId}.json`;
      incident.reportFile = filename;
      atomicJsonSync(join(root, "incidents", `${incident.incidentId}.json`), incident);
      atomicJsonSync(join(root, "reports", filename), { bundle, uiContext: {} });
      atomicJsonSync(join(root, "reports", `${incident.reportId}.index`), { reportId: incident.reportId, filename, revision: 1,
        generatedAt: event.timestamp, incidentId: incident.incidentId, completeForRequestedScope: false });
      atomicJsonSync(join(directory, "process.json"), processState("abnormal"));
      return { incidentId: incident.incidentId, reportId: incident.reportId };
    },
    async close({ deferReports = false } = {}) {
      clearInterval(timer);
      if (deferReports) {
        // Error triggers and refs are already fsynced. Only the derived
        // automatic archive is deferred and recovered by the next logger.
        deferredReports = true;
        reportCancellation.abort(new Error("Automatic diagnostics archive deferred until restart"));
        for (const work of pendingReports.splice(0)) { reports.delete(work.id); work.resolve(null); }
        dirtyReports.clear();
      }
      if (maintenance) await maintenance;
      await logger.recordEvent("info", "application.closed", "应用关闭", { outcome: "completed" });
      await logger.flushLogs();
      finalizingReports = !deferReports; void drainReports();
      while (reports.size) await Promise.all([...reports.values()]);
      closing = true;
      await new Promise((resolve, reject) => output.end((error) => error ? reject(error) : resolve()));
      await atomicJson(join(directory, "process.json"), processState("closed"));
      releaseLease();
      if (!identity.parentProcessInstanceId) await atomicJson(join(run, "run.json"), { identity, state: "closed", endedAt: new Date().toISOString() });
    } };
  const timer = setInterval(() => {
    void flushPolicy(false).then(() => logger.flushLogs()).catch(fail); void drainReports();
    if (!maintenance && Date.now() - checkedStorage >= 5000) {
      maintenance = loggingSettings(root).then((value) => { settings = value; return maintainLogs(root); })
        .catch((error) => noteMaintenanceIssue(root, "maintenance", error))
        .finally(() => { checkedStorage = Date.now(); maintenance = null; });
    }
  }, 1000);
  timer.unref();
  logger.ready = logger.recordEvent("info", "application.started", "应用启动", { version, buildId, os: process.platform, arch: process.arch, runtimeVersion: process.version })
    .then(() => logger.flushLogs()).then(() => recoverProcesses(logger, scheduleReport, assignIncident))
    .then(async () => { settings = await loggingSettings(root); checkedStorage = Date.now(); });
  return logger;
}

export function initializeLogging(options) { singleton ??= createRuntimeLogger(options); return singleton; }
export function getLogger() {
  if (!isMainThread && !singleton) throw new Error("业务 Worker 缺少日志转发通道");
  return singleton ?? initializeLogging();
}
export function installErrorGuards(logger = getLogger()) {
  const key = Symbol.for("panoon.loggingErrorGuards");
  if (process[key]) return;
  process[key] = true;
  let reporting = false;
  const terminate = (error, origin, message) => {
    if (reporting) process.exit(1);
    reporting = true;
    const cause = sanitize(normalizeError(error, "PROCESS_UNHANDLED_EXCEPTION", origin));
    process.stderr.write(`PanoOn ${message}: ${cause.stack ?? cause.message}\n`);
    try {
      const result = logger.emergency(error);
      process.stderr.write(`PanoOn incidentId=${result.incidentId} reportId=${result.reportId}\n`);
    } catch (failure) { process.stderr.write(`PanoOn EMERGENCY_WRITE_FAILED: ${redactText(failure.message)}\n`); }
    process.exit(1);
  };
  process.on("uncaughtException", (error) => terminate(error, "uncaughtException", "未捕获异常"));
  process.on("unhandledRejection", (error) => terminate(error, "unhandledRejection", "未处理的 Promise 拒绝"));
}
