import crypto from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { distributedResultDocument, writeDistributedResultDocument } from "../distributed-session-store.js";
import { isLoopbackRequest, readBinary, readJson } from "../http/io.js";
import { MAX_ARTIFACT_BYTES } from "../util/env.js";
import { diagnosticsCapability, workerDiagnosticsRequests, acceptDiagnosticsPage } from "../observability/remote.js";

import {
  ensureControllerOutputWritable,
  OUTPUT_DISK_FULL_MESSAGE,
  outputVolumeFull,
  writeDistributedArtifact,
} from "./artifacts.js";
import {
  DISTRIBUTED_PROTOCOL_VERSION,
  checkDistributedWorkerCompatibility,
  distributedCompatibility,
  distributedWorkerEndpoints,
} from "./compat.js";
import { createDistributedJob } from "./jobs.js";
import { authorizeContributionSummary, contributionJobSummary, contributionWorkerSummary, remoteRouteAllowed, sharingClosedResponse } from "./lan-sharing.js";
import {
  applyDistributedControllerState,
  cancelDistributedJob,
  countWorkerActiveLeases,
  distributedControllerDirective,
  distributedControllerDirectives,
  distributedJobRuntime,
  distributedHeartbeatJobSummary,
  distributedJobSnapshot,
  findDistributedTask,
  leaseDistributedGroup,
  leaseDistributedTask,
  normalizeDistributedJobLimit,
  normalizeDistributedTaskResult,
  renewDistributedLeases,
  releaseDistributedWorkerLeases,
  requeueExpiredDistributedLeases,
  transitionDistributedTask,
  setDistributedJobPaused,
} from "./tasks.js";
import {
  authenticateDistributedWorker,
  INTEGRATED_WORKER_NODE_ID,
  normalizeWorkerCapacity,
  normalizeWorkerCurrents,
  normalizeWorkerFeatures,
  normalizeWorkerMetrics,
  normalizeWorkerState,
  publicWorkerSnapshot,
  removeWorkerCurrent,
  sanitizeNodeId,
  sanitizeWorkerName,
  updateDistributedWorker,
  upsertWorkerCurrent,
} from "./workers.js";

export const PAIRING_CODE_HEADER = "x-panoon-pairing-code";

// A LAN pairing code grants contribution access only. Desktop task and file
// management remain local, including when a caller knows the pairing code.
export function authorizeDistributedControllerRequest(request, pairingCode, isLoopback) {
  // Loopback is already a trusted local transport. An old MCP/client can still
  // hold a stale pairing code after the service rotated it; rejecting that
  // header would make local history and running jobs unreachable.
  if (isLoopback(request)) return null;
  return { status: 403, body: { error: "controller_local_only", compatibility: distributedCompatibility() } };
}

export async function handleDistributedRequest({ autoRemote, request, url, workers, jobs, tasks, pairingCode, controllerIdentity = {}, now, nextWorkerId, nextJobId, nextTaskId, inputDir, isLoopback = isLoopbackRequest, isLanSharingEnabled = () => false }) {
  const local = isLoopback(request);
  if (!local) {
    if (!remoteRouteAllowed(url.pathname, request.method)) return { status: 403, body: { error: "controller_local_only" } };
    if (!isLanSharingEnabled()) return sharingClosedResponse();
  }
  const workerSnapshot = (worker, timestamp) => {
    const snapshot = publicWorkerSnapshot(worker, timestamp);
    return local ? snapshot : contributionWorkerSummary(snapshot);
  };
  const jobSnapshot = (job, timestamp, nodeRegistry) => {
    const snapshot = distributedJobSnapshot(job, timestamp, nodeRegistry);
    return local ? snapshot : contributionJobSummary(snapshot);
  };
  if (request.method === "POST" && url.pathname === "/v1/distributed/connect") {
    const body = await readJson(request);
    if (!local && !isLanSharingEnabled()) return sharingClosedResponse();
    if (String(body.pairingCode ?? "") !== pairingCode) {
      return { status: 403, body: { error: "invalid_pairing_code", diagnostics: { stage: "pairing", code: "invalid_pairing_code", message: "配对码不正确，请核对主控上显示的配对码。", retryable: false }, compatibility: distributedCompatibility() } };
    }
    if (body.expectedControllerId && body.expectedControllerId !== controllerIdentity.id) {
      return { status: 409, body: { error: "controller_identity_changed", diagnostics: { stage: "identity", code: "controller_identity_changed", message: "当前地址上的主控与保存的配对记录不一致，请重新配对。", retryable: false } } };
    }
    const clientProtocolVersion = body.protocolVersion ?? body.clientProtocolVersion;
    if (body.version !== undefined || clientProtocolVersion !== undefined) {
      const compatibility = checkDistributedWorkerCompatibility(body.version ?? distributedCompatibility().controllerVersion, clientProtocolVersion ?? DISTRIBUTED_PROTOCOL_VERSION);
      if (!compatibility.compatible) return { status: 426, body: { error: "incompatible_worker_version", diagnostics: { stage: "compatibility", code: "incompatible_worker_version", message: "Worker 与主控版本不兼容，请更新两台设备上的 PanoOn。", retryable: false }, compatibility } };
    }
    const timestamp = now();
    return {
      status: 200,
      body: {
        ok: true,
        controller: {
          ...controllerIdentity,
          name: controllerIdentity.name ?? "PanoOn Controller",
          protocolVersion: DISTRIBUTED_PROTOCOL_VERSION,
          serverTimeMillis: timestamp,
          capabilities: { discovery: true, workerLeave: true, progressTelemetry: true },
        },
        handshake: { status: "accepted", serverTimeMillis: timestamp, protocolVersion: DISTRIBUTED_PROTOCOL_VERSION,
          clientNonce: typeof body.clientNonce === "string" ? body.clientNonce.slice(0, 128) : null },
        compatibility: distributedCompatibility(),
      },
    };
  }

  if (request.method === "GET" && url.pathname === "/v1/distributed/workers") {
    if (!local && !authorizeContributionSummary(request, pairingCode)) return { status: 403, body: { error: "invalid_pairing_code" } };
    const timestamp = now();
    const workerSnapshots = [...workers.values()].flatMap((worker) => {
      const snapshot = workerSnapshot(worker, timestamp);
      // Older versions assigned a fresh ID to the built-in worker on every launch.
      if (workers.has(INTEGRATED_WORKER_NODE_ID) && worker.nodeId !== INTEGRATED_WORKER_NODE_ID
          && worker.transportScope === "local" && !snapshot.online
          && ["PanoOn Local Worker", "PanoOn Auto Worker"].includes(worker.name)) return [];
      return [snapshot];
    });
    return {
      status: 200,
      body: {
        workers: workerSnapshots,
        summary: {
          total: workerSnapshots.length,
          online: workerSnapshots.filter((worker) => worker.online).length,
          running: workerSnapshots.filter((worker) => worker.online && worker.state === "running").length,
          paused: workerSnapshots.filter((worker) => worker.pauseRequested).length,
          bytesPerSecond: workerSnapshots.reduce((sum, worker) => sum + worker.metrics.bytesPerSecond, 0),
          totalBytes: workerSnapshots.reduce((sum, worker) => sum + worker.metrics.totalBytes, 0),
        },
        compatibility: distributedCompatibility(),
        serverTimeMillis: timestamp,
      },
    };
  }

  if (request.method === "GET" && url.pathname === "/v1/distributed/jobs") {
    if (!local && !authorizeContributionSummary(request, pairingCode)) return { status: 403, body: { error: "invalid_pairing_code" } };
    const timestamp = now();
    requeueExpiredDistributedLeases(jobs, tasks, timestamp);
    const limit = normalizeDistributedJobLimit(url.searchParams.get("limit"));
    // Jobs are created in order, so reversing the registry is newest-first even
    // when the server clock is frozen in tests.
    const newestFirst = [...jobs.values()]
      .reverse()
      .slice(0, limit)
      .map((job) => jobSnapshot(job, timestamp, workers));
    return { status: 200, body: { jobs: newestFirst, serverTimeMillis: timestamp } };
  }

  if (request.method === "POST" && url.pathname === "/v1/distributed/inputs") {
    const unauthorized = authorizeDistributedControllerRequest(request, pairingCode, isLoopback);
    if (unauthorized) return unauthorized;
    const bytes = await readBinary(request, 1024 * 1024 * 1024);
    const document = JSON.parse(bytes.toString("utf8"));
    if (!document || ![document.tasks, document.panoids].some(Array.isArray)) throw new Error("输入文件需要包含影像清单");
    const inputFileId = crypto.randomUUID();
    await mkdir(inputDir, { recursive: true });
    await writeFile(join(inputDir, `${inputFileId}.json`), bytes, { flag: "wx" });
    return { status: 201, body: { inputFileId, bytes: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex") } };
  }

  if (request.method === "POST" && url.pathname === "/v1/distributed/jobs") {
    const unauthorized = authorizeDistributedControllerRequest(request, pairingCode, isLoopback);
    if (unauthorized) return unauthorized;
    const body = await readJson(request);
    if (body.inputFileId) {
      if (!/^[0-9a-f-]{36}$/.test(body.inputFileId)) throw new Error("输入文件编号无效");
      const input = JSON.parse(await readFile(join(inputDir, `${body.inputFileId}.json`), "utf8"));
      Object.assign(body, { tasks: input.tasks, panoids: input.panoids, payload: input.payload });
    }
    const timestamp = now();
    let job;
    try {
      job = createDistributedJob(body, nextJobId, nextTaskId, timestamp);
      const binding = await autoRemote?.bind(job.options.outputDir, job.options.name);
      if (binding) job.options.autoRemote = binding;
      if (outputVolumeFull(binding?.cache ?? job.options.outputDir)) {
        return { status: 507, body: { error: "output_disk_full", message: OUTPUT_DISK_FULL_MESSAGE } };
      }
      await ensureControllerOutputWritable(job.options.outputDir);
    } catch (error) {
      return { status: 400, body: { error: "invalid_distributed_job", message: String(error.message ?? error) } };
    }
    jobs.set(job.jobId, job);
    writeDistributedResultDocument(job);
    return { status: 201, body: distributedJobSnapshot(job, timestamp) };
  }

  const jobMatch = url.pathname.match(/^\/v1\/distributed\/jobs\/([^/]+)(?:\/(cancel|result|pause|resume))?$/);
  if (jobMatch) {
    const timestamp = now();
    requeueExpiredDistributedLeases(jobs, tasks, timestamp);
    const job = jobs.get(jobMatch[1]);
    if (!job) return { status: 404, body: { error: "distributed_job_not_found" } };
    if (jobMatch[2] === "result" && request.method === "GET") {
      return { status: 200, body: distributedResultDocument(job) };
    }
    if (!jobMatch[2] && request.method === "GET") {
      return { status: 200, body: distributedJobSnapshot(job, timestamp, workers, { includeLocalPreview: local }) };
    }
    if (["pause", "resume"].includes(jobMatch[2]) && request.method === "POST") {
      const unauthorized = authorizeDistributedControllerRequest(request, pairingCode, isLoopback);
      if (unauthorized) return unauthorized;
      if (job.cancelRequested || ["completed", "completed_with_errors", "cancelled", "failed"].includes(job.state)) {
        return { status: 409, body: { error: "distributed_job_terminal", snapshot: distributedJobSnapshot(job, timestamp) } };
      }
      if (jobMatch[2] === "resume" && outputVolumeFull(job.options?.autoRemote?.cache ?? job.options?.outputDir)) {
        return { status: 507, body: { error: "output_disk_full", message: OUTPUT_DISK_FULL_MESSAGE } };
      }
      const changed = setDistributedJobPaused(job, jobMatch[2] === "pause", timestamp);
      return { status: 202, body: { ...distributedJobSnapshot(job, timestamp, workers), changed } };
    }
    if (jobMatch[2] === "cancel" && request.method === "POST") {
      const unauthorized = authorizeDistributedControllerRequest(request, pairingCode, isLoopback);
      if (unauthorized) return unauthorized;
      if (["completed", "completed_with_errors"].includes(job.state)) {
        return { status: 409, body: { error: "distributed_job_terminal", snapshot: distributedJobSnapshot(job, timestamp) } };
      }
      cancelDistributedJob(job, workers, timestamp);
      writeDistributedResultDocument(job);
      return { status: 202, body: distributedJobSnapshot(job, timestamp, workers) };
    }
    return { status: 405, body: { error: "method_not_allowed" } };
  }

  if (request.method === "POST" && url.pathname === "/v1/distributed/workers/register") {
    const body = await readJson(request);
    if (!local && !isLanSharingEnabled()) return sharingClosedResponse();
    if (String(body.pairingCode ?? "") !== pairingCode) {
      return { status: 403, body: { error: "invalid_pairing_code", compatibility: distributedCompatibility() } };
    }

    const compatibility = checkDistributedWorkerCompatibility(body.version, body.protocolVersion);
    if (!compatibility.compatible) {
      return { status: 426, body: { error: "incompatible_worker_version", compatibility } };
    }

    const timestamp = now();
    const nodeId = sanitizeNodeId(body.nodeId) || nextWorkerId();
    const previous = workers.get(nodeId);
    if (!local && (nodeId === INTEGRATED_WORKER_NODE_ID || (previous && previous.transportScope !== "lan"))) return { status: 409, body: { error: "worker_identity_in_use" } };
    const reconnectOwner = previous && !local && !previous.leftAtMillis && authenticateDistributedWorker(workers, nodeId, request, body).ok;
    if (previous && !local && !previous.leftAtMillis && !reconnectOwner) {
      return { status: 409, body: { error: "worker_identity_in_use" } };
    }
    if (previous) releaseDistributedWorkerLeases(jobs, tasks, nodeId, timestamp);
    // Keep an authenticated LAN token across an idempotent reconnect. If the
    // registration response was lost, the worker can retry without becoming
    // permanently locked out. Room-close and registration after leave rotate it.
    const nodeToken = reconnectOwner ? previous.nodeToken : crypto.randomBytes(24).toString("hex");
    const initialCurrents = body.currents === undefined
      ? normalizeWorkerCurrents(body.current ? [body.current] : [])
      : normalizeWorkerCurrents(body.currents);
    const worker = {
      nodeId,
      nodeToken,
      transportScope: local ? "local" : "lan",
      diagnostics: diagnosticsCapability(body.diagnostics),
      name: sanitizeWorkerName(body.name),
      version: String(body.version ?? ""),
      protocolVersion: String(body.protocolVersion ?? ""),
      providers: Array.isArray(body.providers) ? body.providers.filter((provider) => ["google", "mapillary"].includes(provider)) : ["google"],
      features: normalizeWorkerFeatures(body.features),
      state: normalizeWorkerState(body.state, "idle"),
      capacity: normalizeWorkerCapacity(body.capacity),
      current: initialCurrents[0] ?? null,
      currents: initialCurrents,
      metrics: normalizeWorkerMetrics(body.metrics),
      proxyRoute: String(body.proxyRoute ?? "unknown").slice(0, 16),
      pauseRequested: Boolean(previous?.pauseRequested),
      completedBytes: previous?.completedBytes ?? [...jobs.values()].reduce((sum, job) => sum + job.tasks.reduce((bytes, task) => bytes + (task.state === "completed" && task.lease?.nodeId === nodeId ? Number(task.result?.bytesWritten) || 0 : 0), 0), 0),
      controlUpdatedAtMillis: timestamp,
      registeredAtMillis: timestamp,
      lastHeartbeatMillis: timestamp,
    };
    workers.set(nodeId, worker);
    return {
      status: 201,
      body: {
        nodeId,
        nodeToken,
        worker: workerSnapshot(worker),
        compatibility,
        endpoints: distributedWorkerEndpoints(nodeId),
      },
    };
  }

  const leaveMatch = url.pathname.match(/^\/v1\/distributed\/workers\/([^/]+)\/leave$/);
  if (leaveMatch && request.method === "POST") {
    const body = await readJson(request);
    let auth = authenticateDistributedWorker(workers, leaveMatch[1], request, body, { allowLeft: true });
    if (!auth.ok && local) {
      const unauthorized = authorizeDistributedControllerRequest(request, pairingCode, isLoopback);
      if (unauthorized) return auth;
      const worker = workers.get(leaveMatch[1]);
      if (!worker) return { status: 404, body: { error: "worker_not_found" } };
      auth = { ok: true, worker };
    }
    if (!auth.ok) return auth;
    const timestamp = now();
    const releasedTasks = releaseDistributedWorkerLeases(jobs, tasks, auth.worker.nodeId, timestamp);
    auth.worker.state = "offline";
    auth.worker.leftAtMillis = auth.worker.leftAtMillis ?? timestamp;
    auth.worker.currents = [];
    auth.worker.current = null;
    return { status: 200, body: { accepted: true, releasedTasks, worker: workerSnapshot(auth.worker, timestamp), serverTimeMillis: timestamp } };
  }

  const workerControlMatch = url.pathname.match(/^\/v1\/distributed\/workers\/([^/]+)\/(pause|resume)$/);
  if (workerControlMatch) {
    if (request.method !== "POST") {
      return { status: 405, body: { error: "method_not_allowed" } };
    }
    if (!local) {
      const body = await readJson(request);
      const auth = authenticateDistributedWorker(workers, workerControlMatch[1], request, body);
      if (!auth.ok) return auth;
    }
    const worker = workers.get(workerControlMatch[1]);
    if (!worker) return { status: 404, body: { error: "worker_not_found" } };
    const timestamp = now();
    const pauseRequested = workerControlMatch[2] === "pause";
    const changed = Boolean(worker.pauseRequested) !== pauseRequested;
    worker.pauseRequested = pauseRequested;
    if (pauseRequested) releaseDistributedWorkerLeases(jobs, tasks, worker.nodeId, timestamp, { pendingOnly: true });
    worker.controlUpdatedAtMillis = timestamp;
    const controller = distributedControllerDirective(jobs, worker);
    applyDistributedControllerState(worker, controller);
    return {
      status: 202,
      body: {
        changed,
        worker: workerSnapshot(worker),
        controller,
        serverTimeMillis: timestamp,
      },
    };
  }

  const heartbeatMatch = url.pathname.match(/^\/v1\/distributed\/workers\/([^/]+)\/heartbeat$/);
  if (heartbeatMatch && request.method === "POST") {
    const body = await readJson(request);
    const auth = authenticateDistributedWorker(workers, heartbeatMatch[1], request, body);
    if (!auth.ok) return auth;
    const compatibility = checkDistributedWorkerCompatibility(
      body.version ?? auth.worker.version,
      body.protocolVersion ?? auth.worker.protocolVersion,
    );
    if (!compatibility.compatible) {
      return { status: 426, body: { error: "incompatible_worker_version", compatibility } };
    }
    const timestamp = now();
    updateDistributedWorker(auth.worker, body, timestamp);
    // An in-flight heartbeat can arrive after the controller commits a result.
    // Preserve cancelled jobs until the lane receives its cancellation directive.
    const worker = auth.worker;
    worker.currents = worker.currents.filter((current) => {
      const job = jobs.get(current.jobId);
      if (!job || job.cancelRequested) return true;
      const task = distributedJobRuntime(job).taskById.get(current.taskId);
      return task?.state === "leased" && task.lease.nodeId === worker.nodeId;
    });
    worker.current = worker.currents[0] ?? null;
    if (!worker.current && worker.state === "running") worker.state = "idle";
    renewDistributedLeases(jobs, tasks, auth.worker, timestamp);
    const controllers = distributedControllerDirectives(jobs, auth.worker);
    const controller = controllers[0] ?? distributedControllerDirective(jobs, auth.worker);
    applyDistributedControllerState(auth.worker, controller);
    return {
      status: 200,
      body: {
        worker: workerSnapshot(auth.worker),
        compatibility,
        controller,
        controllers,
        diagnosticsRequests: workerDiagnosticsRequests(auth.worker),
        connection: { status: "online", serverTimeMillis: timestamp, heartbeatIntervalMillis: 1000, staleAfterMillis: 15_000 },
        jobs: [...jobs.values()].filter((job) => !["completed", "completed_with_errors", "cancelled", "failed"].includes(job.state)
          || job.jobId === auth.worker.lastJobId || auth.worker.currents.some((current) => current.jobId === job.jobId)).slice(-3).map((job) => {
            const snapshot = distributedHeartbeatJobSummary(job, timestamp, workers);
            const assigned = snapshot.nodes.find((node) => node.nodeId === auth.worker.nodeId);
            return { jobId: job.jobId, state: job.state, progress: snapshot.progress,
              assignedTasks: assigned ? assigned.running + assigned.pending : 0, contribution: assigned ?? null };
          }),
      },
    };
  }

  const diagnosticsMatch = url.pathname.match(/^\/v1\/distributed\/workers\/([^/]+)\/tasks\/([^/]+)\/diagnostics$/);
  if (diagnosticsMatch && request.method === "POST") {
    const auth = authenticateDistributedWorker(workers, diagnosticsMatch[1], request, {});
    if (!auth.ok) return auth;
    const body = JSON.parse((await readBinary(request, 256 * 1024)).toString("utf8"));
    return acceptDiagnosticsPage(auth.worker, findDistributedTask(jobs, tasks, diagnosticsMatch[2]), body);
  }

  const leaseMatch = url.pathname.match(/^\/v1\/distributed\/workers\/([^/]+)\/tasks\/lease$/);
  if (leaseMatch && request.method === "POST") {
    const body = await readJson(request);
    const auth = authenticateDistributedWorker(workers, leaseMatch[1], request, body);
    if (!auth.ok) return auth;
    const timestamp = now();
    updateDistributedWorker(auth.worker, { metrics: body.metrics }, timestamp);
    if (auth.worker.pauseRequested) {
      const controller = distributedControllerDirective(jobs, auth.worker);
      applyDistributedControllerState(auth.worker, controller);
      return {
        status: 200,
        body: {
          lease: null,
          task: null,
          paused: true,
          retryAfterMillis: controller.retryAfterMillis,
          controller,
          compatibility: distributedCompatibility(),
        },
      };
    }
    const lease = leaseDistributedTask(jobs, tasks, auth.worker, timestamp, body);
    if (lease && !local) lease.job = contributionJobSummary(lease.job);
    return {
      status: 200,
      body: lease ?? {
        lease: null,
        task: null,
        retryAfterMillis: 1000,
        compatibility: distributedCompatibility(),
      },
    };
  }

  const groupLeaseMatch = url.pathname.match(/^\/v1\/distributed\/workers\/([^/]+)\/groups\/lease$/);
  if (groupLeaseMatch && request.method === "POST") {
    const body = await readJson(request);
    const auth = authenticateDistributedWorker(workers, groupLeaseMatch[1], request, body);
    if (!auth.ok) return auth;
    requeueExpiredDistributedLeases(jobs, tasks, now());
    const group = leaseDistributedGroup(jobs, auth.worker, now());
    if (!group) return { status: 200, body: { group: null, retryAfterMillis: 1000 } };
    await mkdir(inputDir, { recursive: true });
    await writeFile(join(inputDir, `${group.groupId}.json`), JSON.stringify({ schemaVersion: 1, jobId: group.jobId, groupId: group.groupId, tasks: group.tasks }));
    if (!local && !isLanSharingEnabled()) return sharingClosedResponse();
    const refreshedAuth = authenticateDistributedWorker(workers, auth.worker.nodeId, request, body);
    if (!refreshedAuth.ok) return refreshedAuth;
    return { status: 200, body: { group: { groupId: group.groupId, count: group.tasks.length,
      inputPath: `/v1/distributed/workers/${auth.worker.nodeId}/groups/${group.groupId}/input.json` } } };
  }
  const groupInputMatch = url.pathname.match(/^\/v1\/distributed\/workers\/([^/]+)\/groups\/([^/]+)\/input\.json$/);
  if (groupInputMatch && request.method === "GET") {
    const auth = authenticateDistributedWorker(workers, groupInputMatch[1], request, {});
    if (!auth.ok) return auth;
    const group = [...jobs.values()].flatMap((job) => job.groups ?? []).find((item) => item.groupId === groupInputMatch[2] && item.nodeId === auth.worker.nodeId);
    if (!group) return { status: 404, body: { error: "group_not_found" } };
    const input = JSON.parse(await readFile(join(inputDir, `${group.groupId}.json`), "utf8"));
    if (!local) {
      if (!isLanSharingEnabled()) return sharingClosedResponse();
      const refreshedAuth = authenticateDistributedWorker(workers, auth.worker.nodeId, request, {});
      if (!refreshedAuth.ok) return refreshedAuth;
      input.tasks = input.tasks.filter(task => {
        const active = findDistributedTask(jobs, tasks, task.taskId);
        return active?.state === "leased" && active.groupId === group.groupId && active.lease?.nodeId === auth.worker.nodeId && active.lease?.leaseId === task.leaseId;
      });
      if (!input.tasks.length) return { status: 404, body: { error: "group_not_found" } };
    }
    return { status: 200, body: input };
  }
  const startMatch = url.pathname.match(/^\/v1\/distributed\/workers\/([^/]+)\/tasks\/([^/]+)\/start$/);
  if (startMatch && request.method === "POST") {
    const body = await readJson(request);
    const auth = authenticateDistributedWorker(workers, startMatch[1], request, body);
    if (!auth.ok) return auth;
    const task = findDistributedTask(jobs, tasks, startMatch[2]);
    if (!task || task.state !== "leased" || task.lease?.nodeId !== auth.worker.nodeId || task.lease.leaseId !== body.leaseId) {
      return { status: 409, body: { error: "task_reassigned" } };
    }
    if (jobs.get(task.jobId)?.pauseRequested) return { status: 409, body: { error: "distributed_job_paused" } };
    if (task.startedAtMillis) return { status: 409, body: { error: "task_already_started" } };
    if (countWorkerActiveLeases(jobs, tasks, auth.worker.nodeId) >= auth.worker.capacity.maxWorkers) return { status: 409, body: { error: "worker_at_capacity" } };
    task.startedAtMillis = now();
    upsertWorkerCurrent(auth.worker, { jobId: task.jobId, taskId: task.taskId, panoid: task.payload.panoid }, now());
    return { status: 200, body: { accepted: true } };
  }

  const resultMatch = url.pathname.match(/^\/v1\/distributed\/workers\/([^/]+)\/tasks\/([^/]+)\/result$/);
  if (resultMatch && request.method === "POST") {
    const body = await readJson(request);
    const auth = authenticateDistributedWorker(workers, resultMatch[1], request, body);
    if (!auth.ok) return auth;
    const task = findDistributedTask(jobs, tasks, resultMatch[2]);
    const job = task?.jobId ? jobs.get(task.jobId) : null;
    if (task?.result && ["completed", "failed"].includes(task.state) && task.lease?.nodeId === auth.worker.nodeId
      && (task.groupId ? body.leaseId === task.lease?.leaseId : !body.leaseId || body.leaseId === task.lease?.leaseId)) return { status: 200, body: { accepted: true, duplicate: true, taskId: task.taskId } };
    if (job?.cancelRequested || task?.state === "cancelled") {
      removeWorkerCurrent(auth.worker, resultMatch[2]);
      updateDistributedWorker(auth.worker, { state: "idle", metrics: body.metrics }, now());
      applyDistributedControllerState(auth.worker, distributedControllerDirective(jobs, auth.worker));
      return { status: 409, body: { error: "distributed_job_cancelled", jobId: job?.jobId ?? task?.jobId ?? "", taskId: resultMatch[2] } };
    }
    if (!task || task.state !== "leased" || task.lease?.nodeId !== auth.worker.nodeId
      || (task.groupId ? body.leaseId !== task.lease.leaseId : body.leaseId && body.leaseId !== task.lease.leaseId)) {
      return { status: 409, body: { error: "task_lease_not_found", taskId: resultMatch[2] } };
    }
    const result = normalizeDistributedTaskResult(body, resultMatch[2], now());
    if (job && result.status === "success" && !task.uploads?.some((artifact) => /\.jpe?g$/i.test(artifact.name))) {
      return { status: 409, body: { error: "download_image_not_received", taskId: task.taskId } };
    }
    if (job && result.status === "success") {
      // The worker's temporary path is on another machine. Only acknowledged
      // uploads describe files owned by this controller; receipt paths sent to
      // LAN workers are deliberately relative for compatibility and privacy.
      const uploads = [...new Map(task.uploads.map(artifact => [artifact.path, artifact])).values()];
      const image = uploads.find(artifact => artifact.name === result.row?.filename && /\.jpe?g$/i.test(artifact.name))
        ?? uploads.find(artifact => /\.jpe?g$/i.test(artifact.name));
      result.outputPath = image.path;
      result.bytesWritten = image.bytes;
      result.artifacts = uploads.map(artifact => artifact.path);
      if (result.row) result.row.filename = image.name;
    }
    task.result = result;
    auth.worker.lastJobId = task.jobId;
    if (result.status === "success") auth.worker.completedBytes = Number(auth.worker.completedBytes ?? 0) + result.bytesWritten;
    if (job) {
      transitionDistributedTask(job, task, result.status === "success" ? "completed" : "failed");
    } else {
      task.state = result.status === "success" ? "completed" : "failed";
    }
    task.completedAtMillis = result.finishedAtMillis;
    task.updatedAtMillis = result.finishedAtMillis;
    if (job) {
      job.updatedAtMillis = result.finishedAtMillis;
      const counts = distributedJobRuntime(job).counts;
      if (counts.completed + counts.failed === counts.total) {
        job.state = counts.failed > 0 ? "completed_with_errors" : "completed";
        job.finishedAtMillis = result.finishedAtMillis;
        writeDistributedResultDocument(job);
      } else {
        job.state = job.pauseRequested ? (counts.leased ? "pausing" : "paused") : "running";
      }
    }
    removeWorkerCurrent(auth.worker, task.taskId);
    updateDistributedWorker(auth.worker, { state: "idle", metrics: body.metrics }, now());
    applyDistributedControllerState(auth.worker, distributedControllerDirective(jobs, auth.worker));
    return {
      status: 202,
      body: {
        accepted: true,
        taskId: task.taskId,
        job: job ? jobSnapshot(job, now()) : null,
        worker: workerSnapshot(auth.worker),
      },
    };
  }

  const artifactMatch = url.pathname.match(/^\/v1\/distributed\/workers\/([^/]+)\/tasks\/([^/]+)\/artifacts\/(.+)$/);
  if (artifactMatch && request.method === "PUT") {
    const [, nodeId, taskId, rawArtifactName] = artifactMatch;
    const auth = authenticateDistributedWorker(workers, nodeId, request, {});
    if (!auth.ok) return auth;
    const task = findDistributedTask(jobs, tasks, taskId);
    const job = task?.jobId ? jobs.get(task.jobId) : null;
    if (job?.cancelRequested || task?.state === "cancelled") {
      return { status: 409, body: { error: "distributed_job_cancelled", jobId: job?.jobId ?? task?.jobId ?? "", taskId } };
    }
    if (!task || task.state !== "leased" || task.lease?.nodeId !== auth.worker.nodeId
      || (task.groupId ? request.headers["x-panoon-lease-id"] !== task.lease.leaseId
        : request.headers["x-panoon-lease-id"] && request.headers["x-panoon-lease-id"] !== task.lease.leaseId)) {
      return { status: 409, body: { error: "task_lease_not_found", taskId } };
    }
    if (!job?.options?.outputDir) {
      return { status: 400, body: { error: "job_output_dir_required", taskId } };
    }
    const leaseId = task.lease.leaseId;
    const bytes = await readBinary(request, MAX_ARTIFACT_BYTES);
    if (task.state !== "leased" || task.lease?.leaseId !== leaseId || job.cancelRequested) return { status: 409, body: { error: "task_reassigned" } };
    const expectedSha256 = String(request.headers["x-panoon-sha256"] ?? "");
    let artifact;
    try {
      artifact = await writeDistributedArtifact(job, task, rawArtifactName, bytes, expectedSha256, now());
      autoRemote?.enqueue(job.options.autoRemote, { relativePath: artifact.name, cacheName: artifact.cacheName, sha256: artifact.sha256, byteCount: artifact.bytes });
    } catch (error) {
      if (error.code !== "ENOSPC" && error.code !== "EDQUOT") throw error;
      let forceCheckpoint = false;
      if (task.state === "leased" && task.lease?.leaseId === leaseId && !job.cancelRequested) {
        forceCheckpoint = !job.pauseRequested;
        const timestamp = now();
        transitionDistributedTask(job, task, "queued", true);
        Object.assign(task, { lease: null, groupId: null, startedAtMillis: null, uploads: [], updatedAtMillis: timestamp });
        removeWorkerCurrent(auth.worker, taskId);
        setDistributedJobPaused(job, true, timestamp);
        job.pauseReason = "output_disk_full";
        job.state = distributedJobRuntime(job).counts.leased ? "pausing" : "paused";
        job.updatedAtMillis = timestamp;
      }
      return { status: 507, forceCheckpoint, body: { error: "output_disk_full", message: OUTPUT_DISK_FULL_MESSAGE } };
    }
    const { path: controllerPath, cacheName, ...contributionArtifact } = artifact;
    // Older workers require `path` in the receipt. Return the already-public
    // relative artifact name, never the controller's absolute filesystem path.
    return { status: 201, body: { accepted: true, taskId, artifact: local ? artifact : { ...contributionArtifact, path: artifact.name } } };
  }

  return { status: 404, body: { error: "not_found" } };
}
