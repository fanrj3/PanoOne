import { createAreaMetadataJob } from "../area/job.js";
import { readAreaJobResponse } from "../area/result-reader.js";
import { createReadStream, existsSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { previewGsvCollectionPlan, requireAreaSource } from "../area/gsv-collector.js";
import { normalizeAreaJobRequest } from "../area/request.js";
import { setTimeout as wait } from "node:timers/promises";
import { AREA_JOB_TERMINAL_STATES } from "../area/queue.js";
import { planDeterministicPolygonTiles } from "../area-polygon-tiler.js";
import { moveAreaJobInQueue, orderedAreaJobSnapshots } from "../area/queue.js";
import { AREA_REGION_GEOMETRY_SCHEMA_VERSION, updateAreaJobRequest } from "../area/request.js";
import { validateCollectionRequest } from "../area/request-lifetime.js";
import { sanitizeAreaJobInput, touchAreaJobSnapshot } from "../area/snapshot.js";
import { authorizeDistributedControllerRequest, handleDistributedRequest } from "../distributed/handler.js";
import { resolveIntegratedWorkerBinary, startIntegratedWorkerProcess } from "../distributed/worker-process.js";
import { releaseDistributedWorkerLeases } from "../distributed/tasks.js";
import { authorizeContributionSummary, isLocalOrigin } from "../distributed/lan-sharing.js";

import { applyRequestOrigin, serviceAllowedOrigins, isLoopbackRequest, readJson, sendBinary, sendJson, sendJsonStream } from "./io.js";
import { serverVersion } from "./version.js";
import { checkCollectionNetwork, describeCollectionNetwork } from "../network-proxy.js";
import { fetchMapillaryMetadataViaNetwork } from "../network-mapillary.js";
import { handleMetadataRequest } from "../metadata/handler.js";

/**
 * Builds the single HTTP request handler. Every route, status code, response
 * shape and error envelope lives here; createServer only wires runtime state.
 */
export function createRequestHandler(context) {
  const allowedOrigins = serviceAllowedOrigins();
  const {
    now,
    buildId,
    startedAtMillis,
    areaMetadataConcurrency,
    areaMetadataInitialConcurrency,
    areaMetadataSchedulerMode,
    areaMetadataFetchTimeoutMs,
    areaMetadataSearchMode,
    googleMapsKey,
    fetchImpl,
    areaTileCheckpointStore,
    areaTileCheckpointMaxPartialResultBytes,
    areaJobs,
    areaQueue,
    areaRuntimeOptions,
    enqueueAreaJob,
    refreshAreaQueue,
    scheduleAreaQueue,
    persistAreaQueue,
    nextAreaJobId,
    distributedWorkers,
    distributedJobs,
    distributedTasks,
    distributedPairingCode,
    controllerIdentity,
    lanSharing,
    setLanSharingEnabled,
    setControllerName,
    distributedStore,
    distributedInputDir,
    nextWorkerId,
    nextJobId,
    nextTaskId,
    spawnImpl,
    configuredWorkerBinary,
    integratedWorker,
    servicePort,
    isLoopback,
    getActiveAreaJobId,
    requestAreaCancellation,
    cancelAreaRequest,
    cancelledRequests,
    runtimeIdentity,
    getAreaStateError,
    checkRestoredExecutions,
    getAreaJobSnapshot,
    resumeAreaJob,
  } = context;

  // A local controller with an active queue and no Worker must heal itself.
  // Explicit panoon_stop_worker sets autoRestart=false and is left alone.
  let autoWorkerRetryAt = 0;
  const autoWorkerTimer = setInterval(() => {
    if (integratedWorker.autoRestart === false || Date.now() < autoWorkerRetryAt) return;
    const active = [...distributedJobs.values()].some((job) => ["queued", "running", "pausing"].includes(job.state));
    if (!active) return;
    const nowMillis = Date.now();
    const online = [...distributedWorkers.values()].some((worker) => !worker.leftAtMillis && nowMillis - Number(worker.lastHeartbeatMillis ?? 0) <= 15_000);
    if (online) return;
    const child = integratedWorker.process;
    if (child && child.exitCode === null && !child.killed) return;
    try {
      const options = integratedWorker.lastOptions || { nodeName: "PanoOn Auto Worker", workers: 8 };
      const worker = startIntegratedWorkerProcess({
        spawnImpl,
        workerBinary: resolveIntegratedWorkerBinary(configuredWorkerBinary),
        serverUrl: `http://127.0.0.1:${servicePort}`,
        pairingCode: distributedPairingCode,
        nodeName: options.nodeName,
        workers: options.workers,
        tempDir: options.tempDir,
        network: options.network,
      });
      integratedWorker.process = worker;
      integratedWorker.options = { ...options };
      const retry = () => {
        if (integratedWorker.process !== worker) return;
        integratedWorker.process = null;
        integratedWorker.options = null;
        autoWorkerRetryAt = Date.now() + 15_000;
      };
      worker.once("exit", retry);
      worker.once("error", retry);
    } catch {
      autoWorkerRetryAt = Date.now() + 30_000;
    }
  }, 15_000);
  autoWorkerTimer.unref?.();

  return async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (!applyRequestOrigin(request, response, allowedOrigins)) return;
      const kernelApi = url.pathname === "/v2" || url.pathname.startsWith("/v2/");
      // The browser UI's /v2 session is a cookie, which cross-origin calls send only with credentials allowed.
      if (kernelApi && response.panoonCorsHeaders) response.panoonCorsHeaders["access-control-allow-credentials"] = "true";
      if (request.method === "OPTIONS") {
        return sendJson(response, 204, {});
      }
      if (kernelApi && context.kernelApi) {
        await context.kernelApi.handle(request, response, url);
        return;
      }
      if (await handleMetadataRequest(request, response, url, context.metadataManager, distributedPairingCode, context.desktopRegistry, context.submitMapillaryScan)) return;
      if (url.pathname.startsWith("/v1/area/") || url.pathname.startsWith("/v1/network/")) {
        const unauthorized = authorizeDistributedControllerRequest(request, distributedPairingCode, isLoopback);
        if (unauthorized) return sendJson(response, unauthorized.status, unauthorized.body);
      }
      if (request.method === "GET" && url.pathname === "/health") {
        const error = getAreaStateError?.();
        return sendJson(response, error ? 503 : 200, { ok: !error, runtime: isLoopback(request) ? runtimeIdentity : { protocolVersion: runtimeIdentity.protocolVersion, lanSharingEnabled: lanSharing.enabled },
          regionGeometrySchemaVersion: AREA_REGION_GEOMETRY_SCHEMA_VERSION, ...(error ? { error: isLoopback(request) ? String(error.message) : "runtime_storage_unavailable" } : {}) });
      }
      if (request.method === "GET" && url.pathname === "/version") {
        return sendJson(response, 200, { ...serverVersion({
          buildId,
          startedAtMillis,
          areaMetadataConcurrency,
          areaMetadataInitialConcurrency,
          areaMetadataSchedulerMode,
          areaMetadataFetchTimeoutMs,
          areaMetadataSearchMode,
          areaTileCheckpointEnabled: Boolean(areaTileCheckpointStore),
          areaTileCheckpointMaxPartialResultBytes,
        }), runtime: isLoopback(request) ? runtimeIdentity : { protocolVersion: runtimeIdentity.protocolVersion, lanSharingEnabled: lanSharing.enabled } });
      }
      if (request.method === "GET" && url.pathname === "/v1/capabilities") {
        return sendJson(response, 200, { ok: true, ...serverVersion({
          buildId,
          startedAtMillis,
          areaMetadataConcurrency,
          areaMetadataInitialConcurrency,
          areaMetadataSchedulerMode,
          areaMetadataFetchTimeoutMs,
          areaMetadataSearchMode,
          areaTileCheckpointEnabled: Boolean(areaTileCheckpointStore),
          areaTileCheckpointMaxPartialResultBytes,
        }), endpoints: {
          metadata: ["catalog", "inspect", "validate", "preview", "process", "import", "export",
            "extension-install", "extension-list", "extension-validate", "mapillary-scan",
            "jobs/{jobId}", "jobs/{jobId}/cancel"],
          area: ["/v1/area/jobs", "/v1/network/proxy", "/v1/network/check"],
          distributed: ["/v1/distributed/workers", "/v1/distributed/jobs", "/v1/distributed/local-worker/start"],
        } });
      }
      if (request.method === "GET" && url.pathname === "/v1/distributed/local-pairing") {
        // The pairing code is a local desktop convenience. Never expose it
        // through a LAN request, even when the caller supplies an allowed
        // browser Origin header.
        if (!isLoopback(request)) {
          return sendJson(response, 403, { error: "local_pairing_requires_loopback" });
        }
        const origin = request.headers.origin;
        if (origin) {
          let hostname;
          try { hostname = new URL(origin).hostname.toLowerCase(); } catch {}
          if (!(hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]")) {
            return sendJson(response, 403, { error: "local_pairing_origin_forbidden" });
          }
        }
        return sendJson(response, 200, {
          ok: true,
          pairingCode: distributedPairingCode,
          controllerId: controllerIdentity?.id ?? "",
          controllerName: controllerIdentity?.name ?? "PanoOn Controller",
        });
      }
      if (url.pathname === "/v1/distributed/local-sharing" && ["GET", "POST"].includes(request.method)) {
        if (!isLoopback(request) || !isLocalOrigin(request)) return sendJson(response, 403, { error: "local_sharing_requires_loopback" });
        if (request.method === "POST") {
          const body = await readJson(request);
          if (typeof body.enabled !== "boolean") return sendJson(response, 400, { error: "sharing_enabled_boolean_required" });
          if (body.controllerName !== undefined) setControllerName(body.controllerName);
          setLanSharingEnabled(body.enabled);
        }
        return sendJson(response, 200, { ok: true, lanSharingEnabled: lanSharing.enabled,
          controllerId: controllerIdentity?.id ?? "", controllerName: controllerIdentity?.name ?? "PanoOn Controller",
          discovery: controllerIdentity.discovery, changedAtMillis: lanSharing.changedAtMillis });
      }
      if (request.method === "GET" && url.pathname === "/v1/distributed/channel-probe") {
        if (!isLoopback(request) && !authorizeContributionSummary(request, distributedPairingCode)) return sendJson(response, 403, { error: "invalid_pairing_code" });
        const requestedBytes = Number(url.searchParams.get("bytes") ?? 8 * 1024 * 1024);
        const probeBytes = Number.isFinite(requestedBytes)
          ? Math.min(16 * 1024 * 1024, Math.max(64 * 1024, Math.round(requestedBytes)))
          : 8 * 1024 * 1024;
        return sendBinary(response, 200, Buffer.alloc(probeBytes, 0x50));
      }
      if (request.method === "POST" && url.pathname === "/v1/distributed/local-worker/start") {
        if (!isLoopback(request)) {
          return sendJson(response, 403, { error: "local_worker_start_requires_loopback" });
        }
        const body = await readJson(request);
        if (integratedWorker.process && integratedWorker.process.exitCode === null && !integratedWorker.process.killed) {
          const current = integratedWorker.options || {};
          const requested = {};
          for (const key of ["nodeName", "workers", "tempDir", "network"]) {
            if (body[key] !== undefined) requested[key] = body[key];
          }
          const conflict = Object.entries(requested).find(([key, value]) => JSON.stringify(value) !== JSON.stringify(current[key]));
          if (conflict) {
            return sendJson(response, 409, { error: "worker_options_conflict",
              message: "Worker 已在运行，新的启动参数不会生效。请先停止 Worker 或使用相同参数。",
              current, requested, serviceUrl: `http://127.0.0.1:${request.socket.localPort}` });
          }
          return sendJson(response, 200, { ok: true, alreadyRunning: true, pid: integratedWorker.process.pid ?? null, options: current });
        }
        const workerBinary = resolveIntegratedWorkerBinary(configuredWorkerBinary);
        const worker = startIntegratedWorkerProcess({
          spawnImpl,
          workerBinary,
          serverUrl: `http://127.0.0.1:${request.socket.localPort}`,
          pairingCode: distributedPairingCode,
          nodeName: body.nodeName,
          workers: body.workers,
          tempDir: body.tempDir,
          network: body.network,
        });
        integratedWorker.options = { ...(body.nodeName !== undefined ? { nodeName: body.nodeName } : {}),
          ...(body.workers !== undefined ? { workers: body.workers } : {}),
          ...(body.tempDir !== undefined ? { tempDir: body.tempDir } : {}),
          ...(body.network !== undefined ? { network: body.network } : {}) };
        integratedWorker.lastOptions = { ...integratedWorker.options };
        integratedWorker.autoRestart = true;
        integratedWorker.process = worker;
        worker.once("error", () => {
          if (integratedWorker.process === worker) { integratedWorker.process = null; integratedWorker.options = null; }
        });
        worker.once("exit", () => {
          if (integratedWorker.process === worker) { integratedWorker.process = null; integratedWorker.options = null; }
        });
        return sendJson(response, 202, { ok: true, alreadyRunning: false, pid: worker.pid ?? null });
      }
      if (request.method === "POST" && url.pathname === "/v1/distributed/local-worker/stop") {
        if (!isLoopback(request)) {
          return sendJson(response, 403, { error: "local_worker_stop_requires_loopback" });
        }
        const child = integratedWorker.process;
        if (!child || child.exitCode !== null || child.killed) {
          integratedWorker.process = null;
          integratedWorker.options = null;
          return sendJson(response, 200, { ok: true, stopped: false, alreadyStopped: true });
        }
        const pid = child.pid ?? null;
        const stoppedOptions = integratedWorker.options;
        const exited = new Promise((resolve) => child.once("exit", resolve));
        try { child.kill(); } catch {}
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
        let removedWorkers = 0;
        if (stoppedOptions?.nodeName) {
          for (const [nodeId, worker] of distributedWorkers) {
            if (worker.name === stoppedOptions.nodeName) {
              releaseDistributedWorkerLeases(distributedJobs, distributedTasks, nodeId, now());
              distributedWorkers.delete(nodeId);
              removedWorkers += 1;
            }
          }
        }
        integratedWorker.process = null;
        integratedWorker.options = null;
        integratedWorker.autoRestart = false;
        return sendJson(response, 200, { ok: true, stopped: true, pid, removedWorkers });
      }
      if (url.pathname.startsWith("/v1/distributed/")) {
        const result = await handleDistributedRequest({
          request,
          url,
          autoRemote: context.autoRemote,
          workers: distributedWorkers,
          jobs: distributedJobs,
          tasks: distributedTasks,
          pairingCode: distributedPairingCode,
          controllerIdentity,
          isLanSharingEnabled: () => lanSharing.enabled,
          now,
          nextWorkerId,
          nextJobId,
          nextTaskId,
          isLoopback,
          inputDir: distributedInputDir,
        });
        if (request.method === "PUT" || (request.method === "POST"
          && (url.pathname === "/v1/distributed/jobs" || /\/(register|heartbeat|result|cancel|pause|resume|lease|start|leave)$/.test(url.pathname)))) {
          distributedStore.persist(result.forceCheckpoint || /\/(pause|resume)$/.test(url.pathname) && result.status < 300 || result.body?.job?.finishedAtMillis != null || result.body?.finishedAtMillis != null);
        }
        return sendJson(response, result.status, result.body);
      }
      if (request.method === "GET" && url.pathname === "/v1/network/proxy") {
        return sendJson(response, 200, describeCollectionNetwork(undefined));
      }
      if (url.pathname === "/v1/network/check" && ["GET", "POST"].includes(request.method)) {
        if (!isLoopback(request)) return sendJson(response, 403, { error: "network_check_requires_loopback" });
        const body = request.method === "POST" ? await readJson(request) : {};
        return sendJson(response, 200, await checkCollectionNetwork(body));
      }
      if (url.pathname === "/v1/network/mapillary-metadata" && request.method === "POST") {
        if (!isLoopback(request)) return sendJson(response, 403, { error: "mapillary_metadata_requires_loopback" });
        const body = await readJson(request);
        return sendJson(response, 200, { records: await fetchMapillaryMetadataViaNetwork(body) });
      }
      if (url.pathname === "/v1/area/tiles/plan" && request.method === "POST") {
        const body = await readJson(request);
        try {
          return sendJson(response, 200, planDeterministicPolygonTiles(body));
        } catch (error) {
          if (String(error?.code ?? "").startsWith("AREA_TILE_")) {
            return sendJson(response, 400, { error: error.code, message: error.message });
          }
          throw error;
        }
      }
      if (url.pathname === "/v1/area/collection/plan" && request.method === "POST") {
        const body = normalizeAreaJobRequest(await readJson(request));
        const abort = new AbortController();
        response.once("close", () => abort.abort());
        const preview = await previewGsvCollectionPlan(body, {
          source: areaRuntimeOptions.areaSource, signal: abort.signal, shouldCancel: () => response.destroyed,
        });
        if (preview) return sendJson(response, 200, preview);
        return;
      }
      if (url.pathname === "/v1/area/jobs" && request.method === "GET") {
        return sendJson(response, 200, { jobs: orderedAreaJobSnapshots(areaJobs, areaQueue, getActiveAreaJobId())
          .map(snapshot => getAreaJobSnapshot(areaJobs.get(snapshot.jobId))) });
      }
      const requestMatch = url.pathname.match(/^\/v1\/area\/jobs\/by-request\/([^/]+)(?:\/(cancel))?$/);
      if (requestMatch) {
        const requestId = decodeURIComponent(requestMatch[1]);
        if (requestMatch[2] === "cancel" && request.method === "POST") {
          const body = await readJson(request);
          return sendJson(response, 202, await cancelAreaRequest(requestId, body.executionId, body.expectedExecutionId));
        }
        if (!requestMatch[2] && request.method === "GET") {
          const job = [...areaJobs.values()].find((item) => item.request.collectionRequestId === requestId);
          const value = job ? getAreaJobSnapshot(job) : cancelledRequests.get(requestId);
          return sendJson(response, value ? 200 : 404, value ?? { error: "area_job_not_found" });
        }
        return sendJson(response, 405, { error: "method_not_allowed" });
      }
      if (url.pathname === "/v1/area/jobs" && request.method === "POST") {
        const body = await readJson(request);
        if (body.collectionRequestId) {
          const existing = [...areaJobs.values()].find((job) => job.request.collectionRequestId === body.collectionRequestId);
          if (existing) { await existing.enqueuePromise; return sendJson(response, 202, getAreaJobSnapshot(existing)); }
        }
        validateCollectionRequest(body, now());
        await requireAreaSource(areaRuntimeOptions.areaSource);
        const job = createAreaMetadataJob(body, {
          ...areaRuntimeOptions,
          nextId: nextAreaJobId,
          enqueue: enqueueAreaJob,
          persist: persistAreaQueue,
        });
        await job.enqueuePromise;
        return sendJson(response, 202, getAreaJobSnapshot(job));
      }
      const areaJobMatch = url.pathname.match(/^\/v1\/area\/jobs\/([^/]+)(?:\/(cancel|result|records|journal|resume|move|check-exit))?$/);
      if (areaJobMatch) {
        const [, jobId, action] = areaJobMatch;
        const job = areaJobs.get(jobId);
        if (!job) return sendJson(response, 404, { error: "area_job_not_found" });
        if (!action && request.method === "GET") {
          return sendJson(response, 200, getAreaJobSnapshot(job));
        }
        if (["records", "journal", "result"].includes(action) && request.method === "GET") {
          const snapshot = getAreaJobSnapshot(job);
          if (snapshot.result.journalState !== "ready") return sendJson(response,
            snapshot.result.journalState === "checking" ? 202 : 409,
            { error: `area_journal_${snapshot.result.journalState}`, message: snapshot.result.journalError, snapshot });
        }
        if (action === "records" && request.method === "GET") {
          const executionId = job.snapshot.executionId;
          const stream = await readAreaJobResponse(job, "records");
          if (job.snapshot.executionId !== executionId) {
            stream.destroy();
            return sendJson(response, 409, { error: "area_execution_changed" });
          }
          return await sendJsonStream(response, stream);
        }
        if (action === "journal" && request.method === "GET") {
          if (url.searchParams.get("executionId") !== job.snapshot.executionId) {
            return sendJson(response, 409, { error: "area_execution_changed" });
          }
          const after = Number(url.searchParams.get("after") ?? 0);
          const size = job.journalPath && existsSync(job.journalPath) ? statSync(job.journalPath).size : 0;
          const committed = job.snapshot.result.journalBytes;
          const end = Number(url.searchParams.get("end") ?? committed);
          if (!Number.isSafeInteger(committed) || !Number.isSafeInteger(after) || !Number.isSafeInteger(end)
            || after < 0 || end < after || end > committed || committed > size) {
            return sendJson(response, 409, { error: "area_journal_range_changed" });
          }
          if (!size && (Number(job.snapshot.progress.uniquePanoIds) > 0 || Number(job.snapshot.recovery?.completedProbeCount) > 0)) {
            throw new Error("已有采集进度的 journal 文件缺失。");
          }
          const source = end > after ? createReadStream(job.journalPath, { start: after, end: end - 1 }) : Readable.from([]);
          return await sendJsonStream(response, source, { "content-type": "application/x-ndjson",
            "content-length": String(end - after), "x-area-journal-start": String(after),
            "x-area-journal-end": String(end), "x-area-execution-id": job.snapshot.executionId });
        }
        if (action === "check-exit" && request.method === "POST") {
          const body = await readJson(request);
          if (body.executionId !== job.snapshot.executionId) return sendJson(response, 409, { error: "area_execution_changed" });
          await checkRestoredExecutions(job.jobId);
          return sendJson(response, 200, getAreaJobSnapshot(job));
        }
        if (!action && request.method === "PATCH") {
          if (job.snapshot.state !== "queued") return sendJson(response, 409, { error: "area_job_not_editable" });
          if (job.snapshot.result.journalState === "checking") return sendJson(response, 409, { error: "area_journal_checking" });
          const body = await readJson(request);
          if (job.snapshot.state !== "queued") return sendJson(response, 409, { error: "area_job_not_editable" });
          job.request = updateAreaJobRequest(job.request, { ...body,
            collectionRequestId: job.request.collectionRequestId,
            collectionRequestCreatedAtMillis: job.request.collectionRequestCreatedAtMillis, outputDir: job.request.outputDir },
          { hasExecuted: job.snapshot.hasExecuted || job.snapshot.startedAtMillis != null || job.snapshot.firstStartedAtMillis != null
            || Number(job.snapshot.result?.journalBytes ?? 0) > 0 || Number(job.snapshot.recovery?.completedProbeCount ?? 0) > 0 });
          job.snapshot.input = sanitizeAreaJobInput(job.request);
          touchAreaJobSnapshot(job, now());
          await refreshAreaQueue();
          return sendJson(response, 200, getAreaJobSnapshot(job));
        }
        if (action === "cancel" && request.method === "POST") {
          const body = await readJson(request);
          return sendJson(response, 202, await requestAreaCancellation(job, body.executionId, body.expectedExecutionId));
        }
        if (action === "resume" && request.method === "POST") {
          const body = await readJson(request);
          if (job.snapshot.pendingExitConfirmation) await checkRestoredExecutions(job.jobId);
          if (body.executionId === job.snapshot.executionId) {
            await job.resumeSetupPromise;
            return sendJson(response, 202, getAreaJobSnapshot(job));
          }
          if (body.expectedExecutionId && body.expectedExecutionId !== job.snapshot.executionId) return sendJson(response, 409, { error: "area_execution_changed" });
          if (body.executionId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.executionId)) return sendJson(response, 400, { error: "invalid_execution_id" });
          if (!AREA_JOB_TERMINAL_STATES.includes(job.snapshot.state)) {
            return sendJson(response, 409, { error: "area_job_not_resumable" });
          }
          await requireAreaSource(areaRuntimeOptions.areaSource);
          return sendJson(response, 202, await resumeAreaJob(job, body.executionId));
        }
        if (action === "move" && request.method === "POST") {
          if (job.snapshot.state !== "queued") return sendJson(response, 409, { error: "area_job_not_movable" });
          const body = await readJson(request);
          moveAreaJobInQueue(areaQueue, jobId, body.toIndex);
          await refreshAreaQueue();
          return sendJson(response, 200, getAreaJobSnapshot(job));
        }
        if (action === "result" && request.method === "GET") {
          if (!AREA_JOB_TERMINAL_STATES.includes(job.snapshot.state)) return sendJson(response, 409, { error: "area_job_result_not_ready", snapshot: job.snapshot });
          const executionId = job.snapshot.executionId;
          const revision = job.snapshot.terminalRevision ?? job.snapshot.revision;
          if (url.searchParams.has("executionId") && url.searchParams.get("executionId") !== executionId
            || url.searchParams.has("revision") && Number(url.searchParams.get("revision")) !== revision) return sendJson(response, 409, { error: "area_result_version_changed" });
          const stream = await readAreaJobResponse(job, url.searchParams.get("view") === "preview" ? "preview" : "result");
          if (job.snapshot.executionId !== executionId || (job.snapshot.terminalRevision ?? job.snapshot.revision) !== revision) {
            stream.destroy();
            return sendJson(response, 409, { error: "area_result_version_changed" });
          }
          return await sendJsonStream(response, stream);
        }
        return sendJson(response, 405, { error: "method_not_allowed" });
      }
      if (request.method === "POST" && url.pathname === "/v1/area/metadata") {
        const body = await readJson(request);
        const job = createAreaMetadataJob(body, { ...areaRuntimeOptions, nextId: nextAreaJobId,
          enqueue: enqueueAreaJob, persist: persistAreaQueue });
        const cancelDisconnected = () => {
          if (!response.writableEnded) void requestAreaCancellation(job, job.snapshot.executionId).catch((error) => console.error(error));
        };
        response.once("close", cancelDisconnected);
        await job.enqueuePromise;
        while (!AREA_JOB_TERMINAL_STATES.includes(job.snapshot.state)) {
          if (job.snapshot.state === "stop_failed") throw Object.assign(new Error("区域执行尚未确认退出。"), { status: 503 });
          await wait(50);
        }
        response.removeListener("close", cancelDisconnected);
        return await sendJsonStream(response, await readAreaJobResponse(job, "result"));
      }
      return sendJson(response, 404, { error: "not_found" });
    } catch (error) {
      const event = await context.logger.recordCritical("operation.failed", "控制服务操作失败", error, "CONTROLLER_OPERATION_FAILED");
      if (response.headersSent) { response.destroy(error); return; }
      return sendJson(response, error.status ?? 400, { error: error.status === 503 ? "area_state_unavailable" : "bad_request", message: String(error.message ?? error), incidentId: event.error.incidentId });
    }
  };
}
