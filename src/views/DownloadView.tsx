import { LiveCountPair } from "./LiveCount";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  CircleCheck,
  CircleDot,
  ClipboardCheck,
  Database,
  FileCheck2,
  FileJson,
  FolderOpen,
  Gauge,
  Info,
  ListChecks,
  Play,
  RefreshCcw,
  Server,
  Settings2,
  TimerReset,
} from "lucide-react";
import { lazy, Suspense, memo, useMemo, useRef, useSyncExternalStore, type Dispatch, type ReactNode, type SetStateAction } from "react";
import type { JobConfig } from "../lib/appStorage";
import { downloadFeedbackOwner } from "../lib/downloadFeedbackOwner";
import { samplePanoid } from "../lib/onboarding";
import { openDownloadedImage } from "../lib/downloadedImage";
import { SourceSettings } from "./SourceSettings";
import { useAcquisitionFields } from "./SourceSettingFields";
import { DownloadWorkspaceField } from "./DownloadWorkspaceField";
import type { DownloadController } from "../controllers/downloadController";
import { workersRuntimeStore } from "../controllers/workersController";
import { calculateDownloadProgress, isActiveDownloadState, type DownloadRuntimeStore } from "../models/downloadSnapshot";
import { getI18nResource, type I18nResource, type Locale } from "../i18n";
import { sourceOptions, type SourcePluginStatus } from "../lib/sourcePlugins";
import { formatDuration, formatSpeed, formatTemplate } from "../lib/uiFormatters";
import { Button } from "@/components/ui/button";
import { PressBusyIcon } from "../components/feedback/LoadingStates";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const SourceParseCard = lazy(async () => ({ default: (await import("./SourceParseCard")).SourceParseCard }));
const DownloadCurrentItem = lazy(async () => ({ default: (await import("./DownloadCurrentItem")).DownloadCurrentItem }));
const DownloadResultCard = lazy(async () => ({ default: (await import("./DownloadResultCard")).DownloadResultCard }));

// The result card labels chips coarsely; `retry_failed` expects the backend's
// FailedRetryEntry categories, and an empty category list means "retry all".
const RESULT_RETRY_CATEGORIES: Record<string, string[]> = {
  all: [],
  failed: ["tile_error", "metadata_error", "download_error", "integrity_error"],
  metadata: ["metadata_error", "no_metadata", "no_streetview"],
  tiles: ["tile_error"],
  write: ["download_error", "integrity_error"],
};

function normalizeResultRetryCategories(categories: string[]): string[] {
  const normalized = categories.flatMap((category) => RESULT_RETRY_CATEGORIES[category] ?? [category]);
  return [...new Set(normalized)];
}
export type DownloadViewController = Pick<DownloadController,
  | "parseResult" | "parseError" | "operationError" | "preflight" | "runtimeStore" | "message"
  | "hasSources" | "hasOutput" | "unknownTemplateTokens" | "canStart"
  | "workerPromptOpen"
  | "workMode" | "setWorkMode" | "workerUrl" | "setWorkerUrl"
  | "workerCode" | "setWorkerCode" | "taskName" | "setTaskName"
  | "chooseFiles" | "chooseOutput" | "chooseWorkspaceRoot"
  | "parseInputs" | "startDownload" | "resolveWorkerPrompt" | "resumeDownload"
>;
type DownloadViewCommands = Pick<DownloadViewController,
  | "chooseFiles" | "chooseOutput" | "chooseWorkspaceRoot"
  | "parseInputs" | "startDownload" | "resolveWorkerPrompt" | "resumeDownload"
>;
export function useStableDownloadViewController(controller: DownloadController): DownloadViewController {
  const latestCommandsRef = useRef<DownloadViewCommands>({
    chooseFiles: controller.chooseFiles,
    chooseOutput: controller.chooseOutput,
    chooseWorkspaceRoot: controller.chooseWorkspaceRoot,
    parseInputs: controller.parseInputs,
    startDownload: controller.startDownload,
    resolveWorkerPrompt: controller.resolveWorkerPrompt,
    resumeDownload: controller.resumeDownload,
  });
  latestCommandsRef.current.chooseFiles = controller.chooseFiles;
  latestCommandsRef.current.chooseOutput = controller.chooseOutput;
  latestCommandsRef.current.chooseWorkspaceRoot = controller.chooseWorkspaceRoot;
  latestCommandsRef.current.parseInputs = controller.parseInputs;
  latestCommandsRef.current.startDownload = controller.startDownload;
  latestCommandsRef.current.resolveWorkerPrompt = controller.resolveWorkerPrompt;
  latestCommandsRef.current.resumeDownload = controller.resumeDownload;

  const commands = useMemo<DownloadViewCommands>(() => ({
    chooseFiles: () => latestCommandsRef.current.chooseFiles(),
    chooseOutput: () => latestCommandsRef.current.chooseOutput(),
    chooseWorkspaceRoot: () => latestCommandsRef.current.chooseWorkspaceRoot(),
    parseInputs: () => latestCommandsRef.current.parseInputs(),
    startDownload: (...args) => latestCommandsRef.current.startDownload(...args),
    resolveWorkerPrompt: (useLocalWorker) => latestCommandsRef.current.resolveWorkerPrompt(useLocalWorker),
    resumeDownload: () => latestCommandsRef.current.resumeDownload(),
  }), []);

  return useMemo(() => ({
    parseResult: controller.parseResult,
    parseError: controller.parseError,
    operationError: controller.operationError,
    preflight: controller.preflight,
    runtimeStore: controller.runtimeStore,
    message: controller.message,
    hasSources: controller.hasSources,
    hasOutput: controller.hasOutput,
    unknownTemplateTokens: controller.unknownTemplateTokens,
    canStart: controller.canStart,
    workerPromptOpen: controller.workerPromptOpen,
    workMode: controller.workMode,
    setWorkMode: controller.setWorkMode,
    workerUrl: controller.workerUrl,
    setWorkerUrl: controller.setWorkerUrl,
    workerCode: controller.workerCode,
    setWorkerCode: controller.setWorkerCode,
    taskName: controller.taskName,
    setTaskName: controller.setTaskName,
    ...commands,
  }), [
    controller.parseResult,
    controller.parseError,
    controller.operationError,
    controller.preflight,
    controller.runtimeStore,
    controller.message,
    controller.hasSources,
    controller.hasOutput,
    controller.unknownTemplateTokens,
    controller.canStart,
    controller.workerPromptOpen,
    controller.workMode,
    controller.setWorkMode,
    controller.workerUrl,
    controller.setWorkerUrl,
    controller.workerCode,
    controller.setWorkerCode,
    controller.taskName,
    controller.setTaskName,
    commands,
  ]);
}

export type DownloadViewProps = {
  config: JobConfig;
  sourcePlugins: SourcePluginStatus;
  onSetConfig: Dispatch<SetStateAction<JobConfig>>;
  busy: boolean;
  controller: DownloadViewController;
  language: Locale;
  resource: Pick<I18nResource, "appShell" | "download" | "feedback" | "navigation" | "preferences" | "runStatus">;
  onNavigate: (view: "preferences" | "metadata") => void;
  onPreloadPreferences: () => void;
  showFeedback?: boolean;
  /** Flat result-loop callbacks: the download page never owns run state. */
  onDownloadRetryFailed?: (categories: string[]) => void;
  /** Opens the run in the dataset browser, filtered by status ("failed" or "all"). */
  onOpenDownloadDataset?: (status?: string) => void;
  onCopyFailedPanoIds?: () => void;
  onOpenDownloadViewer?: (imagePath: string) => void;
  onOpenOutputFolder?: () => void;
};

type DownloadSetupProps = {
  language: Locale;
  config: JobConfig;
  sourcePlugins: SourcePluginStatus;
  onSetConfig: Dispatch<SetStateAction<JobConfig>>;
  parseResult: DownloadViewController["parseResult"];
  parseError: string;
  busy: boolean;
  workMode: "local" | "controller" | "worker";
  onSetWorkMode: (mode: "local" | "controller" | "worker") => void;
  workerUrl: string;
  onSetWorkerUrl: (value: string) => void;
  workerCode: string;
  onSetWorkerCode: (value: string) => void;
  taskName: string;
  onSetTaskName: (value: string) => void;
  canResume: boolean;
  hasSources: boolean;
  canStart: boolean;
  /** The first unmet start requirement, written beside the disabled start button; empty when nothing is missing. */
  blockedReason: string;
  /** The Ready check and the preflight notes, which sit just above the start button. */
  readiness: ReactNode;
  runtimeStore: DownloadRuntimeStore;
  chooseFiles: DownloadViewController["chooseFiles"]; chooseOutput: DownloadViewController["chooseOutput"];
  chooseWorkspaceRoot: DownloadViewController["chooseWorkspaceRoot"]; parseInputs: DownloadViewController["parseInputs"];
  startDownload: DownloadViewController["startDownload"]; workerPromptOpen: boolean;
  resolveWorkerPrompt: DownloadViewController["resolveWorkerPrompt"]; resumeDownload: DownloadViewController["resumeDownload"];
  resource: Pick<I18nResource, "download" | "navigation" | "runStatus">;
  onNavigate: (view: "preferences" | "metadata") => void;
  onPreloadPreferences: () => void;
};

type DownloadLaunchActionsProps = Pick<DownloadSetupProps,
  "busy" | "canStart" | "blockedReason" | "runtimeStore" | "canResume" | "startDownload" | "resumeDownload"
> & { resource: Pick<I18nResource, "download" | "runStatus">; };

export type DownloadRunFeedbackProps = {
  runtimeStore: DownloadRuntimeStore;
  expectedJobId?: string | null;
  externalJobId?: string | null;
  retryDisabled?: boolean;
  language: Locale;
  resource: Pick<I18nResource, "runStatus">;
  onDownloadRetryFailed?: DownloadViewProps["onDownloadRetryFailed"];
  onOpenDownloadDataset?: DownloadViewProps["onOpenDownloadDataset"];
  onCopyFailedPanoIds?: DownloadViewProps["onCopyFailedPanoIds"];
  onOpenDownloadViewer?: DownloadViewProps["onOpenDownloadViewer"];
  onOpenOutputFolder?: DownloadViewProps["onOpenOutputFolder"];
};

type PreflightNote = { text: string; tone: "info" | "warning" };

/**
 * The backend writes its preflight notes in English (one in Chinese). Show the known ones in the
 * interface language, mark plain information as such, and drop the two that the ready check
 * above already states (output folder, naming tokens). Unknown notes pass through as warnings.
 */
function preflightNote(note: string, language: Locale): PreflightNote | null {
  const resource = getI18nResource(language);
  const copy = resource.download.preflight;
  const info = (text: string): PreflightNote => ({ text, tone: "info" });
  const warning = (text: string): PreflightNote => ({ text, tone: "warning" });
  const rules: [RegExp, (match: RegExpMatchArray) => PreflightNote | null][] = [
    [/^Choose an output directory before starting\.$/, () => null],
    [/^Unknown naming tokens: /, () => null],
    [/^Output directory already exists\.$/, () => info(resource.feedback.outputExists)],
    [/^Output directory will be created\.$/, () => info(copy.outputCreated)],
    [/^Output path exists but is not a directory\.$/, () => warning(copy.outputNotDirectory)],
    [/^Parent directory does not exist\.$/, () => warning(copy.parentMissing)],
    [/^自动来源尺寸/, () => info(copy.autoSourceSize)],
    [/^Auto workers selected (\d+) workers\.$/, ([, n]) => info(formatTemplate(copy.autoWorkers, { n }))],
    [/^Workers will be clamped to (\d+)\.$/, ([, n]) => warning(formatTemplate(copy.workersClamped, { n }))],
    [/^JPEG quality will be clamped to (\d+)\.$/, ([, n]) => warning(formatTemplate(copy.jpegClamped, { n }))],
    [/^Timeout will be raised to (\d+) seconds\.$/, ([, n]) => warning(formatTemplate(copy.timeoutRaised, { n }))],
    [/^(\d+) duplicate panoids will be skipped\.$/, ([, n]) => info(formatTemplate(copy.duplicates, { n }))],
    [/^(\d+) non-panoid lines were ignored\.$/, ([, n]) => warning(formatTemplate(copy.ignoredLines, { n }))],
    [/^(\d+) existing matching files will be skipped\.$/, ([, n]) => info(formatTemplate(copy.existingFiles, { n }))],
    [/^Resumable checkpoint found: (\d+) completed, (\d+) unfinished\.$/, ([, completed, pending]) => info(formatTemplate(copy.checkpoint, { completed, pending }))],
    [/^请输入 Mapillary Token/, () => warning(resource.errors.mapillaryTokenRequired)],
  ];
  for (const [pattern, map] of rules) {
    const match = note.match(pattern);
    if (match) return map(match);
  }
  return warning(note);
}

const DownloadLaunchActions = memo(function DownloadLaunchActions({
  busy,
  canStart,
  blockedReason,
  runtimeStore,
  canResume,
  startDownload,
  resumeDownload,
  resource,
}: DownloadLaunchActionsProps) {
  const state = useSyncExternalStore(runtimeStore.subscribe, runtimeStore.getStateSnapshot);
  const active = isActiveDownloadState(state);
  // Why the button is disabled, beside it; a running task disables it with its own label instead.
  const reasonShown = !active && !canStart && blockedReason.length > 0;
  const stateLabel = active
    ? state === "queued"
      ? resource.runStatus.stages.queued
      : ((resource.runStatus.states as Record<string, string>)[state] ?? state)
    : resource.download.startDownload;

  return (
    <div className="launch-actions" data-active={active}>
      <Button
        className="launch-primary"
        onClick={() => startDownload(false)}
        disabled={busy || active || !canStart}
        aria-busy={busy || active}
        aria-describedby={reasonShown ? "launch-blocked-reason" : undefined}
      >
        <PressBusyIcon busy={busy}>{active ? <CircleDot className="launch-status-icon" size={16} /> : <Play size={16} />}</PressBusyIcon>
        {stateLabel}
      </Button>
      {canResume ? (
        <Button onClick={resumeDownload} disabled={busy || active} variant="secondary">
          <PressBusyIcon busy={busy}><RefreshCcw size={16} /></PressBusyIcon> {resource.download.resumeDownload}
        </Button>
      ) : null}
      {reasonShown ? <p id="launch-blocked-reason" className="launch-blocked-reason">{blockedReason}</p> : null}
    </div>
  );
});

/** One line under the save location: whether new downloads stay on this device or take LAN Workers' help. */
function LanDownloadNotice({ language, gsv }: { language: Locale; gsv: boolean }) {
  const sharing = useSyncExternalStore(workersRuntimeStore.subscribe,
    () => workersRuntimeStore.getSnapshot().nodeRuntime?.lanSharingEnabled === true);
  const copy = {
    zh: ["新下载会自动接受已配对工作节点的贡献。影像保留在本机，不开放浏览。", "在本机下载。在节点页开启主控后，新下载会自动接受局域网工作节点的贡献。", "GSV 下载只在本机运行，局域网工作节点不参与。"],
    en: ["Paired Workers contribute automatically to new downloads. Images remain on this device and are not exposed for browsing.", "Downloads run on this device. Open a controller from Nodes to let LAN Workers contribute to new downloads.", "GSV downloads run on this device only; LAN Workers do not join them."],
    es: ["Los Workers contribuyen automáticamente a nuevas descargas. Las imágenes permanecen privadas en este equipo.", "Se descarga en este equipo. Abre un controlador en Nodos para recibir contribuciones a nuevas descargas.", "Las descargas de GSV se ejecutan solo en este equipo; los Workers de la LAN no participan."],
    ja: ["新しいダウンロードにペアリング済み Worker が自動参加します。画像はこの端末で保持し、閲覧用に公開しません。", "この端末でダウンロードします。ノードでコントローラーを公開すると、新しいダウンロードに LAN の Worker が参加できます。", "GSV のダウンロードはこの端末だけで実行され、LAN の Worker は参加しません。"],
  }[language];
  // GSV downloads run only as Kernel tasks on this device (M5).
  return <FieldDescription>{copy[gsv ? 2 : sharing ? 0 : 1]}</FieldDescription>;
}

const DownloadSetup = memo(function DownloadSetup({
  language,
  config,
  sourcePlugins,
  onSetConfig,
  parseResult,
  parseError,
  busy,
  workMode,
  onSetWorkMode,
  workerUrl,
  onSetWorkerUrl,
  workerCode,
  onSetWorkerCode,
  taskName,
  onSetTaskName,
  canResume,
  hasSources,
  canStart,
  blockedReason,
  readiness,
  runtimeStore,
  chooseFiles,
  chooseOutput,
  chooseWorkspaceRoot,
  parseInputs,
  startDownload,
  workerPromptOpen,
  resolveWorkerPrompt,
  resumeDownload,
  resource,
  onNavigate,
  onPreloadPreferences,
}: DownloadSetupProps) {
  const { download, navigation } = resource;
  const { fields, ready: settingsReady } = useAcquisitionFields(sourcePlugins, config, onSetConfig, language);

  return (
    <section className="download-setup" aria-labelledby="download-setup-title">
      {/* Always embedded under a title that already names it (the external download trigger, the quick card),
          so it stays only as the section's name for screen readers. */}
      <div className="download-section-heading sr-only">
        <h2 id="download-setup-title">{download.newDownload}</h2>
      </div>
      <FieldGroup className="download-field-group">
        <SourceSettings config={config} sourcePlugins={sourcePlugins} onSetConfig={onSetConfig} language={language}
          onOpenMetadata={() => onNavigate("metadata")} />
        {fields}
        {/* One save location: the folder the images go to. A chosen workspace decides it (<root>/<name>/images) and is
            changed in the closed disclosure under it; without one, the folder is typed or picked here. */}
        <Field>
          <FieldLabel htmlFor="output-directory">{download.output}</FieldLabel>
          <div className="output-control">
            <Input
              id="output-directory"
              value={config.outputDir}
              onChange={(event) => onSetConfig({ ...config, outputDir: event.target.value })}
              readOnly={Boolean(config.workspaceRoot)}
              placeholder={download.outputPlaceholder}
            />
            {config.workspaceRoot ? null : (
              <Button type="button" size="icon" variant="outline" onClick={chooseOutput} aria-label={download.chooseOutput} title={download.chooseOutput}>
                <FolderOpen size={16} />
              </Button>
            )}
          </div>
          {config.provider === "google" || config.provider === "mapillary"
            ? <LanDownloadNotice language={language} gsv={config.provider === "google"} />
            : <FieldDescription>{{ zh: "外部 ID 下载由本机执行。", en: "External ID downloads run on this device.",
              es: "Los ID externos se descargan en este equipo.", ja: "外部 ID の画像はこの端末で取得します。" }[language]}</FieldDescription>}
        </Field>
        <DownloadWorkspaceField
          config={config}
          onSetConfig={onSetConfig}
          chooseWorkspaceRoot={chooseWorkspaceRoot}
          resource={resource}
        />
        <Field>
          <FieldLabel htmlFor="task-name">{download.taskName}</FieldLabel>
          <Input id="task-name" value={taskName} onChange={(event) => onSetTaskName(event.target.value)} />
        </Field>
        <Separator />
        {!(config.provider === "mapillary" && config.mapillary.bbox) && <Field>
          <Button type="button" variant="outline" className="picker-row" onClick={chooseFiles}>
            <span className="picker-row-action"><FileJson size={16} /><strong>{download.sources}</strong></span>
            <span className="muted">{config.inputPaths.length ? formatTemplate(download.filesSelected, { count: config.inputPaths.length }) : download.sourceFormats}</span>
          </Button>
          {config.inputPaths.length > 0 && (
            <div className="path-list">
              {config.inputPaths.map((path) => <code key={path}>{path}</code>)}
            </div>
          )}
        </Field>}
        {!(config.provider === "mapillary" && config.mapillary.bbox) && <Field>
          <div className="field-label-row">
            <FieldLabel htmlFor="inline-panoids">{config.provider === "mapillary" ? download.pasteMapillaryIds
              : config.provider === "google" ? download.pastePanoids : "ID"}</FieldLabel>
            {!hasSources && config.provider === "google" ? (
              <Button className="sample-button" type="button" size="sm" variant="ghost" onClick={() => onSetConfig({ ...config, inlinePanoids: samplePanoid })}>
                <ClipboardCheck size={16} /> {download.trySample}
              </Button>
            ) : null}
          </div>
          <Textarea
            id="inline-panoids"
            rows={5}
            className="panoid-textarea resize-y"
            value={config.inlinePanoids}
            onChange={(event) => onSetConfig({ ...config, inlinePanoids: event.target.value })}
            placeholder={config.provider === "mapillary" ? download.mapillaryPlaceholder
              : config.provider === "google" ? download.pastePlaceholder : undefined}
            aria-invalid={!parseResult && parseError ? true : undefined}
            aria-describedby={!parseResult && parseError ? "inline-panoids-error" : undefined}
          />
          {parseResult ? <Suspense fallback={<p role="status">{getI18nResource(language).common.loading}</p>}>
            <SourceParseCard parseResult={parseResult} language={language} canUseValidOnly={config.inputPaths.length === 0 && (parseResult.panoids?.length ?? 0) > 0} onUseValidOnly={() => onSetConfig((current) => ({ ...current, inlinePanoids: (parseResult.panoids ?? []).join("\n") }))} />
          </Suspense> : null}
          {!parseResult && parseError ? <FieldError id="inline-panoids-error">{{ zh: "无法识别 ID：", en: "Couldn't read the IDs: ", es: "No se pudieron leer los ID: ", ja: "ID を読み取れません: " }[language]}{parseError}</FieldError> : null}
        </Field>}
        {readiness}
        <DownloadLaunchActions
          busy={busy}
          canStart={canStart && settingsReady}
          blockedReason={blockedReason}
          runtimeStore={runtimeStore}
          canResume={workMode === "local" && canResume && settingsReady}
          startDownload={startDownload}
          resumeDownload={resumeDownload}
          resource={resource}
        />
        {/* Shown directly under Start: an "Advanced options" disclosure hid just these two. */}
        <div className="launch-more-actions">
          <Button onClick={parseInputs} disabled={busy || !hasSources} variant="outline">
            <PressBusyIcon busy={busy}><FileCheck2 size={16} /></PressBusyIcon> {download.parse}
          </Button>
          <Button onPointerEnter={onPreloadPreferences} onFocus={onPreloadPreferences} onClick={() => onNavigate("preferences")} variant="ghost">
            <Settings2 size={16} /> {navigation.preferences}
          </Button>
        </div>
      </FieldGroup>
      <Dialog open={workerPromptOpen}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{download.noWorkerTitle}</DialogTitle>
            <DialogDescription>{download.noWorkerDescription}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => { void resolveWorkerPrompt(false); }}>
              {download.waitForWorker}
            </Button>
            <Button type="button" disabled={busy} onClick={() => { void resolveWorkerPrompt(true); }}>
              <Server size={16} /> {download.useLocalWorker}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
});

export const DownloadRunFeedback = memo(function DownloadRunFeedback({
  runtimeStore,
  expectedJobId,
  externalJobId,
  retryDisabled,
  language,
  resource,
  onDownloadRetryFailed,
  onOpenDownloadDataset,
  onCopyFailedPanoIds,
  onOpenDownloadViewer,
  onOpenOutputFolder,
}: DownloadRunFeedbackProps) {
  const snapshot = useSyncExternalStore(runtimeStore.subscribe, runtimeStore.getSnapshot);
  const { runStatus } = resource;
  if (!snapshot) return null;
  const owner = downloadFeedbackOwner(snapshot.id, expectedJobId, externalJobId);
  if (!owner) return null;
  const ownerLabel = owner === "external"
    ? { zh: "外部输入任务", en: "External input task", es: "Tarea de entrada externa", ja: "外部入力のタスク" }[language]
    : { zh: "当前项目下载", en: "Current project download", es: "Descarga del proyecto actual", ja: "現在のプロジェクトのダウンロード" }[language];
  const progress = calculateDownloadProgress(snapshot);
  const remainingSeconds = snapshot.imagesPerMinute > 0
    ? ((snapshot.total - snapshot.completed) / snapshot.imagesPerMinute) * 60
    : 0;
  const snapshotItems: [string, number | string, ReactNode][] = [
    [runStatus.downloadSpeed, formatSpeed(snapshot.bytesPerSecond, language), <Gauge size={15} />],
    [runStatus.eta, formatDuration(remainingSeconds, language), <TimerReset size={15} />],
  ];
  const stats = [
    [runStatus.total, snapshot.total.toLocaleString(language), <Database size={15} />],
    [runStatus.success, snapshot.success.toLocaleString(language), <CheckCircle2 size={15} />],
    [runStatus.failed, snapshot.failed.toLocaleString(language), <AlertTriangle size={15} />],
  ] as const;
  const stateLabel = (runStatus.states as Record<string, string>)[snapshot.state] ?? snapshot.state;
  // A stage without a label is left out rather than shown as its internal key.
  const stageLabel = (runStatus.stages as Record<string, string>)[snapshot.stage];
  // A project's run card (SessionDownloadRegion) already shows its progress, speed and time left;
  // this card is for external input runs, which have no run card of their own.
  const projectRun = owner === "project";

  return (
    <section className="download-runtime" aria-labelledby={projectRun ? undefined : "download-runtime-title"}>
      {projectRun ? null : <Card>
        <CardHeader>
          <div className="runtime-head">
            <div className="runtime-heading-copy">
              <span className="section-icon"><Gauge size={17} aria-hidden="true" /></span>
              <div>
                <h2 id="download-runtime-title">{runStatus.runSnapshot}</h2>
                {owner !== "unscoped" && <Badge variant="outline">{ownerLabel}</Badge>}
                <p role="status" aria-live="polite">{stageLabel && stageLabel !== stateLabel ? `${stateLabel} · ${stageLabel}` : stateLabel}</p>
              </div>
            </div>
            <div className="runtime-total">
              <span>{runStatus.completed}</span>
              <strong><LiveCountPair completed={snapshot.completed} total={snapshot.total} /></strong>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <div className="runtime-progress-row">
            <Progress value={progress} className="run-status-progress" aria-label={runStatus.completed} aria-valuetext={`${snapshot.completed.toLocaleString(language)} / ${snapshot.total.toLocaleString(language)}`} />
            <strong>{progress.toFixed(0)}%</strong>
          </div>

          <ItemGroup className="runtime-metrics">
            {snapshotItems.map(([label, value, icon]) => (
              <Item className="runtime-metric" size="sm" key={label}>
                <ItemMedia variant="icon">{icon}</ItemMedia>
                <ItemContent>
                  <ItemDescription>{label}</ItemDescription>
                  <ItemTitle>{value}</ItemTitle>
                </ItemContent>
              </Item>
            ))}
          </ItemGroup>
          <Collapsible className="runtime-details">
            <CollapsibleTrigger asChild>
              <Button type="button" variant="ghost" size="sm" className="details-trigger">
                <ListChecks size={15} aria-hidden="true" /> {runStatus.moreDetails} <ChevronDown className="details-chevron" size={15} aria-hidden="true" />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="runtime-expanded">
              <ItemGroup className="runtime-stats">
                {stats.map(([label, value, icon]) => (
                  <Item className="runtime-stat" size="sm" key={label}>
                    <ItemMedia variant="icon">{icon}</ItemMedia>
                    <ItemContent>
                      <ItemDescription>{label}</ItemDescription>
                      <ItemTitle>{value}</ItemTitle>
                    </ItemContent>
                  </Item>
                ))}
              </ItemGroup>
            </CollapsibleContent>
          </Collapsible>
        </CardContent>
      </Card>}
      {onOpenDownloadViewer || onOpenDownloadDataset ? <Suspense fallback={<p role="status">{getI18nResource(language).common.loading}</p>}>{isActiveDownloadState(snapshot.state) ? (
        <DownloadCurrentItem
          key={snapshot.id}
          runtimeStore={runtimeStore}
          language={language}
          stageLabels={runStatus.stages as Record<string, string>}
          showProgress={!projectRun}
          onOpenViewer={onOpenDownloadViewer}
          onOpenFolder={snapshot.outputDir ? onOpenOutputFolder : undefined}
        />
      ) : (
        <DownloadResultCard
          snapshot={snapshot}
          language={language}
          retryDisabled={retryDisabled}
          onRetryFailed={onDownloadRetryFailed
            ? (categories) => onDownloadRetryFailed(normalizeResultRetryCategories(categories))
            : undefined}
          onOpenDataset={snapshot.manifestPath && onOpenDownloadDataset
            ? () => onOpenDownloadDataset(snapshot.failed + snapshot.noMetadata + snapshot.noStreetview > 0 ? "failed" : "all") : undefined}
          onCopyFailed={snapshot.failedListPath || snapshot.failedRetryPath ? onCopyFailedPanoIds : undefined}
          onOpenViewer={snapshot.success + snapshot.exists > 0 && onOpenDownloadViewer
            ? () => openDownloadedImage(snapshot, onOpenDownloadViewer, onOpenOutputFolder) : undefined}
          onOpenFolder={snapshot.outputDir ? onOpenOutputFolder : undefined}
        />
      )}</Suspense> : null}
    </section>
  );
});

export const DownloadView = memo(function DownloadView({
  config,
  sourcePlugins,
  onSetConfig,
  busy,
  controller,
  language,
  resource,
  onNavigate,
  onPreloadPreferences,
  showFeedback = true,
  onDownloadRetryFailed,
  onOpenDownloadDataset,
  onCopyFailedPanoIds,
  onOpenDownloadViewer,
  onOpenOutputFolder,
}: DownloadViewProps) {
  const {
    parseResult,
    preflight,
    runtimeStore,
    message,
    hasSources,
    hasOutput,
    unknownTemplateTokens,
    canStart,
    workMode,
    setWorkMode,
    workerUrl,
    setWorkerUrl,
    workerCode,
    setWorkerCode,
    taskName,
    setTaskName,
    chooseFiles,
    chooseOutput,
    chooseWorkspaceRoot,
    parseInputs,
    startDownload,
    workerPromptOpen,
    resolveWorkerPrompt,
    resumeDownload,
    parseError,
  } = controller;
  const canResume = Boolean(preflight?.resumableCheckpoint || preflight?.resumableAcquisition);
  const sourceAvailable = sourceOptions(sourcePlugins, language, "ids").some(({ provider }) => provider === config.provider);
  const canStartWithMode = sourceAvailable && canStart && (workMode !== "worker" || workerUrl.trim().length > 0);

  const { download, feedback, runStatus } = resource;
  const readinessItems: [boolean, string, string][] = [
    [hasSources, download.addPanoidsCheck, hasSources ? `${formatTemplate(download.fileCount, { count: config.inputPaths.length })}${language === "zh" ? "，" : language === "ja" ? "、" : ", "}${config.inlinePanoids.trim() ? download.inlineText : download.noInlineText}` : download.needPanoids],
    [hasOutput, download.chooseOutputCheck, hasOutput ? config.outputDir : download.needOutput],
    [unknownTemplateTokens.length === 0, download.checkFilename, unknownTemplateTokens.length ? `${download.unknownToken}: ${unknownTemplateTokens.join(", ")}` : download.filenameReady],
  ];
  const preflightNotes = preflight
    ? [preflight.outputDirMessage, ...preflight.warnings]
      .filter(Boolean).map((note) => preflightNote(note, language)).filter((note): note is PreflightNote => note !== null)
    : [];
  // Beside the disabled start button: the first requirement still missing. Another cause (a source plugin that is not
  // installed) is explained where the source is chosen.
  const blockedReason = canStartWithMode ? "" : readinessItems.find(([done]) => !done)?.[2] ?? "";
  // Just above the start button. The Ready check stays closed: what is missing is already written beside the button.
  const readiness = <>
    <Collapsible className="runtime-details">
      <CollapsibleTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="details-trigger">
          <ListChecks size={15} aria-hidden="true" /> {download.readyCheck} <ChevronDown className="details-chevron" size={15} aria-hidden="true" />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="runtime-expanded">
        <ItemGroup className="readiness-list">
          {readinessItems.map(([done, label, detail]) => (
            <Item className="readiness-item" size="sm" data-state={done ? "done" : "pending"} key={label}>
              <ItemMedia variant="icon">{done ? <CircleCheck size={16} aria-hidden="true" /> : <CircleDot size={16} aria-hidden="true" />}</ItemMedia>
              <ItemContent>
                <ItemTitle>{label}</ItemTitle>
                <ItemDescription className="line-clamp-none">{detail}</ItemDescription>
              </ItemContent>
            </Item>
          ))}
        </ItemGroup>
      </CollapsibleContent>
    </Collapsible>
    {/* Sentences, all of them: a one-line Badge cut them off and only two were shown. */}
    {preflightNotes.length > 0 && <ItemGroup className="preflight-notes">{preflightNotes.map((note) => <Item variant="outline" size="sm" key={note.text} data-tone={note.tone}><ItemMedia variant="icon">{note.tone === "warning" ? <AlertTriangle size={15} aria-hidden="true" /> : <Info size={15} aria-hidden="true" />}</ItemMedia><ItemContent><ItemDescription className="line-clamp-none">{note.text}</ItemDescription></ItemContent></Item>)}</ItemGroup>}
  </>;

  return (
    <div className="download-workbench" data-view-transition>
        <DownloadSetup
          language={language}
          config={config}
          sourcePlugins={sourcePlugins}
          onSetConfig={onSetConfig}
          parseResult={parseResult}
          parseError={parseError}
          busy={busy}
          workMode={workMode}
          onSetWorkMode={setWorkMode}
          workerUrl={workerUrl}
          onSetWorkerUrl={setWorkerUrl}
          workerCode={workerCode}
          onSetWorkerCode={setWorkerCode}
          taskName={taskName}
          onSetTaskName={setTaskName}
          canResume={canResume}
          hasSources={hasSources}
          canStart={canStartWithMode}
          blockedReason={blockedReason}
          readiness={readiness}
          runtimeStore={runtimeStore}
          chooseFiles={chooseFiles}
          chooseOutput={chooseOutput}
          chooseWorkspaceRoot={chooseWorkspaceRoot}
          parseInputs={parseInputs}
          startDownload={startDownload}
          workerPromptOpen={workerPromptOpen}
          resolveWorkerPrompt={resolveWorkerPrompt}
          resumeDownload={resumeDownload}
          resource={resource}
          onNavigate={onNavigate}
          onPreloadPreferences={onPreloadPreferences}
        />

        {showFeedback && <Separator className="download-section-separator" />}
        {/* The live region stays mounted so the message is announced when it appears, not only when it changes. */}
        <div role="status" aria-live="polite">{message && <Item className="message compact-message" variant="muted" size="sm"><ItemContent><ItemDescription className="line-clamp-none">{message}</ItemDescription></ItemContent></Item>}</div>
        {showFeedback && <DownloadRunFeedback
          runtimeStore={runtimeStore}
          retryDisabled={busy}
          language={language}
          resource={resource}
          onDownloadRetryFailed={onDownloadRetryFailed}
          onOpenDownloadDataset={onOpenDownloadDataset}
          onCopyFailedPanoIds={onCopyFailedPanoIds}
          onOpenDownloadViewer={onOpenDownloadViewer}
          onOpenOutputFolder={onOpenOutputFolder}
        />}

    </div>
  );
});
