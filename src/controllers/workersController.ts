import type { PairedControllerSetup, WorkerNodeMode, WorkerStorageMode } from "../lib/appStorage";
import type { ControllerPortFallback } from "../lib/controllerPort";

export type WorkersStorageValidation = {
  path: string;
  exists: boolean;
  isDir: boolean;
  writable: boolean;
  mode: string;
  message: string;
};

export type WorkersSnapshot = {
  nodeId: string;
  name: string;
  version: string;
  state: string;
  pauseRequested: boolean;
  controlUpdatedAtMillis: number;
  online: boolean;
  heartbeatAgeMillis: number;
  registeredAtMillis?: number;
  capacity: {
    maxWorkers: number;
    maxBytesPerSecond?: number | null;
  };
  current?: {
    jobId: string;
    taskId: string;
    panoid: string;
  } | null;
  currents?: Array<{
    jobId: string;
    taskId: string;
    panoid: string;
  }>;
  activeTasks?: number;
  /** Connection lifecycle details reported by the controller. Older controllers omit this. */
  connection?: {
    status?: "online" | "offline" | "left" | string;
    heartbeatAgeMillis?: number;
    lastSeenMillis?: number;
    staleAfterMillis?: number;
  };
  metrics: {
    bytesPerSecond: number;
    imagesPerMinute: number;
    success: number;
    failed: number;
    lastHeartbeatMillis: number;
    totalBytes?: number;
    bytesCompleted?: number;
    downloadedBytes?: number;
    uploadedBytes?: number;
    downloadBytesPerSecond?: number;
    uploadBytesPerSecond?: number;
    activeBytesPerSecond?: number;
  };
};

export type DistributedWorkersResponse = {
  workers: WorkersSnapshot[];
  summary: {
    total: number;
    online: number;
    running: number;
    paused: number;
  };
  compatibility?: {
    workerControl?: {
      pauseResume: boolean;
      pauseMode: string;
    };
  };
  serverTimeMillis: number;
};

export type DistributedJobSnapshot = {
  nodes?: Array<{ nodeId: string; total: number; completed: number; failed: number; running: number; pending: number }>;
  jobId: string;
  state: string;
  pauseReason?: string;
  previewImagePath?: string;
  progress: {
    total: number;
    queued: number;
    leased: number;
    completed: number;
    failed: number;
    cancelled: number;
    skippedExisting?: number;
    percent: number;
    rateBytesPerSecond?: number;
    imagesPerMinute?: number;
    etaMillis?: number | null;
    bytesCompleted?: number;
    bytesTotal?: number | null;
  };
  serverTimeMillis: number;
};

export type DistributedWorkerControlResponse = {
  changed: boolean;
  worker: Omit<WorkersSnapshot, "online" | "heartbeatAgeMillis">;
  controller: {
    action: string;
    retryAfterMillis: number;
  };
  serverTimeMillis: number;
};

export type WorkersSetupState = {
  nodeMode: WorkerNodeMode;
  controllerUrl: string;
  controllerPort: number;
  pairingCode: string;
  controllerName: string;
  nodeName: string;
  maxWorkers: number;
  proxyPort: number | null;
  storageMode: WorkerStorageMode;
  outputDir: string;
  /** Saved remote controllers (URL + pairing code) offered on the download page and the node page. */
  pairedControllers: PairedControllerSetup[];
  storageValidation: WorkersStorageValidation | null;
};

export type WorkersRuntimeSnapshot = {
  distributedWorkers: DistributedWorkersResponse | null;
  nodeRuntime: NodeRuntimeStatus | null;
  channel: ChannelMeasurement | null;
  busy: boolean;
  controlNodeId: string | null;
};

export type WorkersRuntimeStoreListener = () => void;

export type WorkersRuntimeStore = {
  getSnapshot(): WorkersRuntimeSnapshot;
  getBusySnapshot(): boolean;
  subscribe(listener: WorkersRuntimeStoreListener): () => void;
  update(updater: (snapshot: WorkersRuntimeSnapshot) => WorkersRuntimeSnapshot): boolean;
};

export type WorkersSetupPatch = Partial<Pick<
  WorkersSetupState,
  "nodeMode" | "controllerUrl" | "controllerPort" | "pairingCode" | "controllerName" | "nodeName" | "maxWorkers" | "proxyPort" | "storageMode" | "outputDir" | "pairedControllers"
>>;

/** One managed Worker child process owned by this device (runtime-level, N connections). */
export type WorkerRuntimeConnection = {
  serverUrl: string;
  nodeId?: string;
  controllerId?: string;
  connectionState?: string;
  lastError?: string | null;
  lastSeenMillis?: number | null;
  nodeName: string;
  pid: number;
  startedAtMillis: number;
  command: string;
};

export type NodeRuntimeStatus = {
  /** Explicitly opened LAN room; background service availability is separate. */
  lanSharingEnabled?: boolean;
  controllerRunning: boolean;
  controllerManaged: boolean;
  controllerPid: number | null;
  /** Where the controller listens; differs from the requested port after a move. */
  controllerPort?: number;
  /** Set when another program held the requested port and the controller moved. */
  portFallback?: ControllerPortFallback | null;
  controllerStartedAtMillis: number | null;
  controllerCommand: string;
  workerRunning: boolean;
  workerPid: number | null;
  workerStartedAtMillis: number | null;
  workerCommand: string;
  /** P5-S5/S7 runtime: one entry per active Worker connection (any controller URL). */
  workers: WorkerRuntimeConnection[];
  lanUrls: string[];
};

export type ChannelMeasurement = {
  ok: boolean;
  controllerName: string;
  protocolVersion: string;
  latencyMs: number;
  bytesPerSecond: number;
  megabitsPerSecond: number;
  probeBytes: number;
};

export const WORKERS_POLL_INTERVAL_MS = 2_000;

export function createWorkersRuntimeStore(
  initialSnapshot: WorkersRuntimeSnapshot = {
    distributedWorkers: null,
    nodeRuntime: null,
    channel: null,
    busy: false,
    controlNodeId: null,
  },
): WorkersRuntimeStore {
  let snapshot = initialSnapshot;
  const listeners = new Set<WorkersRuntimeStoreListener>();
  const getSnapshot = () => snapshot;
  const getBusySnapshot = () => snapshot.busy;

  function subscribe(listener: WorkersRuntimeStoreListener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function update(updater: (current: WorkersRuntimeSnapshot) => WorkersRuntimeSnapshot) {
    const next = updater(snapshot);
    if (Object.is(next, snapshot)) return false;
    snapshot = next;
    listeners.forEach((listener) => listener());
    return true;
  }

  return { getSnapshot, getBusySnapshot, subscribe, update };
}

export const workersRuntimeStore = createWorkersRuntimeStore();

/**
 * Workers that were online in the previous response and are listed as offline in the next one.
 * Ignore intentional departures and workers missing after a controller restart.
 */
export function workersThatWentOffline(
  previous: DistributedWorkersResponse | null,
  next: DistributedWorkersResponse | null,
) {
  if (!previous || !next) return [];
  const wasOnline = new Set(previous.workers.filter((worker) => worker.online).map((worker) => worker.nodeId));
  return next.workers.filter((worker) => wasOnline.has(worker.nodeId) && !worker.online && worker.connection?.status !== "left");
}

export function updateWorkersSetup(state: WorkersSetupState, patch: WorkersSetupPatch): WorkersSetupState {
  const invalidatesStorage = Object.prototype.hasOwnProperty.call(patch, "storageMode")
    || Object.prototype.hasOwnProperty.call(patch, "outputDir");
  return {
    ...state,
    ...patch,
    ...(invalidatesStorage ? { storageValidation: null } : {}),
  };
}

export function applyDistributedWorkerControlResponse(
  state: WorkersRuntimeSnapshot,
  response: DistributedWorkerControlResponse,
): WorkersRuntimeSnapshot {
  if (!state.distributedWorkers) return state;
  const workers = state.distributedWorkers.workers.map((worker) => worker.nodeId === response.worker.nodeId
    ? { ...worker, ...response.worker }
    : worker);
  return {
    ...state,
    distributedWorkers: {
      ...state.distributedWorkers,
      workers,
      summary: {
        ...state.distributedWorkers.summary,
        running: workers.filter((worker) => worker.state === "running").length,
        paused: workers.filter((worker) => worker.pauseRequested).length,
      },
      serverTimeMillis: response.serverTimeMillis,
    },
  };
}
