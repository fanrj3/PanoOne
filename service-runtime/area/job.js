import { randomUUID } from "node:crypto";
import { getContext } from "../observability/context.js";
import { join } from "node:path";
import { AREA_PROBE_SCHEDULER_STATES } from "../area-probe-scheduler.js";

import { areaJobJournalPath } from "./journal.js";
import { createCollectorAreaProbeScheduler } from "./gsv-collector.js";
import { failAreaJobAfterUnexpectedError } from "./outputs.js";
import { cleanupAreaJobs } from "./queue.js";
import { normalizeAreaJobRequest } from "./request.js";
import {
  createInitialAreaJobSchedulerSnapshot,
  sanitizeAreaJobInput,
  touchAreaJobSnapshot,
} from "./snapshot.js";

export function createAreaMetadataJob(body, options) {
  const createdAtMillis = options.now();
  const jobId = options.nextId();
  const configuredScheduler = createCollectorAreaProbeScheduler(options);
  const request = normalizeAreaJobRequest(body);
  if (!request.outputDir && options.defaultAreaOutputDir) request.outputDir = join(options.defaultAreaOutputDir, jobId);
  const job = {
    diagnosticsContext: getContext(),
    jobId,
    request,
    cancelRequested: false,
    result: null,
    journalPath: areaJobJournalPath(request.outputDir, jobId),
    snapshot: {
      jobId,
      executionId: randomUUID(),
      revision: 0,
      type: "area-metadata",
      state: "queued",
      stage: "planning",
      createdAtMillis,
      startedAtMillis: null,
      hasExecuted: false,
      updatedAtMillis: createdAtMillis,
      finishedAtMillis: null,
      input: sanitizeAreaJobInput(request),
      queue: {
        position: null,
        length: 0,
        editable: true,
      },
      progress: {
        checkedLocations: 0,
        totalLocations: 0,
        uniquePanoIds: 0,
        errorCount: 0,
        requestsPerSecond: 0,
        elapsedMillis: 0,
        estimatedRemainingMillis: null,
      },
      coverage: {
        strategy: "planning",
        probeSpacingMeters: 0,
        concurrency: configuredScheduler.concurrency,
        initialConcurrency: configuredScheduler.initialConcurrency,
        minConcurrency: configuredScheduler.minConcurrency,
        maxConcurrency: configuredScheduler.maxConcurrency,
        schedulerVersion: configuredScheduler.version,
        schedulerMode: configuredScheduler.mode,
      },
      scheduler: createInitialAreaJobSchedulerSnapshot(configuredScheduler, createdAtMillis),
      result: {
        journalBytes: 0,
        journalState: "ready",
        outputPath: null,
        partialPath: null,
        previewLocations: [],
      },
      recentErrors: [],
    },
  };
  options.areaJobs.set(jobId, job);
  cleanupAreaJobs(options.areaJobs, options.now);
  try {
    job.enqueuePromise = Promise.resolve(options.enqueue(job));
  } catch (error) {
    // Enqueueing only schedules the drain loop, but a synchronous throw here
    // must not escape into the HTTP handler or leave the job queued forever.
    console.error(`[panoon-service] Area job ${jobId} could not be queued; marking it failed.\n${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    failAreaJobAfterUnexpectedError(job, error, { now: options.now, persist: options.persist });
    throw error;
  }
  return job;
}

export function cancelAreaMetadataJob(job, now, areaQueue = [], activeAreaJobId = "") {
  if (["completed", "cancelled", "failed", "interrupted"].includes(job.snapshot.state)) return;
  job.cancelRequested = true;
  job.snapshot.cancelRequestedAtMillis ??= now();
  job.snapshot.stopReason = "cancelled";
  if (job.snapshot.state === "queued" && activeAreaJobId !== job.jobId) {
    const queueIndex = areaQueue.indexOf(job.jobId);
    if (queueIndex >= 0) areaQueue.splice(queueIndex, 1);
    const timestamp = now();
    job.snapshot.state = "cancelled";
    job.snapshot.stage = "completed";
    job.snapshot.finishedAtMillis = timestamp;
    job.snapshot.queue = { position: null, length: areaQueue.length, editable: false };
    job.result = null;
    job.snapshot.result.partialPath = job.journalPath || null;
    const touchSnapshot = touchAreaJobSnapshot;
    touchSnapshot(job, timestamp);
  } else if (job.snapshot.state === "running") {
    const timestamp = now();
    job.snapshot.state = "cancelling";
    job.snapshot.scheduler = {
      ...job.snapshot.scheduler,
      state: AREA_PROBE_SCHEDULER_STATES.DRAINING,
      stopRequested: true,
      stopReason: "cancelled",
      updatedAtMillis: timestamp,
    };
    touchAreaJobSnapshot(job, timestamp);
  }
}

export function resetAreaMetadataJobForResume(job, timestamp, executionId = randomUUID()) {
  const completedProbeCount = Number(job.snapshot.recovery?.completedProbeCount ?? 0);
  job.snapshot.firstStartedAtMillis ??= job.snapshot.startedAtMillis;
  job.snapshot.hasExecuted ||= job.snapshot.startedAtMillis != null || completedProbeCount > 0
    || Number(job.snapshot.result.journalBytes) > 0;
  job.snapshot.previousExecutionId = job.snapshot.executionId;
  job.snapshot.executionId = executionId;
  delete job.snapshot.terminalRevision;
  delete job.snapshot.cancelRequestedAtMillis;
  delete job.snapshot.stopReason;
  delete job.snapshot.execution;
  delete job.snapshot.finalization;
  job.snapshot.recovery = { consecutiveFailures: 0, recoveryAttempt: false, lastProgressAtMillis: null,
    collectionStartedAtMillis: null, completedProbeCount, status: "running", nextRetryAtMillis: null };
  job.snapshot.fatalError = false;
  job.snapshot.retryAfterMillis = 0;
  job.cancelRequested = false;
  job.result = null;
  job.finalizationPromise = null;
  job.resultSummary = null;
  job.snapshot.result.outputPath = null;
  job.snapshot.result.previewPath = null;
  job.snapshot.result.outputError = null;
  job.snapshot.startedAtMillis = null;
  job.snapshot.state = "queued";
  job.snapshot.stage = "planning";
  job.snapshot.finishedAtMillis = null;
  job.snapshot.recentErrors = [];
  job.snapshot.queue = { position: null, length: 0, editable: true };
  const touchSnapshot = touchAreaJobSnapshot;
  touchSnapshot(job, timestamp);
}
