import { performance } from "node:perf_hooks";
import { classifyAreaProbeFailure } from "../area-probe-feedback.js";
import { AREA_PROBE_SCHEDULER_STATES } from "../area-probe-scheduler.js";
import { COLLECTION_STALL_MILLIS, collectionFailure, collectionProgress } from "../collection-recovery.js";
import { createCollectionNetwork } from "../network-proxy.js";
import { wait } from "../util/values.js";
import { AREA_RESULT_PREVIEW_LIMIT, sampleSpatialResults } from "./geo.js";
import { areaJobResultFromJournal, areaProbeKey, createAreaJobJournalWriter, loadAreaJobJournalForRequest,
  readAreaJobJournalPage } from "./journal.js";
import { collectAreaMetadata } from "./gsv-collector.js";
import { formatAreaJobOutputFailure, isAreaJobOutputIoError, writeAreaJobOutputsSafely } from "./outputs.js";
import { finalizeAreaJobScheduler, sanitizeAreaJobInput, touchAreaJobSnapshot, updateAreaJobProgress, updateAreaJobScheduler } from "./snapshot.js";
import { areaJobPlanIdentity } from "./request.js";
import { getLogger } from "../observability/logger.js";

export async function runAreaMetadataJob(job, options) {
  const logger = getLogger();
  await logger.recordEvent("info", "operation.started", "区域采集开始", { action: "area.collect", configuration: job.snapshot.coverage,
    configurationSource: "area-request" }, { jobId: job.jobId, executionId: job.snapshot.executionId });
  const recovery = job.snapshot.recovery ??= {
    consecutiveFailures: 0, recoveryAttempt: false, lastProgressAtMillis: null,
    collectionStartedAtMillis: null, completedProbeCount: 0, status: "running", nextRetryAtMillis: null,
  };
  const stallMillis = options.stallMillis ?? COLLECTION_STALL_MILLIS;
  const clock = () => performance.now();
  let lastCollectionProgress = null;
  let observedCompleted = Number(recovery.completedProbeCount ?? 0);
  const collectionStalled = () => lastCollectionProgress !== null && clock() - lastCollectionProgress >= stallMillis;
  const markCollectionProgress = () => {
    if (recovery.collectionStartedAtMillis !== null && lastCollectionProgress === null) lastCollectionProgress = clock();
    if (Number(recovery.completedProbeCount ?? 0) > observedCompleted) {
      observedCompleted = recovery.completedProbeCount;
      lastCollectionProgress = clock();
    }
  };
  let finalState = "failed";
  while (!job.cancelRequested && !options.signal?.aborted && !collectionStalled()) {
    const attempt = await runAreaMetadataAttempt(job, { ...options, markCollectionProgress, collectionStalled });
    if (job.cancelRequested || options.signal?.aborted) { finalState = "cancelled"; break; }
    if (attempt.completed) { finalState = "completed"; break; }
    if (job.snapshot.fatalError || attempt.terminationReason === "configuration-error") break;
    if (collectionStalled() || !collectionFailure(recovery, options.now(), job.snapshot.retryAfterMillis ?? 0, options)) break;
    job.snapshot.stage = "recovering";
    recovery.lastError = job.snapshot.recentErrors[0];
    touchAreaJobSnapshot(job, options.now());
    options.persist?.();
    try {
      await wait(Math.max(0, recovery.nextRetryAtMillis - options.now()), options.signal);
    } catch (error) {
      if (!options.signal?.aborted) throw error;
    }
  }
  if (job.cancelRequested || options.signal?.aborted) finalState = job.stopReason === "cancelled" || !job.stopReason ? "cancelled" : "failed";
  if (job.snapshot.cleanupError && finalState === "completed") finalState = "failed";
  if (finalState === "failed" && !job.snapshot.fatalError) {
    const reason = recovery.consecutiveFailures >= 5 ? "连续恢复失败达到五次" : collectionStalled() ? "采集在规定时间内没有新增处理进展" : null;
    const message = job.stopMessage ?? (reason ? `元信息自动恢复已停止：${reason}。` : null);
    if (message) job.snapshot.recentErrors = [...new Set([message, ...job.snapshot.recentErrors])].slice(0, 6);
  }
  job.snapshot.stage = "finalizing";
  job.snapshot.finalization = { state: finalState, writtenBytes: 0, updatedAtMillis: options.now() };
  job.snapshot.finalizationProgressAtMillis = options.now();
  job.snapshot.finalizationBytes = 0;
  options.persist?.();
  job.result ??= areaJobResultFromJournal(job, await loadAreaJobJournalForRequest(job.journalPath, areaJobPlanIdentity(job.request), {
    required: Number(job.snapshot.progress.uniquePanoIds) > 0 || Number(recovery.completedProbeCount) > 0,
    committedBytes: job.snapshot.result.journalBytes,
    onProgress: () => {
      job.snapshot.finalizationProgressAtMillis = options.now();
      touchAreaJobSnapshot(job, options.now());
      options.persist?.();
    },
  }), options.now());
  job.result = { ...job.result, jobId: job.jobId, executionId: job.snapshot.executionId, state: finalState };
  const output = await writeAreaJobOutputsSafely(job, (bytes) => {
    job.snapshot.finalization = { state: finalState, writtenBytes: bytes, updatedAtMillis: options.now() };
    job.snapshot.finalizationProgressAtMillis = options.now();
    job.snapshot.finalizationBytes = bytes;
    touchAreaJobSnapshot(job, options.now());
    options.persist?.();
  });
  job.snapshot.result = { ...job.snapshot.result, ...output };
  if (job.snapshot.result.outputError) finalState = "failed";
  job.result.state = finalState;
  job.snapshot.state = finalState;
  job.snapshot.stage = finalState;
  job.snapshot.finishedAtMillis = options.now();
  recovery.status = finalState;
  recovery.nextRetryAtMillis = null;
  finalizeAreaJobScheduler(job, finalState === "completed" ? AREA_PROBE_SCHEDULER_STATES.COMPLETED
    : finalState === "cancelled" ? AREA_PROBE_SCHEDULER_STATES.CANCELLED : AREA_PROBE_SCHEDULER_STATES.FAILED, options.now());
  touchAreaJobSnapshot(job, options.now());
  options.persist?.();
  const summary = { outcome: finalState, recordCount: job.snapshot.progress.uniquePanoIds, probeCount: job.snapshot.progress.checkedLocations,
    errorCount: job.snapshot.progress.errorCount, stage: job.snapshot.stage };
  if (finalState === "failed" || job.snapshot.progress.errorCount > 0 && finalState !== "cancelled") {
    await logger.recordCritical("operation.failed", "区域采集结束", job.diagnosticsError ?? new Error(job.snapshot.recentErrors.join("；")), "AREA_COLLECTION_FAILED", summary,
      { jobId: job.jobId, executionId: job.snapshot.executionId });
  } else await logger.recordEvent("info", "operation.finished", "区域采集结束", summary, { jobId: job.jobId, executionId: job.snapshot.executionId });
  return job.result;
}

export async function runAreaMetadataAttempt(job, options) {
  const body = job.request;
  const identity = areaJobPlanIdentity(body);
  job.snapshot.stage = "loading";
  job.snapshot.planningProgressAtMillis = options.now();
  options.persist?.();
  const resumed = await loadAreaJobJournalForRequest(job.journalPath, identity, {
    required: Number(job.snapshot.progress.uniquePanoIds) > 0 || Number(job.snapshot.recovery?.completedProbeCount) > 0,
    onProgress: () => {
      job.snapshot.planningProgressAtMillis = options.now();
      touchAreaJobSnapshot(job, options.now());
      options.persist?.();
    },
  });
  if (resumed.successResults.length < Number(job.snapshot.progress.uniquePanoIds ?? 0)
    || resumed.completedProbeKeys.size < Number(job.snapshot.recovery?.completedProbeCount ?? 0)) {
    throw new Error("journal 中的记录数量少于任务已经确认的数量，恢复已经停止。");
  }
  const journal = await createAreaJobJournalWriter(job.journalPath, identity, resumed);
  job.snapshot.result.journalBytes = resumed.journalBytes;
  job.snapshot.result.journalState = "ready";
  job.snapshot.result.journalError = null;
  let network = null;
  const recordCleanupError = (error) => {
    job.snapshot.cleanupError = String(error?.message ?? error);
    job.snapshot.recentErrors = [job.snapshot.cleanupError, ...job.snapshot.recentErrors].slice(0, 6);
    options.persist?.();
  };
  let networkDestruction = null;
  const abortNetwork = () => {
    if (network && !networkDestruction) networkDestruction = network.destroy(options.signal?.reason);
    void networkDestruction?.catch(recordCleanupError);
  };
  const completed = new Set(resumed.completedProbeKeys);
  const newlyCompleted = new Set();
  const recordProbe = (key, status, observation) => {
    journal.append({ type: status === "completed" ? "probe" : "probe-failed", key, observation });
    if (status === "completed" && !completed.has(key)) newlyCompleted.add(key);
  };
  // A collector in a plugin keeps this journal through its task checkpoint (design §8.4):
  // it reads the committed entries back and appends results and probes in order.
  const checkpoint = {
    list: ({ after } = {}) => readAreaJobJournalPage(job.journalPath, { after, end: journal.committedBytes }),
    append: ({ entries }) => {
      for (const entry of entries) {
        if (entry?.type === "result" && typeof entry.item?.panoId === "string") journal.append({ type: "result", item: entry.item });
        else if (["probe", "probe-failed"].includes(entry?.type) && typeof entry.key === "string") {
          recordProbe(entry.key, entry.type === "probe" ? "completed" : "failed", entry.observation);
        } else throw new Error("采集插件写入了无效的 journal 记录。");
      }
      flush();
    },
  };
  const recovery = job.snapshot.recovery;
  recovery.completedProbeCount = completed.size;
  job.snapshot.state = "running";
  job.snapshot.stage = "planning";
  job.snapshot.startedAtMillis ??= options.now();
  job.snapshot.planning = null;
  job.snapshot.planningProgressAtMillis = options.now();
  job.snapshot.retryAfterMillis = 0;
  const flush = () => {
    if (!journal.flush()) throw new Error(formatAreaJobOutputFailure(journal.error()), { cause: journal.error().cause });
    job.snapshot.result.journalBytes = journal.committedBytes;
    if (newlyCompleted.size) {
      for (const key of newlyCompleted) completed.add(key);
      newlyCompleted.clear();
      recovery.completedProbeCount = completed.size;
      collectionProgress(recovery, options.now());
      options.markCollectionProgress?.();
    }
  };
  touchAreaJobSnapshot(job, options.now());
  options.persist?.();
  try {
    if (!options.fetchImpl || options.fetchImpl === globalThis.fetch
      || Object.hasOwn(body.options, "proxyUrl") || Object.hasOwn(body.options, "noProxy")) {
      network = createCollectionNetwork(body.options.proxyUrl, { noProxy: body.options.noProxy });
    }
    options.signal?.addEventListener("abort", abortNetwork, { once: true });
    const collect = options.collect ?? collectAreaMetadata;
    const result = await collect(body, {
      ...options,
      legacyRequestIntervalMs: body.options.legacyRequestIntervalMs ?? options.legacyRequestIntervalMs,
      fetchImpl: network?.fetch ?? options.fetchImpl,
      resumeSuccessResults: resumed.successResults,
      completedProbeKeys: resumed.completedProbeKeys,
      completedProbeObservations: resumed.completedProbeObservations,
      resumeRequestAttempts: resumed.requestAttempts,
      shouldCancel: () => job.cancelRequested || options.signal?.aborted || journal.failed || options.collectionStalled?.(),
      onAccepted: (item) => journal.append({ type: "result", item }),
      onProbeFinished: (point, status, observation) => recordProbe(areaProbeKey(point), status, observation),
      checkpoint,
      onPlanningProgress: (progress) => {
        const previous = job.snapshot.planning;
        if (Number(progress.processedCandidates ?? 0) > Number(previous?.processedCandidates ?? 0)) job.snapshot.planningProgressAtMillis = options.now();
        job.snapshot.planning = progress;
        if (progress.regionSummary) job.snapshot.coverage.rangePreparation = progress.regionSummary;
        touchAreaJobSnapshot(job, options.now());
        options.persist?.();
      },
      onPlan: (plan) => {
        job.snapshot.stage = "probing";
        recovery.collectionStartedAtMillis ??= options.now();
        recovery.lastProgressAtMillis ??= options.now();
        options.markCollectionProgress?.();
        job.snapshot.input = sanitizeAreaJobInput(plan.input ?? job.snapshot.input);
        job.snapshot.coverage = plan.coverage;
        updateAreaJobProgress(job, plan.progress, options.now());
        options.persist?.();
      },
      onSchedulerState: (scheduler) => updateAreaJobScheduler(job, scheduler, options.now()),
      onProgress: (progress) => {
        flush();
        updateAreaJobProgress(job, progress, options.now());
        options.persist?.();
      },
      onError: (error) => {
        const feedback = classifyAreaProbeFailure(error);
        job.snapshot.retryAfterMillis = Math.max(job.snapshot.retryAfterMillis, feedback.retryAfterMs ?? 0);
        if ([400, 401, 403].includes(error?.status) || /REQUEST_DENIED|INVALID_REQUEST|invalid.*key/i.test(String(error?.message))) job.snapshot.fatalError = true;
        job.snapshot.recentErrors = [String(error?.message ?? error), ...job.snapshot.recentErrors].slice(0, 6);
        touchAreaJobSnapshot(job, options.now());
      },
    });
    flush();
    if (!result) {
      // A collection the plugin stopped returns no result; the journal holds what it collected.
      job.result = null;
      job.snapshot.attemptFailure = { terminationReason: "cancelled", errorCount: 0, atMillis: options.now() };
      return { completed: false, terminationReason: "cancelled" };
    }
    // A plugin's reply leaves the ID list out; it follows from the successes.
    result.uniquePanoIds ??= (result.successResults ?? []).map((item) => item.panoId);
    job.result = result;
    job.snapshot.recentErrors = [...new Set([...(result.errorResults ?? []).slice(0, 6).map((error) => String(error.message)), ...job.snapshot.recentErrors])].slice(0, 6);
    job.snapshot.result.previewLocations = sampleSpatialResults(result.successResults ?? [], AREA_RESULT_PREVIEW_LIMIT)
      .map(({ panoId, location, date }) => ({ panoId, location, date }));
    updateAreaJobProgress(job, { checkedLocations: result.checkedLocations, totalLocations: result.coverage?.checkedLocations ?? result.checkedLocations,
      uniquePanoIds: result.uniquePanoIds?.length ?? 0, errorCount: result.errorCount ?? 0 }, options.now());
    const completedAttempt = !result.errorCount && !["configuration-error", "error-budget", "cancelled"].includes(result.terminationReason);
    job.snapshot.attemptFailure = completedAttempt ? null : { terminationReason: result.terminationReason, errorCount: result.errorCount, atMillis: options.now() };
    return { completed: completedAttempt, terminationReason: result.terminationReason };
  } catch (error) {
    const outputFailure = journal.error() ? formatAreaJobOutputFailure(journal.error()) : isAreaJobOutputIoError(error) ? formatAreaJobOutputFailure(error) : null;
    if (!options.signal?.aborted) {
      Object.defineProperty(job, "diagnosticsError", { value: error, writable: true, configurable: true });
      job.snapshot.fatalError = true;
      job.snapshot.recentErrors = [...new Set([outputFailure ?? String(error?.message ?? error), ...job.snapshot.recentErrors])].slice(0, 6);
    }
    journal.flush();
    job.snapshot.result.journalBytes = journal.committedBytes;
    job.result = areaJobResultFromJournal(job, await loadAreaJobJournalForRequest(job.journalPath, identity, {
      required: completed.size > 0,
      committedBytes: journal.committedBytes,
    }), options.now());
    return { completed: false, terminationReason: options.signal?.aborted ? "cancelled" : "execution-error" };
  } finally {
    options.signal?.removeEventListener("abort", abortNetwork);
    if (networkDestruction) {
      await networkDestruction;
    } else if (network) {
      const cleanupTimer = setTimeout(() => { void network.destroy(new Error("连接清理超时")).catch(recordCleanupError); }, 5_000);
      try { await network.close(); } finally { clearTimeout(cleanupTimer); }
    }
    options.persist?.();
  }
}
