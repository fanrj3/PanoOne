export const WORKER_STALE_AFTER_MILLIS = 15_000;
export const INTEGRATED_WORKER_NODE_ID = "node_integrated_local";

export function sanitizeNodeId(value) {
  const text = String(value ?? "").trim();
  return /^node_[a-zA-Z0-9_-]{3,80}$/.test(text) ? text : "";
}

export function sanitizeWorkerName(value) {
  const text = String(value ?? "").trim().replace(/\s+/g, " ");
  return text.slice(0, 80) || "PanoOn Worker";
}

export function normalizeWorkerState(value, fallback = "idle") {
  const state = String(value ?? fallback);
  return ["idle", "running", "pausing", "paused", "stopping", "offline", "error"].includes(state) ? state : fallback;
}

export function normalizeWorkerFeatures(value) {
  return Array.isArray(value) ? [...new Set(value.filter(feature => ["task-network-v1"].includes(feature)))] : [];
}

export function normalizeWorkerCapacity(value = {}) {
  const maxWorkers = Math.max(1, Math.min(128, Math.floor(Number(value.maxWorkers ?? 1))));
  const maxBytesPerSecond = value.maxBytesPerSecond === null || value.maxBytesPerSecond === undefined
    ? null
    : Math.max(0, Math.floor(Number(value.maxBytesPerSecond) || 0));
  return { maxWorkers, maxBytesPerSecond };
}

export function normalizeWorkerCurrent(value = null) {
  if (!value || typeof value !== "object") return null;
  const current = {
    jobId: String(value.jobId ?? ""),
    taskId: String(value.taskId ?? ""),
    panoid: String(value.panoid ?? ""),
  };
  return current.jobId && current.taskId ? current : null;
}

export function normalizeWorkerCurrents(value = []) {
  if (!Array.isArray(value)) return [];
  const unique = new Map();
  for (const item of value.slice(0, 128)) {
    const current = normalizeWorkerCurrent(item);
    if (current) unique.set(current.taskId, current);
  }
  return [...unique.values()];
}

export function upsertWorkerCurrent(worker, value, timestamp = Date.now()) {
  const current = normalizeWorkerCurrent(value);
  if (!current) return;
  current.updatedAtMillis = timestamp;
  worker.currents = [
    ...(worker.currents ?? []).filter((item) => item.taskId !== current.taskId),
    current,
  ];
  worker.current = current;
}

export function removeWorkerCurrent(worker, taskId) {
  worker.currents = (worker.currents ?? []).filter((item) => item.taskId !== taskId);
  worker.current = worker.currents[0] ?? null;
}

export function normalizeWorkerMetrics(value = {}) {
  return {
    bytesPerSecond: Math.max(0, Math.floor(Number(value.bytesPerSecond ?? 0) || 0)),
    activeBytesPerSecond: Math.max(0, Math.floor(Number(value.activeBytesPerSecond ?? value.downloadBytesPerSecond ?? 0) || 0)),
    downloadBytesPerSecond: Math.max(0, Math.floor(Number(value.downloadBytesPerSecond ?? 0) || 0)),
    uploadBytesPerSecond: Math.max(0, Math.floor(Number(value.uploadBytesPerSecond ?? 0) || 0)),
    downloadedBytes: Math.max(0, Math.floor(Number(value.downloadedBytes ?? 0) || 0)),
    uploadedBytes: Math.max(0, Math.floor(Number(value.uploadedBytes ?? 0) || 0)),
    imagesPerMinute: Math.max(0, Number(Number(value.imagesPerMinute ?? 0).toFixed(2)) || 0),
    success: Math.max(0, Math.floor(Number(value.success ?? 0) || 0)),
    failed: Math.max(0, Math.floor(Number(value.failed ?? 0) || 0)),
    totalBytes: Math.max(0, Math.floor(Number(value.totalBytes ?? 0) || 0)),
    lastHeartbeatMillis: Math.max(0, Math.floor(Number(value.lastHeartbeatMillis ?? 0) || 0)),
  };
}

export function updateDistributedWorker(worker, body, timestamp) {
  worker.version = String(body.version ?? worker.version);
  worker.protocolVersion = String(body.protocolVersion ?? worker.protocolVersion);
  if (body.features !== undefined) worker.features = normalizeWorkerFeatures(body.features);
  worker.state = normalizeWorkerState(body.state, worker.state);
  worker.capacity = body.capacity ? normalizeWorkerCapacity(body.capacity) : worker.capacity;
  if (body.currents !== undefined) {
    worker.currents = normalizeWorkerCurrents(body.currents);
    worker.current = worker.currents[0] ?? null;
  } else if (body.current !== undefined) {
    const current = normalizeWorkerCurrent(body.current);
    if (current) upsertWorkerCurrent(worker, current, timestamp);
    else {
      worker.currents = [];
      worker.current = null;
    }
  }
  // Lanes refresh their current on every heartbeat. Anything not refreshed within two minutes is
  // stale (task finished elsewhere, was cancelled, or the lane died); without this the list would
  // grow unbounded and hide what each node is actually doing.
  const staleCutoffMillis = timestamp - 120_000;
  worker.currents = (worker.currents ?? []).filter(
    (item) => Number(item.updatedAtMillis ?? timestamp) > staleCutoffMillis,
  );
  const maxCurrents = Math.max(1, Number(worker.capacity?.maxWorkers ?? 1)) * 2;
  if (worker.currents.length > maxCurrents) worker.currents = worker.currents.slice(-maxCurrents);
  worker.current = worker.currents[0] ?? null;
  worker.metrics = body.metrics ? normalizeWorkerMetrics(body.metrics) : worker.metrics;
  if (body.proxyRoute !== undefined) worker.proxyRoute = String(body.proxyRoute).slice(0, 16);
  worker.metrics.lastHeartbeatMillis = timestamp;
  worker.lastHeartbeatMillis = timestamp;
  if ((worker.currents?.length ?? 0) > 0 && worker.state === "idle") worker.state = "running";
}

export function workerConnectionSnapshot(worker, timestamp = worker.lastHeartbeatMillis) {
  const heartbeatAgeMillis = Math.max(0, timestamp - Number(worker.lastHeartbeatMillis ?? 0));
  const online = !worker.leftAtMillis && heartbeatAgeMillis <= WORKER_STALE_AFTER_MILLIS;
  return {
    status: worker.leftAtMillis ? "left" : online ? "online" : "offline",
    heartbeatAgeMillis,
    lastSeenMillis: Number(worker.lastHeartbeatMillis ?? 0),
    staleAfterMillis: WORKER_STALE_AFTER_MILLIS,
  };
}

export function publicWorkerSnapshot(worker, timestamp = worker.lastHeartbeatMillis) {
  const connection = workerConnectionSnapshot(worker, timestamp);
  const online = connection.status === "online";
  const flowing = online && !["paused", "offline", "error"].includes(worker.state);
  return {
    nodeId: worker.nodeId,
    name: worker.name,
    version: worker.version,
    protocolVersion: worker.protocolVersion,
    diagnostics: worker.diagnostics ?? { schemaVersion: null, status: "unsupportedVersion" },
    providers: worker.providers ?? ["google"],
    features: normalizeWorkerFeatures(worker.features),
    state: online ? worker.state : "offline",
    capacity: worker.capacity,
    proxyRoute: worker.proxyRoute ?? "unknown",
    current: worker.current,
    currents: worker.currents ?? (worker.current ? [worker.current] : []),
    activeTasks: worker.currents?.length ?? (worker.current ? 1 : 0),
    metrics: {
      ...worker.metrics,
      bytesPerSecond: flowing ? worker.metrics.bytesPerSecond : 0,
      activeBytesPerSecond: flowing ? worker.metrics.activeBytesPerSecond : 0,
      downloadBytesPerSecond: flowing ? worker.metrics.downloadBytesPerSecond : 0,
      uploadBytesPerSecond: flowing ? worker.metrics.uploadBytesPerSecond : 0,
      imagesPerMinute: flowing ? worker.metrics.imagesPerMinute : 0,
      totalBytes: Math.max(Number(worker.completedBytes ?? 0), Number(worker.metrics.totalBytes ?? 0)),
    },
    connection,
    online,
    heartbeatAgeMillis: connection.heartbeatAgeMillis,
    leftAtMillis: worker.leftAtMillis ?? null,
    pauseRequested: Boolean(worker.pauseRequested),
    controlUpdatedAtMillis: worker.controlUpdatedAtMillis ?? worker.registeredAtMillis,
    registeredAtMillis: worker.registeredAtMillis,
    lastHeartbeatMillis: worker.lastHeartbeatMillis,
  };
}

export function authenticateDistributedWorker(workers, nodeId, request, body, { allowLeft = false } = {}) {
  const worker = workers.get(nodeId);
  if (!worker) return { ok: false, status: 404, body: { error: "worker_not_found" } };
  const token = request.headers["x-panoon-node-token"] ?? body.nodeToken;
  if (!token || String(token) !== worker.nodeToken) {
    return { ok: false, status: 401, body: { error: "invalid_worker_token" } };
  }
  if (!allowLeft && worker.leftAtMillis) return { ok: false, status: 409, body: { error: "worker_left", reconnectRequired: true } };
  return { ok: true, worker };
}
