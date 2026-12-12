export type JobStageProgress = {
  key: string;
  label: string;
  total: number;
  completed: number;
  failed: number;
  state: string;
};

export type JobSnapshot = {
  id: string;
  state: string;
  stage: string;
  stageProgress: JobStageProgress[];
  total: number;
  queued: number;
  completed: number;
  restoredCompleted: number;
  runCompleted: number;
  runSuccess: number;
  success: number;
  exists: number;
  failed: number;
  noStreetview: number;
  noMetadata: number;
  imagesPerMinute: number;
  bytesPerSecond: number;
  bytesWritten: number;
  inFlightWorkers: number;
  lastCancelCheckMillis?: number | null;
  cancellingStartedAtMillis?: number | null;
  startedAtMillis: number;
  finishedAtMillis?: number | null;
  outputDir: string;
  manifestPath?: string | null;
  failedListPath?: string | null;
  failedRetryPath?: string | null;
  previewImagePath?: string | null;
  depthMapPreviewPath?: string | null;
  recentErrors: string[];
};

const JOB_SNAPSHOT_REQUIRED_FIELDS = [
  "id",
  "state",
  "stage",
  "total",
  "queued",
  "completed",
  "restoredCompleted",
  "runCompleted",
  "runSuccess",
  "success",
  "exists",
  "failed",
  "noStreetview",
  "noMetadata",
  "imagesPerMinute",
  "bytesPerSecond",
  "bytesWritten",
  "inFlightWorkers",
  "startedAtMillis",
  "outputDir",
] as const satisfies readonly (keyof JobSnapshot)[];

const JOB_SNAPSHOT_NULLISH_FIELDS = [
  "lastCancelCheckMillis",
  "cancellingStartedAtMillis",
  "finishedAtMillis",
  "manifestPath",
  "failedListPath",
  "failedRetryPath",
  "previewImagePath",
  "depthMapPreviewPath",
] as const satisfies readonly (keyof JobSnapshot)[];

const JOB_STAGE_PROGRESS_FIELDS = [
  "key",
  "label",
  "total",
  "completed",
  "failed",
  "state",
] as const satisfies readonly (keyof JobStageProgress)[];

type AssertNever<T extends never> = T;
type ComparedJobSnapshotField = (typeof JOB_SNAPSHOT_REQUIRED_FIELDS)[number]
  | (typeof JOB_SNAPSHOT_NULLISH_FIELDS)[number]
  | "stageProgress"
  | "recentErrors";
type _JobSnapshotComparisonIsExhaustive = AssertNever<Exclude<keyof JobSnapshot, ComparedJobSnapshotField>>;
type _JobStageComparisonIsExhaustive = AssertNever<Exclude<keyof JobStageProgress, (typeof JOB_STAGE_PROGRESS_FIELDS)[number]>>;

function sameFields<T, K extends keyof T>(left: T, right: T, fields: readonly K[]) {
  for (const field of fields) {
    if (left[field] !== right[field]) return false;
  }
  return true;
}

function sameNullishFields<T, K extends keyof T>(left: T, right: T, fields: readonly K[]) {
  for (const field of fields) {
    if ((left[field] ?? null) !== (right[field] ?? null)) return false;
  }
  return true;
}

export function retainUnchangedJobSnapshot(current: JobSnapshot | null, next: JobSnapshot): JobSnapshot {
  if (!current || !sameFields(current, next, JOB_SNAPSHOT_REQUIRED_FIELDS)
    || !sameNullishFields(current, next, JOB_SNAPSHOT_NULLISH_FIELDS)
    || current.stageProgress.length !== next.stageProgress.length
    || current.recentErrors.length !== next.recentErrors.length) return next;
  for (let index = 0; index < current.stageProgress.length; index += 1) {
    if (!sameFields(current.stageProgress[index], next.stageProgress[index], JOB_STAGE_PROGRESS_FIELDS)) return next;
  }
  for (let index = 0; index < current.recentErrors.length; index += 1) {
    if (current.recentErrors[index] !== next.recentErrors[index]) return next;
  }
  return current;
}

export function calculateDownloadProgress(snapshot: Pick<JobSnapshot, "total" | "completed"> | null) {
  return !snapshot?.total ? 0 : (snapshot.completed / snapshot.total) * 100;
}

export function isActiveDownloadState(state: string) {
  return ["queued", "running", "pausing", "paused", "cancelling"].includes(state);
}

export type DownloadRuntimeStore = {
  getSnapshot(): JobSnapshot | null;
  getStateSnapshot(): string;
  getHasSnapshot(): boolean;
  getPreviewImagePathSnapshot(): string;
  getDepthMapPreviewPathSnapshot(): string;
  getManifestPathSnapshot(): string;
  subscribe(listener: () => void): () => void;
  update(next: JobSnapshot | null): JobSnapshot | null;
};

export function createDownloadRuntimeStore(initialSnapshot: JobSnapshot | null = null): DownloadRuntimeStore {
  let snapshot = initialSnapshot;
  const listeners = new Set<() => void>();

  const getSnapshot = () => snapshot;
  const getStateSnapshot = () => snapshot?.state ?? "";
  const getHasSnapshot = () => snapshot !== null;
  const getPreviewImagePathSnapshot = () => snapshot?.previewImagePath ?? "";
  const getDepthMapPreviewPathSnapshot = () => snapshot?.depthMapPreviewPath ?? "";
  const getManifestPathSnapshot = () => snapshot?.manifestPath ?? "";
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const update = (next: JobSnapshot | null) => {
    const retained = next === null ? null : retainUnchangedJobSnapshot(snapshot, next);
    if (Object.is(snapshot, retained)) return snapshot;
    snapshot = retained;
    for (const listener of listeners) listener();
    return snapshot;
  };

  return {
    getSnapshot,
    getStateSnapshot,
    getHasSnapshot,
    getPreviewImagePathSnapshot,
    getDepthMapPreviewPathSnapshot,
    getManifestPathSnapshot,
    subscribe,
    update,
  };
}
