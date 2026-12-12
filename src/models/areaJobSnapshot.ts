export type AreaPoint = { lat: number; lng: number };

export type AreaProbeDensity = {
  probeCount: number;
  estimatedCoverageTiles: number;
  warningMultiple: number;
  excessive: boolean;
};

type AreaJobState = "queued" | "running" | "cancelling" | "completed" | "cancelled" | "failed";
type AreaSchedulerState = "warming-up" | "steady" | "backing-off" | "draining" | "completed" | "cancelled" | "failed";

export type AreaJobSnapshot = {
  jobId: string;
  revision?: number;
  type: "area-metadata";
  state: AreaJobState;
  stage: string;
  createdAtMillis: number;
  startedAtMillis?: number | null;
  updatedAtMillis: number;
  finishedAtMillis?: number | null;
  queue?: {
    position: number | null;
    length: number;
    editable: boolean;
  };
  progress: {
    checkedLocations: number;
    totalLocations: number;
    uniquePanoIds: number;
    errorCount: number;
    requestsPerSecond: number;
    elapsedMillis: number;
    estimatedRemainingMillis?: number | null;
  };
  coverage: {
    strategy: string;
    probeSpacingMeters: number;
    concurrency: number;
    probeDensity?: AreaProbeDensity | null;
  };
  scheduler: {
    version: string;
    mode: string;
    state: AreaSchedulerState;
    activeConcurrency: number;
    targetConcurrency: number;
    initialConcurrency: number;
    minConcurrency: number;
    maxConcurrency: number;
    recentFailureRate: number;
    recentSampleCount: number;
    totalFailures: number;
    backoffRemainingMillis: number;
    plannedProbes: number;
    dispatchedProbes: number;
    completedProbes: number;
    remainingProbes: number;
    skippedProbes: number;
    stopRequested: boolean;
    stopReason?: string | null;
    updatedAtMillis: number;
  };
  result?: {
    outputPath?: string | null;
    partialPath?: string | null;
    previewLocations?: Array<{ panoId?: string; location?: AreaPoint; date?: unknown }>;
  };
  recentErrors: string[];
};

function isValidRevision(value: number | undefined): value is number {
  return Number.isSafeInteger(value) && (value ?? -1) >= 0;
}

export function selectActiveAreaJob(jobs: readonly AreaJobSnapshot[]) {
  return jobs.find((job) => job.state === "running" || job.state === "cancelling")
    ?? jobs.find((job) => job.state === "queued") ?? null;
}

export function retainUnchangedAreaJobSnapshot(
  current: AreaJobSnapshot | null,
  next: AreaJobSnapshot,
): AreaJobSnapshot {
  if (
    current
    && current.jobId === next.jobId
    && isValidRevision(current.revision)
    && isValidRevision(next.revision)
    && current.revision === next.revision
    && current.updatedAtMillis === next.updatedAtMillis
  ) return current;
  return next;
}

export type AreaJobStore = {
  getSnapshot(): AreaJobSnapshot | null;
  subscribe(listener: () => void): () => void;
  update(next: AreaJobSnapshot | null): AreaJobSnapshot | null;
};

export type AreaJobStoreWithQueue = AreaJobStore & {
  getQueueSnapshot(): readonly AreaJobSnapshot[];
  subscribeQueue(listener: () => void): () => void;
  updateQueue(next: AreaJobSnapshot[]): readonly AreaJobSnapshot[];
};

export function createAreaJobStore(initialSnapshot: AreaJobSnapshot | null = null): AreaJobStoreWithQueue {
  let snapshot = initialSnapshot;
  let queueSnapshot: readonly AreaJobSnapshot[] = [];
  const listeners = new Set<() => void>();
  const queueListeners = new Set<() => void>();

  const getSnapshot = () => snapshot;
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const update = (next: AreaJobSnapshot | null) => {
    const retained = next === null ? null : retainUnchangedAreaJobSnapshot(snapshot, next);
    if (Object.is(snapshot, retained)) return snapshot;
    snapshot = retained;
    for (const listener of listeners) listener();
    return snapshot;
  };
  const getQueueSnapshot = () => queueSnapshot;
  const subscribeQueue = (listener: () => void) => {
    queueListeners.add(listener);
    return () => queueListeners.delete(listener);
  };
  const updateQueue = (next: AreaJobSnapshot[]) => {
    const unchanged = queueSnapshot.length === next.length && queueSnapshot.every((job, index) => (
      job.jobId === next[index]?.jobId
      && job.revision === next[index]?.revision
      && job.updatedAtMillis === next[index]?.updatedAtMillis
      && job.state === next[index]?.state
      && job.queue?.position === next[index]?.queue?.position
      && job.queue?.length === next[index]?.queue?.length
    ));
    if (unchanged) return queueSnapshot;
    queueSnapshot = next;
    // Commit the queue before publishing its focused job so every subscriber
    // sees one consistent state. Adding a queued job must not replace progress.
    update(selectActiveAreaJob(next)
      ?? next.find((job) => job.jobId === snapshot?.jobId)
      ?? next[0] ?? null);
    for (const listener of queueListeners) listener();
    return queueSnapshot;
  };

  const store = { getSnapshot, subscribe, update } as unknown as AreaJobStoreWithQueue;
  Object.defineProperties(store, {
    getQueueSnapshot: { value: getQueueSnapshot },
    subscribeQueue: { value: subscribeQueue },
    updateQueue: { value: updateQueue },
  });
  return store;
}

export const areaJobStore = createAreaJobStore();
