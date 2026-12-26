import { invoke, isTauri } from "../lib/invoke";
import { kernelApi, type DiscoveryJob } from "../lib/kernelApi";
import { DeleteButton } from "@/components/ui/delete-button";
import { deleteConfirmLabels } from "@/lib/deleteConfirmLabels";
import { open, save } from "@tauri-apps/plugin-dialog";
import "leaflet/dist/leaflet.css";
import "./SessionWorkspace.css";
import "./SessionDownloadOptions.css";
import { ArrowDown, ArrowUp, Check, ChevronDown, CircleHelp, FileCog, FileInput, FolderDown, FolderKanban, FolderOpen, Import, LoaderCircle, MapPinned, Plus, RefreshCcw, Save, Sparkles, Workflow } from "lucide-react";
import { PressBusyIcon } from "../components/feedback/LoadingStates";
import { Fragment, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { ActiveView } from "./AppChrome";
import type { Locale } from "../i18n";
import type { JobConfig } from "../lib/appStorage";
import { writeClipboardText } from "../lib/clipboard";
import { downloadConfigForProvider } from "../lib/downloadPreferences";
import { createFlowDocument, flowFileName, parseFlowDocument, PANOON_FLOW_SCHEMA_VERSION, type PanoOneFlowDocument } from "../lib/flowFiles";
import { followedTaskStore } from "../lib/followedTasks";
import { autoImportMap, IMPORT_TARGETS } from "../lib/importMapping";
import {
  KEYVALUE_OPS, fieldCoverage, fieldKind, keyvalueConditionsReady, keyvalueValueVisible,
  parseKeyvalueConditions, type KeyvalueCondition, type SessionPreviewResult,
} from "../lib/keyvalueFilter";
import { useToast } from "../controllers/toastContext";
import { isDownloadDiskFullError } from "../lib/sessionDownloadPresentation";
import { resolveNetworkProxy } from "../lib/networkProxy";
import { profileSettingsFromConfig } from "../lib/profiles";
import { relocateSessionPath } from "../lib/sessionPaths";
import { buildSessionPrompt } from "../lib/sessionPrompt";
import { regionIsRectangle, sourceRegionGeometry, type RegionGeometry } from "../lib/regionGeometry";
import { DEFAULT_GSV_COLLECTION_SETTINGS, gsvCollectionFromSource } from "../models/metadataSession";
import { SHAPE_BUFFER_SLIDER_MAX, lastPreviewPosition, lastShapePosition, shapeBufferMeters, shapeStepReady, type GeoJsonGeometry, type ShapeLoadResult } from "../lib/shapeFilter";
import { startVisiblePolling } from "../lib/visiblePolling";
import { isWebRuntime } from "../lib/webRuntime";
import {
  ensureWorkerConnectionPolling, generatePairingCode, isRemoteControllerUrl, normalizeControllerUrl, pairedControllerUrlValid,
  parsePanoonJoinCommand, upsertPairedController, validPairingCode, workerConnectionStore,
} from "../lib/workersSetup";
import { workspaceDir } from "../lib/workspace";
import { pageHeaderOf } from "../lib/workspaceHeader";
import {
  WORKERS_POLL_INTERVAL_MS, workersRuntimeStore, type DistributedJobSnapshot, type DistributedWorkersResponse,
  type NodeRuntimeStatus, type WorkersSetupState,
} from "../controllers/workersController";
import type { JobSnapshot } from "../models/downloadSnapshot";
import {
  metadataFieldVisible, metadataStepIssues, prepareMetadataSteps,
  type MetadataField, type MetadataOperation, type MetadataProvider,
  type MetadataStep, type MetadataWorkspaceData, type MetadataSelectionGroup, type SessionDownload,
} from "../models/metadataSession";
import { ProjectTreePanel } from "./ProjectTreePanel";
import { MetadataGroupResults } from "./MetadataGroupResults";
import { MetadataExtensionInstaller } from "./MetadataExtensionInstaller";
import { createSessionWorkspaceActions } from "./sessionWorkspaceActions";
import { useDesktopFlowBridge } from "../controllers/useDesktopFlowBridge";
import { SessionAreaRegion } from "./SessionAreaRegion";
import { providerLabel, sourceOptions, withAvailableDownloadAssets, type SourcePluginStatus } from "../lib/sourcePlugins";
import { collectionSource } from "../lib/sourceSettings";
import coreOperationsPlugin from "../../plugins/panoone.ops-core/plugin.json";
import { FolderDownloads } from "./FolderDownloads";
import { SessionDownloadRegion } from "./SessionDownloadRegion";
import { SessionImportRegion } from "./SessionImportRegion";
import { SessionStatusRegion } from "./SessionStatusRegion";
import { projectFlowStatusFor, projectFlowStatusStore } from "../lib/projectFlowStatus";
import { publishTourSignals, sameProjectPath, tourBounds, tourSampleCount, useTourControl } from "../lib/onboarding";
import { SessionCaptureActivity } from "./SessionCaptureActivity";
import { KeyvalueFilterEditor, ShapeFilterEditor } from "./SessionFilterEditors";
import { Elapsed, HelpTip } from "./SessionIndicators";
import { SessionMap, emptyPoints, type MapMode } from "./SessionMap";
import {
  regionAreaKm2, regionCoordinatesFromPayload, regionPayload,
} from "./sessionMapRegion";
import { createSessionDownloadRunner, type SessionDownloadControls } from "./sessionDownloadRunner";
import { adaptSessionDownloadSnapshot, isQueuedSessionDownload, savedSessionDownloadProgress, terminalStates, type DownloadProgress } from "./sessionDownloadSnapshot";
import {
  countText, formatEta, projectFolderName, recordForms, sessionDownloadStageLabel, uniqueIdForms, sessionOperationLabel, sessionProgressLabel, sessionProgressStepLabel,
  type Text,
} from "./sessionWorkspaceText";
import { useSessionDownloadPolling } from "./useSessionDownloadPolling";
import { useSessionPreviewPipeline, type SessionPreviewError, type SessionPreviewPending, type SessionPreviewState } from "./useSessionPreviewPipeline";

export type { SessionDownloadControls } from "./sessionDownloadRunner";
export type { Text } from "./sessionWorkspaceText";
export { regionAreaKm2, regionCoordinatesFromPayload, regionPayload } from "./sessionMapRegion";
export { SessionMap } from "./SessionMap";


const storageKey = "panoon.metadata.session.v1";
export { emptyPoints } from "./SessionMap";
import type { ImportPanelState, MetadataProgress, ProjectLoadState, RangeMode, SessionRangeMode } from "./sessionWorkspaceTypes";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Checkbox } from "@/components/ui/checkbox";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { SelectLabel, SelectSeparator } from "@/components/ui/select";
import { SessionMetadataStepFields } from "./SessionMetadataStepFields";
import { SessionMetadataInspection } from "./SessionMetadataInspection";
import { metadataOperationGroups } from "./metadataOperationGroups";
import { metadataColumnLabel } from "../lib/metadataPresentation";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import "../lib/workerOfflineNotifications";
export type { ImportPanelState, MetadataProgress, ProjectLoadState, RangeMode, SessionRangeMode } from "./sessionWorkspaceTypes";

export type SessionWorkspaceProps = {
  activeView: ActiveView;
  config: JobConfig;
  onSetConfig: React.Dispatch<React.SetStateAction<JobConfig>>;
  onRenamePaths: (previous: string, next: string) => void;
  activeProfileId: string;
  profileOptions: { id: string; name: string }[];
  sourcePlugins: SourcePluginStatus;
  coreOperationsAvailable: boolean;
  onSelectProfile: (id: string, provider: MetadataProvider) => void;
  language: Locale;
  serviceUrl: string;
  controllerUrl: string;
  initialWorkspaceDir?: string;
  projectSelectionId: string;
  projectModeEnabled: boolean;
  workersSetup: WorkersSetupState;
  onSetWorkersSetup: React.Dispatch<React.SetStateAction<WorkersSetupState>>;
  onBeforeFetch: () => Promise<void>;
  onNavigate: (view: ActiveView) => void;
  onDownloadSnapshot: (snapshot: JobSnapshot, name?: string) => void;
  onDownloadControls: (controls: SessionDownloadControls) => void;
  externalDownload: ReactNode;
  downloadFeedback: (projectJobId: string | null, retryDisabled: boolean) => ReactNode;
};


const coreOperationNames = new Set(coreOperationsPlugin.contributes.operations.map(({ name }) => name));

export function SessionWorkspace({ activeView, config, sourcePlugins, coreOperationsAvailable, onSetConfig, onRenamePaths, activeProfileId, profileOptions, onSelectProfile, language, serviceUrl, controllerUrl, initialWorkspaceDir, projectSelectionId, projectModeEnabled, workersSetup, onSetWorkersSetup, onBeforeFetch, onNavigate, onDownloadSnapshot, onDownloadControls, externalDownload, downloadFeedback }: SessionWorkspaceProps) {
  const text: Text = (zh, en, es, ja) => ({ zh, en, es, ja })[language];
  const { showToast } = useToast();
  const progressLabel = (stage?: string) => sessionProgressLabel(text, stage);
  const progressStepLabel = (step?: string) => sessionProgressStepLabel(text, step, operationLabel);
  const downloadStageLabel = (stage?: string) => sessionDownloadStageLabel(text, stage);
  function estimatedEtaSeconds(): number | null {
    if (["queued", "cancelling", "interrupted", "stop_failed"].includes(progress.state || "") || ["planning", "recovering"].includes(progress.stage || "")) return null;
    if (progress.etaSeconds !== undefined) return typeof progress.etaSeconds === "number" && Number.isFinite(progress.etaSeconds) ? progress.etaSeconds : null;
    if (progress.jobId) return null;
    if (!progressStartedAt || !progress.total || !progress.completed || progress.completed >= progress.total) return null;
    const elapsed = (Date.now() - progressStartedAt) / 1000;
    if (!Number.isFinite(elapsed) || elapsed <= 0) return null;
    return Math.max(0, (elapsed / progress.completed) * (progress.total - progress.completed));
  }
  const desktop = isTauri();
  const active = ["area", "metadata", "download"].includes(activeView);
  const [workspace, setWorkspace] = useState<MetadataWorkspaceData | null>(null);
  const [projectLoad, setProjectLoad] = useState<ProjectLoadState | null>(null);
  const [directory, setDirectory] = useState(() => localStorage.getItem(storageKey) || "");
  const defaultParentDir = workspaceDir(config.workspaceRoot, config.workspaceName) || config.outputDir;
  const previousDefaultParentDir = useRef(defaultParentDir);
  const [parentDir, setParentDir] = useState(defaultParentDir);
  useEffect(() => {
    const previous = previousDefaultParentDir.current;
    previousDefaultParentDir.current = defaultParentDir;
    setParentDir((current) => current === previous ? defaultParentDir : current);
  }, [defaultParentDir]);
  const [sessionName, setSessionName] = useState("");
  const [renameValue, setRenameValue] = useState("");
  const [externalOpen, setExternalOpen] = useState(false);
  const [folderOpen, setFolderOpen] = useState(false);
  function openExternalDownload() {
    setExternalOpen(true);
    requestAnimationFrame(() => {
      const trigger = document.getElementById("session-external-download-trigger");
      const panel = trigger?.closest(".session-external");
      const scroll = trigger?.closest<HTMLElement>('[data-slot="workspace"]');
      const header = pageHeaderOf(trigger);
      if (!trigger || !panel || !scroll || !header) {
        trigger?.scrollIntoView({ block: "start" });
        return;
      }
      // The provider controls may load after the panel opens. Follow its growth
      // only until the trigger clears the sticky header or the user scrolls.
      let expected = scroll.scrollTop;
      const observer = new ResizeObserver(() => {
        if (scroll.scrollTop !== expected || trigger.getAttribute("aria-expanded") !== "true") {
          observer.disconnect();
          return;
        }
        const gap = trigger.getBoundingClientRect().top - header.getBoundingClientRect().bottom - 4;
        if (gap > 0) scroll.scrollTop += gap;
        if (gap < 1 || scroll.scrollTop - expected >= gap - 1) observer.disconnect();
        expected = scroll.scrollTop;
      });
      observer.observe(panel);
      window.setTimeout(() => observer.disconnect(), 1000);
    });
  }
  const [provider, setProvider] = useState<MetadataProvider>(config.provider);
  const [captureBatchId, setCaptureBatchId] = useState("");
  const [batchName, setBatchName] = useState("");
  const [rangeSourceBatchId, setRangeSourceBatchId] = useState("");
  const [reusedRangeMapMode, setReusedRangeMapMode] = useState<"rectangle" | "polygon">("rectangle");
  const [rangeMode, setRangeMode] = useState<SessionRangeMode>("map-rectangle");
  const [regionGeometry, setRegionGeometry] = useState<RegionGeometry | null>(null);
  const [regionInputError, setRegionInputError] = useState("");
  const [bounds, setBounds] = useState(["", "", "", ""]);
  const [coordinateText, setCoordinateText] = useState("");
  const [distance, setDistance] = useState(463);
  const [gsvCollection, setGsvCollection] = useState(DEFAULT_GSV_COLLECTION_SETTINGS);
  const [outdoorOnly, setOutdoorOnly] = useState(true);
  const [includeHistory, setIncludeHistory] = useState(true);
  const [operations, setOperations] = useState<MetadataOperation[]>([]);
  const [operationModules, setOperationModules] = useState<string[]>([]);
  const [operation, setOperation] = useState("");
  const [steps, setSteps] = useState<MetadataStep[]>([]);
  const [shapeCache, setShapeCache] = useState<Record<string, ShapeLoadResult>>({});
  const [resultName, setResultName] = useState("");
  const [validationSubmitted, setValidationSubmitted] = useState(false);
  const [touchedMetadataFields, setTouchedMetadataFields] = useState<Set<string>>(new Set());
  const [resultMapOpen, setResultMapOpen] = useState(false);
  const [processingReceipt, setProcessingReceipt] = useState<{ revision: string; inputName: string; inputCount: number; count: number; name: string } | null>(null);
  const [resultRename, setResultRename] = useState("");
  const [flowName, setFlowName] = useState("");
  const [flowDescription, setFlowDescription] = useState("");
  const [flowScope, setFlowScope] = useState<Pick<PanoOneFlowDocument, "sources" | "requires">>({});
  const [downloadName, setDownloadName] = useState("");
  const [downloadNodeCount, setDownloadNodeCount] = useState(4);
  const [downloadMode, setDownloadMode] = useState<"local" | "controller" | "worker">("local");
  const downloadServer = controllerUrl;
  const [workerControllerUrl, setWorkerControllerUrl] = useState(() => workersSetup.pairedControllers[0]?.url ?? "");
  const [workerPairingCode, setWorkerPairingCode] = useState(() => workersSetup.pairedControllers[0]?.pairingCode ?? "");
  const [workerNodeName, setWorkerNodeName] = useState(() => workersSetup.pairedControllers[0]?.nodeName || workersSetup.nodeName);
  const [workerOutputDir, setWorkerOutputDir] = useState("");
  const [workerJoinCommand, setWorkerJoinCommand] = useState("");
  const [controllerCommandCopied, setControllerCommandCopied] = useState(false);
  const [importPanel, setImportPanel] = useState<ImportPanelState | null>(null);
  const workerLocked = useSyncExternalStore(
    workerConnectionStore.subscribe,
    workerConnectionStore.getRemoteWorkerActiveSnapshot,
  );
  const nodeRuntime = useSyncExternalStore(
    workersRuntimeStore.subscribe,
    () => workersRuntimeStore.getSnapshot().nodeRuntime,
  );
  const distributedWorkers = useSyncExternalStore(
    workersRuntimeStore.subscribe,
    () => workersRuntimeStore.getSnapshot().distributedWorkers,
  );
  const [busy, setBusy] = useState(false);
  const [metadataPending, setMetadataPending] = useState(false);
  const [discoveryJob, setDiscoveryJob] = useState<DiscoveryJob | null>(null);
  const [preview, setPreview] = useState<SessionPreviewState>(null);
  const [previewPending, setPreviewPending] = useState<{ position: number; generation: number } | null>(null);
  const [previewError, setPreviewError] = useState<{ position: number; message: string } | null>(null);
  const [previewHighlight, setPreviewHighlight] = useState(false);
  const [groupFocus, setGroupFocus] = useState<MetadataSelectionGroup | null>(null);
  useEffect(() => { setGroupFocus(null); }, [preview, workspace?.workspaceDir, workspace?.revision]);
  const [error, setError] = useState("");
  const [downloadNotice, setDownloadNotice] = useState("");
  const [progress, setProgress] = useState<MetadataProgress>({});
  const [metadataOperationId, setMetadataOperationId] = useState("");
  const metadataProgressRequestRef = useRef<Promise<MetadataProgress> | null>(null);
  function readMetadataProgress() {
    if (metadataProgressRequestRef.current) return metadataProgressRequestRef.current;
    const pending = invoke<MetadataProgress>("metadata_progress");
    metadataProgressRequestRef.current = pending;
    const release = () => {
      if (metadataProgressRequestRef.current === pending) metadataProgressRequestRef.current = null;
    };
    void pending.then(release, release);
    return pending;
  }
  const [progressStartedAt, setProgressStartedAt] = useState(0);
  const [activeDownload, setActiveDownload] = useState<SessionDownload | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null);
  const requestBusy = useRef(false);
  const projectGeneration = useRef(0);
  const previewBusy = useRef<Promise<void> | null>(null);
  // While another project opens, the previous one is dimmed and must not take keyboard or pointer input:
  // everything in the section except the loading card is inert (also children React adds meanwhile).
  const sectionRef = useRef<HTMLElement>(null);
  const [recollectPrompt, setRecollectPrompt] = useState<{ batchName: string; resolve: (confirmed: boolean) => void } | null>(null);
  // The prompt (and its batch name) stays while the dialog fades out; only `recollectOpen` closes it.
  const [recollectOpen, setRecollectOpen] = useState(false);
  const answerRecollect = (confirmed: boolean) => { recollectPrompt?.resolve(confirmed); setRecollectOpen(false); };
  const headingId = useId();
  const loadingProject = !!projectLoad;
  useEffect(() => {
    const section = sectionRef.current;
    if (!section || !loadingProject) return;
    const apply = () => { for (const child of Array.from(section.children)) child.toggleAttribute("inert", !child.classList.contains("session-project-loading")); };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(section, { childList: true });
    return () => { observer.disconnect(); for (const child of Array.from(section.children)) child.removeAttribute("inert"); };
  }, [loadingProject]);
  const busyRef = useRef(false);
  const metadataPendingRef = useRef(metadataPending);
  metadataPendingRef.current = metadataPending;
  const operationModulesRef = useRef(operationModules);
  operationModulesRef.current = operationModules;
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const workerLockedRef = useRef(workerLocked);
  workerLockedRef.current = workerLocked;
  const snapshotCallback = useRef(onDownloadSnapshot);
  snapshotCallback.current = onDownloadSnapshot;
  const controlsCallback = useRef(onDownloadControls);
  controlsCallback.current = onDownloadControls;
  const captureBatch = workspace?.manifest.batches.find((item) => item.id === captureBatchId);
  const reusableRangeBatches = workspace?.manifest.batches.filter((batch) => batch.source.kind === "area"
    && (batch.source.regionGeometry || (batch.source.boundsCoordinates?.length || 0) >= 3 || batch.source.bbox?.length === 4)) || [];
  const source = activeView === "area" ? captureBatch?.provider || provider : workspace?.provider || provider;
  const draftProject = !captureBatch;
  const areaMapMode: MapMode = captureBatch ? null
    : rangeMode === "batch" ? (rangeSourceBatchId ? reusedRangeMapMode : null)
      : rangeMode === "map-rectangle" ? "rectangle" : rangeMode === "map-polygon" ? "polygon" : null;

  function adoptWorkspace(value: MetadataWorkspaceData) {
    const previous = workspaceRef.current;
    if (previous && (previous.manifest.id !== value.manifest.id || previous.provider !== value.provider)) {
      setFlowScope({});
    }
    if (!previous || previous.manifest.id !== value.manifest.id || previous.revision !== value.revision) {
      setOperationModules(value.operationModules ?? []);
      setPreview(null);
      setGroupFocus(null);
    }
    workspaceRef.current = value;
    setWorkspace(value);
    if (previous?.revision !== value.revision || previous?.manifest.id !== value.manifest.id) {
      setPreview(null); setPreviewPending(null); setPreviewError(null);
      setPreviewHighlight(false);
      setValidationSubmitted(false); setTouchedMetadataFields(new Set());
    }
    setDirectory(value.workspaceDir);
    localStorage.setItem(storageKey, value.workspaceDir);
    setRenameValue(value.manifest.name);
    setFlowName((current) => {
      if (current.trim()) return current;
      const name = value.manifest.name || text("项目", "project", "proyecto", "プロジェクト");
      return text(`${name} 处理方案`, `${name} flow`, `Flujo de ${name}`, `${name} フロー`);
    });
    if (value.provider) onSetConfig((current) => current.provider === value.provider ? current : { ...current, provider: value.provider! });
    if (previous?.provider && value.provider && previous.provider !== value.provider) {
      setSteps([]);
      setPreview(null);
    }
    setResultRename(value.manifest.revisions.find((item) => item.id === value.revision)?.name || "");
    setOperations(value.operations);
    setOperation((old) => value.operations.some((item) => item.name === old) ? old : value.operations[0]?.name || "");
    if (previous?.manifest.id === value.manifest.id && previous.workspaceDir !== value.workspaceDir) {
      onRenamePaths(previous.workspaceDir, value.workspaceDir);
      setSteps((current) => current.map((step) => Object.fromEntries(Object.entries(step).map(([key, item]) =>
        [key, typeof item === "string" ? relocateSessionPath(item, previous.workspaceDir, value.workspaceDir) : item])) as MetadataStep));
      setOperationModules((current) => current.map((path) => relocateSessionPath(path, previous.workspaceDir, value.workspaceDir)));
      setActiveDownload((current) => current ? value.manifest.downloads?.find((item) => item.id === current.id) || null : null);
      setDownloadProgress(null);
      const download = value.manifest.downloads?.find((item) => item.id === activeDownload?.id);
      if (download?.jobId) controlsCallback.current({
        jobId: download.jobId,
        cancel: async () => { throw new Error(text("此下载任务已经结束。", "This download task has finished.", "Esta tarea de descarga ya terminó.", "このダウンロードタスクは終了しています。")); },
        setPaused: async () => { throw new Error(text("此下载任务已经结束。", "This download task has finished.", "Esta tarea de descarga ya terminó.", "このダウンロードタスクは終了しています。")); },
        retry: async (categories) => { await execute(async () => { await launchDownload(download, categories); onNavigate("download"); }); },
      });
    }
    if (!previous || previous.manifest.id !== value.manifest.id) {
      setSteps([]);
      setOperationModules(value.operationModules ?? []);
      setGroupFocus(null);
      const batch = value.manifest.batches.find((item) => item.id === value.manifest.activeBatchId && item.source.kind === "area");
      setCaptureBatchId(batch?.id || "");
      setBatchName("");
      setRangeMode("map-rectangle");
      setRangeSourceBatchId("");
      updateCoordinates(sourceRegionGeometry(batch?.source));
      setRegionInputError("");
      restoreCollectionOptions(collectionSource(batch));
      const downloads = value.manifest.downloads || [];
      const running = downloads.find((item) => item.jobId && !terminalStates.includes(item.state || ""));
      const selected = running || downloads.slice().reverse().find((item) => item.jobId && item.state !== "completed");
      setActiveDownload(selected || null);
      setDownloadProgress(savedSessionDownloadProgress(selected));
    }
  }
  // 读取 Start window 交接的数据，或者通过 session_open 打开项目。
  async function openProject(pathValue: string): Promise<boolean> {
    const path = pathValue.trim().replace(/[\\/]+$/, "");
    if (!path) return false;
    const generation = ++projectGeneration.current;
    // Start window 已检查的项目数据由 Rust 暂存并交接。
    if (desktop && !isWebRuntime()) {
      try {
        const staged = await invoke<MetadataWorkspaceData | null>("take_project_workspace", { path });
        if (generation !== projectGeneration.current) return false;
        if (staged) {
          setError("");
          setProjectLoad(null);
          adoptWorkspace(staged);
          openedInitialRef.current = path;
          return true;
        }
      } catch (reason) {
        if (generation === projectGeneration.current) setError(String(reason instanceof Error ? reason.message : reason));
        return false;
      }
    }
    setProjectLoad({ path, name: projectFolderName(path), startedAt: Date.now() });
    setError("");
    let ownsRequest = false;
    try {
      while (requestBusy.current) await new Promise((resolve) => window.setTimeout(resolve, 80));
      if (generation !== projectGeneration.current) return false;
      requestBusy.current = true;
      busyRef.current = true;
      ownsRequest = true;
      const operationId = crypto.randomUUID();
      setMetadataOperationId(operationId);
      setProgress({ stage: "opening_project", operationId });
      const value = await invoke<MetadataWorkspaceData>("metadata_request", {
        waitForIdle: true,
        request: { action: "session_open", operationId, workspaceDir: path },
      });
      if (generation !== projectGeneration.current) return false;
      setDownloadNotice("");
      adoptWorkspace(value);
      setError("");
      openedInitialRef.current = path;
      return true;
    } catch (reason) {
      if (generation !== projectGeneration.current) return false;
      setError(String(reason instanceof Error ? reason.message : reason));
      return false;
    } finally {
      // 当前请求负责释放自己占用的元信息通道。
      if (ownsRequest) {
        requestBusy.current = false;
        busyRef.current = false;
      }
      if (generation === projectGeneration.current) setProjectLoad(null);
    }
  }
  async function request(action: string, extra: Record<string, unknown> = {}, options: { stage?: string; silent?: boolean } = {}) {
    const batchService = workspaceRef.current?.manifest.batches.find((entry) => entry.id === extra.batchId)?.source.serviceUrl;
    const downloadService = typeof extra.serverUrl === "string" ? extra.serverUrl
      : workspaceRef.current?.manifest.downloads?.find((entry) => entry.id === extra.downloadId)?.serverUrl;
    const targetService = downloadService || batchService || (typeof extra.serviceUrl === "string" ? extra.serviceUrl : serviceUrl);
    const servicePairingCode = workersSetup.pairedControllers.find((entry) => normalizeControllerUrl(entry.url) === normalizeControllerUrl(targetService))?.pairingCode;
    const retainedRevision = ["session_rename", "session_prepare_download", "session_record_download"].includes(action) ? workspaceRef.current?.revision || "raw" : "raw";
    // Renames are short single actions: the button shows the wait, not the task progress card.
    const reportsProgress = !options.silent && !["session_inspect", "session_rename", "result_rename"].includes(action);
    const operationId = crypto.randomUUID();
    if (reportsProgress) {
      setMetadataOperationId(operationId);
      setProgress({ stage: options.stage || action, operationId });
      setMetadataPending(true);
    }
    try {
      const switchingRevision = action === "session_inspect" && extra.revision !== workspaceRef.current?.revision;
      const modules = switchingRevision ? {} : { operationModules,
        extensions: workspaceRef.current?.extensions, extensionsDir: workspaceRef.current?.extensionsDir,
        extensionPython: workspaceRef.current?.extensionPython };
      return await invoke<MetadataWorkspaceData>("metadata_request", { request: { action, workspaceDir: workspaceRef.current?.workspaceDir || directory, revision: retainedRevision, ...modules,
        ...extra, serviceUrl: targetService, servicePairingCode, operationId } });
    } finally {
      if (reportsProgress) setMetadataPending(false);
    }
  }
  async function execute(operation: () => Promise<void>): Promise<boolean> {
    if (requestBusy.current) return false;
    requestBusy.current = true;
    busyRef.current = true;
    setBusy(true); setError("");
    try {
      // 预览与真实处理共用元信息单请求通道：先等待在途预览结束，避免真实处理被拒绝。
      const pendingPreview = previewBusy.current;
      if (pendingPreview) await pendingPreview;
      await operation();
      return true;
    }
    catch (reason) {
      if (isDownloadDiskFullError(reason)) {
        showToast("warning",
          text("下载磁盘空间不足", "Download drive is full", "El disco de descarga está lleno", "ダウンロード先の空き容量が不足しています"),
          text("释放空间后，点击“继续下载”即可从当前进度恢复。",
            "Free up space, then select Resume download to continue from here.",
            "Libera espacio y selecciona Continuar descarga para reanudarla.",
            "空き容量を確保してから「ダウンロードを再開」を選んでください。"));
      } else {
        setError(String(reason));
      }
      return false;
    }
    finally { requestBusy.current = false; busyRef.current = false; setBusy(false); }
  }
  async function run(action: string, extra: Record<string, unknown> = {}) {
    while (requestBusy.current) await new Promise((resolve) => window.setTimeout(resolve, 50));
    return execute(async () => { adoptWorkspace(await request(action, extra)); });
  }
  useEffect(() => {
    ensureWorkerConnectionPolling(workersSetup.controllerPort);
  }, [workersSetup.controllerPort]);
  const openedInitialRef = useRef("");
  const openingInitialRef = useRef("");
  const handledSelectionRef = useRef("");
  useEffect(() => {
    if (!projectModeEnabled || !desktop || !initialWorkspaceDir) return;
    if (projectSelectionId === handledSelectionRef.current
        && (workspaceRef.current || openingInitialRef.current === initialWorkspaceDir)) return;
    handledSelectionRef.current = projectSelectionId;
    // 处理新交接的项目，并让 React StrictMode 共用正在执行的读取请求。
    openingInitialRef.current = initialWorkspaceDir;
    void openProject(initialWorkspaceDir).finally(() => {
      if (openingInitialRef.current === initialWorkspaceDir) openingInitialRef.current = "";
    });
  }, [desktop, initialWorkspaceDir, projectSelectionId, projectModeEnabled]);
  useEffect(() => {
    if (!projectModeEnabled || !desktop || activeView !== "download") return;
    let cancelled = false;
    const refresh = async () => {
      const runtime = await invoke<NodeRuntimeStatus>("get_node_runtime_status", { controllerPort: workersSetup.controllerPort });
      if (cancelled) return;
      workersRuntimeStore.update((current) => ({ ...current, nodeRuntime: runtime }));
      if (!runtime.controllerRunning) return;
      const workers = await invoke<DistributedWorkersResponse>("get_distributed_workers", { serverUrl: controllerUrl }).catch(() => null);
      if (!cancelled && workers) workersRuntimeStore.update((current) => ({ ...current, distributedWorkers: workers }));
    };
    void refresh().catch(() => undefined);
    const stop = startVisiblePolling({ intervalMs: WORKERS_POLL_INTERVAL_MS, task: refresh });
    return () => { cancelled = true; stop(); };
  }, [desktop, activeView, downloadMode, workersSetup.controllerPort, controllerUrl, projectModeEnabled]);
  useEffect(() => {
    // 未收到 Start window 的项目目录时，读取之前保存的目录。
    if (!projectModeEnabled || !desktop || !directory || initialWorkspaceDir) return;
    if (directory === openedInitialRef.current || directory === openingInitialRef.current) return;
    openingInitialRef.current = directory;
    void openProject(directory).finally(() => {
      if (openingInitialRef.current === directory) openingInitialRef.current = "";
    });
  }, [desktop, directory, initialWorkspaceDir, projectModeEnabled]);
  useEffect(() => {
    if (!projectModeEnabled || !desktop || workspace || directory || projectLoad) return;
    let current = true;
    void invoke<{ operations: MetadataOperation[] }>("metadata_request", { request: { action: "operations", provider } }).then((value) => {
      if (current) { setOperations(value.operations); setOperation(value.operations[0]?.name || ""); }
    }).catch((reason) => { if (current) setError(String(reason)); });
    return () => { current = false; };
  }, [desktop, provider, projectModeEnabled, projectLoad, directory, workspace]);
  useEffect(() => {
    if (metadataPending || discoveryJob || projectLoad) {
      setProgressStartedAt((current) => current || Date.now());
    } else {
      setProgressStartedAt(0);
    }
  }, [metadataPending, discoveryJob, projectLoad]);
  useEffect(() => {
    if (!metadataPending || !desktop) return;
    let disposed = false;
    let timer: number;
    let failures = 0;
    async function poll() {
      try {
        const value = await readMetadataProgress();
        if (!disposed && value.operationId === metadataOperationId) {
          setProgress({ ...value, lastReceivedAtMillis: Date.now() });
          failures = 0;
        }
      } catch (reason) {
        failures += 1;
        if (!disposed) setProgress((current) => ({ ...current, pollingError: String(reason) }));
      } finally {
        if (!disposed) timer = window.setTimeout(poll, [1000, 2000, 5000][Math.min(Math.max(failures - 1, 0), 2)]);
      }
    }
    void poll();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [metadataPending, metadataOperationId, desktop]);
  useEffect(() => {
    if (!projectLoad || !desktop) return;
    let disposed = false;
    let timer: number;
    let failures = 0;
    async function poll() {
      try {
        const value = await readMetadataProgress();
        if (!disposed && value.stage && value.operationId === metadataOperationId) {
          setProgress({ ...value, lastReceivedAtMillis: Date.now() });
          failures = 0;
        }
      } catch (reason) {
        failures += 1;
        if (!disposed) setProgress((current) => ({ ...current, pollingError: String(reason) }));
      } finally {
        if (!disposed) timer = window.setTimeout(poll, failures ? [1000, 2000, 5000][Math.min(failures - 1, 2)] : 500);
      }
    }
    void poll();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [projectLoad?.path, metadataOperationId, desktop]);
  const desktopFlow = useDesktopFlowBridge({
    enabled: desktop && !isWebRuntime() && !!workspace,
    language,
    draft: {
      workspaceDir: workspace?.workspaceDir || "",
      revision: workspace?.revision || "",
      busy: busy || metadataPending || workerLocked || !!projectLoad,
      flow: {
        ...createFlowDocument({ name: flowName, description: flowDescription, provider: workspace?.provider || source,
          ...flowScope,
          operationModules, extensions: workspace?.extensions, extensionsDir: workspace?.extensionsDir,
          extensionPython: workspace?.extensionPython, steps }),
        name: flowName, description: flowDescription,
      },
    },
    apply: (flow, catalog) => {
      const selected = workspaceRef.current;
      if (!selected) throw new Error(text("当前项目已经关闭。", "The project is closed.", "El proyecto está cerrado.", "プロジェクトは閉じられています。"));
      adoptWorkspace({ ...selected, operations: catalog, operationModules: flow.operationModules,
        extensions: flow.extensions, extensionsDir: flow.extensionsDir, extensionPython: flow.extensionPython });
      setOperationModules(flow.operationModules);
      setOperation(catalog[0]?.name || "");
      setFlowName(flow.name);
      setFlowDescription(flow.description);
      setFlowScope({ sources: flow.sources, requires: flow.requires });
      setSteps(flow.steps);
      setShapeCache({});
      setPreview(null); setPreviewPending(null); setPreviewError(null); setPreviewHighlight(false);
      setValidationSubmitted(false); setTouchedMetadataFields(new Set());
      onNavigate("metadata");
    },
  });
  const {
    updateCoordinates,
    changeRangeMode,
    updateMapCoordinates,
    assertMetadataUnlocked,
    chooseDirectory,
    createSession,
    fetchSession,
    refetchSession,
    importFiles,
    chooseInputFiles,
    applyInputImport,
    loadFlowFile,
    saveFlowFile,
    chooseOperationModules,
    removeOperationModule,
    updateStep,
    updateKeyvalueStep,
    chooseShapeFile,
    moveStep,
  } = createSessionWorkspaceActions({
    text,
    language,
    config,
    workspace,
    workspaceRef,
    workerLockedRef,
    request,
    adoptWorkspace,
    openProject,
    onBeforeFetch,
    controllerPort: workersSetup.controllerPort,
    setDiscoveryJob,
    onNavigate,
    operations,
    setOperations,
    operationModules,
    setOperationModules,
    setOperation,
    steps,
    setSteps,
    setShapeCache,
    importPanel,
    setImportPanel,
    provider,
    source,
    batchName,
    setBatchName,
    sessionName,
    parentDir,
    setParentDir,
    regionGeometry,
    setRegionGeometry,
    regionInputError,
    setRegionInputError,
    setCoordinateText,
    setBounds,
    distance,
    gsvCollection,
    rangeMode,
    setRangeMode,
    rangeSourceBatchId,
    setRangeSourceBatchId,
    reusedRangeMapMode,
    captureBatchId,
    setCaptureBatchId,
    flowName,
    setFlowName,
    flowDescription,
    setFlowDescription,
    flowScope,
    setFlowScope,
    onFlowSaved: desktopFlow.markSaved,
    outdoorOnly,
    includeHistory,
    serviceUrl,
    confirmRecollect: (batchName) => new Promise<boolean>((resolve) => { setRecollectPrompt({ batchName, resolve }); setRecollectOpen(true); }),
  });
  const { rememberWorkerController, startWorkerConnection, applyJoinCommand, launchDownload } = createSessionDownloadRunner({
    activeProfileId, config, text, downloadMode, downloadName, downloadNodeCount, downloadServer,
    workerControllerUrl, workerPairingCode, workerNodeName, workerJoinCommand, workerOutputDir, workersSetup, workspaceRef,
    workerLockedRef, onBeforeFetch, onNavigate, onSetWorkersSetup, request, adoptWorkspace,
    assertMetadataUnlocked, setActiveDownload, setDownloadProgress, setDownloadNotice, setDownloadName,
    setWorkerControllerUrl, setWorkerPairingCode, setWorkerJoinCommand, setError,
  });
  const availableOperations = useMemo(() => coreOperationsAvailable ? operations : operations.filter(({ name, operationSource }) =>
    operationSource ? operationSource.kind !== "builtin" : !coreOperationNames.has(name)), [coreOperationsAvailable, operations]);
  useSessionPreviewPipeline({
    desktop, language, workspace, steps, operations: availableOperations, metadataPending, busy, shapeCache,
    workspaceRef, busyRef, metadataPendingRef, operationModulesRef, previewBusy, execute,
    setPreview, setPreviewPending, setPreviewError, setShapeCache,
  });
  useSessionDownloadPolling({
    activeDownload, desktop, controllerPort: workersSetup.controllerPort, ensureController: onBeforeFetch,
    text, workspaceRef, requestBusy, request, adoptWorkspace, execute,
    launchDownload, onNavigate, snapshotCallback, controlsCallback,
    setActiveDownload, setDownloadProgress, setError, setDownloadNotice,
  });

  const operationLabel = (name: string) => sessionOperationLabel(operations, language, name);
  useEffect(() => {
    const suggested = workspace?.manifest.name?.trim();
    if (suggested) setDownloadName((current) => current.trim() ? current : suggested);
  }, [workspace?.workspaceDir, workspace?.manifest.name]);
  const downloadRunning = !!activeDownload && !terminalStates.includes(activeDownload.state || "");
  const downloadSettingsProvider = workspace?.provider ?? config.provider;
  const downloadSettings = withAvailableDownloadAssets(downloadConfigForProvider(config, downloadSettingsProvider), sourcePlugins);
  const downloadSourceAvailable = sourceOptions(sourcePlugins, language, "image").some(({ provider }) => provider === downloadSettingsProvider);
  const downloadSettingsProfileId = downloadSettingsProvider === config.provider ? activeProfileId
    : downloadSettings.activeDownloadProfileId ?? "custom";
  const downloadPercent = downloadProgress?.total
    ? Math.min(100, Math.round((downloadProgress.completed / downloadProgress.total) * 100))
    : 0;
  const controllerRunning = Boolean(nodeRuntime?.controllerRunning);
  const controllerShareUrl = nodeRuntime?.lanUrls[0] ?? controllerUrl;
  const controllerJoinCommand = `panoon://join?${new URLSearchParams({ server: controllerShareUrl, code: workersSetup.pairingCode }).toString()}`;
  const activeFollowed = !!activeDownload && activeDownload.mode === "distributed" && isRemoteControllerUrl(activeDownload.serverUrl ?? "");
  const queuedDownload = workspace?.manifest.downloads?.find(isQueuedSessionDownload);
  const attemptedQueuedDownload = useRef("");
  useEffect(() => {
    if (!desktop || !projectModeEnabled || !workspace || !queuedDownload || downloadRunning
        || busy || metadataPending || projectLoad || requestBusy.current) return;
    const key = `${workspace.workspaceDir}\n${queuedDownload.id}`;
    if (attemptedQueuedDownload.current === key) return;
    attemptedQueuedDownload.current = key;
    void execute(() => launchDownload(queuedDownload));
  }, [desktop, projectModeEnabled, workspace, queuedDownload, downloadRunning,
    busy, metadataPending, projectLoad, execute, launchDownload]);

  async function removeQueuedDownload(download: SessionDownload) {
    adoptWorkspace(await request("session_record_download", {
      downloadId: download.id, state: "prepared",
    }, { stage: "record_download" }));
  }

  const downloadHistory = (workspace?.manifest.downloads || [])
    .filter((item) => isQueuedSessionDownload(item) || !isRemoteControllerUrl(item.serverUrl ?? ""))
    .map((item) => item.id === activeDownload?.id
      ? { ...item, state: downloadProgress?.state ?? activeDownload.state, jobId: activeDownload.jobId }
      : item);
  // The sidebar shows the open project's progress on the three pipeline pages.
  useEffect(() => {
    projectFlowStatusStore.set(projectFlowStatusFor(workspace, { downloading: downloadRunning, downloads: downloadHistory }));
  });
  useEffect(() => () => projectFlowStatusStore.set(null), []);
  // First-download tour (docs/design/first-panorama-onboarding.md §7, §9): in its
  // sample project, report the flow's state and apply the area and sampling presets.
  const tourControl = useTourControl();
  const tourHere = tourControl.step !== null && sameProjectPath(workspace?.workspaceDir, tourControl.projectDir);
  const tourPresets = useRef(new Set<string>());
  useEffect(() => {
    if (!tourHere) return;
    publishTourSignals({
      workspaceDir: workspace?.workspaceDir ?? "",
      regionApplied: Boolean(regionGeometry) && !regionInputError,
      metadataPending,
      batches: workspace?.manifest.batches.length ?? 0,
      records: workspace?.summary.count ?? 0,
      error: Boolean(error),
      sampleAvailable: availableOperations.some(({ name }) => name === "random_sample"),
      processed: processingReceipt?.count ?? null,
      download: downloadProgress
        ? { state: downloadProgress.state, success: downloadProgress.success, exists: downloadProgress.exists, failed: downloadProgress.failed }
        : activeDownload ? { state: activeDownload.state ?? "", success: 0, exists: 0, failed: 0 } : null,
      downloadDir: activeDownload ? activeDownload.imageDir || activeDownload.outputDir || "" : "",
      sources: sourcePlugins === undefined ? "loading"
        : sourceOptions(sourcePlugins, language, "region").some(({ provider }) => provider === "google") ? "ready" : "failed",
    });
  });
  // Each preset applies once per tour project.
  const tourPresetKey = (name: string) => `${tourControl.projectDir}\n${name}`;
  useEffect(() => {
    if (!tourHere || tourControl.step !== "area" || tourPresets.current.has(tourPresetKey("area"))) return;
    tourPresets.current.add(tourPresetKey("area"));
    if (regionGeometry || (workspace?.manifest.batches.length ?? 0) > 0) return;
    if (provider !== "google") setProvider("google");
    setRangeSourceBatchId("");
    setRangeMode("bounds");
    setBounds([...tourBounds]);
    setRegionInputError("");
  }, [tourHere, tourControl.step, regionGeometry, workspace, provider]);
  useEffect(() => {
    if (!tourHere || tourControl.step !== "sample" || tourPresets.current.has(tourPresetKey("sample"))) return;
    const sample = availableOperations.find(({ name }) => name === "random_sample");
    if (!sample) return;
    tourPresets.current.add(tourPresetKey("sample"));
    setSteps((current) => current.some(({ name }) => name === sample.name) ? current
      : [...current, { ...sample.defaults, name: sample.name, mode: "count", count: tourSampleCount }]);
  }, [tourHere, tourControl.step, availableOperations]);
  const revisions = workspace?.manifest.revisions || [];
  const selectedRevision = revisions.find((item) => item.id === workspace?.revision);
  const metadataResults = [...(workspace?.manifest.rawRevisions || []), ...revisions];
  function metadataResultLabel(item: (typeof metadataResults)[number]) {
    const batch = workspace?.manifest.batches.find((batch) => batch.id === item.batchId);
    return `${batch?.name || item.batchId} · ${providerLabel(item.provider, sourcePlugins, language)} · ${item.name || item.id} · ${item.summary.count}`;
  }
  const inputVersion = metadataResults.find((item) => item.id === workspace?.revision);
  const inputBatchName = workspace?.manifest.batches.find((item) => item.id === inputVersion?.batchId)?.name;
  const inputName = [inputBatchName, inputVersion?.name || workspace?.revision].filter(Boolean).join(" · ");
  const stepIssues = useMemo(() => metadataStepIssues(steps, availableOperations, language), [steps, availableOperations, language]);
  const operationGroups = metadataOperationGroups(availableOperations, text);
  const selectedOperation = availableOperations.find(({ name }) => name === operation) ?? availableOperations[0];
  function markMetadataField(position: number, key: string) {
    setTouchedMetadataFields((current) => new Set([...current, `${position}:${key}`]));
  }
  function highlightPreview(value: boolean) {
    setPreviewHighlight(value);
    if (value) setResultMapOpen(true);
  }
  // The previewed filter step shows its error beside its conditions; the preview card shows any other, once.
  // The keyword and shape editors show their own preview error inline; every other step (group selection) has only the card.
  const cardPreviewError = previewError && !["filter_by_keyvalue", "filter_by_shape"].includes(steps[previewError.position]?.name ?? "") ? previewError : null;
  /** Shows the step errors and moves focus to the first invalid field; true when there was one. */
  function focusFirstStepIssue() {
    if (!stepIssues.length) return false;
    flushSync(() => setValidationSubmitted(true));
    const issue = stepIssues[0];
    const target = document.getElementById(`metadata-step-${issue.position}-${issue.key}`) || document.getElementById(`metadata-step-${issue.position}`);
    target?.focus(); target?.scrollIntoView({ block: "center", behavior: "instant" });
    return true;
  }
  function processMetadata() {
    if (!workspace) return;
    if (focusFirstStepIssue()) return;
    const originalName = inputName;
    const originalCount = workspace.summary.count;
    const revision = workspace.revision;
    void execute(async () => {
      const result = await request("session_process", { revision, name: resultName.trim(), steps: prepareMetadataSteps(steps, availableOperations, language) });
      adoptWorkspace(result);
      setProcessingReceipt({ revision: result.revision, inputName: originalName, inputCount: originalCount, count: result.summary.count, name: result.manifest.revisions.find((item) => item.id === result.revision)?.name || result.revision });
      setResultName(""); setSteps([]); setValidationSubmitted(false); setTouchedMetadataFields(new Set());
      setPreview(null); setPreviewPending(null); setPreviewError(null); setPreviewHighlight(false); setResultMapOpen(false);
    });
  }
  function restoreCollectionOptions(saved: ReturnType<typeof collectionSource>) {
    setDistance(saved?.samplingIntervalMeters ?? saved?.crawlingDistanceMeters ?? 463);
    setGsvCollection(gsvCollectionFromSource(saved));
    setOutdoorOnly(saved?.outdoorOnly ?? true);
    setIncludeHistory(saved?.includeHistory ?? true);
  }
  function chooseCaptureBatch(batchId: string) {
    const batch = workspace?.manifest.batches.find((item) => item.id === batchId);
    setCaptureBatchId(batchId);
    updateCoordinates(sourceRegionGeometry(batch?.source));
    setRegionInputError("");
    restoreCollectionOptions(collectionSource(batch));
    setBatchName("");
    setRangeMode("map-rectangle");
    setRangeSourceBatchId("");
  }
  function reuseBatchRange(batchId: string) {
    const batch = reusableRangeBatches.find((item) => item.id === batchId);
    setRangeSourceBatchId(batch?.id || "");
    const region = sourceRegionGeometry(batch?.source);
    setReusedRangeMapMode(regionIsRectangle(region) ? "rectangle" : "polygon");
    updateCoordinates(region);
    setRegionInputError("");
  }
  const hasRegion = Boolean(regionGeometry) && !regionInputError;
  const standardColumns = source === "google" ? ["source_id", "longitude", "latitude", "year", "month", "time_precision", "capture_type", "heading", "width", "height"] : ["source_id", "longitude", "latitude", "captured_at", "image_type", "sequence_id"];
  const declaredColumns = workspace?.fields?.filter((field) => field.declaredType && field.count > 0).map((field) => field.key) ?? [];
  const columns = [...new Set([...standardColumns, ...declaredColumns])];
  const livePoints = metadataPending && progress.points?.length ? progress.points : emptyPoints;
  const collectionProgress: MetadataProgress = discoveryJob ? {
    jobId: discoveryJob.jobId, state: discoveryJob.state,
    stage: discoveryJob.progress?.stage === "importing" ? "saving_metadata" : "fetching_metadata",
    completed: discoveryJob.progress?.done, total: discoveryJob.progress?.total ?? undefined,
    images: discoveryJob.progress?.records ?? undefined,
  } : progress;
  const etaSeconds = metadataPending ? estimatedEtaSeconds() : null;
  const areaMapPoints = livePoints.length ? livePoints : captureBatch?.id === workspace?.batchId ? workspace?.points || emptyPoints : emptyPoints;
  const areaTitle = rangeMode === "map-polygon" ? text("多边形范围", "Polygon area", "Área poligonal", "ポリゴン範囲")
    : rangeMode === "bounds" ? text("经纬度范围", "Coordinate bounds", "Límites de coordenadas", "緯度経度の範囲")
      : rangeMode === "polygon-coordinates" ? text("区域 JSON", "Area JSON", "JSON del área", "範囲 JSON")
        : rangeMode === "batch" ? text("复用批次范围", "Reuse batch area", "Reutilizar área del lote", "バッチの範囲を再利用")
          : text("矩形范围", "Rectangle area", "Área rectangular", "矩形範囲");
  const areaInstruction = rangeMode === "map-polygon"
    ? text("依次点击至少三个顶点并完成绘制；可以添加多个多边形及内部空洞，选择边界后可以拖动顶点调整。", "Draw at least three vertices and finish drawing. Add polygons and holes, then select a ring to adjust its vertices.", "Haz clic en al menos tres vértices y termina el dibujo. Puedes añadir varios polígonos y huecos; selecciona un contorno para ajustar sus vértices.", "3 つ以上の頂点を順にクリックして描画を完了します。複数のポリゴンや穴を追加でき、境界を選ぶと頂点を調整できます。")
    : rangeMode === "bounds"
      ? text("填写西、南、东、北四个经纬度值，点击“应用矩形范围”后在地图中确认区域。", "Enter west, south, east and north bounds, then choose Apply rectangle to confirm the area on the map.", "Introduce los límites oeste, sur, este y norte y elige Aplicar rectángulo para confirmar el área en el mapa.", "西・南・東・北の値を入力し、「矩形の範囲を適用」を選んで地図上で範囲を確認します。")
      : rangeMode === "polygon-coordinates"
        ? text("粘贴 GeoJSON Polygon、MultiPolygon、FeatureCollection 或 [经度, 纬度] 数组，点击“应用区域 JSON”后在地图中确认全部多边形和内部空洞。", "Paste a GeoJSON Polygon, MultiPolygon, FeatureCollection or [longitude, latitude] pairs, then choose Apply area JSON to confirm every polygon and hole on the map.", "Pega un GeoJSON Polygon, MultiPolygon, FeatureCollection o pares [longitud, latitud] y elige Aplicar JSON del área para confirmar cada polígono y hueco en el mapa.", "GeoJSON の Polygon・MultiPolygon・FeatureCollection または [経度, 緯度] の配列を貼り付け、「範囲 JSON を適用」を選んで地図上ですべてのポリゴンと穴を確認します。")
        : rangeMode === "batch"
          ? text("选择来源批次后，可在地图中调整范围，并为新批次选择数据源。", "Choose a source batch, adjust its area on the map, and select a provider for the new batch.", "Elige un lote de origen, ajusta su área en el mapa y selecciona la fuente del lote nuevo.", "元のバッチを選び、地図で範囲を調整して、新しいバッチのデータソースを選択します。")
          : text("选择中心点后生成矩形；通过“添加矩形”增加区域，拖动中心点或矩形内部移动矩形，拖动角点调整大小。", "Choose a center to create a rectangle. Use Add rectangle for additional areas, drag the center or interior to move a rectangle, and drag corners to resize.", "Elige un centro para crear un rectángulo. Añade más con Añadir rectángulo; arrastra el centro o el interior para moverlo y las esquinas para cambiar su tamaño.", "中心を選んで矩形を作成します。矩形を追加でき、中心や内部をドラッグして移動、角をドラッグしてサイズを変更できます。");
  const promptText = useMemo(() => workspace ? buildSessionPrompt(workspace) : "", [workspace]);
  const previewPosition = lastPreviewPosition(steps);
  const shapePosition = lastShapePosition(steps);
  const shapeStep = shapePosition === null ? null : steps[shapePosition];
  const shapePath = typeof shapeStep?.shape_path === "string" ? shapeStep.shape_path.trim() : "";
  const shapePreview = shapePath ? shapeCache[shapePath] ?? null : null;
  const shapeBuffer = shapeBufferMeters(shapeStep ?? undefined);
  const shapeBufferGeometry = shapePosition !== null && shapePosition === previewPosition && preview?.position === shapePosition
    ? preview.bufferGeometry : null;

  async function openRegionFromText(raw: string) {
    const points = regionCoordinatesFromPayload(JSON.parse(raw));
    changeRangeMode("map-polygon");
    updateCoordinates(points);
    setRegionInputError("");
    setError("");
  }

  async function openRegionFile() {
    try {
      if (isTauri()) {
        const path = await open({ multiple: false, filters: [{ name: "Area JSON", extensions: ["json", "geojson"] }] });
        if (!path || Array.isArray(path)) return;
        await openRegionFromText(await invoke<string>("read_text_file", { path }));
        return;
      }
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".json,.geojson,application/json";
      const file = await new Promise<File | null>((resolve) => {
        input.onchange = () => resolve(input.files?.[0] ?? null);
        input.oncancel = () => resolve(null);
        input.click();
      });
      if (!file) return;
      await openRegionFromText(await file.text());
    } catch (reason) {
      // The first line is the notice's summary; the reason follows under Details.
      setError(`${text("无法打开区域文件。请选择包含 Polygon、MultiPolygon 或 FeatureCollection 的 .geojson 或 .json 文件。", "Unable to open the area file. Choose a .geojson or .json file that contains a Polygon, MultiPolygon or FeatureCollection.", "No se pudo abrir el archivo del área. Elige un archivo .geojson o .json con un Polygon, MultiPolygon o FeatureCollection.", "範囲ファイルを開けませんでした。Polygon、MultiPolygon または FeatureCollection を含む .geojson / .json ファイルを選んでください。")}\n${String(reason instanceof Error ? reason.message : reason)}`);
    }
  }

  async function saveRegionFile() {
    if (!regionGeometry || regionInputError) return;
    try {
      const data = regionPayload(regionGeometry);
      if (isTauri()) {
        const path = await save({ defaultPath: "panoon-region.geojson", filters: [{ name: "Area JSON", extensions: ["geojson", "json"] }] });
        if (!path) return;
        await invoke("write_text_file", { path, contents: data });
      } else {
        const url = URL.createObjectURL(new Blob([data], { type: "application/geo+json" }));
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = "panoon-region.geojson";
        anchor.click();
        URL.revokeObjectURL(url);
      }
      setError("");
    } catch (reason) {
      setError(`${text("无法保存区域文件。请选择可写入的文件夹后重新保存。", "Unable to save the area file. Choose a folder you can write to and save again.", "No se pudo guardar el archivo del área. Elige una carpeta con permiso de escritura y vuelve a guardar.", "範囲ファイルを保存できませんでした。書き込み可能なフォルダーを選び、もう一度保存してください。")}\n${String(reason instanceof Error ? reason.message : reason)}`);
    }
  }

  // On the Download page the input card is the first part of the setup, which SessionDownloadRegion lays out beside the run.
  const noDownloadInput = activeView === "download" && !workspace?.revision && metadataResults.length === 0;
  const inputCard = workspace && <section className="session-card-region" data-empty-download={noDownloadInput || undefined} hidden={activeView === "area"}>
      <Card variant="flat" className="session-card"><CardHeader className="session-card-header"><CardTitle className="session-card-title" role="heading" aria-level={2} aria-labelledby={`${headingId}-input`}><FileCog size={17} /><span id={`${headingId}-input`}>{text("选择输入数据", "Choose input data", "Elegir datos de entrada", "入力データを選択")}</span><HelpTip label={text("选择要处理的原始元信息或已有处理结果。", "Choose the original metadata or a previous processing result as input.", "Elige los metadatos originales o un resultado anterior.", "元メタデータまたは以前の処理結果を入力として選択します。")} /></CardTitle><CardAction><div className="session-actions metadata-button-group"><Button variant="outline" disabled={busy} onClick={() => void execute(chooseInputFiles)}><FolderOpen size={15} />{text("选择文件…", "Choose files…", "Elegir archivos…", "ファイルを選択…")}</Button><Button variant="ghost" disabled={busy} onClick={() => void run("session_inspect", { revision: workspace.revision })}><RefreshCcw size={15} />{text("刷新结果", "Refresh", "Actualizar", "更新")}</Button></div></CardAction></CardHeader><CardContent className="session-card-content">
      {!noDownloadInput && <Field><FieldLabel htmlFor="metadata-input-version">{text("原始元信息或处理结果", "Original metadata or processing result", "Datos originales o resultado", "元メタデータ・処理結果")}</FieldLabel><Select disabled={busy || !metadataResults.length} value={"value:" + String(workspace.revision)} onValueChange={(value) => { const selectedValue = value.slice(6); setResultMapOpen(false); void run("session_inspect", { revision: selectedValue }); }}><SelectTrigger id="metadata-input-version" className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>{!workspace.revision && <SelectItem value={"value:" + ""}>{text("尚无元信息", "No metadata yet", "Aún no hay metadatos", "メタデータはまだありません")}</SelectItem>}{metadataResults.map((item) => <SelectItem key={item.id} value={"value:" + String(item.id)}>{metadataResultLabel(item)}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>}
      {!workspace.revision && <p className="session-description">{text("请采集或导入元信息批次。", "Collect or import a metadata batch.", "Recopila o importa un lote de metadatos.", "メタデータのバッチを取得するか取り込んでください。")}</p>}
      {workspace.provider && activeView !== "download" && <p className="session-description">{text("当前批次来源", "Selected batch source", "Fuente del lote seleccionado", "選択中のバッチのデータソース")}: {providerLabel(workspace.provider, sourcePlugins, language)}</p>}
      {activeView !== "download" && <div className="session-statistics metadata-input-stats">
        <strong>{countText(text, workspace.summary.count, recordForms)}</strong>
        <span>{countText(text, workspace.summary.uniqueImages, uniqueIdForms)}</span>
        {source === "mapillary" && <span>{countText(text, workspace.summary.sequenceCount, { zh: "{n} 条序列", en: ["{n} sequence", "{n} sequences"], es: ["{n} secuencia", "{n} secuencias"], ja: "{n} シーケンス" })}</span>}
        <span>{text("缺少坐标", "Missing coordinates", "Sin coordenadas", "座標なし")}: {workspace.summary.missingCoordinates}</span>
        <span>{text("缺少时间", "Missing date", "Sin fecha", "日時なし")}: {workspace.summary.missingDates}</span>
        {workspace.revision && activeView === "metadata" && <div className="session-actions metadata-processing-actions"><Button variant="link" disabled={busy || metadataPending} onClick={() => onNavigate("download")}>{text("跳过处理，直接去下载", "Skip processing and download", "Omitir procesamiento y descargar", "処理をスキップしてダウンロード")}</Button></div>}
      </div>}
      {activeView !== "download" && workspace.summary.captureDates && Object.keys(workspace.summary.captureDates).length > 0 && <SessionCaptureActivity dates={workspace.summary.captureDates} language={language} />}
      {selectedRevision && activeView !== "download" && <Collapsible><CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm">{text("修改处理结果名称", "Rename processing result", "Renombrar resultado", "処理結果名を変更")}<ChevronDown size={14} aria-hidden="true" /></Button></CollapsibleTrigger><CollapsibleContent><div className="session-path"><Input value={resultRename} aria-label={text("处理结果名称", "Result name", "Nombre del resultado", "処理結果名")} onChange={(event) => setResultRename(event.target.value)} /><Button disabled={busy || !resultRename.trim()} variant="outline" onClick={() => void run("result_rename", { revision: workspace.revision, name: resultRename.trim() })}><PressBusyIcon busy={busy}><Check aria-hidden="true" /></PressBusyIcon>{text("保存名称", "Save name", "Guardar nombre", "名前を保存")}</Button></div></CollapsibleContent></Collapsible>}
      </CardContent></Card>
    </section>;
  return <div className="session-shell">
    <section ref={sectionRef} className="session-workspace" data-view={activeView} hidden={!active} data-loading={projectLoad ? "true" : "false"} aria-busy={!!projectLoad}>
    <SessionStatusRegion
      text={text}
      language={language}
      projectLoad={projectLoad}
      activeView={activeView}
      workerLocked={workerLocked}
      workspace={workspace}
      renameValue={renameValue}
      setRenameValue={setRenameValue}
      busy={busy}
      downloadRunning={downloadRunning}
      desktop={desktop}
      onNavigate={onNavigate}
      onOpenExternalDownload={openExternalDownload}
      chooseDirectory={chooseDirectory}
      run={run}
      error={error}
      setError={setError}
      progress={collectionProgress}
      progressLabel={progressLabel}
      progressStepLabel={progressStepLabel}
      progressStartedAt={progressStartedAt}
      metadataPending={metadataPending || Boolean(discoveryJob)}
      cancelOperation={() => discoveryJob ? kernelApi.cancelDiscovery(workersSetup.controllerPort, discoveryJob.jobId) : invoke("cancel_metadata")}
      downloadNotice={downloadNotice}
      etaSeconds={etaSeconds}
    />
    <div hidden={activeView !== "area"} className="session-steps">
        <SessionAreaRegion
      workspace={workspace}
      captureBatchId={captureBatchId}
      chooseCaptureBatch={chooseCaptureBatch}
      text={text}
      source={source}
      sourcePlugins={sourcePlugins}
      captureBatch={captureBatch}
      provider={provider}
      setProvider={setProvider}
      onSetConfig={onSetConfig}
      batchName={batchName}
      setBatchName={setBatchName}
      sessionName={sessionName}
      setSessionName={setSessionName}
      parentDir={parentDir}
      setParentDir={setParentDir}
      execute={execute}
      chooseDirectory={chooseDirectory}
      busy={busy}
      metadataPending={metadataPending || Boolean(discoveryJob)}
      desktop={desktop}
      draftProject={draftProject}
      changeRangeMode={changeRangeMode}
      rangeMode={rangeMode}
      reusableRangeBatches={reusableRangeBatches}
      rangeSourceBatchId={rangeSourceBatchId}
      reuseBatchRange={reuseBatchRange}
      areaTitle={areaTitle}
      areaInstruction={areaInstruction}
      openRegionFile={openRegionFile}
      saveRegionFile={saveRegionFile}
      bounds={bounds}
      setBounds={setBounds}
      setRegionGeometry={setRegionGeometry}
      regionGeometry={regionGeometry}
      regionInputError={regionInputError}
      setRegionInputError={setRegionInputError}
      coordinateText={coordinateText}
      setCoordinateText={setCoordinateText}
      livePoints={livePoints}
      progress={collectionProgress}
      areaMapPoints={areaMapPoints}
      areaMapMode={areaMapMode}
      projectLoad={projectLoad}
      workerLocked={workerLocked}
      updateMapCoordinates={updateMapCoordinates}
      hasRegion={hasRegion}
      fetchSession={fetchSession}
      refetchSession={refetchSession}
      importFiles={importFiles}
      onNavigate={onNavigate}
      activeView={activeView}
      distance={distance}
      gsvCollection={gsvCollection}
      serviceUrl={serviceUrl}
      controllerPort={workersSetup.controllerPort}
      servicePairingCode={workersSetup.pairedControllers.find((entry) => normalizeControllerUrl(entry.url) === normalizeControllerUrl(serviceUrl))?.pairingCode}
      onBeforeFetch={onBeforeFetch}
      setGsvCollection={setGsvCollection}
      setDistance={setDistance}
      outdoorOnly={outdoorOnly}
      setOutdoorOnly={setOutdoorOnly}
      includeHistory={includeHistory}
      setIncludeHistory={setIncludeHistory}
    />
    </div>
    {importPanel && (activeView === "metadata" || activeView === "download") && <SessionImportRegion
      importPanel={importPanel}
      setImportPanel={setImportPanel}
      busy={busy}
      execute={execute}
      applyInputImport={applyInputImport}
      text={text}
    />}
    {!(workspace?.revision && activeView === "download") && inputCard}
    {workspace?.revision && activeView === "metadata" && <>
      <fieldset className="session-disabled-fieldset" disabled={busy || metadataPending || !desktop || workerLocked}>
        <legend className="sr-only">{text("设置处理步骤", "Configure processing steps", "Configurar procesamiento", "処理ステップを設定")}</legend>
        <Card variant="flat" className="session-card metadata-processing-card"><CardHeader className="session-card-header"><CardTitle className="session-card-title" role="heading" aria-level={2} aria-labelledby={`${headingId}-steps`}><span id={`${headingId}-steps`}>{text("设置处理步骤", "Configure processing steps", "Configurar procesamiento", "処理ステップを設定")}</span><HelpTip label={text("步骤会按顺序处理当前输入；不添加步骤时只做格式规范化。", "Steps run in order on the selected input. With no steps, the result is only normalized.", "Los pasos se ejecutan en orden; sin pasos solo se normaliza el formato.", "選択した入力を順番に処理します。ステップなしでは形式だけを正規化します。")} /></CardTitle></CardHeader><CardContent className="session-card-content">
        <div className="session-actions metadata-button-group metadata-step-actions"><Field className="metadata-operation-field"><FieldLabel htmlFor="metadata-operation">{text("处理操作", "Processing operation", "Operación", "処理操作")}</FieldLabel><Select value={selectedOperation?.name ?? ""} onValueChange={setOperation} disabled={!selectedOperation}><SelectTrigger id="metadata-operation" className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper">{operationGroups.map((group, index) => <Fragment key={group.label}>{index > 0 && <SelectSeparator />}<SelectGroup><SelectLabel>{group.label}</SelectLabel>{group.operations.map((item) => <SelectItem key={item.name} value={item.name}>{operationLabel(item.name)}</SelectItem>)}</SelectGroup></Fragment>)}</SelectContent></Select>{!selectedOperation && <FieldDescription>{text("请在插件页启用核心操作，或加载自定义模块。", "Enable Core operations on the Plugins page or load a custom module.", "Activa Operaciones básicas en Complementos o carga un módulo personalizado.", "プラグイン画面でコア操作を有効にするか、カスタムモジュールを読み込んでください。")}</FieldDescription>}</Field><Button type="button" variant="outline" disabled={!selectedOperation} onClick={() => { if (selectedOperation) setSteps((current) => [...current, { ...selectedOperation.defaults, name: selectedOperation.name }]); }}><Plus size={15} />{text("添加步骤", "Add step", "Añadir paso", "処理を追加")}</Button><HelpTip label={text("步骤按顺序执行，可向上、向下移动或移除。", "Steps run in order. Move them up or down, or remove them.", "Los pasos se ejecutan en orden. Puedes moverlos o quitarlos.", "ステップは順番に実行します。上下移動や削除ができます。")} /></div>
        <p className="session-description">{text("处理输入：", "Input: ", "Entrada: ", "入力：")}{inputName} · {countText(text, workspace.summary.count, recordForms)}</p>
        <div className="session-steps metadata-step-list">{steps.length === 0 && <p className="session-empty-steps">{text("未添加步骤，将直接规范化当前数据。", "No steps yet; processing will normalize the current data.", "Sin pasos: se normalizarán los datos actuales.", "ステップなしで現在のデータを正規化します。")}</p>}{steps.map((step, position) => {
          const definition = operations.find((item) => item.name === step.name);
          const moveUpLabel = text(`向上移动步骤 ${position + 1}`, `Move step ${position + 1} up`, `Subir paso ${position + 1}`, `ステップ ${position + 1} を上へ`);
          const moveDownLabel = text(`向下移动步骤 ${position + 1}`, `Move step ${position + 1} down`, `Bajar paso ${position + 1}`, `ステップ ${position + 1} を下へ`);
          return <div className="session-step" id={`metadata-step-${position}`} tabIndex={-1} key={position}>
            <div className="session-heading">
              <strong>{position + 1}. {operationLabel(step.name)}</strong>
              <div className="session-actions metadata-step-controls">
                <Button size="icon" variant="ghost" disabled={position === 0} aria-label={moveUpLabel} title={moveUpLabel} onClick={() => moveStep(position, -1)}><ArrowUp size={15} /></Button>
                <Button size="icon" variant="ghost" disabled={position === steps.length - 1} aria-label={moveDownLabel} title={moveDownLabel} onClick={() => moveStep(position, 1)}><ArrowDown size={15} /></Button>
                <DeleteButton size="sm" labels={{ delete: text(`移除步骤 ${position + 1}`, `Remove step ${position + 1}`, `Eliminar paso ${position + 1}`, `ステップ ${position + 1} を削除`), ...deleteConfirmLabels(text) }} onConfirm={() => setSteps((current) => current.filter((_, index) => index !== position))} />
              </div>
            </div>
            {definition?.description && !["filter_by_keyvalue", "filter_by_shape"].includes(step.name) && <p className="session-description">{definition.description}</p>}
            {!!definition?.requiredFields?.length && <p className="session-description">{text("所需字段", "Required fields", "Campos obligatorios", "必須フィールド")}: {definition.requiredFields.map((key) => metadataColumnLabel(key, language) === key ? key : `${metadataColumnLabel(key, language)} (${key})`).join(", ")}</p>}
            {step.name === "filter_by_keyvalue" ? <KeyvalueFilterEditor validationError={validationSubmitted ? stepIssues.filter((issue) => issue.position === position).map((issue) => issue.message).join(" ") : undefined} focusTargetId={`metadata-step-${position}-conditions`} conditions={parseKeyvalueConditions(step.conditions)} logic={typeof step.logic === "string" ? step.logic : "and"} fields={workspace.fields || []} disabled={busy || !desktop || metadataPending} previewTarget={position === previewPosition} preview={preview && preview.position === position ? preview : null} previewPending={previewPending?.position === position} previewError={previewError?.position === position ? previewError.message : ""} highlight={previewHighlight} onHighlight={highlightPreview} onChange={(conditions, logic) => updateKeyvalueStep(position, conditions, logic)} text={text} /> : step.name === "filter_by_shape" ? <ShapeFilterEditor validationError={validationSubmitted ? stepIssues.filter((issue) => issue.position === position).map((issue) => issue.message).join(" ") : undefined} focusTargetId={`metadata-step-${position}-shape_path`} step={step} shape={typeof step.shape_path === "string" ? shapeCache[step.shape_path.trim()] ?? null : null} disabled={busy || !desktop || metadataPending} previewTarget={position === previewPosition} preview={preview && preview.position === position ? preview : null} previewPending={previewPending?.position === position} previewError={previewError?.position === position ? previewError.message : ""} highlight={previewHighlight} onHighlight={highlightPreview} onChooseFile={() => void execute(() => chooseShapeFile(position))} onBufferChange={(meters) => updateStep(position, "buffer", meters)} onModeChange={(mode) => updateStep(position, "mode", mode)} text={text} /> : <SessionMetadataStepFields definition={definition} step={step} position={position} issues={stepIssues.filter((issue) => issue.position === position && (validationSubmitted || touchedMetadataFields.has(`${position}:${issue.key}`)))} onBlur={(key) => markMetadataField(position, key)} update={(key, value) => updateStep(position, key, value)} chooseFile={(key) => void execute(async () => { const path = await open({ multiple: false }); if (typeof path === "string") updateStep(position, key, path); })} language={language} text={text} />}
            {validationSubmitted && stepIssues.filter((issue) => issue.position === position && !["filter_by_keyvalue", "filter_by_shape"].includes(step.name) && !definition?.fields.some((field) => field.key === issue.key)).map((issue) => <p className="text-sm text-destructive" role="alert" key={issue.key}>{issue.message}</p>)}

          </div>;
        })}</div>
        {/* Outside the disclosure: it starts closed, and Radix unmounts closed content, so an error inside it was never shown or announced. */}
        {desktopFlow.error && <Alert variant="destructive" className="metadata-flow-error">
          <AlertTitle>{text("无法连接 Agent 处理方案", "Could not connect to the Agent flow", "No se pudo conectar con el flujo del agente", "Agent の処理フローに接続できませんでした")}</AlertTitle>
          <AlertDescription>
            <p>{desktopFlow.error.replace(/^Error:\s*/, "")}</p>
            <Button type="button" variant="outline" size="sm" onClick={desktopFlow.reconnect}>{text("重新连接", "Reconnect", "Reconectar", "再接続")}</Button>
          </AlertDescription>
        </Alert>}
        <Collapsible className="metadata-flow-disclosure"><CollapsibleTrigger asChild><Button type="button" variant="ghost"><Workflow size={15} aria-hidden="true" />{text("处理方案与自定义模块", "Processing flows and custom modules", "Flujos y módulos personalizados", "処理フローとカスタムモジュール")}<ChevronDown size={14} aria-hidden="true" /></Button></CollapsibleTrigger><CollapsibleContent>
        <div className="flow-file-panel">
          <div className="flow-file-heading"><div><strong>{text("处理方案（可选）", "Processing flow (optional)", "Flujo de procesamiento (opcional)", "処理フロー（任意）")}</strong><small>{text("使用 .panoon-flow.json 在不同项目间复用步骤、说明和自定义模块。", "Use .panoon-flow.json to reuse steps, notes, and custom modules across projects.", "Usa .panoon-flow.json para reutilizar pasos, notas y módulos personalizados entre proyectos.", ".panoon-flow.json を使うと、ステップ・説明・カスタムモジュールを別のプロジェクトでも再利用できます。")}</small></div><Badge variant="secondary" className="text-[12px]">{`v${PANOON_FLOW_SCHEMA_VERSION}`}</Badge></div>
          <div className="flow-file-fields"><Field><FieldLabel htmlFor="metadata-flow-name">{text("流程名称（仅用于导出）", "Flow name (for export)", "Nombre del flujo (para exportar)", "フロー名（書き出し用）")}</FieldLabel><Input id="metadata-flow-name" value={flowName} onChange={(event) => setFlowName(event.target.value)} placeholder={text("例如：城市中心筛选", "e.g. Downtown filter", "p. ej., Filtro del centro", "例：都心部の絞り込み")} /></Field><Field><FieldLabel htmlFor="metadata-flow-description">{text("说明（可选）", "Description (optional)", "Descripción (opcional)", "説明（任意）")}</FieldLabel><Textarea id="metadata-flow-description" rows={2} value={flowDescription} onChange={(event) => setFlowDescription(event.target.value)} placeholder={text("记录此流程适用的数据和目标。", "Describe the data and goal this flow is for.", "Describe los datos y el objetivo de este flujo.", "このフローの対象データと目的を記入します。")} /></Field></div>
          <Alert variant="destructive" className="metadata-security-warning">
            <AlertTitle>{text("只导入你信任的流程", "Only import flows you trust", "Importa solo flujos de confianza", "信頼できるフローだけを読み込んでください")}</AlertTitle>
            <AlertDescription>{text(
              "流程和扩展中的 Python 模块会在本机执行任意代码，效果类似启用宏。不要运行来路不明的流程文件，导入前请检查其中的 operationModules 与扩展包。",
              "Python modules inside flows and extensions execute arbitrary code on this machine, similar to enabling macros. Do not run flow files from untrusted sources; review their operationModules and extension packages before importing.",
              "Los módulos Python de flujos y extensiones ejecutan código arbitrario en este equipo, como habilitar macros. No ejecutes flujos de origen desconocido; revisa sus operationModules y paquetes antes de importar.",
              "フローや拡張の Python モジュールは、マクロを有効にするのと同様にこの端末で任意のコードを実行します。出所の不明なフローを実行せず、読み込む前に operationModules と拡張パッケージを確認してください。",
            )}</AlertDescription>
          </Alert>
          <div className="session-actions metadata-button-group metadata-flow-actions"><Button variant="outline" onClick={() => void execute(loadFlowFile)}><Import size={15} />{text("导入流程", "Import flow", "Importar flujo", "フローを読み込む")}</Button><Button variant="outline" disabled={!steps.length} onClick={() => void execute(saveFlowFile)}><Save size={15} />{text("导出流程", "Export flow", "Exportar flujo", "フローを書き出す")}</Button><Button variant="outline" onClick={() => void execute(chooseOperationModules)}><FileCog size={15} />{text("加载自定义模块", "Load custom modules", "Cargar módulos personalizados", "カスタムモジュールを読み込む")}</Button>{workspace.recipe.length > 0 && <Button variant="ghost" onClick={() => setSteps(workspace.recipe.map((step) => ({ ...step })))}><Sparkles size={15} />{text("复用当前结果的步骤", "Use this result's steps", "Usar los pasos del resultado", "現在の結果のステップを使用")}</Button>}</div>
        </div>
        {!!operationModules.length && <div className="session-steps"><p className="session-description">{text("保存处理结果时记录当前 Python 模块。分享流程时请同时提供生成的资源目录。", "Processing results record the selected Python modules. Share the generated resource folder together with the flow.", "Los resultados registran los módulos de Python seleccionados. Comparte la carpeta de recursos generada junto con el flujo.", "処理結果には選択した Python モジュールが記録されます。フローを共有するときは、生成されたリソースフォルダーも一緒に渡してください。")}</p>{operationModules.map((path) => <div className="session-heading" key={path}><span className="session-path-text">{path}</span><DeleteButton size="sm" labels={{ delete: text("移除模块", "Remove module", "Quitar módulo", "モジュールを削除"), ...deleteConfirmLabels(text) }} onConfirm={() => void execute(() => removeOperationModule(path))} /></div>)}</div>}
        <MetadataExtensionInstaller workspaceDir={workspace.workspaceDir} provider={source} operationModules={operationModules} settings={workspace}
          disabled={busy || metadataPending} execute={execute} text={text} onChange={(settings, catalog) => {
            const next = { ...workspace, ...settings, operations: catalog };
            workspaceRef.current = next; setWorkspace(next); setOperations(catalog);
            setOperation(catalog[0]?.name ?? "");
            setSteps((current) => current.filter((step) => catalog.some((item) => item.name === step.name)));
          }} />

        </CollapsibleContent></Collapsible>
        <div className="session-actions metadata-processing-submit">
          <Field className="metadata-result-name"><FieldLabel htmlFor="metadata-result-name">{text("处理结果名称（可选）", "Result name (optional)", "Nombre del resultado (opcional)", "処理結果名（任意）")}</FieldLabel><Input id="metadata-result-name" value={resultName} placeholder={text("留空使用默认编号", "Leave empty for an automatic name", "Déjalo vacío para un nombre automático", "空欄で自動命名")} onChange={(event) => setResultName(event.target.value)} /></Field>
          <Button variant="outline" disabled={busy || metadataPending || !steps.length} onClick={() => { if (focusFirstStepIssue()) return; void execute(async () => {
            const result = await invoke<SessionPreviewResult>("metadata_request", { request: {
              action: "session_preview", workspaceDir: workspace.workspaceDir, revision: workspace.revision,
              operationModules, extensions: workspace.extensions, extensionsDir: workspace.extensionsDir,
              extensionPython: workspace.extensionPython, steps: prepareMetadataSteps(steps, availableOperations, language),
            } });
            setPreview({ ...result, position: steps.length - 1, bufferGeometry: result.bufferGeometry ?? null });
            setPreviewError(null); setPreviewHighlight(true);
          }); }}>{text("预览完整流程", "Preview complete flow", "Previsualizar el flujo completo", "フロー全体をプレビュー")}</Button>
          <Button data-metadata-submit disabled={busy || metadataPending || workspace.summary.count === 0} onClick={processMetadata}>{text(steps.length ? "执行处理并保存结果" : "规范化并保存结果", steps.length ? "Process and save result" : "Normalize and save result", steps.length ? "Procesar y guardar" : "Normalizar y guardar", steps.length ? "処理して結果を保存" : "正規化して保存")}</Button>
        </div>
        </CardContent></Card>
      </fieldset>
      {/* Without a preview or group results the card would be a bare title. */}
      {(preview || previewPending || cardPreviewError || workspace.groupSummary || groupFocus) && <Card variant="flat" className="session-card"><CardHeader><CardTitle role="heading" aria-level={2}>{text("预览与分组", "Preview and groups", "Vista previa y grupos", "プレビューとグループ")}</CardTitle></CardHeader><CardContent className="session-card-content">
        {(preview || previewPending || cardPreviewError) && <div className="session-actions">
        {preview && <Field orientation="horizontal"><Checkbox id="metadata-preview-map" checked={previewHighlight} onCheckedChange={(checked) => { setPreviewHighlight(checked === true); if (checked === true) setResultMapOpen(true); }} /><FieldLabel htmlFor="metadata-preview-map">{text("在地图显示预览结果", "Show preview on map", "Mostrar la vista previa en el mapa", "プレビュー結果を地図に表示")} ({preview.after})</FieldLabel></Field>}
        {previewPending && <span>{text("正在计算预览", "Computing preview", "Calculando la vista previa", "プレビューを計算中")}</span>}
        {cardPreviewError && <span role="alert">{cardPreviewError.message}</span>}</div>}
        <MetadataGroupResults summary={preview?.groupSummary ?? workspace.groupSummary} groups={preview?.groups ?? workspace.groups}
          truncated={preview?.groupsTruncated ?? workspace.groupsTruncated} onLocate={(group) => { setGroupFocus(group); setResultMapOpen(true); }} text={text} />
        {groupFocus && <p className="session-description">{text("当前分组", "Current group", "Grupo actual", "現在のグループ")}: {groupFocus.groupId} · {text("绿色为选中图片，灰色为候选图片，橙色圆圈为分组参考位置。", "Green marks selected images, gray marks candidates, and the orange circle marks the group reference location.", "Verde: imágenes seleccionadas; gris: candidatas; círculo naranja: ubicación de referencia del grupo.", "緑は選択画像、灰色は候補画像、オレンジの円はグループの基準位置です。")}
          {groupFocus.membersTruncated && text("地图显示部分成员，完整记录随处理结果保存。", "The map shows a subset of members. Complete records are saved with the processed result.", "El mapa muestra parte de los miembros. Los registros completos se guardan con el resultado procesado.", "地図には一部のメンバーを表示しています。完全な記録は処理結果とともに保存されます。")}</p>}
      </CardContent></Card>}
      {processingReceipt?.revision === workspace.revision && <Alert role="status" aria-live="polite" className="metadata-saved-receipt"><AlertTitle>{text(`已保存「${processingReceipt.name}」· ${countText(text, processingReceipt.count, recordForms)}`, `Saved “${processingReceipt.name}” · ${countText(text, processingReceipt.count, recordForms)}`, `Guardado «${processingReceipt.name}» · ${countText(text, processingReceipt.count, recordForms)}`, `「${processingReceipt.name}」を保存 · ${countText(text, processingReceipt.count, recordForms)}`)}</AlertTitle><AlertDescription>{text(`输入来自「${processingReceipt.inputName}」的 ${countText(text, processingReceipt.inputCount, recordForms)}。此结果已选为当前输入，可下载影像或添加新步骤继续处理。已保存的步骤可在“处理方案与自定义模块”中复用。`, `Input: “${processingReceipt.inputName}”, ${countText(text, processingReceipt.inputCount, recordForms)}. This result is now selected. Download images or add new steps; saved steps can be reused under processing flows.`, `Entrada: «${processingReceipt.inputName}», ${countText(text, processingReceipt.inputCount, recordForms)}. El resultado está seleccionado. Descarga imágenes o añade pasos; puedes reutilizar los pasos guardados en Flujos.`, `入力：「${processingReceipt.inputName}」の ${countText(text, processingReceipt.inputCount, recordForms)}。この結果を選択しました。画像取得や新しいステップを続行できます。保存したステップは処理フローから再利用できます。`)}</AlertDescription></Alert>}
      <SessionMetadataInspection workspace={workspace} inputName={inputName} saved={!!selectedRevision} columns={columns} language={language} text={text} operationLabel={operationLabel} mapOpen={resultMapOpen} onMapOpen={setResultMapOpen} mapPreview={!!(previewHighlight && preview)} mapPreviewCount={preview?.after} mapPreviewStep={preview ? preview.position + 1 : undefined} busy={busy} inspectPage={(page) => void run("session_inspect", { revision: workspace.revision, page })} onDownload={() => onNavigate("download")} map={<SessionMap regionGeometry={sourceRegionGeometry(workspace.source)} points={previewHighlight && preview ? preview.hitPoints : workspace.points} active={resultMapOpen} editable={false} mode={null} onChange={updateCoordinates} text={text} shape={shapePreview} bufferGeometry={shapeBufferGeometry} bufferMeters={shapeBuffer} focusedGroup={groupFocus} onBufferChange={shapePosition === null ? undefined : (meters) => updateStep(shapePosition, "buffer", meters)} />} secondaryActions={<>
        <Collapsible><CollapsibleTrigger asChild><Button type="button" variant="ghost">{text("其他操作", "Other actions", "Otras acciones", "その他の操作")}<ChevronDown size={14} aria-hidden="true" /></Button></CollapsibleTrigger><CollapsibleContent><div className="session-actions"><Button variant="outline" disabled={busy || workspace.summary.count === 0} onClick={() => void execute(async () => { await writeClipboardText(promptText); })}>{text("复制 LLM Prompt", "Copy LLM prompt", "Copiar prompt LLM", "LLM プロンプトをコピー")}</Button><Button variant="outline" onClick={() => void invoke("open_path", { path: workspace.workspaceDir }).catch((reason) => setError(String(reason)))}>{text("打开项目文件夹", "Open project folder", "Abrir carpeta del proyecto", "プロジェクトフォルダーを開く")}</Button></div>
        <Collapsible className="session-external"><CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm">{text("预览 LLM Prompt", "Preview LLM prompt", "Previsualizar prompt LLM", "LLM プロンプトをプレビュー")}<ChevronDown size={14} aria-hidden="true" /></Button></CollapsibleTrigger><CollapsibleContent><Textarea readOnly value={promptText} aria-label={text("LLM Prompt 文本", "LLM prompt text", "Texto del prompt LLM", "LLM プロンプトのテキスト")} /></CollapsibleContent></Collapsible>
        </CollapsibleContent></Collapsible>
      </>} />
    </>}
    {workspace?.revision && activeView === "download" && <SessionDownloadRegion
      workspace={workspace}
      inputName={inputName}
      activeView={activeView}
      busy={busy}
      metadataPending={metadataPending}
      projectLoad={projectLoad}
      desktop={desktop}
      downloadRunning={downloadRunning}
      text={text}
      downloadName={downloadName}
      setDownloadName={setDownloadName}
      downloadMode={downloadMode}
      setDownloadMode={setDownloadMode}
      controllerRunning={controllerRunning}
      lanSharingEnabled={Boolean(nodeRuntime?.lanSharingEnabled)}
      workersSetup={workersSetup}
      onSetWorkersSetup={onSetWorkersSetup}
      controllerUrl={controllerUrl}
      controllerJoinCommand={controllerJoinCommand}
      controllerCommandCopied={controllerCommandCopied}
      setControllerCommandCopied={setControllerCommandCopied}
      distributedWorkers={distributedWorkers}
      workerControllerUrl={workerControllerUrl}
      setWorkerControllerUrl={setWorkerControllerUrl}
      workerPairingCode={workerPairingCode}
      setWorkerPairingCode={setWorkerPairingCode}
      workerNodeName={workerNodeName}
      setWorkerNodeName={setWorkerNodeName}
      workerOutputDir={workerOutputDir}
      setWorkerOutputDir={setWorkerOutputDir}
      workerJoinCommand={workerJoinCommand}
      setWorkerJoinCommand={setWorkerJoinCommand}
      applyJoinCommand={applyJoinCommand}
      execute={execute}
      rememberWorkerController={rememberWorkerController}
      startWorkerConnection={startWorkerConnection}
      source={source}
      downloadSettingsProfileId={downloadSettingsProfileId}
      onSelectProfile={onSelectProfile}
      downloadSettingsProvider={downloadSettingsProvider}
      profileOptions={profileOptions}
      downloadNodeCount={downloadNodeCount}
      setDownloadNodeCount={setDownloadNodeCount}
      downloadSettings={downloadSettings}
      onSetConfig={onSetConfig}
      downloadSourceAvailable={downloadSourceAvailable}
      sourcePlugins={sourcePlugins}
      downloadStageLabel={downloadStageLabel}
      activeDownload={activeDownload}
      activeFollowed={activeFollowed}
      downloadProgress={downloadProgress}
      setDownloadProgress={setDownloadProgress}
      downloadPercent={downloadPercent}
      downloadHistory={downloadHistory}
      queueNewDownloads={downloadRunning || !!queuedDownload}
      removeQueuedDownload={removeQueuedDownload}
      setActiveDownload={setActiveDownload}
      setError={setError}
      launchDownload={launchDownload}
      onNavigate={onNavigate}
      inputCard={inputCard}
      runFeedback={activeView === "download" && downloadFeedback(activeFollowed ? null : activeDownload?.jobId ?? null, busy || metadataPending || !!projectLoad)}
    />}
    {/* Without a project result there is no run card to follow, so the feedback stands on its own. */}
    {!workspace?.revision && activeView === "download" && downloadFeedback(activeFollowed ? null : activeDownload?.jobId ?? null, busy || metadataPending || !!projectLoad)}
    {/* Other ways to download, closed at the end of the page: a Mapillary metadata folder (kept mounted while hidden, since it may be
        queueing parts) and an external ID list or metadata file. */}
    {(activeView === "download" || (workspace && desktop)) && <div hidden={activeView !== "download"}><Card variant="flat" className="session-card session-external-card" id="session-external-download"><CardContent className="session-card-content session-external-ways">
      {workspace && desktop && <Collapsible className="session-external" open={folderOpen} onOpenChange={setFolderOpen}><CollapsibleTrigger asChild><Button type="button" variant="ghost" className="w-full justify-start"><FolderDown size={16} aria-hidden="true" />{text("按文件夹批量下载 Mapillary", "Batch download Mapillary from a folder", "Descargar Mapillary por lotes desde una carpeta", "フォルダーから Mapillary を一括ダウンロード")}<ChevronDown className="ms-auto" size={14} aria-hidden="true" /></Button></CollapsibleTrigger><CollapsibleContent forceMount hidden={!folderOpen}><FolderDownloads key={workspace.workspaceDir}
      workspace={workspace} history={(workspace.manifest.downloads ?? []).map(job =>
        job.id === activeDownload?.id ? { ...job, state: downloadProgress?.state ?? activeDownload.state } : job)}
      text={text} disabled={busy || metadataPending || !!projectLoad || workerLocked} execute={execute}
      queue={async (folder, part) => {
        const directory = workspace.workspaceDir;
        if (workspaceRef.current?.workspaceDir !== directory) throw new Error(text("当前项目已切换", "Project changed", "El proyecto cambió", "プロジェクトが切り替わりました"));
        const result = await invoke<MetadataWorkspaceData>("metadata_request", { waitForIdle: true, request: {
          action: "session_queue_download_file", workspaceDir: directory, revision: workspace.revision || "raw",
          folder, relativePath: part.relativePath, sha256: part.sha256, serverUrl: downloadServer,
          config: withAvailableDownloadAssets(downloadConfigForProvider(config, "mapillary"), sourcePlugins),
        } });
        if (workspaceRef.current?.workspaceDir === directory) adoptWorkspace(result);
      }} /></CollapsibleContent></Collapsible>}
      <Collapsible className="session-external" open={externalOpen} onOpenChange={open => open ? openExternalDownload() : setExternalOpen(false)}><CollapsibleTrigger asChild><Button id="session-external-download-trigger" type="button" variant="ghost" className="w-full justify-start"><FileInput size={16} aria-hidden="true" />{text("从外部 ID 或元信息文件下载", "Download from external ID or metadata files", "Descargar desde archivos externos", "外部 ID・メタデータファイルから取得")}<ChevronDown className="ms-auto" size={14} aria-hidden="true" /></Button></CollapsibleTrigger><CollapsibleContent>{externalDownload}</CollapsibleContent></Collapsible>
    </CardContent></Card></div>}
    </section>
    {/* Re-collection asks here rather than in window.confirm; Cancel takes the initial focus. */}
    <AlertDialog open={recollectOpen} onOpenChange={(open) => { if (!open) answerRecollect(false); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{text(`重新采集「${recollectPrompt?.batchName ?? ""}」？`, `Re-collect “${recollectPrompt?.batchName ?? ""}”?`, `¿Volver a recopilar «${recollectPrompt?.batchName ?? ""}»?`, `「${recollectPrompt?.batchName ?? ""}」を再取得しますか？`)}</AlertDialogTitle>
          <AlertDialogDescription>{text(
            "将按照当前采集参数重新采集该批次范围，并创建新的原始元信息版本。",
            "This collects the batch's area again with the current settings and creates a new version of the original metadata.",
            "Se vuelve a recopilar el área del lote con los ajustes actuales y se crea una nueva versión de metadatos originales.",
            "現在の取得設定でバッチの範囲を再取得し、新しい元メタデータのバージョンを作成します。",
          )}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{text("取消", "Cancel", "Cancelar", "キャンセル")}</AlertDialogCancel>
          <AlertDialogAction onClick={() => answerRecollect(true)}>{text("重新采集范围", "Re-collect area", "Volver a recopilar", "範囲を再取得")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <ProjectTreePanel initiallyOpen={false} hidden={!active || !!projectLoad} rootDir={workspace?.workspaceDir || initialWorkspaceDir || ""} refreshKey={workspace ? `${workspace.workspaceDir}:${workspace.manifest.updatedAt || ""}` : ""} text={text} />
  </div>;
}
