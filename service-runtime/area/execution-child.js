import { runAreaMetadataJob } from "./runner.js";
import { createKernelCollector } from "./plugin-collector.js";
import { initializeLogging, installErrorGuards } from "../observability/logger.js";
import { withContext } from "../observability/context.js";

const logger = initializeLogging({ component: "area-execution" });
installErrorGuards(logger);

if (!process.send) throw new Error("区域执行程序需要控制器 IPC。");
const abortController = new AbortController();
let job;
let sequence = 0;
let progressTimer;
let lastSentAt = 0;
let running = false;
let finishing = false;

function sendSnapshot(force = false) {
  if (!job || !process.connected) return;
  if (!force && Date.now() - lastSentAt < 200) {
    progressTimer ??= setTimeout(() => { progressTimer = null; sendSnapshot(true); }, 200);
    return;
  }
  lastSentAt = Date.now();
  process.send({ type: "snapshot", executionId: job.snapshot.executionId, sequence: ++sequence, snapshot: job.snapshot });
}

process.on("disconnect", () => { if (!finishing) process.exit(1); });

// Collection may run in the area source plugin; the controller relays it (plugin-collector.js).
const kernelCollector = createKernelCollector((message) => { if (process.connected) process.send(message); });

function finish(message, exitCode) {
  finishing = true;
  process.send(message, (error) => {
    process.exitCode = error ? 1 : exitCode;
    if (process.connected) process.disconnect();
  });
}
process.on("message", async (message) => {
  if (kernelCollector.receive(message)) return;
  if (message.type === "cancel") {
    if (!job || message.executionId !== job.snapshot.executionId) return;
    job.cancelRequested = true;
    job.stopReason = message.reason;
    job.stopMessage = message.message;
    abortController.abort(new Error(message.message ?? "区域任务取消"));
    return;
  }
  if (message.type !== "start" || running) throw new Error("区域执行消息顺序无效。");
  running = true;
  job = message.job;
  try {
    await logger.ready;
    await withContext(message.diagnosticsContext ?? {}, () => runAreaMetadataJob(job, { ...message.options, now: Date.now, signal: abortController.signal, persist: sendSnapshot,
      collect: kernelCollector.collect }));
    clearTimeout(progressTimer);
    const result = job.result;
    const resultSummary = result ? { terminationReason: result.terminationReason, errorCount: result.errorCount,
      errorResults: result.errorResults, durationMillis: result.durationMillis } : null;
    // The controller kills a child that has not exited within its grace, so the child leaves
    // its diagnostics archives to the next logger that starts: the error triggers and incidents
    // are already durable (F-057).
    await logger.close({ deferReports: true });
    finish({ type: "finished", executionId: job.snapshot.executionId, sequence: ++sequence,
      snapshot: job.snapshot, resultSummary }, 0);
  } catch (error) {
    const event = await logger.recordCritical("operation.failed", "区域执行失败", error, "AREA_EXECUTION_FAILED", {}, message.diagnosticsContext);
    await logger.close({ deferReports: true });
    clearTimeout(progressTimer);
    finish({ type: "failure", executionId: job.snapshot.executionId, sequence: ++sequence,
      message: `${String(error?.message ?? error)} incidentId=${event.error.incidentId}`, diagnosticsError: event.error }, 1);
  }
});
