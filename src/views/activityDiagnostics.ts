import { compactPath, formatDateTime } from "../lib/uiFormatters";

export type ActivityDiagnosticsSnapshot = {
  state: string;
  total: number;
  completed: number;
  manifestPath?: string | null;
  recentErrors: string[];
};

export type ActivityDiagnosticsArea = {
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

export type ActivityDiagnosticsServiceStatus = {
  ok: boolean;
  healthOk: boolean;
  versionOk: boolean;
  name: string;
  version: string;
  buildId: string;
  features: string[];
  areaMetadataSupported: boolean;
  warnings: string[];
};

export type ActivityDiagnosticsConfig = {
  outputDir: string;
  zoom: number;
  resizeWidth: number | null;
  resizeHeight: number | null;
  workers: number;
  autoWorkers: boolean;
  jpegQuality: number;
  saveDepthMaps: boolean;
  saveDepthMapMetadata: boolean;
  lockAspectRatio: boolean;
  namingTemplate: string;
  inputPaths: string[];
  inlinePanoids: string;
};

export type ActivityDiagnosticsContext = {
  serviceStatus: ActivityDiagnosticsServiceStatus | null;
  serviceError: string;
  serviceUrl: string;
  workerControllerUrl: string;
  activeView: string;
  language: string;
  config: ActivityDiagnosticsConfig;
  currentViewTitle: string;
};

export type ActivityDiagnosticsInput = ActivityDiagnosticsContext & {
  snapshot: ActivityDiagnosticsSnapshot | null;
  areaActivity: ActivityDiagnosticsArea | null;
  datasetError: string;
  recentTaskCount: number;
  serviceStateLabel: string;
};

export type ActivityDiagnosticsLabels = {
  summaryTitle: string;
  generated: string;
  currentView: string;
  service: string;
  activeJob: string;
  areaJob: string;
  recentTasks: string;
  output: string;
  manifest: string;
  recentErrors: string;
  noActiveJob: string;
};

type DiagnosticsFileRef = {
  label: string;
  pathHint: string;
  sizeBytes?: number | null;
  modifiedAtMillis?: number | null;
};

type DiagnosticsFiles = {
  logs: DiagnosticsFileRef[];
  manifests: DiagnosticsFileRef[];
  checkpoints: DiagnosticsFileRef[];
  runSummaries: DiagnosticsFileRef[];
  failedLists: DiagnosticsFileRef[];
};

type DiagnosticsService = {
  reachable: boolean;
  healthOk: boolean;
  versionOk: boolean;
  name: string;
  version: string;
  buildId: string;
  features: string[];
  areaMetadataSupported: boolean;
  warnings: string[];
};

type DiagnosticsJobSummary = {
  jobId: string;
  kind: string;
  state: string;
  stage: string;
  startedAtMillis?: number | null;
  finishedAtMillis?: number | null;
  total: number;
  queued: number;
  completed: number;
  success: number;
  exists: number;
  failed: number;
  noStreetview: number;
  noMetadata: number;
  bytesWritten: number;
  bytesPerSecond: number;
  imagesPerMinute: number;
  inFlightWorkers: number;
  lastCancelCheckMillis?: number | null;
  outputDirPresent: boolean;
  manifestPathPresent: boolean;
  checkpointPathPresent: boolean;
  recentErrors: string[];
};

type DiagnosticsError = {
  source: string;
  message: string;
  timestampMillis?: number | null;
};

export type ActivityDiagnosticsExportRequest = {
  service?: DiagnosticsService | null;
  jobs: DiagnosticsJobSummary[];
  recentErrors: DiagnosticsError[];
  files: DiagnosticsFiles;
  hiddenServerUrls: string[];
  uiContext: Record<string, unknown>;
};

export function buildActivityDiagnosticsRequest(
  input: ActivityDiagnosticsInput,
  timestampMillis = Date.now(),
): ActivityDiagnosticsExportRequest {
  const areaJob: DiagnosticsJobSummary[] = input.areaActivity ? [{
    jobId: input.areaActivity.jobId,
    kind: "area",
    state: input.areaActivity.state,
    stage: input.areaActivity.stage,
    startedAtMillis: input.areaActivity.updatedAtMillis,
    finishedAtMillis: null,
    total: input.areaActivity.totalLocations,
    queued: Math.max(0, input.areaActivity.totalLocations - input.areaActivity.checkedLocations),
    completed: input.areaActivity.checkedLocations,
    success: input.areaActivity.uniquePanoIds,
    exists: 0,
    failed: input.areaActivity.errorCount,
    noStreetview: 0,
    noMetadata: 0,
    bytesWritten: 0,
    bytesPerSecond: 0,
    imagesPerMinute: input.areaActivity.requestsPerSecond,
    inFlightWorkers: 0,
    lastCancelCheckMillis: null,
    outputDirPresent: Boolean(input.areaActivity.outputPath),
    manifestPathPresent: Boolean(input.areaActivity.outputPath),
    checkpointPathPresent: false,
    recentErrors: [],
  }] : [];
  const recentErrors: DiagnosticsError[] = [
    ...(input.snapshot?.recentErrors ?? []).map((line) => ({ source: "download", message: line, timestampMillis })),
    ...(input.serviceError ? [{ source: "service", message: input.serviceError, timestampMillis }] : []),
    ...(input.datasetError ? [{ source: "dataset", message: input.datasetError, timestampMillis }] : []),
  ];

  return {
    service: input.serviceStatus ? {
      reachable: input.serviceStatus.ok,
      healthOk: input.serviceStatus.healthOk,
      versionOk: input.serviceStatus.versionOk,
      name: input.serviceStatus.name,
      version: input.serviceStatus.version,
      buildId: input.serviceStatus.buildId,
      features: input.serviceStatus.features,
      areaMetadataSupported: input.serviceStatus.areaMetadataSupported,
      warnings: input.serviceStatus.warnings,
    } : null,
    jobs: areaJob,
    recentErrors,
    files: {
      logs: [],
      manifests: [],
      checkpoints: [],
      runSummaries: [],
      failedLists: [],
    },
    hiddenServerUrls: [input.serviceUrl, input.workerControllerUrl]
      .filter((value, index, list) => value.trim() && list.indexOf(value) === index),
    uiContext: {
      activeView: input.activeView,
      language: input.language,
      config: {
        outputDir: input.config.outputDir,
        zoom: input.config.zoom,
        resizeWidth: input.config.resizeWidth,
        resizeHeight: input.config.resizeHeight,
        workers: input.config.autoWorkers ? "auto" : input.config.workers,
        jpegQuality: input.config.jpegQuality,
        saveDepthMaps: input.config.saveDepthMaps,
        saveDepthMapMetadata: input.config.saveDepthMapMetadata,
        lockAspectRatio: input.config.lockAspectRatio,
        namingTemplate: input.config.namingTemplate,
        inputFileCount: input.config.inputPaths.length,
        inlinePanoidsPresent: Boolean(input.config.inlinePanoids.trim()),
      },
      recentTaskCount: input.recentTaskCount,
    },
  };
}

export function buildActivityDiagnosticsSummary(
  input: ActivityDiagnosticsInput,
  labels: ActivityDiagnosticsLabels,
  generatedAtMillis = Date.now(),
) {
  const lines = [
    labels.summaryTitle,
    `${labels.generated}: ${formatDateTime(generatedAtMillis)}`,
    `${labels.currentView}: ${input.currentViewTitle}`,
    `${labels.service}: ${input.serviceStateLabel}`,
    `${labels.activeJob}: ${input.snapshot ? `${input.snapshot.state} ${input.snapshot.completed.toLocaleString()} / ${input.snapshot.total.toLocaleString()}` : labels.noActiveJob}`,
    `${labels.areaJob}: ${input.areaActivity ? `${input.areaActivity.state} ${input.areaActivity.checkedLocations.toLocaleString()} / ${input.areaActivity.totalLocations.toLocaleString()}` : labels.noActiveJob}`,
    `${labels.recentTasks}: ${input.recentTaskCount.toLocaleString()}`,
    `${labels.output}: ${input.config.outputDir ? compactPath(input.config.outputDir) : "--"}`,
    `${labels.manifest}: ${input.snapshot?.manifestPath ? compactPath(input.snapshot.manifestPath) : "--"}`,
  ];
  if (input.snapshot?.recentErrors?.length) {
    lines.push(`${labels.recentErrors}: ${input.snapshot.recentErrors.slice(0, 3).join(" | ")}`);
  }
  return lines.join("\n");
}
