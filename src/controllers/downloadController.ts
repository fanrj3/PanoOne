import { invoke, isTauri } from "../lib/invoke";
import { readSourcePlugins, requireSourcePlugin, sourcePluginText, withAvailableDownloadAssets } from "../lib/sourcePlugins";
import { open } from "@tauri-apps/plugin-dialog";
import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { JobConfig } from "../lib/appStorage";
import { mapillaryIdsFromText } from "../lib/mapillaryInput";
import { resolveNetworkProxy } from "../lib/networkProxy";
import { workspaceImageDir } from "../lib/workspace";
import {
  createDownloadRuntimeStore,
  isActiveDownloadState,
  type DownloadRuntimeStore,
  type JobSnapshot,
} from "../models/downloadSnapshot";
import type { Locale } from "../i18n";
import type { RecentTaskProfileSummary } from "../stores/recentTasks";
import { startVisiblePolling } from "../lib/visiblePolling";
import { kernelApi, KernelApiError, type AcquisitionTask, type StandaloneAcquisitionRequest } from "../lib/kernelApi";
import { isMapillaryAcquisitionNamingTemplate, supportsMapillaryAutomaticWorkers } from "../lib/profiles";

export const DOWNLOAD_POLL_INTERVAL_MS = 1_000;
export type DistributedLaunch = { serverUrl?: string; pairingCode?: string; name?: string };
export const DOWNLOAD_PREFLIGHT_DELAY_MS = 450;
const BROWSER_SOURCE_NORMALIZE_THRESHOLD = 256 * 1024;

export { calculateDownloadProgress, retainUnchangedJobSnapshot } from "../models/downloadSnapshot";
export type { DownloadRuntimeStore, JobSnapshot, JobStageProgress } from "../models/downloadSnapshot";

export type InvalidPanoIdLine = {
  /** 1-based line number inside its source (inline text or the Nth file). */
  line: number;
  /** Input file name; absent for the inline textarea. */
  source?: string;
  input: string;
  /** Legacy error code, e.g. SHORTENED_URL_NOT_SUPPORTED. */
  error: string;
};

export type ParseResult = {
  count: number;
  duplicateCount: number;
  invalidCount: number;
  sample: string[];
  /** Full unique list; the desktop command returns it, the browser preview may omit it. */
  panoids?: string[];
  /** Per-line rejections, capped at 50 by the backend. */
  invalidLines?: InvalidPanoIdLine[];
};

export type ConfigPreflight = {
  canStart: boolean;
  sourceCount: number;
  duplicateCount: number;
  invalidCount: number;
  existingMatchingCount: number;
  warnings: string[];
  templateUnknownTokens: string[];
  estimatedTileRequests: number;
  estimatedPixelsPerPanoid: number;
  normalizedWorkers: number;
  normalizedJpegQuality: number;
  normalizedTimeoutSecs: number;
  outputDirStatus: string;
  outputDirMessage: string;
  resumableCheckpoint?: DownloadCheckpointSummary | null;
  resumableAcquisition?: boolean;
};

export type DownloadCheckpointSummary = {
  jobId: string;
  state: string;
  checkpointPath: string;
  updatedAtMillis: number;
  total: number;
  completed: number;
  skippedExisting: number;
  failed: number;
  unfinished: number;
};

export type DownloadStartKind = "start" | "retry" | "resume";

export type DownloadControllerOptions = {
  config: JobConfig;
  serviceUrl: string;
  controllerPort: number;
  ensureLocalController: () => Promise<void>;
  onSetConfig: Dispatch<SetStateAction<JobConfig>>;
  onSetBusy: Dispatch<SetStateAction<boolean>>;
  language: Locale;
  sourceFilterName: string;
  createRunProfileSnapshot: () => RecentTaskProfileSummary;
  localizeError: (error: unknown, language: Locale) => Promise<string>;
  onParsed: (result: ParseResult, preflight: ConfigPreflight) => void;
  onStarted: (kind: DownloadStartKind) => void;
  onSnapshot: (snapshot: JobSnapshot, profile?: RecentTaskProfileSummary) => void;
  onError: (error: unknown) => void;
};

type BrowserDistributedJobSnapshot = {
  jobId: string;
  pauseReason?: string;
  state: string;
  cancelRequested: boolean;
  createdAtMillis: number;
  finishedAtMillis?: number | null;
  options: { outputDir: string };
  progress: {
    total: number;
    queued: number;
    leased: number;
    completed: number;
    failed: number;
    cancelled: number;
    skippedExisting?: number;
  };
};

type BrowserDistributedWorkersSnapshot = {
  summary: { total: number; online: number; running: number; paused: number };
  workers: Array<{
    providers?: string[];
    currents?: Array<{ jobId?: string }>;
    current?: { jobId?: string } | null;
    metrics?: { bytesPerSecond?: number; imagesPerMinute?: number };
  }>;
};

type PendingDownloadLaunch = {
  kind: DownloadStartKind;
  command: "start_download" | "retry_failed" | "resume_download";
  args: { config: JobConfig; jobId?: string | null; retryCategories?: string[] };
};

type DesktopDownloadInspection = {
  parseResult: ParseResult;
  preflight: ConfigPreflight;
  standaloneOutputAbsolute: boolean;
  standaloneOutputAvailable: boolean;
  legacyIndexSpec?: string | null;
};

// Kernel acquisition takes at most this many IDs in one standalone task (MAX_STANDALONE_IDS).
const GSV_STANDALONE_ID_LIMIT = 20000;

function supportsStandaloneAcquisition(config: JobConfig) {
  // Every standalone GSV download runs through Kernel acquisition (M5), with
  // depth outputs, any naming template, and folders earlier downloads used.
  if (config.provider === "google") return true;
  if (config.saveDepthMaps || config.saveDepthMapMetadata) return false;
  const { mapillary } = config;
  return config.provider === "mapillary"
    && !mapillary.bbox && !mapillary.accessToken.trim() && !mapillary.metadataFile && !mapillary.metadataDir
    && !mapillary.proxyPort && (!config.autoWorkers || supportsMapillaryAutomaticWorkers(config.namingTemplate))
    && isMapillaryAcquisitionNamingTemplate(config.namingTemplate);
}

function standaloneAcquisitionRequest(config: JobConfig, { parseResult, preflight, standaloneOutputAbsolute, legacyIndexSpec }: DesktopDownloadInspection): StandaloneAcquisitionRequest | null {
  const ids = parseResult.panoids;
  const google = config.provider === "google";
  if (!standaloneOutputAbsolute || !preflight.canStart || !ids?.length) return null;
  // A GSV download that the legacy engine started continues as a Kernel task in
  // the same folder, where its finished images count as existing.
  if (google ? ids.length > GSV_STANDALONE_ID_LIMIT || ids.some((id) => id.length > 96)
    : preflight.resumableCheckpoint || ids.length > 500) return null;
  const depth = google && (config.saveDepthMaps || config.saveDepthMapMetadata);
  const sourceSettings = google ? {
    zoom: config.zoom,
    panoramaMetadata: {
      xmp360: config.writeXmp360, panoId: config.writePanoId,
      copyright: config.writeCopyright, software: config.writeSoftware,
    },
    ...(depth ? { saveDepthMaps: config.saveDepthMaps, saveDepthMapMetadata: config.saveDepthMapMetadata } : {}),
  } : { imageSize: config.mapillary.imageSize, imageSubdir: config.mapillary.imageSubdir };
  return {
    namespace: google ? "gsv" : "mapillary", ids,
    assets: depth ? [{ kind: "image" }, { kind: "depth/gsv" }] : [{ kind: "image" }],
    acquireSettings: {
      sourceSizeMode: config.sourceSizeMode, ...sourceSettings,
      resizeWidth: config.resizeWidth ?? 0, resizeHeight: config.resizeHeight ?? 0,
      jpegQuality: preflight.normalizedJpegQuality, namingTemplate: config.namingTemplate, workers: preflight.normalizedWorkers,
      metadataRetries: config.metadataRetries, tileRetries: config.tileRetries,
      ...(config.autoWorkers ? { autoWorkers: true } : {}),
    },
    output: {
      directory: config.outputDir.trim(), overwrite: config.overwrite,
      ...(legacyIndexSpec ? { legacyIndexSpec } : {}),
    },
    execution: {
      mode: "local",
      network: config.network?.mode === "manual" ? config.network : { mode: config.network?.mode ?? "auto" },
      requestTimeoutSecs: preflight.normalizedTimeoutSecs,
    },
  };
}

function normalizeStandaloneAcquisition(task: AcquisitionTask): JobSnapshot {
  const state = task.state === "completed_with_errors" ? "completed" : task.state;
  const { total, completed, success = 0, exists = 0, failed = 0, noMetadata = 0, noStreetview = 0,
    bytesPerSecond = 0, bytesWritten = 0, previewImagePath } = task.progress;
  return {
    id: task.id, state, stage: shouldContinueDownloadPolling({ state }) ? (state === "queued" ? "queued" : "download") : "done",
    stageProgress: [], total: total ?? 0, completed, queued: Math.max(0, (total ?? 0) - completed),
    restoredCompleted: 0, runCompleted: completed, runSuccess: success, success, exists,
    failed: Math.max(0, failed - noMetadata - noStreetview), noMetadata, noStreetview,
    imagesPerMinute: 0, bytesPerSecond, bytesWritten, previewImagePath, inFlightWorkers: 0,
    startedAtMillis: task.startedAtMillis ?? 0, finishedAtMillis: task.finishedAtMillis,
    outputDir: task.outputDir ?? "", manifestPath: task.result?.manifestPath,
    failedListPath: task.result?.failedListPath, failedRetryPath: task.result?.failedRetryPath,
    recentErrors: task.error ? [task.error.message] : [],
  };
}

function serviceEndpoint(serviceUrl: string, path: string) {
  return `${serviceUrl.trim().replace(/\/+$/, "")}${path}`;
}

async function readServiceJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as T | { error?: string; message?: string } | null;
  if (!response.ok) {
    const detail = body && typeof body === "object" && ("message" in body || "error" in body)
      ? body.message || body.error
      : "";
    throw new Error(`Distributed worker service is unavailable: ${response.status}${detail ? ` ${detail}` : ""}`);
  }
  if (!body) throw new Error("Distributed worker response could not be read: empty response.");
  return body as T;
}

function browserPanoidsFromText(text: string) {
  const values: string[] = [];
  const append = (value: unknown) => {
    if (typeof value !== "string") return;
    const candidate = value.trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(candidate)) values.push(candidate);
  };
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const areaPanoids = (parsed as { uniquePanoIds?: unknown }).uniquePanoIds;
      if (Array.isArray(areaPanoids)) {
        for (const panoid of areaPanoids) append(panoid);
        if (values.length) return values;
      }
    }
    const visit = (value: unknown, key = "") => {
      if (Array.isArray(value)) {
        for (const item of value) visit(item, key);
      } else if (value && typeof value === "object") {
        for (const [childKey, child] of Object.entries(value)) visit(child, childKey);
      } else if (!key || /panoid/i.test(key)) {
        append(value);
      }
    };
    visit(parsed);
  } catch {
    for (const line of text.split(/\r?\n/)) {
      const matches = line.match(/[A-Za-z0-9_-]{16,128}/g) ?? [];
      for (const match of matches) append(match);
    }
  }
  return values;
}

function uniqueBrowserPanoids(values: string[]) {
  return [...new Set(values)];
}

function browserInvalidLines(config: JobConfig): InvalidPanoIdLine[] {
  if (config.provider === "mapillary") return [];
  const invalid: InvalidPanoIdLine[] = [];
  config.inlinePanoids.split(/\r?\n/).forEach((raw, index) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#") || invalid.length >= 50) return;
    if (browserPanoidsFromText(trimmed).length > 0) return;
    const error = /goo\.gl\/maps|\.app\.goo\.gl/i.test(trimmed)
      ? "SHORTENED_URL_NOT_SUPPORTED"
      : /^https?:/i.test(trimmed) ? "INVALID_URL" : "INVALID_PANO_ID_TYPE";
    invalid.push({ line: index + 1, input: trimmed.slice(0, 120), error });
  });
  return invalid;
}

function browserParseConfig(config: JobConfig): ParseResult & { panoids: string[] } {
  const rows = config.provider === "mapillary" ? mapillaryIdsFromText(config.inlinePanoids) : browserPanoidsFromText(config.inlinePanoids);
  const seen = new Set<string>();
  const panoids: string[] = [];
  let duplicateCount = 0;
  for (const panoid of rows) {
    if (seen.has(panoid)) duplicateCount += 1;
    else {
      seen.add(panoid);
      panoids.push(panoid);
    }
  }
  const nonemptyRows = config.inlinePanoids.split(/\r?\n/).filter((line) => line.trim()).length;
  return {
    panoids,
    count: panoids.length,
    duplicateCount,
    invalidCount: Math.max(0, nonemptyRows - rows.length) + (config.inputPaths.length ? config.inputPaths.length : 0),
    sample: panoids.slice(0, 5),
    invalidLines: browserInvalidLines(config),
  };
}

function browserPreflight(
  config: JobConfig,
  parsed: ParseResult & { panoids: string[] } = browserParseConfig(config),
): ConfigPreflight {
  const tilesPerPanoid = 2 * (4 ** Math.max(1, Math.min(5, config.zoom)));
  const warnings = config.inputPaths.length
    ? ["Desktop file paths cannot be read by the browser preview. Choose the source again or paste panoids."]
    : [];
  if (!config.outputDir.trim()) warnings.push("The controller output path is empty.");
  const automaticGoogleSize = config.provider === "google" && config.sourceSizeMode === "auto";
  if (automaticGoogleSize) warnings.push("Download dimensions will be selected after reading each image's metadata.");
  return {
    canStart: parsed.count > 0 && Boolean(config.outputDir.trim()),
    sourceCount: parsed.count,
    duplicateCount: parsed.duplicateCount,
    invalidCount: parsed.invalidCount,
    existingMatchingCount: 0,
    warnings,
    templateUnknownTokens: [],
    estimatedTileRequests: config.provider === "mapillary" ? parsed.count : automaticGoogleSize ? 0 : parsed.count * tilesPerPanoid,
    estimatedPixelsPerPanoid: config.provider === "mapillary" || automaticGoogleSize ? 0 : tilesPerPanoid * 512 * 512,
    normalizedWorkers: Math.max(1, config.workers),
    normalizedJpegQuality: config.jpegQuality,
    normalizedTimeoutSecs: config.requestTimeoutSecs,
    outputDirStatus: config.outputDir.trim() ? "ready" : "missing",
    outputDirMessage: config.outputDir.trim()
      ? "The browser preview sends results back to this controller path."
      : "Enter an absolute output path on the controller.",
    resumableCheckpoint: null,
  };
}

function normalizeBrowserJob(
  snapshot: BrowserDistributedJobSnapshot,
  workersSnapshot?: BrowserDistributedWorkersSnapshot | null,
): JobSnapshot {
  const terminal = ["completed", "completed_with_errors", "cancelled"].includes(snapshot.state);
  const queued = snapshot.state === "queued";
  const completed = snapshot.progress.completed + snapshot.progress.failed + snapshot.progress.cancelled;
  const activeWorkers = (workersSnapshot?.workers ?? []).filter((worker) => {
    const currents = worker.currents?.length ? worker.currents : worker.current ? [worker.current] : [];
    return currents.some((current) => current.jobId === snapshot.jobId);
  });
  const bytesPerSecond = activeWorkers.reduce((total, worker) => total + Math.max(0, Number(worker.metrics?.bytesPerSecond ?? 0)), 0);
  const imagesPerMinute = activeWorkers.reduce((total, worker) => total + Math.max(0, Number(worker.metrics?.imagesPerMinute ?? 0)), 0);
  const state = snapshot.state === "cancelled"
    ? "cancelled"
    : terminal ? "completed" : ["pausing", "paused"].includes(snapshot.state) ? snapshot.state : queued ? "queued" : "running";
  return {
    id: snapshot.jobId,
    state,
    stage: terminal ? "done" : queued ? "queued" : "distributed",
    stageProgress: [{
      key: "distributed",
      label: "Workers",
      total: snapshot.progress.total,
      completed,
      failed: snapshot.progress.failed,
      state: terminal ? "completed" : "running",
    }],
    total: snapshot.progress.total,
    queued: snapshot.progress.queued,
    completed,
    restoredCompleted: 0,
    runCompleted: completed,
    runSuccess: snapshot.progress.completed - (snapshot.progress.skippedExisting ?? 0),
    success: snapshot.progress.completed - (snapshot.progress.skippedExisting ?? 0),
    exists: snapshot.progress.skippedExisting ?? 0,
    failed: snapshot.progress.failed,
    noStreetview: 0,
    noMetadata: 0,
    imagesPerMinute,
    bytesPerSecond,
    bytesWritten: 0,
    inFlightWorkers: snapshot.progress.leased,
    startedAtMillis: snapshot.createdAtMillis,
    finishedAtMillis: snapshot.finishedAtMillis ?? null,
    outputDir: snapshot.options.outputDir,
    manifestPath: null,
    failedListPath: null,
    failedRetryPath: null,
    previewImagePath: null,
    depthMapPreviewPath: null,
    recentErrors: snapshot.pauseReason === "output_disk_full" ? ["下载目标磁盘空间不足。请释放空间后继续原任务。"] : [],
  };
}

async function requestBrowserJobSnapshot(serviceUrl: string, jobId: string) {
  const [jobResponse, workersResponse] = await Promise.all([
    fetch(serviceEndpoint(serviceUrl, `/v1/distributed/jobs/${encodeURIComponent(jobId)}`), { cache: "no-store" }),
    fetch(serviceEndpoint(serviceUrl, "/v1/distributed/workers"), { cache: "no-store" }),
  ]);
  const [job, workers] = await Promise.all([
    readServiceJson<BrowserDistributedJobSnapshot>(jobResponse),
    readServiceJson<BrowserDistributedWorkersSnapshot>(workersResponse),
  ]);
  return normalizeBrowserJob(job, workers);
}

async function requestTauriDistributedJobSnapshot(serverUrl: string, jobId: string): Promise<JobSnapshot> {
  const [job, workers] = await Promise.all([
    invoke<BrowserDistributedJobSnapshot>("get_distributed_job", { serverUrl, jobId }),
    invoke<BrowserDistributedWorkersSnapshot>("get_distributed_workers", { serverUrl }).catch(() => null),
  ]);
  return normalizeBrowserJob(job, workers);
}

async function requestBrowserWorkerSnapshot(serviceUrl: string) {
  const response = await fetch(serviceEndpoint(serviceUrl, "/v1/distributed/workers"), { cache: "no-store" });
  return readServiceJson<BrowserDistributedWorkersSnapshot>(response);
}

function browserWorkerCacheDir(outputDir: string) {
  const windowsDrive = outputDir.trim().match(/^([A-Za-z]:)[\\/]/)?.[1];
  if (windowsDrive) return `${windowsDrive}\\PanoOn\\WorkerCache`;
  const normalized = outputDir.trim().replace(/[\\/]+$/, "");
  return normalized ? `${normalized}/.panoon-worker-cache` : "";
}

/**
 * A controller opened from Nodes owns the local service for the whole app
 * session. Keep the download page in sync with that room instead of making
 * users select a second, conflicting execution mode here.
 */
async function localLanSharingEnabled(serviceUrl: string): Promise<boolean> {
  if (!isTauri()) return false;
  let controllerPort = 8787;
  try {
    const parsed = new URL(serviceUrl);
    if (parsed.port) controllerPort = Number(parsed.port);
  } catch {
    // The service URL is normally generated by the app. Keep the native
    // default if a legacy or malformed value reaches this helper.
  }
  if (!Number.isInteger(controllerPort) || controllerPort < 1024 || controllerPort > 65535) controllerPort = 8787;
  try {
    const runtime = await invoke<{ lanSharingEnabled?: boolean }>("get_node_runtime_status", { controllerPort });
    return runtime.lanSharingEnabled === true;
  } catch {
    return false;
  }
}

async function startBrowserLocalWorker(serviceUrl: string, config: JobConfig) {
  const response = await fetch(serviceEndpoint(serviceUrl, "/v1/distributed/local-worker/start"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      nodeName: "PanoOn Local Worker",
      workers: config.workers,
      tempDir: browserWorkerCacheDir(config.outputDir),
      network: config.network,
    }),
  });
  await readServiceJson<{ ok: boolean }>(response);

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const workers = await requestBrowserWorkerSnapshot(serviceUrl);
    if (workers.summary.online > 0 && workers.workers.some((worker) => (worker.providers ?? ["google"]).includes(config.provider))) return;
    await new Promise((resolve) => window.setTimeout(resolve, 250));
  }
  throw new Error("The local Worker did not connect within 15 seconds.");
}

async function startBrowserDownload(serviceUrl: string, config: JobConfig) {
  if (config.provider === "mapillary" && config.mapillary.bbox) throw new Error("Mapillary 区域采集请使用桌面应用或 CLI。");
  if (config.provider === "mapillary" && config.mapillary.accessToken) throw new Error("浏览器下载使用 worker 的 MAPILLARY_ACCESS_TOKEN；桌面应用支持会话 Token。");
  const { panoids } = browserParseConfig(config);
  if (!panoids.length) throw new Error("No valid panoids are available in the browser preview.");
  const inputResponse = await fetch(serviceEndpoint(serviceUrl, "/v1/distributed/inputs"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      panoids,
      payload: {
        provider: config.provider,
        mapillary: { imageSize: config.mapillary.imageSize },
        outputMode: "upload-back",
        namingTemplate: config.namingTemplate,
        image: {
          sourceSizeMode: config.sourceSizeMode,
          zoom: config.zoom,
          width: config.resizeWidth,
          height: config.resizeHeight,
          jpegQuality: config.jpegQuality,
          saveDepthMaps: config.saveDepthMaps,
          saveDepthMapMetadata: config.saveDepthMapMetadata,
          panoramaMetadata: {
            xmp360: config.writeXmp360,
            panoId: config.writePanoId,
            copyright: config.writeCopyright,
            software: config.writeSoftware,
          },
          overwrite: config.overwrite,
          metadataRetries: config.metadataRetries,
          tileRetries: config.tileRetries,
          timeoutSecs: config.requestTimeoutSecs,
        },
      },
    }),
  });
  const input = await readServiceJson<{ inputFileId: string }>(inputResponse);
  const response = await fetch(serviceEndpoint(serviceUrl, "/v1/distributed/jobs"), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ inputFileId: input.inputFileId, options: { storageMode: "upload-back", outputDir: config.outputDir, overwrite: config.overwrite } }),
  });
  return readServiceJson<BrowserDistributedJobSnapshot>(response);
}

async function chooseBrowserSourceFiles() {
  return new Promise<File[]>((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".txt,.json,.csv,text/plain,application/json,text/csv";
    input.multiple = true;
    input.hidden = true;
    const finish = (files: File[] = []) => {
      input.remove();
      resolve(files);
    };
    input.addEventListener("change", () => finish(Array.from(input.files ?? [])), { once: true });
    input.addEventListener("cancel", () => finish(), { once: true });
    document.body.append(input);
    input.click();
  });
}

export function downloadConfigReadiness(config: JobConfig) {
  const allowed = new Set(["lat", "lon", "year", "month", "panoid", "heading", "zoom", "provider", "source_id"]);
  const unknownTemplateTokens = Array.from(config.namingTemplate.matchAll(/\{([^}]+)\}/g))
    .map((match) => match[1])
    .filter((token) => !allowed.has(token));
  const bounds = config.provider === "mapillary" ? config.mapillary.bbox : null;
  const hasSources = config.inputPaths.length > 0 || config.inlinePanoids.trim().length > 0 || bounds !== null;
  const validBounds = !bounds || (bounds.every(Number.isFinite) && bounds[0] >= -180 && bounds[2] <= 180
    && bounds[1] >= -85 && bounds[3] <= 85 && bounds[0] < bounds[2] && bounds[1] < bounds[3]);
  const hasOutput = config.outputDir.trim().length > 0;
  return {
    hasSources,
    hasOutput,
    unknownTemplateTokens,
    canStart: hasSources && hasOutput && validBounds && unknownTemplateTokens.length === 0,
  };
}

export function shouldContinueDownloadPolling(snapshot: Pick<JobSnapshot, "state">) {
  return !["completed", "cancelled", "failed"].includes(snapshot.state);
}

export function markSnapshotCancelling(
  snapshot: JobSnapshot | null,
  activeJobId: string | null,
  now = Date.now(),
) {
  if (!snapshot || snapshot.id !== activeJobId) return snapshot;
  return {
    ...snapshot,
    state: "cancelling",
    cancellingStartedAtMillis: snapshot.cancellingStartedAtMillis ?? now,
    lastCancelCheckMillis: now,
  };
}

export function useDownloadController({
  config,
  serviceUrl,
  controllerPort,
  ensureLocalController,
  onSetConfig,
  onSetBusy,
  language,
  sourceFilterName,
  createRunProfileSnapshot,
  localizeError,
  onParsed,
  onStarted,
  onSnapshot,
  onError,
}: DownloadControllerOptions) {
  const runtimeStoreRef = useRef<DownloadRuntimeStore | null>(null);
  if (!runtimeStoreRef.current) runtimeStoreRef.current = createDownloadRuntimeStore();
  const runtimeStore = runtimeStoreRef.current;
  const downloadLaunchStateRef = useRef<"idle" | "checking-workers" | "awaiting-worker-choice" | "launching">("idle");
  const [parseResult, setParseResult] = useState<ParseResult | null>(null);
  /** Localized reason the last automatic parse failed (for example, no local service). */
  const [parseError, setParseError] = useState("");
  /** Localized reason the last download operation failed before it could start. */
  const [operationError, setOperationError] = useState("");
  const [preflight, setPreflight] = useState<ConfigPreflight | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [runProfiles, setRunProfiles] = useState<Record<string, RecentTaskProfileSummary>>({});
  const [message, setMessage] = useState("");
  const [pendingDownloadLaunch, setPendingDownloadLaunch] = useState<PendingDownloadLaunch | null>(null);
  const [distributedTarget, setDistributedTarget] = useState<{ serverUrl: string; pairingCode: string } | null>(null);
  const distributedTargetRef = useRef<{ serverUrl: string; pairingCode: string } | null>(null);
  const [acquisitionTarget, setAcquisitionTarget] = useState<{ port: number; id: string } | null>(null);
  const jobControlRevision = useRef(0);
  const [workMode, setWorkMode] = useState<"local" | "controller" | "worker">("local");
  const [workerUrl, setWorkerUrl] = useState("");
  const [workerCode, setWorkerCode] = useState("");
  const [taskName, setTaskName] = useState("");
  const readiness = useMemo(() => downloadConfigReadiness(config), [config]);

  function publishJobSnapshot(next: JobSnapshot, profile?: RecentTaskProfileSummary) {
    runtimeStore.update(next);
    onSnapshot(next, profile);
  }

  useEffect(() => {
    if (!activeJobId) return;
    let cancelled = false;
    const stopPolling = startVisiblePolling({
      intervalMs: DOWNLOAD_POLL_INTERVAL_MS,
      task: async () => {
        const revision = jobControlRevision.current;
        let next: JobSnapshot;
        if (acquisitionTarget) {
          next = normalizeStandaloneAcquisition(await kernelApi.acquisition(acquisitionTarget.port, acquisitionTarget.id));
        } else if (distributedTarget) {
          next = await requestTauriDistributedJobSnapshot(distributedTarget.serverUrl, activeJobId);
        } else if (isTauri()) {
          next = await invoke<JobSnapshot>("get_job_snapshot", { jobId: activeJobId });
        } else {
          next = await requestBrowserJobSnapshot(serviceUrl, activeJobId);
        }
        if (cancelled) return false;
        if (revision !== jobControlRevision.current) return true;
        publishJobSnapshot(next);
        return shouldContinueDownloadPolling(next);
      },
      onError: (error) => {
        void localizeError(error, language).then((message) => {
          if (!cancelled) setMessage(message);
        });
      },
    });
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [activeJobId, acquisitionTarget, distributedTarget, language, localizeError, onSnapshot, serviceUrl]);

  async function inspectDesktopDownload(config: JobConfig) {
    // The GSV plugin on the local service reads GSV IDs.
    if (config.provider === "google") await ensureLocalController().catch(() => undefined);
    const inspection = await invoke<DesktopDownloadInspection>("inspect_download_config", { config, controllerPort });
    const request = supportsStandaloneAcquisition(config) && standaloneAcquisitionRequest(config, inspection);
    if (request) {
      const task = await kernelApi.findStandaloneAcquisition(controllerPort, request).catch(() => null);
      inspection.preflight.resumableAcquisition = task?.state === "paused";
    }
    return inspection;
  }

  useEffect(() => {
    let cancelled = false;
    if (!readiness.hasSources) {
      setParseResult(null);
      setPreflight(null);
      setParseError("");
      return () => { cancelled = true; };
    }
    const timer = window.setTimeout(async () => {
      try {
        let parseResult: ParseResult;
        let preflight: ConfigPreflight;
        if (isTauri()) {
          ({ parseResult, preflight } = await inspectDesktopDownload(config));
        } else {
          const parsed = browserParseConfig(config);
          parseResult = parsed;
          preflight = browserPreflight(config, parsed);
        }
        if (cancelled) return;
        if (!isTauri() && config.inlinePanoids.length > BROWSER_SOURCE_NORMALIZE_THRESHOLD) {
          const normalizedPanoids = uniqueBrowserPanoids(
            (parseResult as ParseResult & { panoids: string[] }).panoids,
          ).join("\n");
          if (normalizedPanoids && normalizedPanoids.length < config.inlinePanoids.length) {
            onSetConfig((current) => current.inlinePanoids === config.inlinePanoids
              ? { ...current, inlinePanoids: normalizedPanoids }
              : current);
          }
        }
        setParseResult(parseResult);
        setParseError("");
        if (!cancelled) setPreflight(preflight);
      } catch (error) {
        if (!cancelled) {
          setParseResult(null);
          setPreflight(null);
          void localizeError(error, language).then((text) => { if (!cancelled) setParseError(text); });
        }
      }
    }, DOWNLOAD_PREFLIGHT_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [controllerPort, config.provider, config.mapillary, config.network, config.inputPaths, config.inlinePanoids, config.outputDir, config.namingTemplate, config.sourceSizeMode, config.zoom, config.resizeWidth, config.resizeHeight, config.workers, config.autoWorkers, config.overwrite, config.metadataRetries, config.tileRetries, config.requestTimeoutSecs, config.jpegQuality, config.saveDepthMaps, config.saveDepthMapMetadata, config.writeXmp360, config.writePanoId, config.writeCopyright, config.writeSoftware]);

  async function chooseFiles() {
    if (!isTauri()) {
      try {
        const files = await chooseBrowserSourceFiles();
        if (!files.length) return;
        const contents = await Promise.all(files.map((file) => file.text()));
        const panoids = uniqueBrowserPanoids(contents.flatMap((content, index) => config.provider === "mapillary"
          ? mapillaryIdsFromText(content, files[index].name) : browserPanoidsFromText(content)));
        onSetConfig((current) => ({ ...current, inputPaths: [], inlinePanoids: panoids.join("\n") }));
        setMessage(files.map((file) => file.name).join(", "));
      } catch (error) {
        onError(error);
      }
      return;
    }
    const selected = await open({
      multiple: true,
      filters: [{ name: sourceFilterName, extensions: ["txt", "json", "csv"] }],
    });
    if (!selected) return;
    const paths = Array.isArray(selected) ? selected : [selected];
    onSetConfig((current) => ({ ...current, inputPaths: paths }));
  }

  async function chooseOutput() {
    if (!isTauri()) {
      setMessage("Browser preview: enter the controller's absolute output path in the output field.");
      return;
    }
    const selected = await open({ directory: true, multiple: false });
    if (typeof selected === "string") {
      onSetConfig((current) => ({ ...current, outputDir: selected }));
    }
  }

  async function chooseWorkspaceRoot() {
    if (!isTauri()) {
      setMessage("Browser preview: choose a workspace root in the desktop app.");
      return;
    }
    const selected = await open({ directory: true, multiple: false });
    if (typeof selected === "string") {
      onSetConfig((current) => ({
        ...current,
        workspaceRoot: selected,
        outputDir: workspaceImageDir(selected, current.workspaceName),
      }));
    }
  }

  function parseInputs() {
    return runOperation(async () => {
      const parsed = isTauri() ? null : browserParseConfig(config);
      const { parseResult, preflight } = parsed
        ? { parseResult: parsed, preflight: browserPreflight(config, parsed) }
        : await inspectDesktopDownload(config);
      setParseResult(parseResult);
      setPreflight(preflight);
      onParsed(parseResult, preflight);
    });
  }

  async function runOperation(operation: () => Promise<void>): Promise<boolean> {
    onSetBusy(true);
    setMessage("");
    setOperationError("");
    try {
      await operation();
      return true;
    } catch (error) {
      onError(error);
      void localizeError(error, language).then(setOperationError);
      return false;
    } finally {
      onSetBusy(false);
    }
  }

  async function executeDownloadLaunch(
    kind: DownloadStartKind,
    command: "start_download" | "retry_failed" | "resume_download",
    args: { config: JobConfig; jobId?: string | null; retryCategories?: string[] },
    distributed: DistributedLaunch | null = null,
  ) {
    const runProfile = createRunProfileSnapshot();
    // GSV downloads run only as Kernel tasks on this computer (M5). The
    // browser page has no Kernel API, and worker mode runs tasks on another
    // controller.
    const gsvTask = args.config.provider === "google";
    if (gsvTask && !isTauri()) throw new Error(sourcePluginText[language].browserKernel);
    if (gsvTask && distributed?.pairingCode !== undefined) throw new Error(sourcePluginText[language].remoteController);
    if (command === "start_download" && isTauri()) {
      const plugins = await requireSourcePlugin(args.config.provider, async () => {
        await ensureLocalController();
        return readSourcePlugins(controllerPort);
      }, "image", sourcePluginText[language]);
      args = { ...args, config: withAvailableDownloadAssets(args.config, plugins) };
    }
    const publishAcquisition = (port: number, task: AcquisitionTask, started?: DownloadStartKind) => {
      distributedTargetRef.current = null;
      setDistributedTarget(null);
      setAcquisitionTarget({ port, id: task.id });
      setRunProfiles((current) => ({ ...current, [task.id]: runProfile }));
      setActiveJobId(task.id);
      publishJobSnapshot(normalizeStandaloneAcquisition(task), runProfile);
      if (started) onStarted(started);
    };
    if (command === "retry_failed" && acquisitionTarget && acquisitionTarget.id === args.jobId) {
      const { port, id } = acquisitionTarget;
      publishAcquisition(port, await kernelApi.controlAcquisition(port, id, "retry", args.retryCategories), "retry");
      return;
    }
    // New downloads join the open LAN room automatically. Existing local
    // retries and resumes keep their original checkpoint and execution owner.
    // GSV downloads stay on this computer's Kernel.
    if (gsvTask) distributed = null;
    else if (command === "start_download" && !distributed && isTauri()) {
      const sharing = await localLanSharingEnabled(serviceUrl);
      // The local controller also owns the upload-back cache when LAN sharing is off.
      const remote = !sharing && await kernelApi.autoRemoteTransfers(controllerPort).catch((error: unknown) => {
        if (error instanceof KernelApiError && (error.status === 404 || error.status === 403)) return null;
        throw error;
      });
      if (sharing || (remote && remote.destination)) {
        distributed = { serverUrl: serviceUrl, name: taskName };
      }
    }
    if (distributed && isTauri()) {
      const serverUrl = (distributed.serverUrl ?? "").trim() || serviceUrl;
      const pairingCode = (distributed.pairingCode ?? "").trim();
      const jobId = await invoke<string>("create_session_distributed_download", {
        config: args.config,
        serverUrl,
        name: distributed.name?.trim() || undefined,
        pairingCode: pairingCode || undefined,
      });
      const target = { serverUrl, pairingCode };
      distributedTargetRef.current = target;
      setDistributedTarget(target);
      setAcquisitionTarget(null);
      setRunProfiles((current) => ({ ...current, [jobId]: runProfile }));
      setActiveJobId(jobId);
      publishJobSnapshot(await requestTauriDistributedJobSnapshot(serverUrl, jobId), runProfile);
      onStarted(kind);
      return;
    }
    distributedTargetRef.current = null;
    setDistributedTarget(null);
    const browserSnapshot = !isTauri() && command === "start_download"
      ? await startBrowserDownload(serviceUrl, config)
      : null;
    if (!isTauri() && !browserSnapshot) throw new Error("Desktop operation unavailable: retry or resume a local download.");
    if (isTauri() && config.workspaceRoot.trim()) {
      await invoke("ensure_workspace", {
        root: config.workspaceRoot,
        name: config.workspaceName,
      });
    }
    // Standalone GSV downloads have no legacy route: resuming or retrying a
    // download the legacy engine started submits the same IDs as a Kernel task.
    if (isTauri() && (gsvTask || (command !== "retry_failed" && !args.jobId)) && supportsStandaloneAcquisition(args.config)) {
      if (args.config.provider === "google") await ensureLocalController().catch(() => undefined);
      const inspection = await invoke<DesktopDownloadInspection>("inspect_download_config", { config: args.config, controllerPort });
      const request = standaloneAcquisitionRequest(args.config, inspection);
      if (request) {
        const ready = await ensureLocalController().then(() => true, () => false);
        if (ready) {
          const previous = await kernelApi.findStandaloneAcquisition(controllerPort, request);
          if (previous) {
            const action = previous.state === "paused" ? "resume"
              : ["failed", "cancelled"].includes(previous.state) ? "retry" : undefined;
            const task = action ? await kernelApi.controlAcquisition(controllerPort, previous.id, action) : previous;
            publishAcquisition(controllerPort, task, action);
            return;
          }
          if (gsvTask || (command === "start_download" && (inspection.standaloneOutputAvailable || request.output.legacyIndexSpec))) {
            const source = (await kernelApi.sources(controllerPort)).find(({ namespace }) => namespace === request.namespace);
            const available = request.namespace === "gsv"
              ? source?.capabilities?.acquire?.idsWithoutLookup === true
              : source && await kernelApi.credentialStatus(controllerPort, request.namespace, "accessToken") === "present";
            if (available) {
              const taskId = crypto.randomUUID().replace(/-/g, "");
              const task = await kernelApi.startStandaloneAcquisition(controllerPort, { ...request, taskId });
              publishAcquisition(controllerPort, task, kind);
              return;
            }
          }
        }
      }
      if (gsvTask) {
        const text = sourcePluginText[language];
        const count = inspection.parseResult.panoids?.length ?? 0;
        throw new Error(!inspection.standaloneOutputAbsolute ? text.outputFolder
          : count > GSV_STANDALONE_ID_LIMIT ? text.idLimit
          : !inspection.preflight.canStart ? inspection.preflight.warnings[0] ?? text.loadFailed
          : text.unavailable);
      }
    }
    const jobId = isTauri()
      ? await invoke<string>(command, { ...args, config: { ...args.config, proxyUrl: await resolveNetworkProxy(args.config.network) } })
      : browserSnapshot!.jobId;
    setAcquisitionTarget(null);
    setRunProfiles((current) => ({ ...current, [jobId]: runProfile }));
    setActiveJobId(jobId);
    const snapshot = isTauri()
      ? await invoke<JobSnapshot>("get_job_snapshot", { jobId })
      : normalizeBrowserJob(browserSnapshot!);
    publishJobSnapshot(snapshot, runProfile);
    onStarted(kind);
  }

  function launchDownload(
    kind: DownloadStartKind,
    command: "start_download" | "retry_failed" | "resume_download",
    args: { config: JobConfig; jobId?: string | null; retryCategories?: string[] },
    distributed: DistributedLaunch | null = null,
  ) {
    return runOperation(() => executeDownloadLaunch(kind, command, args, distributed));
  }

  function startDownload(retryFailed = false, retryCategories: string[] = []) {
    if (
      downloadLaunchStateRef.current !== "idle"
      || pendingDownloadLaunch !== null
      || isActiveDownloadState(runtimeStore.getStateSnapshot())
    ) return Promise.resolve();
    if (!isTauri() && config.provider === "google") {
      return runOperation(async () => { throw new Error(sourcePluginText[language].browserKernel); });
    }
    if (retryFailed && distributedTargetRef.current) {
      setMessage("Distributed downloads cannot be retried from here yet.");
      return Promise.resolve();
    }
    const distributed: DistributedLaunch | null = workMode === "local" ? null : {
      serverUrl: workMode === "worker" ? workerUrl : undefined,
      pairingCode: workMode === "worker" ? workerCode : undefined,
      name: taskName,
    };
    downloadLaunchStateRef.current = "checking-workers";
    const launch: PendingDownloadLaunch = {
      kind: retryFailed ? "retry" : "start",
      command: retryFailed ? "retry_failed" : "start_download",
      args: retryFailed ? { config, jobId: activeJobId, retryCategories } : { config },
    };
    if (isTauri() || retryFailed) {
      downloadLaunchStateRef.current = "launching";
      return launchDownload(launch.kind, launch.command, launch.args, retryFailed ? null : distributed)
        .finally(() => { downloadLaunchStateRef.current = "idle"; });
    }
    if (distributed && (distributed.serverUrl ?? "").trim()) {
      setMessage("Worker mode requires the desktop app.");
      return Promise.resolve();
    }
    return runOperation(async () => {
      const workers = await requestBrowserWorkerSnapshot(serviceUrl);
      if (workers.summary.online === 0 || !workers.workers.some((worker) => (worker.providers ?? ["google"]).includes(config.provider))) {
        downloadLaunchStateRef.current = "awaiting-worker-choice";
        setPendingDownloadLaunch(launch);
        return;
      }
      downloadLaunchStateRef.current = "launching";
      await executeDownloadLaunch(launch.kind, launch.command, launch.args);
    }).finally(() => {
      if (downloadLaunchStateRef.current !== "awaiting-worker-choice") downloadLaunchStateRef.current = "idle";
    });
  }

  function resolveWorkerPrompt(useLocalWorker: boolean) {
    if (downloadLaunchStateRef.current !== "awaiting-worker-choice") return Promise.resolve();
    const launch = pendingDownloadLaunch;
    setPendingDownloadLaunch(null);
    if (!launch) {
      downloadLaunchStateRef.current = "idle";
      return Promise.resolve();
    }
    downloadLaunchStateRef.current = "launching";
    return runOperation(async () => {
      if (useLocalWorker) await startBrowserLocalWorker(serviceUrl, config);
      await executeDownloadLaunch(launch.kind, launch.command, launch.args);
    }).finally(() => { downloadLaunchStateRef.current = "idle"; });
  }

  function resumeDownload() {
    if (downloadLaunchStateRef.current !== "idle" || isActiveDownloadState(runtimeStore.getStateSnapshot())) {
      return Promise.resolve();
    }
    downloadLaunchStateRef.current = "launching";
    return launchDownload("resume", "resume_download", { config, jobId: preflight?.resumableCheckpoint?.jobId })
      .finally(() => { downloadLaunchStateRef.current = "idle"; });
  }

  async function cancelJob() {
    if (!activeJobId) return;
    const jobId = activeJobId;
    jobControlRevision.current++;
    const next = markSnapshotCancelling(runtimeStore.getSnapshot(), jobId);
    if (next) publishJobSnapshot(next);
    if (acquisitionTarget?.id === jobId) {
      const task = await kernelApi.controlAcquisition(acquisitionTarget.port, jobId, "cancel");
      jobControlRevision.current++;
      publishJobSnapshot(normalizeStandaloneAcquisition(task));
    } else if (isTauri()) {
      const target = distributedTargetRef.current;
      if (target) await invoke("cancel_session_distributed_download", { serverUrl: target.serverUrl, jobId, pairingCode: target.pairingCode || undefined });
      else await invoke("cancel_job", { jobId });
    }
    else {
      const response = await fetch(serviceEndpoint(serviceUrl, `/v1/distributed/jobs/${encodeURIComponent(jobId)}/cancel`), { method: "POST" });
      await readServiceJson<BrowserDistributedJobSnapshot>(response);
    }
  }

  async function setJobPaused(paused: boolean) {
    const current = runtimeStore.getSnapshot();
    if (!current) return;
    jobControlRevision.current++;
    const target = distributedTargetRef.current;
    try {
      if (acquisitionTarget?.id === current.id) {
        const task = await kernelApi.controlAcquisition(acquisitionTarget.port, current.id, paused ? "pause" : "resume");
        jobControlRevision.current++;
        publishJobSnapshot(normalizeStandaloneAcquisition(task));
      } else if (isTauri() && !target) {
        const next = await invoke<JobSnapshot>("set_download_paused", { jobId: current.id, paused });
        jobControlRevision.current++;
        publishJobSnapshot(next);
      } else {
      const snapshot = isTauri()
        ? await invoke<BrowserDistributedJobSnapshot>("set_distributed_job_paused", { serverUrl: target!.serverUrl, pairingCode: target!.pairingCode || undefined, jobId: current.id, paused })
        : await readServiceJson<BrowserDistributedJobSnapshot>(await fetch(serviceEndpoint(serviceUrl, `/v1/distributed/jobs/${encodeURIComponent(current.id)}/${paused ? "pause" : "resume"}`), { method: "POST" }));
        jobControlRevision.current++;
        publishJobSnapshot(normalizeBrowserJob(snapshot));
      }
    } finally { jobControlRevision.current++; }
  }

  function resetForConfigHandoff() {
    setParseResult(null);
    setPreflight(null);
    setMessage("");
  }

  function clearMessage() {
    setMessage("");
  }

  return {
    ...readiness,
    parseResult,
    preflight,
    activeJobId,
    runtimeStore,
    runProfiles,
    message,
    parseError,
    operationError,
    workerPromptOpen: pendingDownloadLaunch !== null,
    chooseFiles,
    chooseOutput,
    chooseWorkspaceRoot,
    parseInputs,
    workMode,
    setWorkMode,
    workerUrl,
    setWorkerUrl,
    workerCode,
    setWorkerCode,
    taskName,
    setTaskName,
    startDownload,
    resolveWorkerPrompt,
    resumeDownload,
    cancelJob,
    setJobPaused,
    resetForConfigHandoff,
    clearMessage,
  };
}

export type DownloadController = ReturnType<typeof useDownloadController>;
