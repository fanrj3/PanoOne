import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { randomUUID, randomBytes, timingSafeEqual } from "node:crypto";
import { createAreaJobManager } from "./area/manager.js";
import { createMetadataManager } from "./metadata/manager.js";
import { createMapillaryScanSubmitter } from "./metadata/mapillary-scan.js";
import { createDesktopFlowRegistry } from "./metadata/desktop.js";

import { normalizeAreaSearchMode } from "./area/gsv-collector.js";
import { normalizeAreaProbeSchedulerMode, normalizeAreaProbeConcurrency } from "./area-probe-scheduler.js";
import {
  DEFAULT_AREA_TILE_PARTIAL_RESULT_MAX_BYTES,
  createAreaTileCheckpointStore,
} from "./area-tile-checkpoint-store.js";
import { createDistributedSessionStore } from "./distributed-session-store.js";
import { createAutoRemote } from "./distributed/auto-remote.js";
import { createProjectAcquisitionManager } from "./distributed/project-acquisition.js";
import { resolveIntegratedWorkerBinary } from "./distributed/worker-process.js";
import { startNodeP4Pairing } from "./distributed/node-p4-pairing.js";
import { mapillaryCredentialStore } from "./kernel-api/credentials.js";
import { isLoopbackRequest, serviceAllowedOrigins } from "./http/io.js";
import { createRequestHandler } from "./http/router.js";
import { createKernelApi, createKernelService, defaultKernelDir } from "./kernel-api/kernel-api.js";
import { defaultPluginsDir, PluginInstaller } from "./plugins/plugin-installer.js";
import { PluginService } from "./plugins/plugin-service.js";
import { fixtureOrigin } from "./test-fixture-origin.js";
import { readGoogleMapsKey } from "./util/env.js";
import { parsePositiveInteger } from "./util/values.js";
import { getLogger } from "./observability/logger.js";
import { registerSecret, sanitize, redactText } from "./observability/redaction.js";
import { withContext, requestContext } from "./observability/context.js";
import { handleDiagnosticsRequest } from "./observability/http.js";
import { observeIncoming } from "./observability/incoming.js";
import { configureRemoteDiagnostics } from "./observability/remote.js";
import { createDiscoveryResponder, DISCOVERY_PORT } from "./distributed/discovery.js";
import { createRelayAnnouncer, createP4Relay } from "./discovery-relay.js";
import { releaseDistributedWorkerLeases } from "./distributed/tasks.js";
import { INTEGRATED_WORKER_NODE_ID } from "./distributed/workers.js";
import { isLocalOrigin, remoteRouteAllowed, sharingClosedResponse } from "./distributed/lan-sharing.js";
import { sendJson } from "./http/io.js";
import { findBundledRuntime } from "./python-runtime.js";

function generateDefaultPairingCode() {
  // Rejection sampling avoids the modulo bias that would make some digits
  // more likely than others.  Keep the result as text so leading zeroes are
  // part of the six-digit code.
  let code = "";
  while (code.length < 6) {
    for (const byte of randomBytes(32)) {
      if (byte >= 250) continue;
      code += String(byte % 10);
      if (code.length === 6) break;
    }
  }
  return code;
}

function isSixDigitPairingCode(value) {
  return typeof value === "string" && /^\d{6}$/.test(value.trim());
}

function normalizeControllerName(value) {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f-\u009f]/u.test(value)
    || !value.trim() || [...value.trim()].length > 80) {
    throw Object.assign(new Error("主控名称需要为 1 至 80 个字符，且不能包含控制字符。"), { status: 400 });
  }
  return value.trim();
}

// The collector API is part of the documented service surface used by the
// benchmark harness and the package tests; keep re-exporting it from here.
export { createAreaJobJournalWriter } from "./area/journal.js";
export { collectAreaMetadata } from "./area/gsv-collector.js";
export { sampleSpatialResults } from "./area/geo.js";

/**
 * The plugin host's `log(level, event, fields)` on the service's logger. Plugin
 * events become runtime events; each gateway request is a debug event, so
 * plugin traffic does not fill the persistent log.
 */
function pluginLog(logger) {
  const LEVELS = new Set(["debug", "info", "warn", "error"]);
  return (level, event, fields = {}) => {
    const name = String(event).toLowerCase().replace(/[^a-z0-9_.]/g, "_");
    const valid = /^[a-z][a-z0-9_.]+$/.test(name) ? name : "plugin.event";
    const mapped = valid === "egress.request" ? "debug" : LEVELS.has(level) ? level : level === "trace" ? "debug" : "info";
    void Promise.resolve(logger.recordEvent(mapped, valid.slice(0, 100), valid, fields)).catch(() => {});
  };
}

export function createServer(options = {}) {
  const logger = getLogger();
  const now = options.now ?? (() => Date.now());
  const isLoopback = options.isLoopbackRequest ?? isLoopbackRequest;
  const googleMapsKey = options.googleMapsKey ?? readGoogleMapsKey();
  const fetchImpl = options.fetchImpl ?? fetch;
  const areaMetadataConcurrency = normalizeAreaProbeConcurrency(
    options.areaMetadataConcurrency ?? parsePositiveInteger(process.env.AREA_METADATA_CONCURRENCY, 512), { min: 1, max: 512 });
  const areaMetadataInitialConcurrency = normalizeAreaProbeConcurrency(
    options.areaMetadataInitialConcurrency ?? parsePositiveInteger(process.env.AREA_METADATA_INITIAL_CONCURRENCY, 32),
    { min: 1, max: areaMetadataConcurrency });
  const areaMetadataSchedulerMode = normalizeAreaProbeSchedulerMode(options.areaMetadataSchedulerMode ?? process.env.AREA_METADATA_SCHEDULER_MODE);
  const areaMetadataFetchTimeoutMs = options.areaMetadataFetchTimeoutMs ?? parsePositiveInteger(process.env.AREA_METADATA_FETCH_TIMEOUT_MS, 6_000);
  const areaMetadataSearchMode = normalizeAreaSearchMode(options.areaMetadataSearchMode ?? process.env.AREA_METADATA_SEARCH_MODE ?? "geophoto");
  const areaTileCheckpointDir = String(options.areaTileCheckpointDir ?? process.env.AREA_TILE_CHECKPOINT_DIR ?? "").trim();
  const areaTileCheckpointMaxPartialResultBytes = options.areaTileCheckpointMaxPartialResultBytes
    ?? parsePositiveInteger(process.env.AREA_TILE_PARTIAL_RESULT_MAX_BYTES, DEFAULT_AREA_TILE_PARTIAL_RESULT_MAX_BYTES);
  const areaTileCheckpointStore = options.areaTileCheckpointStore
    ?? (areaTileCheckpointDir
      ? createAreaTileCheckpointStore({
        rootDir: areaTileCheckpointDir,
        now,
        maxPartialResultBytes: areaTileCheckpointMaxPartialResultBytes,
      })
      : null);
  const startedAtMillis = options.startedAtMillis ?? now();
  const runtimeIdentity = { instanceId: process.env.PANOON_RUNTIME_INSTANCE_ID ?? randomUUID(), pid: process.pid,
    ownerPid: Number(process.env.PANOON_OWNER_PID) || null, ownerExecutable: process.env.PANOON_OWNER_EXECUTABLE ?? null, protocolVersion: 2 };
  const shutdownToken = String(options.shutdownToken ?? process.env.PANOON_SHUTDOWN_TOKEN ?? "");
  registerSecret(shutdownToken);
  const onRuntimeShutdown = options.onRuntimeShutdown;
  let shutdownRequested = false;
  const buildId = options.buildId ?? process.env.PANOON_SERVER_BUILD_ID ?? "dev";
  const areaJobs = options.areaJobs ?? new Map();
  const areaJobStateFile = String(options.areaJobStateFile ?? process.env.PANOON_AREA_JOB_STATE_FILE
    ?? join(process.env.LOCALAPPDATA ?? homedir(), "PanoOn", "service", "area-jobs.json")).trim();
  if (!areaJobStateFile) throw new Error("区域任务需要配置状态文件。");
  const distributedWorkers = options.distributedWorkers ?? new Map();
  const distributedJobs = options.distributedJobs ?? new Map();
  const distributedStateFile = String(options.distributedStateFile ?? process.env.PANOON_DISTRIBUTED_STATE_FILE
    ?? (areaJobStateFile ? join(dirname(areaJobStateFile), "distributed-jobs.json") : ""));
  const distributedStore = createDistributedSessionStore(distributedStateFile, distributedJobs, distributedWorkers,
    (error) => process.stderr.write(`PanoOn DISTRIBUTED_CHECKPOINT_FAILED: ${redactText(error.message)}\n`));
  const distributedInputDir = String(options.distributedInputDir ?? (distributedStateFile
    ? join(dirname(distributedStateFile), "distributed-inputs") : join(process.cwd(), ".panoon-distributed-inputs")));
  const distributedTasks = options.distributedTasks ?? [];
  configureRemoteDiagnostics(distributedWorkers, distributedJobs, distributedTasks);
  const credentialsFile = join(dirname(areaJobStateFile), "controller-credentials.json");
  const savedCredentials = existsSync(credentialsFile) ? JSON.parse(readFileSync(credentialsFile, "utf8")) : {};
  let distributedPairingCode = options.distributedPairingCode ?? process.env.PANOON_WORKER_PAIRING_CODE;
  if (distributedPairingCode === undefined) {
    // A fresh process is the safe migration boundary: an old controller keeps
    // serving its old code until it exits, while the next start gets a new
    // six-digit code written below. Explicit CLI/env codes remain supported
    // for backwards compatibility and are never rewritten here.
    const savedPairingCode = typeof savedCredentials.pairingCode === "string"
      ? savedCredentials.pairingCode.trim()
      : "";
    distributedPairingCode = isSixDigitPairingCode(savedPairingCode)
      ? savedPairingCode
      : generateDefaultPairingCode();
  }
  if (typeof distributedPairingCode !== "string" || !/^[A-Za-z0-9_-]{4,64}$/.test(distributedPairingCode)) {
    throw new Error("控制服务配对码必须为 4 至 64 个英文字母、数字、连字符或下划线。");
  }
  registerSecret(distributedPairingCode);
  // Controller identity is independent of its current IP, runtime instance and
  // pairing code. Saved pairings can rediscover the same host after DHCP changes.
  const controllerId = options.controllerId ?? savedCredentials.controllerId ?? process.env.PANOON_CONTROLLER_DEVICE_ID ?? randomUUID();
  let controllerName = "PanoOne Controller";
  if (options.controllerName !== undefined) controllerName = normalizeControllerName(options.controllerName);
  else if (process.env.PANOON_CONTROLLER_NAME !== undefined) controllerName = normalizeControllerName(process.env.PANOON_CONTROLLER_NAME);
  else if (savedCredentials.controllerName !== undefined) {
    try { controllerName = normalizeControllerName(savedCredentials.controllerName); } catch { /* Migrate invalid legacy names to the product default. */ }
  }
  const persistControllerCredentials = (name) => {
    const credentials = { ...savedCredentials, controllerId, pairingCode: distributedPairingCode, controllerName: name };
    mkdirSync(dirname(credentialsFile), { recursive: true });
    const temporary = `${credentialsFile}.${process.pid}.${randomUUID()}.part`;
    writeFileSync(temporary, JSON.stringify(credentials), { mode: 0o600, flush: true });
    renameSync(temporary, credentialsFile);
    Object.assign(savedCredentials, credentials);
  };
  // An explicitly supplied code is authoritative for this new process.  It
  // is persisted so a restart keeps the code shown by the desktop UI, while
  // a currently running process is never mutated in place.
  if (savedCredentials.controllerId !== controllerId || savedCredentials.pairingCode !== distributedPairingCode || savedCredentials.controllerName !== controllerName) {
    persistControllerCredentials(controllerName);
  }
  let discovery = null;
  let discoveryStatus = { status: options.lanDiscovery ? "starting" : "disabled", port: options.discoveryPort ?? DISCOVERY_PORT, errorCode: null };
  const controllerIdentity = { id: controllerId, instanceId: runtimeIdentity.instanceId, name: controllerName,
    discovery: { ...discoveryStatus, status: options.lanSharingEnabled === true ? discoveryStatus.status : "closed" } };
  // The service is also used for private, local downloads. It never implicitly
  // opens a LAN room just because a background feature starts the service.
  const lanSharing = { enabled: options.lanSharingEnabled === true, changedAtMillis: now() };
  runtimeIdentity.lanSharingEnabled = lanSharing.enabled;
  let relayAnnouncer = createRelayAnnouncer({
    controllerId,
    controllerName,
    protocolVersion: "p3.2",
    httpPort: Number(process.env.PORT ?? 8787),
    pairingCode: distributedPairingCode,
    deviceId: process.env.PANOON_CONTROLLER_DEVICE_ID,
    fingerprint: process.env.PANOON_CONTROLLER_DEVICE_FINGERPRINT,
    publicKey: process.env.PANOON_CONTROLLER_DEVICE_PUBLIC_KEY,
    privateKey: process.env.PANOON_CONTROLLER_DEVICE_PRIVATE_KEY,
  });
  if (lanSharing.enabled) relayAnnouncer?.setEnabled(true);
  const setControllerName = (value) => {
    const name = normalizeControllerName(value);
    if (controllerIdentity.name === name) return;
    // Save first: an unwritable identity file must not publish an unsaved name.
    persistControllerCredentials(name);
    controllerIdentity.name = name;
    relayAnnouncer?.setControllerName(name);
  };
  const setLanSharingEnabled = (enabled) => {
    if (lanSharing.enabled === enabled) return;
    lanSharing.enabled = enabled;
    lanSharing.changedAtMillis = now();
    runtimeIdentity.lanSharingEnabled = enabled;
    relayAnnouncer?.setEnabled(enabled);
    if (!enabled) {
      for (const worker of distributedWorkers.values()) {
        if (worker.transportScope !== "lan") continue;
        releaseDistributedWorkerLeases(distributedJobs, distributedTasks, worker.nodeId, now());
        worker.leftAtMillis = now();
        worker.state = "offline";
        worker.current = null;
        worker.currents = [];
        worker.nodeToken = randomBytes(24).toString("hex");
      }
      distributedStore.persist(true);
    }
    controllerIdentity.discovery = { ...discoveryStatus, status: enabled ? discoveryStatus.status : "closed" };
  };
  registerSecret(googleMapsKey);
  const spawnImpl = options.spawnImpl ?? spawn;
  const configuredWorkerBinary = String(options.workerBinaryPath ?? process.env.PANOON_WORKER_BINARY ?? "").trim();
  const hasRestoredDownloads = [...distributedJobs.values()].some((job) => ["queued", "running", "pausing"].includes(job.state));
  const integratedWorker = {
    process: null, options: null, autoRestart: hasRestoredDownloads,
    lastOptions: {
      nodeName: "PanoOn Local Worker",
      workers: distributedWorkers.get(INTEGRATED_WORKER_NODE_ID)?.capacity?.maxWorkers ?? 8,
    },
  };
  let nextAreaJobSequence = 1;
  let nextDistributedWorkerSequence = 1;
  let nextDistributedJobSequence = 1;
  let nextDistributedTaskSequence = 1;


  const areaRuntimeOptions = {
    areaJobs,
    googleMapsKey,
    fetchImpl,
    now,
    concurrency: areaMetadataConcurrency,
    initialConcurrency: areaMetadataInitialConcurrency,
    schedulerMode: areaMetadataSchedulerMode,
    fetchTimeoutMs: areaMetadataFetchTimeoutMs,
    searchMode: areaMetadataSearchMode,
    legacyRequestIntervalMs: options.legacyRequestIntervalMs ?? Number(process.env.AREA_LEGACY_REQUEST_INTERVAL_MS ?? 150),
    planningMemoryBudgetBytes: options.areaPlanningMemoryBudgetBytes,
    stallMillis: options.areaCollectionStallMillis ?? parsePositiveInteger(process.env.AREA_COLLECTION_STALL_MS, 900_000),
    planningStallMillis: options.areaPlanningStallMillis ?? parsePositiveInteger(process.env.AREA_PLANNING_STALL_MS, 900_000),
    retryBaseMillis: options.areaCollectionRetryBaseMillis ?? parsePositiveInteger(process.env.AREA_COLLECTION_RETRY_BASE_MS, 30_000),
    cancelGraceMillis: options.areaCancelGraceMillis ?? parsePositiveInteger(process.env.AREA_CANCEL_GRACE_MS, 10_000),
    exitConfirmMillis: options.areaExitConfirmMillis ?? parsePositiveInteger(process.env.AREA_EXIT_CONFIRM_MS, 5_000),
  };
  const areaManager = createAreaJobManager({ areaJobs, stateFile: areaJobStateFile, now, runtimeOptions: areaRuntimeOptions });
  const metadataManager = createMetadataManager({ taskStateDir: join(dirname(areaJobStateFile), "metadata-tasks") });
  const { areaQueue, enqueueAreaJob, refreshAreaQueue, scheduleAreaQueue, persistAreaQueue } = areaManager;

  // Kernel API v2 (design §5.5): tokens rotate at every start; /v1 is unchanged.
  // Operation modules and workers inherit this process's environment, so the
  // desktop shell's token is taken out of it.
  const takeDesktopToken = () => {
    const token = process.env.PANOONE_KERNEL_TOKEN;
    delete process.env.PANOONE_KERNEL_TOKEN;
    return token;
  };
  const desktopCredentialBroker = (() => {
    const encoded = process.env.PANOONE_DESKTOP_CREDENTIAL_BROKER;
    delete process.env.PANOONE_DESKTOP_CREDENTIAL_BROKER;
    if (!encoded) return null;
    let configuration;
    try { configuration = JSON.parse(encoded); }
    catch { throw new Error("Invalid desktop credential broker"); }
    const { port, token } = configuration ?? {};
    if (!Number.isInteger(port) || port < 1 || port > 65535
        || typeof token !== "string" || !/^pko_credential_[A-Za-z0-9_-]{43}$/.test(token)) {
      throw new Error("Invalid desktop credential broker");
    }
    registerSecret(token);
    return { port, token };
  })();
  const kernel = options.kernel ?? createKernelService({
    // The service process (startService) keeps approvals and token files in the
    // user's kernel directory; an embedded or test server keeps them in memory.
    kernelDir: options.kernelDir ?? (process.env.PANOONE_KERNEL_DIR || (options.persistKernel ? defaultKernelDir() : null)),
    configDir: options.configDir,
    desktopToken: options.desktopToken ?? takeDesktopToken(),
    registerSecret,
    now,
  });
  // Community plugins install into the user's plugin directory (design §16.2).
  const pluginsDir = options.pluginsDir ?? (process.env.PANOONE_PLUGINS_DIR || (options.persistKernel ? defaultPluginsDir() : null));
  const pluginInstaller = options.pluginInstaller ?? (pluginsDir ? new PluginInstaller({ dir: pluginsDir }) : null);
  // Python plugins run on PANOONE_PYTHON, else the bundled CPython, else `python` on PATH.
  const pluginPython = process.env.PANOONE_PYTHON || findBundledRuntime()?.python;
  // First-party plugins ship in the repository's plugins/ folder (M2 prototype: not yet in the installer).
  const bundledPluginsDir = options.bundledPluginsDir ?? (process.env.PANOONE_BUNDLED_PLUGINS_DIR || fileURLToPath(new URL("../plugins", import.meta.url)));
  // The installed plugins run under the plugin host, with their scoped folders in the plugin directory (design §7.3).
  const pluginService = options.pluginService ?? (pluginInstaller && pluginsDir ? new PluginService({
    installer: pluginInstaller,
    bundledDir: bundledPluginsDir,
    stateDir: pluginsDir,
    configDir: kernel.configDir ?? null,
    runtimes: { node: process.execPath, ...(pluginPython ? { python: pluginPython } : {}) },
    network: { inheritEnvironment: true },
    fixtureOrigin: fixtureOrigin(),
    desktopCredentialBroker,
    log: pluginLog(logger),
  }) : null);
  void pluginService?.start();
  const autoRemote = pluginService && kernel.kernelDir ? createAutoRemote({ directory: kernel.kernelDir, plugins: pluginService }) : null;
  // Area jobs (/v1/area) collect in the GSV source plugin when the service runs plugins (M5),
  // except while a Google Maps API key is configured, which the plugin does not take yet.
  areaRuntimeOptions.areaSource = pluginService && !googleMapsKey ? { plugins: pluginService, namespace: "gsv" } : null;
  const acquisitions = options.acquisitionManager ?? (pluginService
    ? createProjectAcquisitionManager({
      metadata: metadataManager, plugins: pluginService, autoRemote,
      workerBinary: () => resolveIntegratedWorkerBinary(configuredWorkerBinary),
      nodeController: () => startNodes(),
      stateFile: options.acquisitionStateFile
        ?? (kernel.kernelDir ? join(dirname(areaJobStateFile), "acquisitions.json") : null),
    })
    : null);
  let nodeListener;
  let nodeDiscovery;
  let pairingInfo;
  let stoppingNodes = false;
  const p4RelayBase = options.nodeP4RelayBase ?? process.env.PANOONE_NODE_P4_RELAY_BASE;
  const p4AdvertiseOrigins = options.nodeP4AdvertiseOrigins
    ?? process.env.PANOONE_NODE_P4_ADVERTISE_ORIGINS?.split(",").map((origin) => origin.trim()).filter(Boolean);
  const p4Relay = createP4Relay(p4RelayBase, p4AdvertiseOrigins);
  let pairingOperation = Promise.resolve();
  const pairInOrder = (operation) => {
    const next = pairingOperation.then(operation);
    pairingOperation = next.catch(() => {});
    return next;
  };
  const startNodes = () => nodeListener ??= startNodeP4Pairing({
    workerBinary: resolveIntegratedWorkerBinary(configuredWorkerBinary),
    stateDir: kernel.kernelDir ? join(kernel.kernelDir, "nodes-p4") : undefined,
    host: options.nodeP4Host ?? process.env.PANOONE_NODE_P4_HOST ?? "127.0.0.1",
    port: options.nodeP4Port ?? Number(process.env.PANOONE_NODE_P4_PORT ?? 0),
    now,
  }).then((listener) => {
    const { address, port } = listener.address;
    nodeDiscovery = { address, port, controllerId: listener.controllerId };
    return listener;
  }).catch((error) => {
    nodeListener = undefined;
    throw error;
  });
  const nodePairing = {
    open: () => pairInOrder(async () => {
      if (stoppingNodes) throw Object.assign(new Error("the controller is shutting down"), { status: 503, code: "pairing_unavailable" });
      const fixedCode = options.nodeP4PairingCode ?? process.env.PANOONE_WORKER_PAIRING_CODE;
      if (fixedCode !== undefined && (typeof fixedCode !== "string" || [...fixedCode].length < 6 || [...fixedCode].length > 64)) {
        throw Object.assign(new Error("PANOONE_WORKER_PAIRING_CODE must contain 6 to 64 characters"), { status: 400, code: "invalid_pairing_code" });
      }
      if (fixedCode === distributedPairingCode) {
        throw Object.assign(new Error("PANOONE_WORKER_PAIRING_CODE must differ from the legacy controller code"), { status: 400, code: "pairing_code_reused" });
      }
      let p4Code = fixedCode ?? generateDefaultPairingCode();
      while (p4Code === distributedPairingCode) p4Code = generateDefaultPairingCode();
      const listener = await startNodes();
      if (stoppingNodes) throw Object.assign(new Error("the controller is shutting down"), { status: 503, code: "pairing_unavailable" });
      const { code, rendezvousId } = await listener.open(p4Code);
      registerSecret(code);
      registerSecret(rendezvousId);
      const info = { open: true, code, rendezvousId, fingerprint: listener.fingerprint,
        controllerId: listener.controllerId, address: listener.address.address, port: listener.address.port };
      pairingInfo = info;
      if (p4Relay) info.relayRegistered = await p4Relay.register({ ...info, name: controllerIdentity.name });
      const join = new URL("panoone://join");
      join.searchParams.set("fp", listener.fingerprint);
      if (info.relayRegistered) {
        join.searchParams.set("relay", p4RelayBase);
        join.searchParams.set("rendezvousId", rendezvousId);
        join.searchParams.set("controllerId", listener.controllerId);
      } else {
        const { address, port } = info;
        const host = address.includes(":") ? `[${address}]` : address;
        const origin = p4AdvertiseOrigins?.[0]
          ?? (["0.0.0.0", "::"].includes(address) ? undefined : `https://${host}:${port}`);
        if (!origin || !URL.canParse(origin)) return info;
        const advertised = new URL(origin);
        if (advertised.protocol !== "https:" || advertised.username || advertised.password
          || advertised.pathname !== "/" || advertised.search || advertised.hash) return info;
        const { hostname } = advertised;
        info.localOnly = hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);
        join.searchParams.set("origin", origin);
      }
      info.joinUrl = join.toString();
      return info;
    }),
    status: () => pairInOrder(async () => {
      if (!pairingInfo) return { open: false };
      const { remainingMs } = await (await nodeListener).windowStatus();
      if (remainingMs === null) {
        pairingInfo = undefined;
        return { open: false };
      }
      return { ...pairingInfo, remainingMs };
    }),
    closeWindow: () => pairInOrder(async () => {
      if (nodeListener) await (await nodeListener).closeWindow();
      pairingInfo = undefined;
      await p4Relay?.close();
    }),
    async listExecutors() {
      return nodeListener ? (await nodeListener).listExecutors() : [];
    },
    async setDirective(nodeId, directive) {
      return Boolean(nodeListener && (await nodeListener).setDirective(nodeId, directive));
    },
  };
  const mapillaryCredentials = mapillaryCredentialStore(desktopCredentialBroker);
  const kernelApi = createKernelApi({
    kernel,
    installer: pluginInstaller,
    plugins: pluginService, autoRemote,
    metadata: metadataManager,
    acquisitions,
    nodePairing,
    credentials: new Map([["mapillary/accessToken", mapillaryCredentials]]),
    allowedOrigins: serviceAllowedOrigins(),
    version: options.buildId ?? process.env.PANOON_SERVER_BUILD_ID ?? "dev",
    corsHeaders: (response) => response.panoonCorsHeaders ?? {},
  });

  const handler = createRequestHandler({
    kernelApi, autoRemote,
    metadataManager,
    submitMapillaryScan: createMapillaryScanSubmitter({ plugins: pluginService, credentials: mapillaryCredentials, metadata: metadataManager }),
    desktopRegistry: createDesktopFlowRegistry(),
    logger,
    runtimeIdentity,
    getAreaStateError: areaManager.getPersistenceError,
    checkRestoredExecutions: areaManager.checkRestoredExecutions,
    getAreaJobSnapshot: areaManager.getAreaJobSnapshot,
    resumeAreaJob: areaManager.resumeAreaJob,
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
    requestAreaCancellation: areaManager.requestAreaCancellation,
    cancelAreaRequest: areaManager.cancelAreaRequest,
    cancelledRequests: areaManager.cancelledRequests,
    nextAreaJobId: () => `area_${now().toString(36)}_${nextAreaJobSequence++}`,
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
    nextWorkerId: () => `node_${now().toString(36)}_${nextDistributedWorkerSequence++}`,
    nextJobId: () => `dist_${now().toString(36)}_${nextDistributedJobSequence++}`,
    nextTaskId: () => `task_${now().toString(36)}_${String(nextDistributedTaskSequence++).padStart(6, "0")}`,
    spawnImpl,
    configuredWorkerBinary,
    integratedWorker,
    servicePort: Number(process.env.PORT ?? 8787),
    isLoopback,
    getActiveAreaJobId: areaManager.getActiveAreaJobId,
  });
  const service = http.createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      if (isLoopback(request) && !isLocalOrigin(request)) return sendJson(response, 403, {
        error: pathname === "/v1/distributed/local-pairing" ? "local_pairing_origin_forbidden" : "local_origin_required",
      });
      if (!isLoopback(request)) {
        if (!remoteRouteAllowed(pathname, request.method)) return sendJson(response, 403, {
          error: pathname === "/v1/distributed/local-pairing" ? "local_pairing_requires_loopback" : "controller_local_only",
        });
        if (!["/health", "/version"].includes(pathname) && !lanSharing.enabled) {
          const closed = sharingClosedResponse();
          return sendJson(response, closed.status, closed.body);
        }
      }
      if (request.url === "/v1/runtime/shutdown") {
        response.setHeader("cache-control", "no-store");
        if (!shutdownToken || typeof onRuntimeShutdown !== "function") { response.writeHead(404); response.end(); return; }
        if (request.method !== "POST") { response.writeHead(405, { allow: "POST" }); response.end(); return; }
        const supplied = request.headers["x-panoon-shutdown-token"];
        const expected = Buffer.from(shutdownToken);
        const received = typeof supplied === "string" ? Buffer.from(supplied) : Buffer.alloc(0);
        if (!isLoopback(request) || request.headers["x-panoon-runtime-instance"] !== runtimeIdentity.instanceId
          || expected.length !== received.length || !timingSafeEqual(expected, received)) { response.writeHead(403); response.end(); return; }
        // Only the native owner receives the private token. Reply before draining
        // checkpoints so the caller can wait without holding an HTTP connection.
        if (!shutdownRequested) {
          shutdownRequested = true;
          response.once("finish", () => { void Promise.resolve().then(onRuntimeShutdown).catch(error => {
            process.stderr.write(`PanoOn SERVICE_SHUTDOWN_FAILED: ${redactText(error?.message ?? error)}\n`);
          }); });
        }
        response.writeHead(202, { "content-type": "application/json" }); response.end('{"accepted":true}'); return;
      }
      await logger.ready;
      const context = requestContext(request);
      await withContext(context, () => observeIncoming(request, response, logger, async () => {
        if (await handleDiagnosticsRequest(request, response, logger, distributedPairingCode)) return;
        await handler(request, response);
      }));
    } catch (error) {
      const event = await logger.recordCritical("network.request.failed", "控制服务请求失败", error, "HTTP_REQUEST_FAILED");
      if (response.headersSent) { response.destroy(); return; }
      response.writeHead(error.statusCode ?? 500, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ error: "request_failed", incidentId: event.error.incidentId }));
    }
  });
  service.on("listening", () => {
    if (!options.lanDiscovery) return;
    discovery = createDiscoveryResponder({
      getP4(remoteAddress) {
        if (!nodeDiscovery || stoppingNodes) return undefined;
        const { address, port, controllerId } = nodeDiscovery;
        if ((address.startsWith("127.") || address === "::1") && !remoteAddress.startsWith("127.")) return undefined;
        return { controllerId, port };
      },
      pairingCode: distributedPairingCode,
      controllerId,
      getName: () => controllerIdentity.name,
      getPort: () => service.address()?.port,
      isEnabled: () => lanSharing.enabled,
      port: options.discoveryPort ?? DISCOVERY_PORT,
      address: options.discoveryAddress ?? "0.0.0.0",
      onStatus: (status) => {
        discoveryStatus = status;
        controllerIdentity.discovery = { ...status, status: lanSharing.enabled ? status.status : "closed" };
      },
      now,
    });
  });
  service.shutdownAreaJobs = areaManager.shutdownAreaJobs;
  service.shutdownMetadataJobs = metadataManager.shutdown;
  service.shutdownAcquisitionJobs = () => acquisitions?.shutdown() ?? Promise.resolve();
  service.shutdownPlugins = async () => { await autoRemote?.close(); await pluginService?.shutdown(); };
  const close = service.close;
  service.close = function (callback) {
    discovery?.close();
    discovery = null;
    relayAnnouncer?.close();
    relayAnnouncer = null;
    stoppingNodes = true;
    const nodesStopped = pairingOperation.then(async () => {
      await p4Relay?.close();
      if (nodeListener) await (await nodeListener).close();
    });
    const stopped = Promise.all([service.shutdownAcquisitionJobs(), nodesStopped]).then(() => metadataManager.shutdown());
    void stopped.catch(error => console.error(redactText(error.message)));
    return close.call(this, error => {
      void Promise.all([stopped, mapillaryCredentials.close()]).then(() => callback?.(error), stopError => {
        if (callback) callback(stopError);
      });
    });
  };
  service.on("close", () => { void metadataManager.shutdown().catch(error => console.error(redactText(error.message))); });
  service.on("listening", () => {
    const address = service.address();
    if (!address || typeof address !== "object") return;
    try {
      kernel.writeTokenFiles(address.port);
    } catch (error) {
      console.error(redactText(`Could not write the Kernel API token files: ${error.message}`));
    }
  });
  service.on("close", () => {
    kernelApi.close();
    kernel.removeTokenFiles();
    void service.shutdownPlugins().catch((error) => console.error(redactText(error?.message ?? error)));
  });
  service.on("close", () => { void areaManager.shutdownAreaJobs().catch((error) => console.error(redactText(error?.message ?? error))); });
  return service;
}

export function startService() {
  const logger = getLogger();
  let service;
  let shutdownPromise;
  const shutdown = () => shutdownPromise ??= (async () => {
    await service.shutdownAreaJobs();
    await service.shutdownAcquisitionJobs();
    await service.shutdownPlugins();
    service.closeAllConnections();
    await new Promise((resolve, reject) => service.close((error) => error ? reject(error) : resolve()));
    await logger.close({ deferReports: true });
  })();
  const reportStartupError = (details) => {
    if (process.env.PANOON_STARTUP_ERROR_FILE) writeFileSync(process.env.PANOON_STARTUP_ERROR_FILE,
      JSON.stringify(sanitize(details)), { encoding: "utf8", flush: true });
  };
  try {
    service = createServer({ onRuntimeShutdown: shutdown, lanDiscovery: process.env.PANOON_LAN_DISCOVERY !== "0", persistKernel: true });
  } catch (error) {
    reportStartupError({ message: error.message, code: error.code, stateFile: error.stateFile });
    throw error;
  }
  const port = Number(process.env.PORT ?? 8787);
  // Another program holding the port is an expected startup outcome, not a
  // crash: the supervisor reads this report and starts on a free port.
  service.once("error", (error) => {
    if (service.listening || !["EADDRINUSE", "EACCES"].includes(error?.code)) throw error;
    reportStartupError({ message: error.message, code: error.code, port });
    console.error(redactText(`PanoOn local service could not listen on port ${port}: ${error.code}`));
    process.exitCode = 1;
    const closed = logger.close({ deferReports: true }).catch(() => {});
    const waited = new Promise((resolve) => { setTimeout(resolve, 2_000).unref(); });
    void Promise.race([closed, waited]).finally(() => process.exit(1));
  });
  service.listen(port, "0.0.0.0", () => {
    console.log(`PanoOn local service listening on ${port}`);
  });
  process.once("SIGTERM", () => { void shutdown(); });
  process.once("SIGINT", () => { void shutdown(); });
}
