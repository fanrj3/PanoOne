import type { JobSnapshot } from "../controllers/downloadController";
import { profileSettingsFromConfig, type ProfileKind, type ProfileSettings } from "../lib/profiles";

export const RECENT_TASK_SCHEMA_VERSION = 2;
export const MAX_RECENT_TASKS = 50;

export type RecentTaskProfileSummary = {
  id: string;
  name: string;
  description: string;
  kind: ProfileKind;
  settings: ProfileSettings;
};

type RecentTaskBase = {
  id: string;
  kind: "image" | "area";
  name?: string;
  /** A non-empty user rename locks the name against later snapshot upserts. */
  nameLocked?: boolean;
  startedAtMillis: number;
  updatedAtMillis: number;
  outputPath: string;
  manifestPath?: string | null;
  progress: number;
  profile?: RecentTaskProfileSummary;
};

export type LegacyRecentTaskSummary = RecentTaskBase & {
  schemaVersion?: 1;
  title: string;
  state: string;
  metrics: Array<{ label: string; value: string }>;
};

export type ImageRecentTaskSummary = RecentTaskBase & {
  schemaVersion: typeof RECENT_TASK_SCHEMA_VERSION;
  kind: "image";
  stateKey: string;
  statistics: {
    total: number;
    success: number;
    failed: number;
    bytesWritten: number;
  };
};

export type AreaRecentTaskSummary = RecentTaskBase & {
  schemaVersion: typeof RECENT_TASK_SCHEMA_VERSION;
  kind: "area";
  stateKey: string;
  statistics: {
    checkedLocations: number;
    totalLocations: number;
    uniquePanoIds: number;
    errorCount: number;
  };
};

export type CanonicalRecentTaskSummary = ImageRecentTaskSummary | AreaRecentTaskSummary;
export type RecentTaskSummary = LegacyRecentTaskSummary | CanonicalRecentTaskSummary;

export type AreaActivitySnapshot = {
  jobId: string;
  state: string;
  stage: string;
  checkedLocations: number;
  totalLocations: number;
  uniquePanoIds: number;
  errorCount: number;
  requestsPerSecond: number;
  outputPath?: string;
  updatedAtMillis: number;
};

export function createImageRecentTask(
  snapshot: JobSnapshot,
  progress: number,
  profile: RecentTaskProfileSummary | undefined,
  now = Date.now(),
  name?: string,
): ImageRecentTaskSummary {
  return {
    schemaVersion: RECENT_TASK_SCHEMA_VERSION,
    id: snapshot.id,
    kind: "image",
    ...(name?.trim() ? { name: name.trim() } : {}),
    stateKey: snapshot.state,
    startedAtMillis: snapshot.startedAtMillis || now,
    updatedAtMillis: snapshot.finishedAtMillis || now,
    outputPath: snapshot.outputDir,
    manifestPath: snapshot.manifestPath,
    progress,
    profile,
    statistics: {
      total: snapshot.total,
      success: snapshot.success,
      failed: snapshot.failed,
      bytesWritten: snapshot.bytesWritten,
    },
  };
}

export function createAreaRecentTask(activity: AreaActivitySnapshot): AreaRecentTaskSummary {
  return {
    schemaVersion: RECENT_TASK_SCHEMA_VERSION,
    id: activity.jobId,
    kind: "area",
    stateKey: activity.state,
    startedAtMillis: activity.updatedAtMillis,
    updatedAtMillis: activity.updatedAtMillis,
    outputPath: activity.outputPath ?? "",
    progress: activity.totalLocations
      ? Math.min(100, (activity.checkedLocations / activity.totalLocations) * 100)
      : 0,
    statistics: {
      checkedLocations: activity.checkedLocations,
      totalLocations: activity.totalLocations,
      uniquePanoIds: activity.uniquePanoIds,
      errorCount: activity.errorCount,
    },
  };
}

export function upsertRecentTask(tasks: RecentTaskSummary[], task: CanonicalRecentTaskSummary) {
  const existing = tasks.find((item) => item.id === task.id);
  const next = existing ? {
    ...task,
    name: existing.nameLocked ? existing.name : task.name ?? existing.name,
    ...(existing.nameLocked ? { nameLocked: true } : {}),
    startedAtMillis: existing.startedAtMillis,
    profile: task.profile ?? existing.profile,
  } : task;
  if (existing && sameCanonicalContent(existing, next)) return tasks;
  return [next, ...tasks.filter((item) => item.id !== task.id)]
    .sort((a, b) => b.updatedAtMillis - a.updatedAtMillis)
    .slice(0, MAX_RECENT_TASKS);
}

export function normalizeStoredRecentTasks(input: unknown): RecentTaskSummary[] {
  if (!Array.isArray(input)) return [];
  return input
    .filter((item): item is RecentTaskSummary => isLegacyRecentTask(item) || isCanonicalRecentTask(item))
    .map((item) => item.profile ? { ...item, profile: { ...item.profile, settings: profileSettingsFromConfig(item.profile.settings) } } : item)
    .slice(0, MAX_RECENT_TASKS);
}

export function dedupeTaskName(base: string, existingNames: Iterable<string>): string {
  const trimmed = base.trim();
  if (!trimmed) return "";
  const taken = new Set(Array.from(existingNames, (value) => value.trim()).filter(Boolean));
  if (!taken.has(trimmed)) return trimmed;
  let index = 1;
  while (taken.has(`${trimmed}_${index}`)) index += 1;
  return `${trimmed}_${index}`;
}

export function renameRecentTask(tasks: RecentTaskSummary[], taskId: string, name: string): RecentTaskSummary[] {
  const trimmed = name.trim();
  const locked = Boolean(trimmed);
  let changed = false;
  const next = tasks.map((task) => {
    if (task.id !== taskId || ((task.name ?? "") === trimmed && (task.nameLocked === true) === locked)) return task;
    changed = true;
    return { ...task, name: trimmed || undefined, nameLocked: locked };
  });
  return changed ? next : tasks;
}

function sameCanonicalContent(existing: RecentTaskSummary, next: CanonicalRecentTaskSummary) {
  if (existing.schemaVersion !== RECENT_TASK_SCHEMA_VERSION || existing.kind !== next.kind) return false;
  if (
    existing.id !== next.id
    || existing.name !== next.name
    || existing.stateKey !== next.stateKey
    || existing.outputPath !== next.outputPath
    || existing.manifestPath !== next.manifestPath
    || existing.progress !== next.progress
    || !sameProfile(existing.profile, next.profile)
  ) return false;
  if (existing.kind === "image" && next.kind === "image") {
    return existing.statistics.total === next.statistics.total
      && existing.statistics.success === next.statistics.success
      && existing.statistics.failed === next.statistics.failed
      && existing.statistics.bytesWritten === next.statistics.bytesWritten;
  }
  if (existing.kind === "area" && next.kind === "area") {
    return existing.statistics.checkedLocations === next.statistics.checkedLocations
      && existing.statistics.totalLocations === next.statistics.totalLocations
      && existing.statistics.uniquePanoIds === next.statistics.uniquePanoIds
      && existing.statistics.errorCount === next.statistics.errorCount;
  }
  return false;
}

function sameProfile(left?: RecentTaskProfileSummary, right?: RecentTaskProfileSummary) {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.id === right.id
    && left.name === right.name
    && left.description === right.description
    && left.kind === right.kind
    && profileSettingsEqual(left.settings, right.settings);
}

function profileSettingsEqual(left: ProfileSettings, right: ProfileSettings) {
  return left.zoom === right.zoom
    && left.resizeWidth === right.resizeWidth
    && left.resizeHeight === right.resizeHeight
    && left.lockAspectRatio === right.lockAspectRatio
    && left.sourceSizeMode === right.sourceSizeMode
    && left.mapillaryImageSize === right.mapillaryImageSize
    && left.jpegQuality === right.jpegQuality
    && left.workers === right.workers
    && left.autoWorkers === right.autoWorkers
    && left.metadataRetries === right.metadataRetries
    && left.tileRetries === right.tileRetries
    && left.requestTimeoutSecs === right.requestTimeoutSecs
    && left.saveDepthMaps === right.saveDepthMaps
    && left.saveDepthMapMetadata === right.saveDepthMapMetadata
    && left.overwrite === right.overwrite
    && left.namingTemplate === right.namingTemplate;
}

function isLegacyRecentTask(input: unknown): input is LegacyRecentTaskSummary {
  return isRecentTaskBase(input)
    && (input.schemaVersion === undefined || input.schemaVersion === 1)
    && typeof input.title === "string"
    && typeof input.state === "string"
    && Array.isArray(input.metrics)
    && input.metrics.every((metric) => isRecord(metric)
      && typeof metric.label === "string"
      && typeof metric.value === "string");
}

function isCanonicalRecentTask(input: unknown): input is CanonicalRecentTaskSummary {
  if (!isRecentTaskBase(input) || input.schemaVersion !== RECENT_TASK_SCHEMA_VERSION || typeof input.stateKey !== "string") return false;
  if (!isRecord(input.statistics)) return false;
  const statistics = input.statistics;
  const statisticKeys = input.kind === "image"
    ? ["total", "success", "failed", "bytesWritten"]
    : ["checkedLocations", "totalLocations", "uniquePanoIds", "errorCount"];
  return statisticKeys.every((key) => isNonNegativeFiniteNumber(statistics[key]));
}

function isRecentTaskBase(input: unknown): input is Record<string, unknown> & RecentTaskBase {
  return isRecord(input)
    && (input.kind === "image" || input.kind === "area")
    && typeof input.id === "string"
    && typeof input.outputPath === "string"
    && (input.manifestPath === undefined || input.manifestPath === null || typeof input.manifestPath === "string")
    && isFiniteNumber(input.startedAtMillis)
    && isFiniteNumber(input.updatedAtMillis)
    && isFiniteNumber(input.progress)
    && (input.name === undefined || (typeof input.name === "string" && input.name.length <= 120))
    && (input.nameLocked === undefined || typeof input.nameLocked === "boolean")
    && (input.profile === undefined || isRecentTaskProfile(input.profile));
}

function isRecentTaskProfile(input: unknown): input is RecentTaskProfileSummary {
  if (!isRecord(input) || !isRecord(input.settings)) return false;
  return typeof input.id === "string"
    && typeof input.name === "string"
    && typeof input.description === "string"
    && (input.kind === "builtin" || input.kind === "custom" || input.kind === "imported")
    && isProfileSettings(input.settings);
}

function isProfileSettings(input: Record<string, unknown>): input is ProfileSettings & Record<string, unknown> {
  return ["zoom", "jpegQuality", "workers", "metadataRetries", "tileRetries", "requestTimeoutSecs"]
    .every((key) => isFiniteNumber(input[key]))
    && (input.resizeWidth === null || isFiniteNumber(input.resizeWidth))
    && (input.resizeHeight === null || isFiniteNumber(input.resizeHeight))
    && typeof input.autoWorkers === "boolean"
    && typeof input.saveDepthMaps === "boolean"
    && (input.saveDepthMapMetadata === undefined || typeof input.saveDepthMapMetadata === "boolean")
    && (input.lockAspectRatio === undefined || typeof input.lockAspectRatio === "boolean")
    && typeof input.overwrite === "boolean"
    && typeof input.namingTemplate === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}
