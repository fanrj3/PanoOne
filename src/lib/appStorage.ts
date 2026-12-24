import type { AreaCalibrationSample } from "../models/areaCalibration";
import { generatePairingCode, isSixDigitPairingCode } from "./pairingCode";
import {
  defaultProfileSettings,
  findBuiltInProfile,
  findMatchingBuiltInProfile,
  normalizeStoredProfiles,
  profileSettingsEqual,
  profileSettingsFromConfig,
  type ProfileKind,
  type ProfileSettings,
  type WorkflowProfile,
} from "./profiles";
import { normalizeStoredRecentTasks, type RecentTaskSummary } from "../stores/recentTasks";
import { workspaceImageDir } from "./workspace";
import { defaultNetworkConfig, type NetworkConfig } from "./networkProxy";

export function isSourceName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value) && !(value in Object.prototype);
}

export type JobConfig = ProfileSettings & {
  pluginAcquireSettings?: Record<string, Record<string, unknown>>;
  network?: NetworkConfig;
  proxyUrl?: string | null;
  customDownloadSettings?: Partial<Record<string, ProfileSettings>>;
  providerDownloadSettings?: Partial<Record<string, { profileId: string; settings: ProfileSettings }>>;
  activeDownloadProfileId?: string;
  provider: string;
  mapillary: { accessToken: string; imageSize: "256" | "1024" | "2048" | "original"; bbox: [number, number, number, number] | null; proxyPort?: number | null; metadataDir?: string | null; metadataFile?: string | null; imageSubdir?: string };
  inputPaths: string[];
  inlinePanoids: string;
  outputDir: string;
  /** Root folder for the named workspace. Images are written below <root>/<name>/images. */
  workspaceRoot: string;
  workspaceName: string;
  progressOverlayEnabled: boolean;
};

export type StoredConfig = Pick<
  JobConfig,
  | "outputDir"
  | "provider"
  | "customDownloadSettings"
  | "providerDownloadSettings"
  | "pluginAcquireSettings"
  | "activeDownloadProfileId"
  | "network"
  | "workspaceRoot"
  | "workspaceName"
  | "progressOverlayEnabled"
  | "sourceSizeMode"
  | "zoom"
  | "resizeWidth"
  | "resizeHeight"
  | "lockAspectRatio"
  | "workers"
  | "autoWorkers"
  | "overwrite"
  | "metadataRetries"
  | "tileRetries"
  | "requestTimeoutSecs"
  | "jpegQuality"
  | "saveDepthMaps"
  | "saveDepthMapMetadata"
  | "writeXmp360"
  | "writePanoId"
  | "writeCopyright"
  | "writeSoftware"
  | "namingTemplate"
> & { mapillary: Omit<JobConfig["mapillary"], "accessToken"> };

export type WorkerStorageMode = "shared-folder" | "upload-back";
export type WorkerNodeMode = "controller" | "worker";

/** P5-S5: a saved remote controller offered for Worker-mode tasks. */
export type PairedControllerSetup = {
  url: string;
  controllerId?: string;
  controllerName?: string;
  pairingCode: string;
  nodeName: string;
  maxWorkers: number;
  proxyPort: number | null;
};

export type WorkerSetup = {
  nodeMode: WorkerNodeMode;
  controllerUrl: string;
  controllerPort: number;
  pairingCode: string;
  controllerName: string;
  nodeName: string;
  maxWorkers: number;
  proxyPort: number | null;
  /** Legacy persisted fields. New nodes always upload artifacts to the controller. */
  storageMode: WorkerStorageMode;
  outputDir: string;
  pairedControllers: PairedControllerSetup[];
};

export type LocalControllerPairingCodeMigration = {
  workerSetup: WorkerSetup;
  changed: boolean;
  /** The previous value is kept for UI messaging and diagnostics only. */
  previousPairingCode: string;
};

/**
 * Prepare a local controller for a new start.
 *
 * The persisted setup can contain an older alphanumeric code.  A running
 * controller remains authoritative, so callers must pass `controllerRunning`
 * before deciding whether to apply the returned setup.  Worker-mode setup and
 * saved remote controllers intentionally keep their legacy-compatible codes.
 */
export function migrateLocalControllerPairingCode(
  workerSetup: WorkerSetup,
  controllerRunning = false,
): LocalControllerPairingCodeMigration {
  const previousPairingCode = workerSetup.pairingCode.trim();
  if (controllerRunning || workerSetup.nodeMode !== "controller" || isSixDigitPairingCode(previousPairingCode)) {
    return { workerSetup, changed: false, previousPairingCode };
  }
  return {
    workerSetup: { ...workerSetup, pairingCode: generatePairingCode() },
    changed: true,
    previousPairingCode,
  };
}

export interface StorageAccess {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const storageKeys = {
  config: "panoon.config.v1",
  profiles: "panoon.profiles.v1",
  recentTasks: "panoon.recentTasks.v1",
  areaCalibration: "panoon.areaCalibration.v1",
  workerSetup: "panoon.workerSetup.v1",
} as const;

/** 启动页选择（跨窗口共享：启动窗口写、主窗口读并监听 storage 事件）。 */
const LAUNCH_MODE_KEY = "panoon.launchMode";
const PENDING_PROJECT_KEY = "panoon.pendingProject";
/** large-batch 默认 zoom 参数的一次性迁移标记。 */
const IMAGE_SIZE_ZOOM_DEFAULT_KEY = "panoon.imageSize.zoom2.v2";

/** large-batch 的当前数值，仅用于识别历史默认配置（见下方迁移）。 */
const largeBatchProfileSettings = findBuiltInProfile("large-batch")?.settings ?? defaultProfileSettings;

function isLegacyLargeBatchZoom(settings: ProfileSettings) {
  return profileSettingsEqual(settings, { ...largeBatchProfileSettings, zoom: 3 });
}

function migrateLegacyLargeBatchZoom(storage: StorageAccess, config: JobConfig): JobConfig {
  if (storage.getItem(IMAGE_SIZE_ZOOM_DEFAULT_KEY) === "done") return config;
  let next = config;
  if (config.provider === "google"
    && (config.activeDownloadProfileId === undefined || config.activeDownloadProfileId === "large-batch")
    && isLegacyLargeBatchZoom(config)) {
    next = { ...next, zoom: 2 };
  }
  const savedGoogle = config.providerDownloadSettings?.google;
  if (savedGoogle?.profileId === "large-batch" && isLegacyLargeBatchZoom(savedGoogle.settings)) {
    next = {
      ...next,
      providerDownloadSettings: {
        ...config.providerDownloadSettings,
        google: { ...savedGoogle, settings: { ...savedGoogle.settings, zoom: 2 } },
      },
    };
  }
  // 配置保存成功后记录完成标记，customDownloadSettings 保留用户保存的参数。
  if (next !== config) storage.setItem(storageKeys.config, JSON.stringify(toStoredConfig(next)));
  storage.setItem(IMAGE_SIZE_ZOOM_DEFAULT_KEY, "done");
  return next;
}

export function readLaunchSelection(): { launchMode: "quick" | "project"; pendingProjectDir: string } {
  try {
    return {
      // 0.4.3: Quick Start 已隐藏，启动模式恒为 project（旧存储值被忽略）。
      launchMode: "project",
      pendingProjectDir: window.localStorage.getItem(PENDING_PROJECT_KEY) ?? "",
    };
  } catch {
    return { launchMode: "project", pendingProjectDir: "" };
  }
}

export function writeLaunchSelection(launchMode: "quick" | "project", pendingProjectDir = ""): void {
  try {
    window.localStorage.setItem(LAUNCH_MODE_KEY, launchMode);
    if (pendingProjectDir) window.localStorage.setItem(PENDING_PROJECT_KEY, pendingProjectDir);
    else window.localStorage.removeItem(PENDING_PROJECT_KEY);
  } catch {
    // 存储不可用时保持默认模式。
  }
}

export const RECENT_TASK_PERSISTENCE_QUIET_MS = 2_000;
export const RECENT_TASK_PERSISTENCE_MAX_MS = 15_000;

// Out-of-box defaults now follow the legacy 4.2.2 numbers carried by the default
// profile (zoom 3 / 3328×1664 / no scale-down / JPEG 80); large-batch stays opt-in.
const defaultStartupProfileSettings = defaultProfileSettings;

export type AppStorageBaseline = Record<(typeof storageKeys)[keyof typeof storageKeys], string | null>;
export type StorageWriteEntry = readonly [key: string, value: unknown];

export type AppPersistenceSnapshot = {
  config: JobConfig;
  savedProfiles: WorkflowProfile[];
  language: string;
  recentTasks: RecentTaskSummary[];
  workerSetup: WorkerSetup;
  areaCalibrationSamples: AreaCalibrationSample[];
};

export type StorageClock = {
  setTimeout(callback: () => void, delayMs: number): number;
  clearTimeout(timerId: number): void;
};

export type StorageLifecycleTarget = {
  addEventListener(type: "pagehide" | "beforeunload", listener: () => void): void;
  removeEventListener(type: "pagehide" | "beforeunload", listener: () => void): void;
};

export type RecentTaskPersistenceUrgency = "none" | "deferred" | "immediate";

export const defaultConfig: JobConfig = {
  provider: "google",
  network: defaultNetworkConfig,
  mapillary: { accessToken: "", imageSize: "2048", bbox: null },
  inputPaths: [],
  inlinePanoids: "",
  outputDir: "",
  workspaceRoot: "",
  workspaceName: "",
  ...defaultStartupProfileSettings,
  progressOverlayEnabled: false,
};

export type AppStartupState = {
  config: JobConfig;
  activeProfileId: string;
  savedProfiles: WorkflowProfile[];
  recentTasks: RecentTaskSummary[];
  areaCalibrationSamples: AreaCalibrationSample[];
  workerSetup: WorkerSetup;
  storageBaseline: AppStorageBaseline;
};

export function readAppStartupState({
  defaultNodeName,
  serviceUrl,
  storage,
  defaultWorkspaceRoot = "",
}: {
  defaultNodeName: string;
  serviceUrl: string;
  storage?: StorageAccess;
  /** Root used when the stored config has no workspace yet, so the app always has one. */
  defaultWorkspaceRoot?: string;
}): Readonly<AppStartupState> {
  const source = storage ?? window.localStorage;
  const storageBaseline = {} as AppStorageBaseline;
  const storedConfig = migrateLegacyLargeBatchZoom(
    source,
    normalizeConfig(readJson(source, storageKeys.config, storageBaseline)),
  );
  const workspaceRoot = storedConfig.workspaceRoot || defaultWorkspaceRoot;
  const config = workspaceRoot
    ? { ...storedConfig, workspaceRoot, outputDir: workspaceImageDir(workspaceRoot, storedConfig.workspaceName) }
    : storedConfig;
  const workerSetup = normalizeWorkerSetup(readJson(source, storageKeys.workerSetup, storageBaseline), {
    nodeMode: "controller",
    controllerUrl: serviceUrl,
    controllerPort: 8787,
    pairingCode: generatePairingCode(),
    controllerName: "PanoOne Controller",
    nodeName: defaultNodeName,
    maxWorkers: 8,
    proxyPort: null,
    storageMode: "upload-back",
    outputDir: "",
    pairedControllers: [],
  });
  return {
    config,
    activeProfileId: config.activeDownloadProfileId ?? findMatchingBuiltInProfile(config, config.provider)?.id ?? "custom",
    savedProfiles: normalizeStoredProfiles(readJson(source, storageKeys.profiles, storageBaseline)),
    recentTasks: normalizeStoredRecentTasks(readJson(source, storageKeys.recentTasks, storageBaseline)),
    areaCalibrationSamples: normalizeAreaCalibration(readJson(source, storageKeys.areaCalibration, storageBaseline)),
    workerSetup,
    storageBaseline,
  };
}

export function writeChangedStorage(
  entries: readonly StorageWriteEntry[],
  baseline: Record<string, string | null>,
  storage?: StorageAccess,
) {
  const target = storage ?? window.localStorage;
  let writes = 0;
  for (const [key, value] of entries) {
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(value);
    } catch {
      continue;
    }
    if (serialized === undefined || baseline[key] === serialized) continue;
    try {
      target.setItem(key, serialized);
      baseline[key] = serialized;
      writes += 1;
    } catch {
      // Persisted preferences must never block an active workflow.
    }
  }
  return writes;
}

export function recentTaskPersistenceUrgency(
  previous: RecentTaskSummary[] | undefined,
  current: RecentTaskSummary[],
): RecentTaskPersistenceUrgency {
  if (previous === current) return "none";
  if (!previous || previous.length !== current.length) return "immediate";
  return previous.every((task, index) => sameRecentTaskDurableBoundary(task, current[index]))
    ? "deferred"
    : "immediate";
}

export function createAppPersistenceCoordinator({
  baseline,
  languageKey,
  storage,
  clock = {
    setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
    clearTimeout: (timerId) => window.clearTimeout(timerId),
  },
  quietDelayMs = RECENT_TASK_PERSISTENCE_QUIET_MS,
  maxDelayMs = RECENT_TASK_PERSISTENCE_MAX_MS,
}: {
  baseline: Record<string, string | null>;
  languageKey: string;
  storage?: StorageAccess;
  clock?: StorageClock;
  quietDelayMs?: number;
  maxDelayMs?: number;
}) {
  let previous: AppPersistenceSnapshot | undefined;
  let previousRecentTasks: RecentTaskSummary[] | undefined;
  let pendingRecentTasks: RecentTaskSummary[] | undefined;
  let quietTimer: number | undefined;
  let maxTimer: number | undefined;

  function clearTimers() {
    if (quietTimer !== undefined) clock.clearTimeout(quietTimer);
    if (maxTimer !== undefined) clock.clearTimeout(maxTimer);
    quietTimer = undefined;
    maxTimer = undefined;
  }

  function flush() {
    if (!pendingRecentTasks) {
      clearTimers();
      return 0;
    }
    const recentTasks = pendingRecentTasks;
    pendingRecentTasks = undefined;
    clearTimers();
    return writeChangedStorage([[storageKeys.recentTasks, recentTasks]], baseline, storage);
  }

  function scheduleRecentTasks(recentTasks: RecentTaskSummary[], immediate: boolean) {
    pendingRecentTasks = recentTasks;
    if (immediate) return flush();
    if (quietTimer !== undefined) clock.clearTimeout(quietTimer);
    quietTimer = clock.setTimeout(flush, quietDelayMs);
    if (maxTimer === undefined) maxTimer = clock.setTimeout(flush, maxDelayMs);
    return 0;
  }

  function persistRecentTasks(recentTasks: RecentTaskSummary[]) {
    const urgency = recentTaskPersistenceUrgency(previousRecentTasks, recentTasks);
    const recentTaskWrites = urgency === "none"
      ? 0
      : scheduleRecentTasks(recentTasks, urgency === "immediate");
    previousRecentTasks = recentTasks;
    return { recentTaskWrites, urgency };
  }

  function persist(current: AppPersistenceSnapshot) {
    const entries: StorageWriteEntry[] = [];
    if (!previous || !sameStoredConfig(previous.config, current.config)) {
      entries.push([storageKeys.config, toStoredConfig(current.config)]);
    }
    if (!previous || previous.savedProfiles !== current.savedProfiles) {
      entries.push([storageKeys.profiles, current.savedProfiles]);
    }
    if (!previous || previous.language !== current.language) {
      entries.push([languageKey, current.language]);
    }
    if (!previous || !sameWorkerSetup(previous.workerSetup, current.workerSetup)) {
      entries.push([storageKeys.workerSetup, current.workerSetup]);
    }
    if (!previous || previous.areaCalibrationSamples !== current.areaCalibrationSamples) {
      entries.push([storageKeys.areaCalibration, current.areaCalibrationSamples]);
    }

    const immediateWrites = writeChangedStorage(entries, baseline, storage);
    const recentTaskResult = persistRecentTasks(current.recentTasks);
    previous = current;
    return {
      submittedImmediateEntries: entries.length,
      immediateWrites,
      ...recentTaskResult,
    };
  }

  function attachLifecycle(target: StorageLifecycleTarget = window) {
    const flushPending = () => { flush(); };
    target.addEventListener("pagehide", flushPending);
    target.addEventListener("beforeunload", flushPending);
    return () => {
      target.removeEventListener("pagehide", flushPending);
      target.removeEventListener("beforeunload", flushPending);
      flush();
    };
  }

  return {
    persist,
    persistRecentTasks,
    flush,
    dispose: flush,
    attachLifecycle,
  };
}

export function toStoredConfig(config: JobConfig): StoredConfig {
  return {
    provider: config.provider,
    network: config.network,
    customDownloadSettings: config.customDownloadSettings,
    providerDownloadSettings: config.providerDownloadSettings,
    pluginAcquireSettings: config.pluginAcquireSettings,
    activeDownloadProfileId: config.activeDownloadProfileId,
    mapillary: { imageSize: config.mapillary.imageSize, bbox: config.mapillary.bbox, proxyPort: config.mapillary.proxyPort ?? null },
    outputDir: config.outputDir,
    workspaceRoot: config.workspaceRoot,
    workspaceName: config.workspaceName,
    progressOverlayEnabled: config.progressOverlayEnabled,
    sourceSizeMode: config.sourceSizeMode,
    zoom: config.zoom,
    resizeWidth: config.resizeWidth,
    resizeHeight: config.resizeHeight,
    lockAspectRatio: config.lockAspectRatio,
    workers: config.workers,
    autoWorkers: config.autoWorkers,
    overwrite: config.overwrite,
    metadataRetries: config.metadataRetries,
    tileRetries: config.tileRetries,
    requestTimeoutSecs: config.requestTimeoutSecs,
    jpegQuality: config.jpegQuality,
    saveDepthMaps: config.saveDepthMaps,
    saveDepthMapMetadata: config.saveDepthMapMetadata,
    writeXmp360: config.writeXmp360,
    writePanoId: config.writePanoId,
    writeCopyright: config.writeCopyright,
    writeSoftware: config.writeSoftware,
    namingTemplate: config.namingTemplate,
  };
}

function sameStoredConfig(left: JobConfig, right: JobConfig) {
  return left.provider === right.provider
    && left.network === right.network
    && left.customDownloadSettings === right.customDownloadSettings
    && left.providerDownloadSettings === right.providerDownloadSettings
    && left.pluginAcquireSettings === right.pluginAcquireSettings
    && left.activeDownloadProfileId === right.activeDownloadProfileId
    && left.mapillary.imageSize === right.mapillary.imageSize
    && left.mapillary.bbox === right.mapillary.bbox
    && left.mapillary.proxyPort === right.mapillary.proxyPort
    && left.outputDir === right.outputDir
    && left.workspaceRoot === right.workspaceRoot
    && left.workspaceName === right.workspaceName
    && left.progressOverlayEnabled === right.progressOverlayEnabled
    && profileSettingsEqual(left, right);
}

function sameWorkerSetup(left: WorkerSetup, right: WorkerSetup) {
  return left.nodeMode === right.nodeMode
    && left.controllerUrl === right.controllerUrl
    && left.controllerPort === right.controllerPort
    && left.pairingCode === right.pairingCode
    && left.controllerName === right.controllerName
    && left.nodeName === right.nodeName
    && left.maxWorkers === right.maxWorkers
    && left.proxyPort === right.proxyPort
    && left.storageMode === right.storageMode
    && left.outputDir === right.outputDir
    && samePairedControllers(left.pairedControllers, right.pairedControllers);
}

function samePairedControllers(left: PairedControllerSetup[], right: PairedControllerSetup[]) {
  return left.length === right.length
    && left.every((entry, index) => {
      const other = right[index];
      return Boolean(other)
        && entry.url === other.url
        && entry.controllerId === other.controllerId
        && entry.controllerName === other.controllerName
        && entry.pairingCode === other.pairingCode
        && entry.nodeName === other.nodeName
        && entry.maxWorkers === other.maxWorkers
        && entry.proxyPort === other.proxyPort;
    });
}

function sameRecentTaskDurableBoundary(left: RecentTaskSummary, right: RecentTaskSummary | undefined) {
  if (!right) return false;
  const leftState = left.schemaVersion === 2 ? left.stateKey : left.state;
  const rightState = right.schemaVersion === 2 ? right.stateKey : right.state;
  return left.id === right.id
    && left.kind === right.kind
    && (left.schemaVersion ?? 1) === (right.schemaVersion ?? 1)
    && leftState === rightState
    && left.startedAtMillis === right.startedAtMillis
    && left.outputPath === right.outputPath
    && left.manifestPath === right.manifestPath
    && sameRecentTaskProfile(left.profile, right.profile);
}

function sameRecentTaskProfile(
  left: RecentTaskSummary["profile"],
  right: RecentTaskSummary["profile"],
) {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.id === right.id
    && left.name === right.name
    && left.description === right.description
    && left.kind === right.kind
    && profileSettingsEqual(left.settings, right.settings);
}

function readJson(storage: StorageAccess, key: string, baseline: Record<string, string | null>): unknown {
  let serialized: string | null;
  try {
    serialized = storage.getItem(key);
  } catch {
    baseline[key] = null;
    return undefined;
  }
  baseline[key] = serialized;
  if (!serialized) return undefined;
  try {
    return JSON.parse(serialized);
  } catch {
    return undefined;
  }
}

export function normalizeConfig(input: unknown): JobConfig {
  const original = isRecord(input) ? input : {};
  const stored: Record<string, unknown> = {
    ...defaultStartupProfileSettings,
    outputDir: "",
    ...original,
  };
  return {
    provider: isSourceName(stored.provider) ? stored.provider : "google",
    pluginAcquireSettings: isRecord(stored.pluginAcquireSettings) ? Object.fromEntries(
      Object.entries(stored.pluginAcquireSettings).filter(([key, value]) => isSourceName(key) && isRecord(value)),
    ) as JobConfig["pluginAcquireSettings"] : undefined,
    network: isRecord(stored.network) && ["auto", "manual", "direct"].includes(String(stored.network.mode))
      ? stored.network as NetworkConfig : defaultNetworkConfig,
    customDownloadSettings: isRecord(stored.customDownloadSettings) ? Object.fromEntries(
      Object.entries(stored.customDownloadSettings).filter(([key, value]) => isSourceName(key) && isRecord(value))
        .map(([key, value]) => [key, profileSettingsFromConfig(value as Partial<ProfileSettings>)]),
    ) : undefined,
    providerDownloadSettings: isRecord(stored.providerDownloadSettings) ? Object.fromEntries(
      Object.entries(stored.providerDownloadSettings)
        .filter(([key, value]) => isSourceName(key) && isRecord(value) && isRecord(value.settings))
        .map(([key, value]) => {
          const saved = value as { profileId?: string; settings: Partial<ProfileSettings> };
          return [key, { profileId: typeof saved.profileId === "string" ? saved.profileId : "custom", settings: profileSettingsFromConfig(saved.settings) }];
        }),
    ) : undefined,
    activeDownloadProfileId: typeof stored.activeDownloadProfileId === "string" ? stored.activeDownloadProfileId : undefined,
    mapillary: {
      accessToken: "",
      proxyPort: isRecord(stored.mapillary) && Number.isInteger(stored.mapillary.proxyPort)
        && Number(stored.mapillary.proxyPort) >= 1 && Number(stored.mapillary.proxyPort) <= 65535
        ? Number(stored.mapillary.proxyPort) : null,
      imageSize: isRecord(stored.mapillary) && ["256", "1024", "2048", "original"].includes(String(stored.mapillary.imageSize))
        ? stored.mapillary.imageSize as JobConfig["mapillary"]["imageSize"] : "2048",
      bbox: isRecord(stored.mapillary) && Array.isArray(stored.mapillary.bbox) && stored.mapillary.bbox.length === 4
        && stored.mapillary.bbox.every((value) => typeof value === "number" && Number.isFinite(value))
        ? stored.mapillary.bbox as [number, number, number, number] : null,
    },
    inputPaths: [],
    inlinePanoids: "",
    outputDir: storedString(stored.outputDir, ""),
    workspaceRoot: storedString(stored.workspaceRoot, ""),
    workspaceName: storedString(stored.workspaceName, ""),
  progressOverlayEnabled: storedBoolean(stored.progressOverlayEnabled, false),
    ...profileSettingsFromConfig({
      ...stored,
      saveDepthMapMetadata: original.saveDepthMapMetadata,
      lockAspectRatio: original.lockAspectRatio,
    } as Partial<StoredConfig>, defaultStartupProfileSettings),
  };
}

function normalizeWorkerSetup(input: unknown, defaults: WorkerSetup): WorkerSetup {
  const stored = isRecord(input) ? input : {};
  const maxWorkers = Number.isFinite(stored.maxWorkers as number)
    ? Math.min(128, Math.max(1, Math.round(stored.maxWorkers as number)))
    : defaults.maxWorkers;
  const proxyPort = Number.isInteger(stored.proxyPort)
    && (stored.proxyPort as number) >= 1
    && (stored.proxyPort as number) <= 65535
    ? stored.proxyPort as number
    : defaults.proxyPort;
  return {
    nodeMode: stored.nodeMode === "worker" ? "worker" : defaults.nodeMode,
    controllerUrl: storedString(stored.controllerUrl, defaults.controllerUrl),
    controllerPort: Number.isFinite(stored.controllerPort as number)
      ? Math.min(65535, Math.max(1024, Math.round(stored.controllerPort as number)))
      : defaults.controllerPort,
    pairingCode: storedString(stored.pairingCode, defaults.pairingCode),
    controllerName: Array.from(storedString(stored.controllerName, defaults.controllerName).trim()).slice(0, 80).join("") || defaults.controllerName,
    nodeName: storedString(stored.nodeName, defaults.nodeName),
    maxWorkers,
    proxyPort,
    storageMode: "upload-back",
    outputDir: "",
    pairedControllers: normalizePairedControllers(stored.pairedControllers),
  };
}

function normalizePairedControllers(input: unknown): PairedControllerSetup[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const result: PairedControllerSetup[] = [];
  for (const item of input) {
    if (!isRecord(item)) continue;
    const url = typeof item.url === "string" ? item.url.trim().replace(/\/+$/, "") : "";
    const pairingCode = typeof item.pairingCode === "string" ? item.pairingCode.trim() : "";
    if (!/^https?:\/\/[^\s]+$/i.test(url) || seen.has(url)) continue;
    if (!(pairingCode.length >= 4 && pairingCode.length <= 64) || !/^[A-Za-z0-9_-]+$/.test(pairingCode)) continue;
    seen.add(url);
    result.push({
      url,
      ...(typeof item.controllerId === "string" && item.controllerId.trim() ? { controllerId: item.controllerId.trim().slice(0, 128) } : {}),
      ...(typeof item.controllerName === "string" && item.controllerName.trim() ? { controllerName: Array.from(item.controllerName.trim()).slice(0, 128).join("") } : {}),
      pairingCode,
      nodeName: typeof item.nodeName === "string" ? item.nodeName.trim().slice(0, 80) : "",
      maxWorkers: Number.isFinite(item.maxWorkers as number)
        ? Math.min(128, Math.max(1, Math.round(item.maxWorkers as number)))
        : 8,
      proxyPort: Number.isInteger(item.proxyPort)
        && (item.proxyPort as number) >= 1
        && (item.proxyPort as number) <= 65535
        ? item.proxyPort as number
        : null,
    });
    if (result.length >= 16) break;
  }
  return result;
}

function normalizeAreaCalibration(input: unknown): AreaCalibrationSample[] {
  if (!Array.isArray(input)) return [];
  return input
    .filter((sample): sample is AreaCalibrationSample => (
      isRecord(sample)
      && sample.schemaVersion === 1
      && typeof sample.strategy === "string"
      && hasFiniteNumbers(sample, ["checkedLocations", "errorCount", "requestsPerSecond", "createdAtMillis"])
      && (sample.checkedLocations as number) > 0
      && (sample.requestsPerSecond as number) > 0
    ))
    .slice(0, 30);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function storedString(value: unknown, fallback: string) {
  return typeof value === "string" ? value : fallback;
}

function storedBoolean(value: unknown, fallback: boolean) {
  return typeof value === "boolean" ? value : fallback;
}

function hasStrings(value: Record<string, unknown>, keys: string[]) {
  return keys.every((key) => typeof value[key] === "string");
}

function hasFiniteNumbers(value: Record<string, unknown>, keys: string[]) {
  return keys.every((key) => typeof value[key] === "number" && Number.isFinite(value[key]));
}
