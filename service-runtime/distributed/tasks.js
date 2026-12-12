import crypto from "node:crypto";

import { resolveCollectionProxy, validateCollectionProxy } from "../network-proxy.js";
import { distributedCompatibility } from "./compat.js";
import { upsertWorkerCurrent, workerConnectionSnapshot } from "./workers.js";

const heartbeatSummaryCache = new WeakMap();

/** A 128-slot worker heartbeats from each lane. Share the expensive job
 * telemetry scan for one second while retaining immediate count changes. */
export function distributedHeartbeatJobSummary(job, timestamp, workers) {
  const counts = distributedJobRuntime(job).counts;
  const key = `${Math.floor(timestamp / 1000)}:${job.updatedAtMillis}:${job.state}:${counts.queued}:${counts.leased}:${counts.completed}:${counts.failed}:${counts.cancelled}`;
  const cached = heartbeatSummaryCache.get(job);
  if (cached?.key === key && cached.workers === workers) return cached.snapshot;
  const snapshot = distributedJobSnapshot(job, timestamp, workers);
  heartbeatSummaryCache.set(job, { key, workers, snapshot });
  return snapshot;
}

export function sanitizeDistributedId(value, prefix) {
  const text = String(value ?? "").trim();
  return text.startsWith(prefix) && /^[a-zA-Z0-9_-]{4,96}$/.test(text) ? text : "";
}

export function normalizeDistributedJobLimit(value) {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 10;
  return Math.min(parsed, 50);
}

export function distributedJobSnapshot(job, timestamp, workers = null, { includeLocalPreview = false } = {}) {
  const runtime = distributedJobRuntime(job);
  const counts = runtime.counts;
  const onlineWorkers = workers
    ? [...workers.values()].filter((worker) => workerConnectionSnapshot(worker, timestamp).status === "online").length
    : null;
  const unfinished = counts.queued + counts.leased;
  const preview = includeLocalPreview ? runtime.results.preview : null;
  const activityAgeMillis = Math.max(0, timestamp - Number(job.updatedAtMillis ?? job.createdAtMillis ?? timestamp));
  const stalled = onlineWorkers !== null && unfinished > 0
    && ["queued", "running", "pausing"].includes(job.state) && onlineWorkers === 0
    && activityAgeMillis >= 120_000;
  const nodes = distributedNodeProgress(job, timestamp, workers);
  const completedBytes = nodes.reduce((sum, node) => sum + node.bytesCompleted, 0);
  const byteSamples = nodes.reduce((sum, node) => sum + node.byteSamples, 0);
  const rateBytesPerSecond = nodes.reduce((sum, node) => sum + node.rateBytesPerSecond, 0);
  const imagesPerMinute = nodes.reduce((sum, node) => sum + node.imagesPerMinute, 0);
  const terminal = ["completed", "completed_with_errors", "cancelled", "failed"].includes(job.state);
  const etaMillis = terminal ? 0 : !job.pauseRequested && imagesPerMinute > 0
    ? Math.max(0, Math.round(unfinished / imagesPerMinute * 60_000)) : null;
  return {
    stalled,
    stalledSinceMillis: stalled ? (job.updatedAtMillis ?? job.createdAtMillis ?? timestamp) : null,
    onlineWorkers,
    outputFiles: runtime.results.files.size,
    ...(preview ? { previewImagePath: preview.path } : {}),
    jobId: job.jobId,
    type: job.type,
    state: job.state,
    cancelRequested: Boolean(job.cancelRequested),
    pauseRequested: Boolean(job.pauseRequested),
    ...(job.pauseRequested && job.pauseReason ? { pauseReason: job.pauseReason } : {}),
    createdAtMillis: job.createdAtMillis,
    updatedAtMillis: job.updatedAtMillis,
    finishedAtMillis: job.finishedAtMillis,
    options: job.options,
    progress: {
      total: counts.total,
      queued: counts.queued,
      leased: counts.leased,
      completed: counts.completed,
      failed: counts.failed,
      cancelled: counts.cancelled,
      skippedExisting: job.existingSkippedCount ?? 0,
      percent: job.state === "completed" || job.state === "completed_with_errors" ? 100
        : counts.total > 0 ? Math.round((counts.completed / counts.total) * 100) : 0,
      resolution: job.state,
      bytesCompleted: completedBytes,
      bytesTotal: counts.total === 0 ? 0 : byteSamples > 0 ? Math.round(completedBytes / byteSamples * counts.total) : null,
      rateBytesPerSecond,
      imagesPerMinute: Math.round(imagesPerMinute * 100) / 100,
      etaMillis,
    },
    leases: {
      active: counts.leased,
      nextExpiryMillis: nextDistributedLeaseExpiry(job),
    },
    sampleTasks: job.tasks.slice(0, 20).map((task) => publicDistributedTaskSnapshot(task)),
    nodes,
    serverTimeMillis: timestamp,
  };
}

export function normalizedDistributedTaskState(task) {
  return ["leased", "completed", "failed", "cancelled"].includes(task.state) ? task.state : "queued";
}

function nodeTotals(nodes, nodeId) {
  let totals = nodes.get(nodeId);
  if (!totals) {
    totals = { nodeId, total: 0, completed: 0, failed: 0, running: 0, pending: 0, bytesCompleted: 0, byteSamples: 0 };
    nodes.set(nodeId, totals);
  }
  return totals;
}

// Final results are immutable. Restore their aggregates once, then add each
// accepted result once at the leased-to-terminal transition.
function indexFinalResult(results, task, state) {
  const result = task.result;
  for (const file of result?.artifacts ?? []) if (file) results.files.add(String(file));
  if (result?.status === "success" && result.outputPath) {
    const image = task.uploads?.find(item => item.path === result.outputPath);
    const order = results.order.get(task);
    if (image && (!results.preview || image.uploadedAtMillis > results.preview.uploadedAtMillis
      || (image.uploadedAtMillis === results.preview.uploadedAtMillis && order >= results.previewOrder))) {
      results.preview = image;
      results.previewOrder = order;
    }
  }
  if (!task.lease) return;
  const totals = nodeTotals(results.nodes, task.lease.nodeId);
  totals.total += 1;
  totals[state] += 1;
  if (state === "completed" && Number(result?.bytesWritten) > 0) {
    totals.bytesCompleted += Number(result.bytesWritten);
    totals.byteSamples += 1;
  }
}

export function distributedJobRuntime(job) {
  if (job._distributedRuntime) return job._distributedRuntime;
  const taskById = new Map();
  const results = { files: new Set(), nodes: new Map(), preview: null, previewOrder: -1, order: new WeakMap() };
  const queuedTaskIds = [];
  const retryTaskIds = [];
  const leasedTaskIds = new Set();
  const counts = { total: job.tasks.length, queued: 0, leased: 0, completed: 0, failed: 0, cancelled: 0 };
  for (const task of job.tasks) {
    const state = normalizedDistributedTaskState(task);
    results.order.set(task, taskById.size);
    taskById.set(task.taskId, task);
    if (state === "completed" || state === "failed") indexFinalResult(results, task, state);
    counts[state] += 1;
    if (state === "queued") queuedTaskIds.push(task.taskId);
    else if (state === "leased") leasedTaskIds.add(task.taskId);
  }
  const runtime = {
    results,
    taskById,
    queuedTaskIds,
    nextQueuedIndex: 0,
    retryTaskIds,
    nextRetryIndex: 0,
    leasedTaskIds,
    counts,
  };
  Object.defineProperty(job, "_distributedRuntime", {
    value: runtime,
    configurable: true,
    enumerable: false,
  });
  return runtime;
}

export function transitionDistributedTask(job, task, nextState, enqueue = false) {
  const runtime = distributedJobRuntime(job);
  const previousState = normalizedDistributedTaskState(task);
  if (previousState === nextState) return;
  runtime.counts[previousState] -= 1;
  runtime.counts[nextState] += 1;
  if (previousState === "leased") runtime.leasedTaskIds.delete(task.taskId);
  if (nextState === "leased") runtime.leasedTaskIds.add(task.taskId);
  if (nextState === "queued" && enqueue) runtime.retryTaskIds.push(task.taskId);
  task.state = nextState;
  if (nextState === "completed" || nextState === "failed") indexFinalResult(runtime.results, task, nextState);
}

export function nextDistributedLeaseExpiry(job) {
  const runtime = distributedJobRuntime(job);
  let nextExpiryMillis = null;
  for (const taskId of runtime.leasedTaskIds) {
    const expiry = runtime.taskById.get(taskId)?.lease?.expiresAtMillis;
    if (Number.isFinite(expiry) && (nextExpiryMillis === null || expiry < nextExpiryMillis)) {
      nextExpiryMillis = expiry;
    }
  }
  return nextExpiryMillis;
}

export function publicDistributedTaskSnapshot(task) {
  return {
    taskId: task.taskId,
    jobId: task.jobId,
    type: task.type,
    state: task.state ?? "queued",
    attempt: task.attempt,
    panoid: task.payload?.panoid ?? "",
    lease: task.lease ?? null,
    resultStatus: task.result?.status ?? null,
    skippedExisting: Boolean(task.result?.skippedExisting),
  };
}

export function leaseDistributedTask(jobs, tasks, worker, timestamp, body) {
  if (worker.pauseRequested) return null;
  requeueExpiredDistributedLeases(jobs, tasks, timestamp);
  if (countWorkerActiveLeases(jobs, tasks, worker.nodeId) >= worker.capacity.maxWorkers) return null;
  const queued = findNextQueuedDistributedTask(jobs, tasks, worker.providers ?? ["google"], worker.features);
  if (!queued) return null;
  const { task, job } = queued;
  const defaultLeaseMillis = job?.options?.leaseMillis ?? 60_000;
  const leaseMillis = Math.max(5_000, Math.min(15 * 60_000, Number(body.leaseMillis ?? defaultLeaseMillis) || defaultLeaseMillis));
  const normalized = normalizeDistributedTask(task);
  Object.assign(task, normalized, {
    lease: {
      nodeId: worker.nodeId,
      leaseId: createLeaseId(worker.nodeId, normalized.taskId, String(timestamp), timestamp + leaseMillis),
      leasedAtMillis: timestamp,
      expiresAtMillis: timestamp + leaseMillis,
    },
    updatedAtMillis: timestamp,
  });
  if (job) transitionDistributedTask(job, task, "leased");
  else task.state = "leased";
  if (job) {
    job.state = "running";
    job.updatedAtMillis = timestamp;
  }
  worker.state = "running";
  upsertWorkerCurrent(worker, {
    jobId: normalized.jobId,
    taskId: normalized.taskId,
    panoid: normalized.payload.panoid ?? "",
  }, timestamp);
  return {
    lease: task.lease,
    task: normalized,
    job: job ? distributedJobSnapshot(job, timestamp) : null,
    compatibility: distributedCompatibility(),
  };
}

export function distributedNodeProgress(job, timestamp = Date.now(), workers = null) {
  const runtime = distributedJobRuntime(job);
  const nodes = new Map(Array.from(runtime.results.nodes, ([id, row]) => [id, { ...row }]));
  for (const taskId of runtime.leasedTaskIds) {
    const task = runtime.taskById.get(taskId);
    if (!task.lease) continue;
    const row = nodeTotals(nodes, task.lease.nodeId);
    row.total += 1;
    row[task.startedAtMillis ? "running" : "pending"] += 1;
  }
  const completed = [...nodes.values()].reduce((sum, node) => sum + node.completed, 0);
  return [...nodes.values()].map((node) => {
    const worker = workers?.get(node.nodeId);
    const online = Boolean(worker && workerConnectionSnapshot(worker, timestamp).status === "online");
    const currents = worker?.currents ?? (worker?.current ? [worker.current] : []);
    const activeInJob = currents.filter((current) => {
      const task = distributedJobRuntime(job).taskById.get(current.taskId);
      return current.jobId === job.jobId && task?.state === "leased" && task.lease?.nodeId === node.nodeId;
    }).length;
    // A worker can serve several jobs. Attribute its measured throughput only
    // to the active slots belonging to this job instead of counting it twice.
    const share = currents.length ? activeInJob / currents.length : 0;
    const contributing = online && !["paused", "error", "offline"].includes(worker.state) && share > 0;
    return {
      ...node,
      name: worker?.name ?? node.nodeId,
      online,
      rateBytesPerSecond: contributing ? Math.round((Number(worker.metrics?.bytesPerSecond) || 0) * share) : 0,
      imagesPerMinute: contributing ? (Number(worker.metrics?.imagesPerMinute) || 0) * share : 0,
      contributionPercent: completed > 0 ? Math.round(node.completed / completed * 100) : 0,
    };
  });
}

/** Release an intentionally departed worker immediately, without waiting for
 * the lease timeout. Exact lease IDs reject any upload still arriving later. */
export function releaseDistributedWorkerLeases(jobs, looseTasks, nodeId, timestamp, { pendingOnly = false } = {}) {
  let releasedTasks = 0;
  for (const job of jobs.values()) {
    const runtime = distributedJobRuntime(job);
    let changed = false;
    for (const taskId of [...runtime.leasedTaskIds]) {
      const task = runtime.taskById.get(taskId);
      if (task?.lease?.nodeId !== nodeId) continue;
      if (pendingOnly && (!task.groupId || task.startedAtMillis)) continue;
      transitionDistributedTask(job, task, "queued", true);
      task.lease = null;
      task.groupId = null;
      task.startedAtMillis = null;
      task.uploads = [];
      task.attempt = Math.max(1, Number(task.attempt ?? 1) + 1);
      task.updatedAtMillis = timestamp;
      releasedTasks += 1;
      changed = true;
    }
    if (changed) {
      job.state = job.pauseRequested ? (runtime.counts.leased ? "pausing" : "paused") : "running";
      job.updatedAtMillis = timestamp;
    }
  }
  for (const task of looseTasks) {
    if (pendingOnly) continue;
    if (task.state !== "leased" || task.lease?.nodeId !== nodeId) continue;
    task.state = "queued";
    task.lease = null;
    task.groupId = null;
    task.startedAtMillis = null;
    task.uploads = [];
    task.attempt = Math.max(1, Number(task.attempt ?? 1) + 1);
    task.updatedAtMillis = timestamp;
    releasedTasks += 1;
  }
  return releasedTasks;
}

export function leaseDistributedGroup(jobs, worker, timestamp) {
  if (worker.pauseRequested) return null;
  for (const job of jobs.values()) {
    if (job.cancelRequested || job.pauseRequested || ["completed", "completed_with_errors", "cancelled"].includes(job.state)) continue;
    const supported = (task) => supportsDistributedTask(task, worker.providers ?? ["google"], worker.features);
    const own = job.tasks.filter((task) => task.state === "leased" && !task.startedAtMillis && task.lease?.nodeId === worker.nodeId && supported(task));
    if (own.length) {
      const groupId = own[0].groupId;
      return { groupId, jobId: job.jobId, tasks: own.filter((task) => task.groupId === groupId).map((task) => ({ ...normalizeDistributedTask(task), leaseId: task.lease.leaseId })) };
    }
    const owners = new Set(job.tasks.filter((task) => task.state === "leased").map((task) => task.lease.nodeId));
    const nodeCount = job.options.nodeCount ?? 4;
    if (!owners.has(worker.nodeId) && owners.size >= nodeCount) continue;
    // Prefetch enough work to keep the lanes busy without reserving thousands of images.
    const lanes = worker.capacity?.maxWorkers ?? 8;
    const size = Math.min(Math.ceil(job.tasks.length / nodeCount), lanes * 4);
    let selected = job.tasks.filter((task) => task.state === "queued" && supported(task)).slice(0, size);
    if (!selected.length) {
      const available = job.tasks.filter((task) => task.state === "leased" && !task.startedAtMillis
        && task.lease.nodeId !== worker.nodeId && supported(task));
      selected = available.slice(0, Math.min(size, Math.ceil(available.length / 2)));
    }
    if (!selected.length) continue;
    const groupId = crypto.randomUUID();
    for (const task of selected) {
      task.groupId = groupId;
      task.startedAtMillis = null;
      task.uploads = [];
      task.lease = { nodeId: worker.nodeId, leaseId: crypto.randomUUID(), leasedAtMillis: timestamp, expiresAtMillis: timestamp + job.options.leaseMillis };
      transitionDistributedTask(job, task, "leased");
    }
    (job.groups ??= []).push({ groupId, nodeId: worker.nodeId, taskIds: selected.map((task) => task.taskId), createdAtMillis: timestamp });
    job.state = "running";
    job.updatedAtMillis = timestamp;
    return { groupId, jobId: job.jobId, tasks: selected.map((task) => ({ ...normalizeDistributedTask(task), leaseId: task.lease.leaseId })) };
  }
  return null;
}

export function countWorkerActiveLeases(jobs, looseTasks, nodeId) {
  let count = 0;
  for (const job of jobs.values()) {
    const runtime = distributedJobRuntime(job);
    for (const taskId of runtime.leasedTaskIds) {
      const task = runtime.taskById.get(taskId);
      if (task?.lease?.nodeId === nodeId && (!task.groupId || task.startedAtMillis)) count += 1;
    }
  }
  for (const task of looseTasks) {
    if (task.state === "leased" && task.lease?.nodeId === nodeId) count += 1;
  }
  return count;
}

function supportsDistributedTask(task, providers, features = []) {
  if (!providers.includes(task.payload?.provider ?? "google")) return false;
  return task.payload?.network === undefined || features.includes("task-network-v1");
}

export function findNextQueuedDistributedTask(jobs, looseTasks, providers, features = []) {
  const supported = (task) => supportsDistributedTask(task, providers, features);
  for (const job of jobs.values()) {
    if (job.pauseRequested || job.state === "completed" || job.state === "completed_with_errors" || job.state === "cancelled") continue;
    const runtime = distributedJobRuntime(job);
    for (const [queueKey, indexKey] of [["retryTaskIds", "nextRetryIndex"], ["queuedTaskIds", "nextQueuedIndex"]]) {
      const queue = runtime[queueKey];
      while (runtime[indexKey] < queue.length && normalizedDistributedTaskState(runtime.taskById.get(queue[runtime[indexKey]])) !== "queued") runtime[indexKey] += 1;
      for (let index = runtime[indexKey]; index < queue.length; index += 1) {
        const task = runtime.taskById.get(queue[index]);
        if (!task || normalizedDistributedTaskState(task) !== "queued" || !supported(task)) continue;
        const first = runtime[indexKey]++;
        [queue[first], queue[index]] = [queue[index], queue[first]];
        return { task, job };
      }
    }
  }
  const loose = looseTasks.find((item) => (!item.state || item.state === "queued") && supported(item));
  return loose ? { task: loose, job: null } : null;
}

export function findDistributedTask(jobs, looseTasks, taskId) {
  for (const job of jobs.values()) {
    const task = distributedJobRuntime(job).taskById.get(taskId);
    if (task) return task;
  }
  return looseTasks.find((item) => item.taskId === taskId);
}

export function renewDistributedLeases(jobs, looseTasks, worker, timestamp) {
  for (const job of jobs.values()) {
    for (const taskId of distributedJobRuntime(job).leasedTaskIds) {
      const task = distributedJobRuntime(job).taskById.get(taskId);
      if (task.groupId && !task.startedAtMillis && task.lease.nodeId === worker.nodeId) task.lease.expiresAtMillis = timestamp + job.options.leaseMillis;
    }
  }
  let renewed = 0;
  for (const current of worker.currents ?? (worker.current ? [worker.current] : [])) {
    const task = findDistributedTask(jobs, looseTasks, current.taskId);
    if (
      !task
      || task.jobId !== current.jobId
      || task.state !== "leased"
      || task.lease?.nodeId !== worker.nodeId
    ) continue;
    const job = jobs.get(task.jobId);
    const leaseMillis = Math.max(
      5_000,
      Math.min(15 * 60_000, Number(job?.options?.leaseMillis ?? 60_000) || 60_000),
    );
    task.lease.expiresAtMillis = timestamp + leaseMillis;
    task.updatedAtMillis = timestamp;
    renewed += 1;
  }
  return renewed;
}

export function requeueExpiredDistributedLeases(jobs, looseTasks, timestamp) {
  for (const job of jobs.values()) {
    let requeued = false;
    const runtime = distributedJobRuntime(job);
    for (const taskId of [...runtime.leasedTaskIds]) {
      const task = runtime.taskById.get(taskId);
      if (task?.state === "leased" && task.lease?.expiresAtMillis <= timestamp) {
        transitionDistributedTask(job, task, "queued", true);
        task.lease = null;
        task.groupId = null;
        task.startedAtMillis = null;
        task.uploads = [];
        task.attempt = Math.max(1, Number(task.attempt ?? 1) + 1);
        task.updatedAtMillis = timestamp;
        requeued = true;
      }
    }
    if (requeued) {
      job.state = job.pauseRequested ? (runtime.counts.leased ? "pausing" : "paused") : "running";
      job.updatedAtMillis = timestamp;
    }
  }
  for (const task of looseTasks) {
    if (task.state === "leased" && task.lease?.expiresAtMillis <= timestamp) {
      task.state = "queued";
      task.lease = null;
      task.groupId = null;
      task.attempt = Math.max(1, Number(task.attempt ?? 1) + 1);
      task.updatedAtMillis = timestamp;
    }
  }
}

export function cancelDistributedJob(job, workers, timestamp) {
  if (job.state === "cancelled") return;
  job.cancelRequested = true;
  job.pauseRequested = false;
  job.state = "cancelled";
  job.updatedAtMillis = timestamp;
  job.finishedAtMillis = timestamp;
  for (const task of job.tasks) {
    if (["completed", "failed", "cancelled"].includes(task.state)) continue;
    transitionDistributedTask(job, task, "cancelled");
    task.lease = null;
    task.updatedAtMillis = timestamp;
  }
  for (const worker of workers.values()) {
    if ((worker.currents ?? []).some((current) => current.jobId === job.jobId)) worker.state = "stopping";
  }
}

/** Stop dispatching this job only. In-flight images finish and retain their lease. */
export function setDistributedJobPaused(job, paused, timestamp) {
  if (job.cancelRequested || ["completed", "completed_with_errors", "cancelled", "failed"].includes(job.state)) return false;
  if (Boolean(job.pauseRequested) === paused) return false;
  job.pauseRequested = paused;
  if (!paused) delete job.pauseReason;
  if (paused) {
    // Group leases prefetch many images. Release only images that have not
    // started; their former worker's start request will fail its lease check.
    // Already running images can still upload and commit their exact result.
    for (const task of job.tasks) {
      if (task.state !== "leased" || !task.groupId || task.startedAtMillis) continue;
      transitionDistributedTask(job, task, "queued", true);
      task.lease = null;
      task.groupId = null;
      task.uploads = [];
      task.updatedAtMillis = timestamp;
    }
  }
  const counts = distributedJobRuntime(job).counts;
  job.state = paused ? (counts.leased ? "pausing" : "paused")
    : counts.leased || counts.completed + counts.failed ? "running" : "queued";
  job.updatedAtMillis = timestamp;
  return true;
}

export function distributedControllerDirectives(jobs, worker) {
  return (worker.currents ?? (worker.current ? [worker.current] : []))
    .filter((current) => {
      const job = jobs.get(current.jobId);
      return job?.cancelRequested || job?.state === "cancelled";
    })
    .map((current) => ({
      action: "cancel-current-task",
      jobId: current.jobId,
      taskId: current.taskId,
      retryAfterMillis: 250,
    }));
}

export function distributedControllerDirective(jobs, worker) {
  const cancellations = distributedControllerDirectives(jobs, worker);
  if (cancellations.length > 0) return cancellations[0];
  const hasCurrent = (worker.currents?.length ?? (worker.current ? 1 : 0)) > 0;
  if (worker.pauseRequested) {
    return {
      action: hasCurrent ? "finish-current-then-pause" : "pause-worker",
      retryAfterMillis: hasCurrent ? 1000 : 250,
    };
  }
  return { action: "continue", retryAfterMillis: 1000 };
}

export function applyDistributedControllerState(worker, controller) {
  if (controller.action === "cancel-current-task") {
    worker.state = "stopping";
  } else if (controller.action === "finish-current-then-pause") {
    worker.state = "pausing";
  } else if (controller.action === "pause-worker") {
    worker.state = "paused";
  } else if (["pausing", "paused"].includes(worker.state)) {
    worker.state = (worker.currents?.length ?? 0) > 0 ? "running" : "idle";
  }
}

export function normalizeDistributedTask(task) {
  const provider = String(task.payload?.provider ?? "google");
  if (!["google", "mapillary"].includes(provider)) throw new Error(`不支持的数据来源：${provider}`);
  const imageSize = String(task.payload?.mapillary?.imageSize ?? "2048");
  const imageSubdir = String(task.payload?.mapillary?.imageSubdir ?? "mapillary");
  if (provider === "mapillary" && !["256", "1024", "2048", "original"].includes(imageSize)) throw new Error("无效的 Mapillary 影像规格");
  if (provider === "mapillary" && !["mapillary", "images/mapillary"].includes(imageSubdir)) throw new Error("无效的 Mapillary 图片目录");
  const sourceId = task.payload?.panoid ?? task.panoid ?? "";
  const metadata = task.payload?.mapillary?.metadata;
  const network = normalizeDistributedNetwork(task.payload?.network);
  if (provider === "mapillary") {
    if (!/^\d+$/.test(String(sourceId)) || (typeof sourceId === "number" && !Number.isSafeInteger(sourceId))) throw new Error("Mapillary 影像 ID 必须为完整数字字符串");
    if (task.payload?.image?.saveDepthMaps || task.payload?.image?.saveDepthMapMetadata) throw new Error("Mapillary 下载不支持 depth map");
    if (metadata != null && (typeof metadata !== "object" || Array.isArray(metadata) || String(metadata.id) !== String(sourceId))) throw new Error(`Mapillary metadata 与影像 ${sourceId} 不匹配`);
  }
  return {
    taskId: String(task.taskId ?? ""),
    jobId: String(task.jobId ?? ""),
    type: String(task.type ?? "panoid-image"),
    payload: {
      provider,
      mapillary: { imageSize, ...(provider === "mapillary" ? { imageSubdir } : {}), ...(metadata == null ? {} : { metadata }) },
      panoid: String(sourceId),
      outputMode: String(task.payload?.outputMode ?? "upload-result"),
      outputDir: String(task.payload?.outputDir ?? ""),
      namingTemplate: String(task.payload?.namingTemplate ?? ""),
      image: task.payload?.image ?? {},
      ...(network === undefined ? {} : { network }),
    },
    attempt: Math.max(1, Math.floor(Number(task.attempt ?? 1) || 1)),
  };
}

export function normalizeDistributedNetwork(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) || !["auto", "direct", "manual"].includes(value.mode)) {
    throw new Error("任务网络配置需要指定 auto、direct 或 manual 模式。");
  }
  let url;
  if (value.mode === "manual") {
    url = validateCollectionProxy(value.url);
    const parsed = new URL(url);
    if (parsed.username || parsed.password) throw new Error("任务代理地址暂不支持用户名或密码。");
  } else if (value.url !== undefined && value.url !== "") {
    throw new Error("仅 manual 模式可以设置任务代理地址。");
  }
  const noProxy = value.noProxy === undefined ? undefined : resolveCollectionProxy(null, { noProxy: value.noProxy, env: {} }).noProxy;
  return { mode: value.mode, ...(url === undefined ? {} : { url }), ...(noProxy === undefined ? {} : { noProxy }) };
}

export function normalizeDistributedTaskResult(body, taskId, timestamp) {
  const status = body.status === "success" ? "success" : "failed";
  return {
    taskId,
    status,
    bytesWritten: Math.max(0, Math.floor(Number(body.bytesWritten ?? 0) || 0)),
    outputPath: String(body.outputPath ?? ""),
    error: status === "failed" ? String(body.error ?? "worker_task_failed") : "",
    startedAtMillis: Math.max(0, Math.floor(Number(body.startedAtMillis ?? 0) || 0)),
    finishedAtMillis: Math.max(0, Math.floor(Number(body.finishedAtMillis ?? timestamp) || timestamp)),
    artifacts: Array.isArray(body.artifacts) ? body.artifacts.slice(0, 20).map((item) => String(item)) : [],
    row: body.row && typeof body.row === "object" && !Array.isArray(body.row) ? body.row : null,
  };
}

export function createLeaseId(licenseKey, deviceId, nonce, expiresAtMillis) {
  return crypto
    .createHash("sha256")
    .update(`${licenseKey}:${deviceId}:${nonce}:${expiresAtMillis}`)
    .digest("hex")
    .slice(0, 24);
}
