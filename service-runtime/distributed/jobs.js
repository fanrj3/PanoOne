import { distributedJobRuntime, normalizeDistributedNetwork, normalizeDistributedTask, sanitizeDistributedId } from "./tasks.js";

// GSV downloads run only as Kernel acquisition tasks since M5, so legacy
// distributed jobs carry Mapillary images only. A task without a provider is
// a GSV task, as older clients sent them. Same text as GSV_ACQUISITION_ONLY in
// src-tauri/src/core/config.rs.
export const GSV_ACQUISITION_ONLY = "GSV 下载改由采集任务执行，这个下载入口不再支持 GSV";

export function normalizeDistributedJobName(value) {
  if (value === undefined || value === null) return "";
  return String(value)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

export function createDistributedJob(body, nextJobId, nextTaskId, timestamp) {
  const nodeCount = Number(body.options?.nodeCount ?? 4);
  if (!Number.isInteger(nodeCount) || nodeCount < 1 || nodeCount > 128) throw new Error("电脑数量需要为 1 至 128 的整数");
  const sharedPayload = body.payload && typeof body.payload === "object" ? body.payload : {};
  const rawTasks = Array.isArray(body.tasks)
    ? body.tasks
    : Array.isArray(body.panoids)
      ? body.panoids.map((panoid) => ({ panoid, payload: { ...sharedPayload, panoid } }))
      : [];
  if (rawTasks.length === 0) throw new Error("tasks must contain at least one distributed task.");
  if (rawTasks.length > 250_000) throw new Error("tasks contains too many items for one distributed job.");
  const requestedStorageMode = String(body.options?.storageMode ?? "upload-back");
  if (requestedStorageMode !== "upload-back") {
    throw new Error("storageMode must be upload-back; the controller owns the final output path.");
  }
  const outputDir = String(body.options?.outputDir ?? "").trim();
  if (!outputDir) throw new Error("options.outputDir is required for controller-owned storage.");
  const name = normalizeDistributedJobName(body.options?.name);
  const proxyUrl = body.options?.proxyUrl;
  const noProxy = body.options?.noProxy;
  const network = proxyUrl === undefined && noProxy === undefined ? undefined : normalizeDistributedNetwork({
    mode: proxyUrl === undefined ? "auto" : proxyUrl === null || proxyUrl === "" ? "direct" : "manual",
    ...(proxyUrl === undefined || proxyUrl === null || proxyUrl === "" ? {} : { url: proxyUrl }),
    ...(noProxy === undefined ? {} : { noProxy }),
  });
  const jobId = sanitizeDistributedId(body.jobId, "dist_") || nextJobId();
  const seen = new Set();
  const seenPanoids = new Set();
  const tasks = rawTasks.map((task) => {
    const normalized = normalizeDistributedTask({
      ...task,
      payload: { ...task.payload, ...(network === undefined || task.payload?.network !== undefined ? {} : { network }) },
      jobId,
      taskId: task.taskId ?? nextTaskId(),
    });
    if (normalized.payload.provider === "google") throw new Error(GSV_ACQUISITION_ONLY);
    normalized.payload.outputMode = "upload-back";
    normalized.payload.outputDir = "";
    if (!normalized.payload.panoid) throw new Error("task payload must include panoid.");
    if (seen.has(normalized.taskId)) throw new Error(`duplicate taskId: ${normalized.taskId}`);
    const imageKey = `${normalized.payload.provider}:${normalized.payload.panoid}`;
    if (seenPanoids.has(imageKey)) throw new Error(`duplicate image: ${imageKey}`);
    seen.add(normalized.taskId);
    seenPanoids.add(imageKey);
    return {
      ...normalized,
      state: "queued",
      lease: null,
      result: null,
      createdAtMillis: timestamp,
      updatedAtMillis: timestamp,
    };
  });
  const job = {
    jobId,
    type: "distributed-image-download",
    state: "queued",
    cancelRequested: false,
    pauseRequested: false,
    createdAtMillis: timestamp,
    updatedAtMillis: timestamp,
    finishedAtMillis: null,
    options: {
      leaseMillis: Math.max(5_000, Math.min(15 * 60_000, Number(body.options?.leaseMillis ?? 60_000) || 60_000)),
      storageMode: "upload-back",
      outputDir,
      overwrite: Boolean(body.options?.overwrite),
      nodeCount,
      ...(name ? { name } : {}),
    },
    tasks,
    existingSkippedCount: 0,
    groups: [],
  };
  distributedJobRuntime(job);
  return job;
}
