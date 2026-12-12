import { getContext } from "./context.js";
import { getLogger } from "./logger.js";
import { normalizeError, redactText } from "./redaction.js";

export function createObservedWorker(url, options, action, context = getContext(), expectedExit = () => false) {
  const logger = getLogger();
  const lease = logger.createThreadLease(context);
  const { port1, port2 } = new MessageChannel();
  const finalError = new SharedArrayBuffer(128);
  let worker;
  try {
    worker = new Worker(url, { ...options, workerData: { ...options.workerData,
      panoonLogging: { port: port2, identity: lease.identity, root: lease.root, context: lease.context, budget: lease.configuration, finalError } },
      transferList: [...(options.transferList ?? []), port2] });
  } catch (error) {
    port1.close(); port2.close(); void lease.reclaim().then(lease.finish); throw error;
  }
  let lastReceivedId = 0;
  const source = `worker-thread:${worker.threadId}`;
  const pending = new Set();
  const transfers = new Set();
  const fail = (error) => { process.stderr.write(`PanoOn LOG_WRITE_FAILED: ${redactText(error.message)}\n`); process.exit(74); };
  const receive = ({ id, bytes, payload }) => {
    if (id !== lastReceivedId + 1) throw new Error("Worker 日志顺序无效");
    lastReceivedId = id;
    const transfer = logger.adoptThreadEvent(lease.configuration.slot, bytes);
    transfers.add(transfer); void transfer.then(() => transfers.delete(transfer), fail);
    const task = transfer.then(() => logger.recordEvent(payload.level, payload.event, payload.message, payload.data, payload.context,
      payload.error ?? undefined, payload.code, { normalizedError: true, metadata: payload.metadata, contentLimits: payload.contentLimits, reservedBytes: bytes }));
    pending.add(task);
    void task.then((value) => { pending.delete(task); port1.postMessage({ id, value }); }, fail);
  };
  port1.on("message", receive); port1.unref();
  worker.once("exit", () => {
    let received;
    while ((received = receiveMessageOnPort(port1))) receive(received.message);
    void (async () => {
      await Promise.all([...transfers]);
      await lease.reclaim();
      await Promise.all([...pending]);
      const lastSentId = Atomics.load(new Int32Array(finalError, 0, 2), 1);
      if (lastSentId > lastReceivedId) await logger.noteUnconfirmedRange({ source,
        firstSequence: lastReceivedId + 1, lastSequence: lastSentId, reason: "Worker thread 结束前提交的事件尚未收到" });
      port1.close(); lease.finish();
    })().catch(fail);
  });
  return observeWorker(worker, action, context, expectedExit, finalError);
}

export function observeWorker(worker, action, context = getContext(), expectedExit = () => false, finalError) {
  const logger = getLogger();
  const source = `worker-thread:${worker.threadId}`;
  const save = (promise) => { void promise.catch((error) => { process.stderr.write(`PanoOn LOG_WRITE_FAILED: ${redactText(error.message)}\n`); process.exit(74); }); };
  save(logger.recordEvent("info", "process.worker.started", "Worker thread 开始执行", { action, childPid: process.pid }, context));
  let failed = false;
  worker.on("error", (error) => {
    failed = true;
    const normalized = normalizeError(error, "WORKER_THREAD_FAILED", action);
    let metadata;
    if (finalError && Atomics.load(new Int32Array(finalError, 0, 2), 0) === 1) {
      const bytes = Buffer.from(finalError);
      normalized.errorId = bytes.toString("ascii", 8, 44); normalized.incidentId = bytes.toString("ascii", 44, 80);
      const view = new DataView(finalError);
      metadata = { timestamp: new Date(view.getFloat64(88)).toISOString(), monotonicMs: view.getFloat64(80) };
    }
    if (error && typeof error === "object" && Object.isExtensible(error)) Object.defineProperty(error, "panoonDiagnostics", { value: { errorId: normalized.errorId, incidentId: normalized.incidentId }, configurable: true });
    save(logger.recordEvent("error", "process.worker.failed", "Worker thread 执行失败", { action, source }, context, normalized, "WORKER_THREAD_FAILED", { normalizedError: true, metadata }));
  });
  worker.on("exit", (code) => {
    if (logger.isClosed()) return;
    const expected = expectedExit();
    if (code !== 0 && !failed && !expected) save(logger.recordCritical("process.worker.failed", "Worker thread 异常结束", new Error(`Worker thread 退出代码 ${code}`), "WORKER_THREAD_EXITED", { action, exitCode: code }, context));
    save(logger.recordEvent("info", "process.worker.finished", "Worker thread 结束执行", { action, exitCode: code, outcome: failed ? "failed" : expected && code !== 0 ? "cancelled" : "completed" }, context));
  });
  return worker;
}

export function restoreWorkerError(value) {
  const error = Object.assign(new Error(value.message), { code: value.code, name: value.name ?? "Error", errors: value.causes ?? [] });
  if (typeof value.stack === "string") error.stack = value.stack;
  if (value.errorId && value.incidentId) Object.defineProperty(error, "panoonDiagnostics", { value: { errorId: value.errorId, incidentId: value.incidentId } });
  return error;
}
import { Worker, MessageChannel, receiveMessageOnPort } from "node:worker_threads";
