import { fork } from "node:child_process";
import { performance } from "node:perf_hooks";
import { AREA_PROBE_SCHEDULER_STATES } from "../area-probe-scheduler.js";
import { COLLECTION_STALL_MILLIS } from "../collection-recovery.js";
import { finalizeAreaJobScheduler, touchAreaJobSnapshot } from "./snapshot.js";
import { areaExecutionOptions } from "./execution-options.js";
import { createAreaPluginRelay } from "./plugin-collection.js";
import { getLogger } from "../observability/logger.js";
import { getContext } from "../observability/context.js";
import { observeStderr } from "../observability/stderr.js";
import { redactText } from "../observability/redaction.js";

export const AREA_CANCEL_GRACE_MILLIS = 10_000;
export const AREA_EXIT_CONFIRM_MILLIS = 5_000;

export function startAreaExecution(job, options) {
  const logger = getLogger();
  const diagnosticsContext = { ...getContext(), ...job.diagnosticsContext, jobId: job.jobId, executionId: job.snapshot.executionId };
  const workerOptions = areaExecutionOptions(options);
  const executionId = job.snapshot.executionId;
  const started = performance.now();
  let lastPlanningProgress = started;
  let lastCollectionProgress = null;
  let lastFinalizationProgress = null;
  let finalizationBytes = -1;
  let completedProbeCount = Number(job.snapshot.recovery?.completedProbeCount ?? 0);
  let planningProgress = 0;
  let finalizationProgress = 0;
  let candidate = null;
  let lastSequence = 0;
  let stop = null;
  let exited = false;
  let stderr = "";
  const childEnvironment = logger.childEnvironment();
  const child = fork(new URL("./execution-child.js", import.meta.url), [job.jobId, executionId], {
    windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"], execArgv: [],
    env: { ...process.env, ...childEnvironment },
  });
  // The child may hand its collection to the area source plugin through this controller (M5).
  const relay = createAreaPluginRelay({ source: options.areaSource,
    send: (message) => { if (child.connected) child.send(message, () => {}); } });
  job.snapshot.state = "running";
  job.snapshot.hasExecuted = true;
  job.snapshot.startedAtMillis ??= options.now();
  job.snapshot.execution = { pid: child.pid, startedAtMillis: options.now(), executionId, exitedAtMillis: null };
  touchAreaJobSnapshot(job, options.now());
  let resolveFinished;
  let rejectFinished;
  const finished = new Promise((resolve, reject) => { resolveFinished = resolve; rejectFinished = reject; });
  const persistFailure = (error) => {
    job.snapshot.recentErrors = [String(error?.message ?? error), ...job.snapshot.recentErrors].slice(0, 6);
    requestStop("state-write-error", "控制器无法保存任务状态。");
  };
  const persist = () => { void options.persist().catch(persistFailure); };
  function requestStop(reason = "cancelled", message = "区域任务取消") {
    if (exited || stop) return;
    if (reason === "cancelled" && job.snapshot.stage === "finalizing" && job.snapshot.finalization?.state === "completed") return;
    stop = { reason, message, at: performance.now(), forced: false };
    job.cancelRequested = true;
    job.snapshot.state = "cancelling";
    job.snapshot.stage = "cancelling";
    job.snapshot.stopReason = reason;
    if (reason === "cancelled") job.snapshot.cancelRequestedAtMillis ??= options.now();
    if (child.connected) child.send({ type: "cancel", executionId, reason, message }, (error) => {
      if (error && !exited) job.snapshot.recentErrors = [String(error.message), ...job.snapshot.recentErrors].slice(0, 6);
    });
  }
  observeStderr(child.stderr, logger, child.pid, diagnosticsContext, (text) => { stderr = (stderr + text).slice(-16_384); });
  child.on("message", (message) => {
    if (relay.handle(message)) return;
    if (exited || message.executionId !== executionId || message.sequence <= lastSequence) return;
    lastSequence = message.sequence;
    if (message.type === "failure") {
      job.snapshot.recentErrors = [message.message, ...job.snapshot.recentErrors].slice(0, 6);
      return;
    }
    if (!["snapshot", "finished"].includes(message.type)) return;
    const incoming = message.snapshot;
    if (incoming.stage === "finalizing" && lastFinalizationProgress === null) lastFinalizationProgress = performance.now();
    if (Number(incoming.finalization?.writtenBytes ?? -1) > finalizationBytes) {
      finalizationBytes = incoming.finalization.writtenBytes;
      lastFinalizationProgress = performance.now();
    }
    const recovery = incoming.recovery;
    if (recovery?.collectionStartedAtMillis != null && lastCollectionProgress === null) lastCollectionProgress = performance.now();
    if (Number(recovery?.completedProbeCount ?? 0) > completedProbeCount) {
      completedProbeCount = recovery.completedProbeCount;
      lastCollectionProgress = performance.now();
    }
    if (Number(incoming.planningProgressAtMillis ?? 0) > planningProgress) {
      planningProgress = incoming.planningProgressAtMillis;
      lastPlanningProgress = performance.now();
    }
    if (Number(incoming.finalizationProgressAtMillis ?? 0) > finalizationProgress) {
      finalizationProgress = incoming.finalizationProgressAtMillis;
      lastFinalizationProgress = performance.now();
    }
    const protectedFields = { revision: job.snapshot.revision, execution: job.snapshot.execution,
      cancelRequestedAtMillis: job.snapshot.cancelRequestedAtMillis, stopReason: job.snapshot.stopReason, queue: job.snapshot.queue };
    Object.assign(job.snapshot, incoming, protectedFields);
    job.snapshot.state = stop ? "cancelling" : "running";
    job.snapshot.finishedAtMillis = null;
    if (stop) job.snapshot.stage = "cancelling";
    if (message.type === "finished") {
      candidate = { state: incoming.state, resultSummary: message.resultSummary };
      job.snapshot.stage = "finalizing";
    }
    touchAreaJobSnapshot(job, options.now());
    options.onProgress?.();
  });
  child.once("error", (error) => { job.snapshot.recentErrors = [String(error.message), ...job.snapshot.recentErrors].slice(0, 6); });
  child.once("close", (code, signal) => { void finish(code, signal).catch(rejectFinished); });
  async function finish(code, signal) {
    exited = true;
    relay.close();
    clearInterval(monitor);
    if (stop && ["cancelled", "shutdown"].includes(stop.reason)) {
      try { await logger.markChildStopped(childEnvironment.PANOON_LOG_PROCESS_ID, child.pid, stop.reason); }
      catch (error) {
        if (!["LOG_LOCK_TIMEOUT", "LOG_ACK_TIMEOUT", "LOG_BACKPRESSURE_TIMEOUT", "LOG_CHILD_STILL_RUNNING", "EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
        const message = `子进程已经结束，诊断停止登记等待维护处理。${redactText(error.message)}`;
        job.snapshot.recentErrors = [message, ...job.snapshot.recentErrors].slice(0, 6);
        await logger.recordEvent("warn", "diagnostics.child_stop_pending", message, { reason: error.code }, diagnosticsContext);
      }
    }
    const state = job.snapshot.result?.outputError ? "failed"
      : stop ? stop.reason === "cancelled" ? "cancelled" : stop.reason === "shutdown" ? "interrupted" : "failed"
      : code === 0 && candidate ? candidate.state : "failed";
    const snapshot = structuredClone(job.snapshot);
    snapshot.state = state;
    snapshot.stage = state;
    snapshot.finishedAtMillis = options.now();
    snapshot.execution = { ...snapshot.execution, exitedAtMillis: options.now(), pid: null, exitCode: code, exitSignal: signal };
    job.result = null;
    job.resultSummary = candidate?.resultSummary ?? null;
    if (code !== 0 || signal) {
      snapshot.recentErrors = [`区域执行进程异常结束：code=${code}，signal=${signal ?? "none"}。${stderr}`, ...snapshot.recentErrors].slice(0, 6);
    } else if (!candidate || stop && stop.reason !== "cancelled") {
      snapshot.recentErrors = [stop?.message ?? "区域执行进程未提交最终结果。", ...snapshot.recentErrors].slice(0, 6);
    }
    if (snapshot.recovery) Object.assign(snapshot.recovery, { status: state, nextRetryAtMillis: null });
    const completedJob = { ...job, snapshot };
    finalizeAreaJobScheduler(completedJob, state === "completed" ? AREA_PROBE_SCHEDULER_STATES.COMPLETED
      : state === "cancelled" ? AREA_PROBE_SCHEDULER_STATES.CANCELLED : AREA_PROBE_SCHEDULER_STATES.FAILED, options.now());
    touchAreaJobSnapshot(completedJob, options.now());
    snapshot.terminalRevision = snapshot.revision;
    job.snapshot.stage = "finalizing";
    resolveFinished({ job, executionId, snapshot });
  }
  const monitor = setInterval(() => {
    const timestamp = performance.now();
    if (stop) {
      const grace = options.cancelGraceMillis ?? AREA_CANCEL_GRACE_MILLIS;
      const graceDeadline = lastFinalizationProgress === null ? stop.at + grace : lastFinalizationProgress + 30_000;
      if (!stop.forced && timestamp >= graceDeadline) {
        stop.forced = true;
        stop.forcedAt = timestamp;
        child.kill("SIGKILL");
      }
      if (stop.forced && timestamp - stop.forcedAt >= (options.exitConfirmMillis ?? AREA_EXIT_CONFIRM_MILLIS)
        && job.snapshot.state !== "stop_failed") {
        job.snapshot.state = "stop_failed";
        job.snapshot.stage = "stop_failed";
        job.snapshot.recentErrors = ["系统未在规定时间内确认区域执行进程退出。", ...job.snapshot.recentErrors].slice(0, 6);
        touchAreaJobSnapshot(job, options.now());
        persist();
      }
      return;
    }
    if (job.snapshot.stage === "finalizing" && lastFinalizationProgress !== null) {
      if (timestamp - lastFinalizationProgress >= 30_000) {
        requestStop("finalization-stalled", "元信息保存连续三十秒没有进展。");
        persist();
      }
      return;
    }
    if (["queued", "loading", "resuming", "planning"].includes(job.snapshot.stage)) {
      if (timestamp - lastPlanningProgress >= (options.planningStallMillis ?? COLLECTION_STALL_MILLIS)) {
        requestStop("planning-stalled", "区域规划在规定时间内没有新增处理进展。");
        persist();
      }
    } else if (lastCollectionProgress !== null && timestamp - lastCollectionProgress >= (options.stallMillis ?? COLLECTION_STALL_MILLIS)) {
      requestStop("collection-stalled", "采集在规定时间内没有新增处理进展。");
      persist();
    } else if (lastCollectionProgress === null && timestamp - lastPlanningProgress >= (options.planningStallMillis ?? COLLECTION_STALL_MILLIS)) {
      requestStop("planning-stalled", "区域规划在规定时间内没有新增处理进展。");
      persist();
    }
  }, 100);
  child.send({ type: "start", job: { jobId: job.jobId, request: job.request, journalPath: job.journalPath,
    snapshot: job.snapshot, result: null, cancelRequested: job.cancelRequested }, options: workerOptions, diagnosticsContext }, (error) => {
    if (error && !exited) requestStop("execution-start-error", String(error.message));
  });
  persist();
  return { child, executionId, finished, requestStop, isExited: () => exited };
}
