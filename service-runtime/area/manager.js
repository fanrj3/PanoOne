import { dirname, join } from "node:path";
import { startAreaExecution } from "./execution.js";
import { cancelAreaMetadataJob, resetAreaMetadataJobForResume } from "./job.js";
import { AREA_JOB_TERMINAL_STATES, refreshAreaJobQueueSnapshots,
  restoreAreaJobQueueState, isAreaExecutionRunning } from "./queue.js";
import { touchAreaJobSnapshot } from "./snapshot.js";
import { createAreaStateWriter } from "./state-writer.js";
import { pruneAreaCancellationRequests } from "./request-lifetime.js";
import { getLogger } from "../observability/logger.js";
import { redactText } from "../observability/redaction.js";
import { recoverAreaJobJournal } from "./journal-recovery.js";

export function createAreaJobManager({ areaJobs, stateFile, now, runtimeOptions }) {
  const areaQueue = [];
  const cancelledRequests = new Map();
  let activeAreaJobId = "";
  let activeExecution = null;
  let areaQueueRunner = null;
  let closing = false;
  let persistenceError = null;
  let shutdownPromise = null;
  let journalRecoveryQueue = Promise.resolve();
  let writer;
  runtimeOptions.defaultAreaOutputDir = join(dirname(stateFile), "results");
  async function persistAreaQueue(overrides = new Map()) {
    pruneAreaCancellationRequests(cancelledRequests, now());
    try { await writer.save({ jobs: [...areaJobs].map(([id, job]) => [id, { jobId: job.jobId, request: job.request,
      journalPath: job.journalPath, snapshot: overrides.get(id) ?? job.snapshot }]), queue: [...areaQueue], activeJobId: activeAreaJobId, cancelledRequests: [...cancelledRequests] }); }
    catch (error) {
      persistenceError = error;
      activeExecution?.requestStop("state-write-error", "控制器无法保存任务状态。");
      throw Object.assign(error, { status: 503 });
    }
  }
  async function refreshAreaQueue() {
    refreshAreaJobQueueSnapshots(areaJobs, areaQueue, activeAreaJobId, now);
    await persistAreaQueue();
  }
  function getAreaJobSnapshot(job) {
    if (persistenceError) throw Object.assign(new Error("控制器无法保存任务状态，journal 恢复已经停止。", { cause: persistenceError }), { status: 503 });
    prepareAreaJournal(job);
    if (job.snapshot.result.journalState === "ready") return job.snapshot;
    return { ...job.snapshot, result: { ...job.snapshot.result, journalBytes: null } };
  }
  async function publishRecoveredJournal(job, summary) {
    while (!closing) {
      const previous = job.snapshot;
      const revision = previous.revision;
      const snapshot = structuredClone(previous);
      snapshot.result = { ...snapshot.result, journalBytes: summary.journalBytes, journalState: "ready",
        journalError: null, journalCheckProgress: { checkedBytes: summary.journalBytes, totalBytes: summary.journalBytes } };
      snapshot.progress = { ...snapshot.progress, uniquePanoIds: summary.uniquePanoIds,
        checkedLocations: summary.completedProbeCount, requestAttempts: summary.requestAttempts };
      snapshot.recovery = { ...snapshot.recovery, completedProbeCount: summary.completedProbeCount };
      snapshot.hasExecuted ||= summary.journalBytes > 0;
      const recovered = { snapshot };
      touchAreaJobSnapshot(recovered, now());
      if (AREA_JOB_TERMINAL_STATES.includes(snapshot.state)) snapshot.terminalRevision = snapshot.revision;
      await persistAreaQueue(new Map([[job.jobId, snapshot]]));
      if (job.snapshot !== previous || job.snapshot.revision !== revision) continue;
      job.snapshot = snapshot;
      return;
    }
  }
  function prepareAreaJournal(job) {
    if (closing || persistenceError || job.snapshot.pendingExitConfirmation
      || job.snapshot.result.journalState !== "checking") return job.journalRecoveryPromise;
    if (job.journalRecoveryPromise) return job.journalRecoveryPromise;
    job.journalRecoveryPromise = journalRecoveryQueue.then(async () => {
      if (closing) return;
      const recovery = recoverAreaJobJournal(job, (progress) => {
        job.snapshot.result.journalCheckProgress = { checkedBytes: progress.checkedBytes, totalBytes: progress.totalBytes };
      });
      job.journalRecovery = recovery;
      try {
        await publishRecoveredJournal(job, await recovery.promise);
      } catch (error) {
        if (closing) return;
        job.snapshot.result.journalState = "failed";
        job.snapshot.result.journalError = String(error.message ?? error);
        job.snapshot.state = "failed";
        job.snapshot.stage = "failed";
        job.snapshot.finishedAtMillis = now();
        job.snapshot.recentErrors = [job.snapshot.result.journalError, ...job.snapshot.recentErrors].slice(0, 6);
        touchAreaJobSnapshot(job, now());
        job.snapshot.terminalRevision = job.snapshot.revision;
        await persistAreaQueue();
        await getLogger().recordCritical("operation.failed", "journal 恢复检查失败", error, "AREA_JOURNAL_RECOVERY_FAILED",
          { action: "journal.recover", summary: { journalBytes: job.snapshot.result.journalBytes } },
          { jobId: job.jobId, executionId: job.snapshot.executionId });
      } finally {
        job.journalRecovery = null;
      }
    }).finally(() => { job.journalRecoveryPromise = null; });
    journalRecoveryQueue = job.journalRecoveryPromise.catch((error) => {
      persistenceError = error;
      console.error(`[panoon-service] journal 恢复状态无法保存：${redactText(error.message)}`);
    });
    return job.journalRecoveryPromise;
  }
  async function resumeAreaJob(job, executionId) {
    if (closing || persistenceError) throw Object.assign(new Error("控制器当前不能恢复区域任务。"), { status: 503 });
    resetAreaMetadataJobForResume(job, now(), executionId);
    job.snapshot.result.journalState = "checking";
    job.snapshot.result.journalError = null;
    job.snapshot.result.journalCheckProgress = { checkedBytes: 0, totalBytes: null };
    job.snapshot.queue.editable = false;
    const cancelled = cancelledRequests.get(`execution:${job.snapshot.executionId}`);
    if (cancelled) {
      cancelAreaMetadataJob(job, now, areaQueue, activeAreaJobId);
      job.snapshot.cancelRequestedAtMillis = cancelled.cancelRequestedAtMillis;
      job.snapshot.terminalRevision = job.snapshot.revision;
    }
    job.resumeSetupPromise = persistAreaQueue();
    await job.resumeSetupPromise;
    const expectedExecutionId = job.snapshot.executionId;
    job.resumePromise = Promise.resolve(prepareAreaJournal(job)).then(async () => {
      if (closing || persistenceError || job.cancelRequested || job.snapshot.state !== "queued"
        || job.snapshot.executionId !== expectedExecutionId || job.snapshot.result.journalState !== "ready") return;
      await enqueueAreaJob(job);
    }).catch((error) => {
      persistenceError = error;
      console.error(`[panoon-service] 恢复区域任务失败：${redactText(error.message)}`);
    });
    return getAreaJobSnapshot(job);
  }
  function scheduleAreaQueue() {
    if (closing || persistenceError) return null;
    if (areaQueueRunner) return areaQueueRunner;
    areaQueueRunner = Promise.resolve().then(async () => {
      while (!closing && !persistenceError && !activeAreaJobId && areaQueue.length) {
        const job = areaJobs.get(areaQueue.shift());
        if (!job || job.cancelRequested || job.snapshot.state !== "queued"
          || job.snapshot.result.journalState !== "ready") continue;
        activeAreaJobId = job.jobId;
        await refreshAreaQueue();
        try {
          activeExecution = startAreaExecution(job, { ...runtimeOptions, persist: persistAreaQueue });
          const completed = await activeExecution.finished;
          activeAreaJobId = "";
          job.finalizationPromise = (async () => {
            await persistAreaQueue(new Map([[job.jobId, completed.snapshot]]));
            job.snapshot = completed.snapshot;
          })();
          await job.finalizationPromise;
        } catch (error) {
          await getLogger().recordCritical("operation.failed", "区域调度失败", error, "AREA_QUEUE_FAILED", { action: "area.schedule" },
            { jobId: job.jobId, executionId: job.snapshot.executionId });
          if (activeExecution && !activeExecution.isExited()) {
            activeExecution.requestStop("execution-error", String(error.message));
            const completed = await activeExecution.finished;
            job.snapshot = completed.snapshot;
          } else {
            job.snapshot.state = "failed";
            job.snapshot.stage = "failed";
            job.snapshot.finishedAtMillis = now();
            if (activeExecution?.isExited()) {
              job.snapshot.execution = { ...job.snapshot.execution, pid: null, exitedAtMillis: now(),
                exitCode: activeExecution.child.exitCode, exitSignal: activeExecution.child.signalCode };
            }
            job.snapshot.recentErrors = [String(error.message), ...job.snapshot.recentErrors].slice(0, 6);
            touchAreaJobSnapshot(job, now());
            job.snapshot.terminalRevision = job.snapshot.revision;
          }
        } finally {
          activeExecution = null;
          activeAreaJobId = "";
          await refreshAreaQueue();
        }
      }
    }).catch(async (error) => {
      persistenceError = error;
      await getLogger().recordCritical("operation.failed", "区域队列停止", error, "AREA_QUEUE_FAILED", { action: "area.queue" });
      console.error(`[panoon-service] 区域队列停止：${redactText(error.stack ?? error)}`);
    }).finally(() => {
      areaQueueRunner = null;
      if (!closing && !persistenceError && areaQueue.length) scheduleAreaQueue();
    });
    return areaQueueRunner;
  }
  async function enqueueAreaJob(job) {
    if (closing || persistenceError) throw Object.assign(new Error("控制器当前不能开始区域任务。"), { status: 503 });
    if (job.snapshot.state === "stop_failed") throw Object.assign(new Error("上一执行尚未确认退出。"), { status: 409 });
    const cancelled = cancelledRequests.get(`execution:${job.snapshot.executionId}`)
      ?? (!job.snapshot.previousExecutionId ? cancelledRequests.get(job.request.collectionRequestId) : null);
    if (cancelled) {
      cancelAreaMetadataJob(job, now, areaQueue, activeAreaJobId);
      job.snapshot.cancelRequestedAtMillis = cancelled.cancelRequestedAtMillis;
      job.snapshot.terminalRevision = job.snapshot.revision;
      await persistAreaQueue();
      return;
    }
    if (!areaQueue.includes(job.jobId) && activeAreaJobId !== job.jobId) areaQueue.push(job.jobId);
    await refreshAreaQueue();
    scheduleAreaQueue();
  }
  async function requestAreaCancellation(job, executionId, expectedExecutionId) {
    if (executionId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(executionId)) {
      throw Object.assign(new Error("区域执行标识格式无效。"), { status: 400 });
    }
    if (job.finalizationPromise) await job.finalizationPromise;
    if (job.snapshot.state === "stop_failed" && job.snapshot.pendingExitConfirmation) await checkRestoredExecutions(job.jobId);
    if (executionId && executionId !== job.snapshot.executionId && expectedExecutionId === job.snapshot.executionId) {
      const entry = { jobId: job.jobId, executionId, cancelRequestedAtMillis: now(), state: "cancelled" };
      cancelledRequests.set(`execution:${executionId}`, entry);
      await persistAreaQueue();
      return entry;
    }
    if (executionId && executionId !== job.snapshot.executionId) throw Object.assign(new Error("区域执行标识已经改变。"), { status: 409 });
    cancelAreaMetadataJob(job, now, areaQueue, activeAreaJobId);
    if (job.snapshot.state === "cancelled") job.snapshot.terminalRevision = job.snapshot.revision;
    if (activeAreaJobId === job.jobId) activeExecution?.requestStop("cancelled", "用户取消区域任务。");
    await refreshAreaQueue();
    scheduleAreaQueue();
    return getAreaJobSnapshot(job);
  }
  async function cancelAreaRequest(requestId, executionId, expectedExecutionId) {
    const job = [...areaJobs.values()].find((item) => item.request.collectionRequestId === requestId);
    if (job && executionId && executionId !== job.snapshot.executionId && expectedExecutionId !== job.snapshot.executionId) throw Object.assign(new Error("区域执行标识已经改变。"), { status: 409 });
    const entry = cancelledRequests.get(requestId) ?? { collectionRequestId: requestId, cancelRequestedAtMillis: now(), state: "cancelled" };
    cancelledRequests.set(requestId, entry);
    if (job) return requestAreaCancellation(job, executionId, expectedExecutionId);
    await persistAreaQueue();
    return entry;
  }
  restoreAreaJobQueueState(stateFile, areaJobs, areaQueue, now, cancelledRequests);
  writer = createAreaStateWriter(stateFile);
  if (areaJobs.size || cancelledRequests.size) void persistAreaQueue().catch((error) => console.error(error));
  let checkingRestored = false;
  const restoreStartedAt = performance.now();
  const checkRestoredExecutions = async (requestedJobId) => {
    if (checkingRestored || closing) return;
    checkingRestored = true;
    try {
    for (const job of areaJobs.values()) {
      if (!job.snapshot.pendingExitConfirmation || job.jobId === activeAreaJobId) continue;
      if (requestedJobId && job.jobId !== requestedJobId) continue;
      if (!requestedJobId && job.snapshot.state === "stop_failed") continue;
      const execution = job.snapshot.execution;
      if (execution) execution.exitConfirmationChecks = (execution.exitConfirmationChecks ?? 0) + 1;
      let stillRunning;
      try { stillRunning = execution?.pid && await isAreaExecutionRunning(execution.pid, job.snapshot.executionId); }
      catch (error) {
        job.snapshot.state = "stop_failed";
        job.snapshot.stage = "stop_failed";
        job.snapshot.recentErrors = [`无法检查上一执行：${error.message}`, ...job.snapshot.recentErrors].slice(0, 6);
        touchAreaJobSnapshot(job, now());
        await persistAreaQueue();
        continue;
      }
      if (stillRunning) {
        if (performance.now() - restoreStartedAt >= 15_000 && job.snapshot.state !== "stop_failed") {
          job.snapshot.state = "stop_failed";
          job.snapshot.stage = "stop_failed";
          job.snapshot.recentErrors = ["上一执行未在规定时间内退出。", ...job.snapshot.recentErrors].slice(0, 6);
          touchAreaJobSnapshot(job, now());
          await persistAreaQueue();
        }
        continue;
      }
      job.snapshot.pendingExitConfirmation = false;
      job.snapshot.state = job.snapshot.cancelRequestedAtMillis ? "cancelled" : "interrupted";
      job.snapshot.stage = job.snapshot.state;
      job.snapshot.finishedAtMillis = now();
      job.snapshot.execution = { ...execution, pid: null, exitedAtMillis: now() };
      touchAreaJobSnapshot(job, now());
      job.snapshot.terminalRevision = job.snapshot.revision;
      await persistAreaQueue();
      prepareAreaJournal(job);
    }
    } finally { checkingRestored = false; }
  };
  const restoredMonitor = setInterval(() => { void checkRestoredExecutions().catch((error) => console.error(error)); }, 1_000);
  restoredMonitor.unref();
  async function performShutdown() {
    closing = true;
    clearInterval(restoredMonitor);
    for (const jobId of areaQueue.splice(0)) {
      const job = areaJobs.get(jobId);
      if (!job || AREA_JOB_TERMINAL_STATES.includes(job.snapshot.state)) continue;
      job.snapshot.state = "interrupted";
      job.snapshot.stage = "interrupted";
      job.snapshot.finishedAtMillis = now();
      touchAreaJobSnapshot(job, now());
      job.snapshot.terminalRevision = job.snapshot.revision;
    }
    activeExecution?.requestStop("shutdown", "控制器正在退出，任务等待明确恢复。");
    for (const job of areaJobs.values()) await job.journalRecovery?.stop();
    await journalRecoveryQueue;
    await Promise.all([...areaJobs.values()].map(job => job.resumePromise));
    let shutdownError;
    try { await persistAreaQueue(); } catch (error) { shutdownError = error; }
    try {
    if (activeExecution) {
      let deadline;
      try {
        await Promise.race([activeExecution.finished, new Promise((_, reject) => {
          deadline = setTimeout(() => reject(new Error("无法确认区域任务进程退出。")),
            (runtimeOptions.cancelGraceMillis ?? 10_000) + (runtimeOptions.exitConfirmMillis ?? 5_000) + 500);
        })]);
      } finally { clearTimeout(deadline); }
    }
    if (areaQueueRunner) await areaQueueRunner;
    if (!shutdownError) await persistAreaQueue();
    } finally { await writer.close(); }
    if (shutdownError) throw shutdownError;
  }
  function shutdownAreaJobs() { return shutdownPromise ??= performShutdown(); }
  for (const job of areaJobs.values()) prepareAreaJournal(job);
  return { areaQueue, cancelledRequests, persistAreaQueue, refreshAreaQueue, scheduleAreaQueue, enqueueAreaJob,
    requestAreaCancellation, cancelAreaRequest, shutdownAreaJobs, checkRestoredExecutions, getAreaJobSnapshot, resumeAreaJob,
    getActiveAreaJobId: () => activeAreaJobId,
    getPersistenceError: () => persistenceError,
  };
}
