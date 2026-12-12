import { convertFileSrc, invoke, isTauri } from "./lib/invoke";
import { DesktopCloseDialog } from "./components/DesktopCloseDialog";
import { kernelApi } from "./lib/kernelApi";
import { usePluginFeatures } from "./hooks/usePluginFeatures";
import { useUserSettingsFile } from "./hooks/useUserSettingsFile";
import { applyReloadedSettingsConfig, type UserSettingsFile } from "./lib/userSettings";
import { UserSettingsFileControl } from "./components/UserSettingsFileControl";
import { RefreshCcw } from "lucide-react";
import { ViewFallback } from "./components/feedback/LoadingStates";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { AboutViewProps } from "./views/AboutView";
import type { ActivityOperationsState, ActivityViewProps } from "./views/ActivityView";
import type { ActivityDatasetState } from "./stores/activityDataset";
import type { AreaCalibrationSample } from "./models/areaCalibration";
import type { PanoramaViewerProps } from "./views/PanoramaViewer";
import type { PluginsViewProps } from "./views/PluginsView";
import type { PreferencesViewProps } from "./views/PreferencesView";
import { applyPreferencesProfileSettings, selectPreferencesProfile, type PreferencesProfileState } from "./controllers/preferencesController";
import type { WorkersViewProps } from "./views/WorkersView";
import type { WorkersSetupState } from "./controllers/workersController";
import type { SessionDownloadControls } from "./views/SessionWorkspace";
import { relocateSessionPath } from "./lib/sessionPaths";
import { subscribeLaunchSelection } from "./lib/launchSelection";
import { isWebRuntime } from "./lib/webRuntime";
import { FirstPanoramaTourSlot } from "./views/FirstPanoramaTourSlot";
import { AppSidebar, AppTopbar, DesktopTitleBar, type ActiveView, type NavigationPreloads } from "./views/AppChrome";
import { DownloadRunFeedback, DownloadView, useStableDownloadViewController, type DownloadViewProps } from "./views/DownloadView";
import { useDownloadController } from "./controllers/downloadController";
import type { DownloadRuntimeStore } from "./models/downloadSnapshot";
import { useRecentTasksController } from "./controllers/recentTasksController";
import { useServiceHealthController } from "./controllers/serviceHealthController";
import { useWorkspaceController, workspaceLabel } from "./controllers/workspaceController";
import { localizeErrorDescriptionOnDemand, useToastController } from "./controllers/toastController";
import {
  createAppPersistenceCoordinator,
  readAppStartupState,
  readLaunchSelection,
  storageKeys,
  type JobConfig,
} from "./lib/appStorage";
import {
  getI18nResource,
  languageStorageKey,
  loadI18nResource,
  useDocumentLanguage,
  type Locale,
} from "./i18n";
import { createRetryableModuleLoader } from "./lib/retryableModuleLoader";
import { ensureWorkerConnectionPolling } from "./lib/workersSetup";
import { followControllerPort } from "./lib/controllerPort";
import { useStickyPreviewImage } from "./lib/previewLoading";
import type { RecentTaskProfileSummary } from "./stores/recentTasks";
import { formatTemplate } from "./lib/uiFormatters";
import { builtInProfiles, findBuiltInProfile, isBuiltInProfileId, profileSettingsFromConfig } from "./lib/profiles";
import { downloadConfigForProvider, saveProviderDownloadConfig, updateDownloadPreferences } from "./lib/downloadPreferences";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { AppFeedback } from "./views/AppFeedback";
import { ToastContext } from "./controllers/toastContext";

const loadAboutModule = createRetryableModuleLoader(() => import("./views/AboutView"));
const loadSessionWorkspaceModule = createRetryableModuleLoader(() => import("./views/SessionWorkspace"));
const LazySessionWorkspace = lazy(async () => ({ default: (await loadSessionWorkspaceModule()).SessionWorkspace }));

function preloadSessionWorkspace() {
  void loadSessionWorkspaceModule().catch(() => undefined);
}

function preloadAbout() {
  void loadAboutModule().catch(() => undefined);
}

const LazyAboutView = lazy(async () => ({
  default: (await loadAboutModule()).AboutView,
}));

const loadActivityModule = createRetryableModuleLoader(() => import("./views/ActivityView"));

function preloadActivity() {
  void loadActivityModule().catch(() => undefined);
}

const LazyActivityView = lazy(async () => ({
  default: (await loadActivityModule()).ActivityView,
}));

const loadWorkersModule = createRetryableModuleLoader(() => import("./views/WorkersView"));

function preloadWorkers() {
  void loadWorkersModule().catch(() => undefined);
}

const LazyWorkersView = lazy(async () => ({
  default: (await loadWorkersModule()).WorkersView,
}));

const loadPreferencesModule = createRetryableModuleLoader(() => import("./views/PreferencesView"));

function preloadPreferences() {
  void loadPreferencesModule().catch(() => undefined);
}

const LazyPreferencesView = lazy(async () => ({
  default: (await loadPreferencesModule()).PreferencesView,
}));

const loadAIIntegrationModule = createRetryableModuleLoader(() => import("./views/AIIntegrationView"));
function preloadAIIntegration() {
  void loadAIIntegrationModule().catch(() => undefined);
}
const LazyAIIntegrationView = lazy(async () => ({ default: (await loadAIIntegrationModule()).AIIntegrationView }));

const loadPluginsModule = createRetryableModuleLoader(() => import("./views/PluginsView"));
function preloadPlugins() {
  void loadPluginsModule().catch(() => undefined);
}
const LazyPluginsView = lazy(async () => ({ default: (await loadPluginsModule()).PluginsView }));

const NAVIGATION_PRELOADS: NavigationPreloads = {
  area: preloadSessionWorkspace,
  metadata: preloadSessionWorkspace,
  download: preloadSessionWorkspace,
  workers: preloadWorkers,
  activity: preloadActivity,
  ai: preloadAIIntegration,
  plugins: preloadPlugins,
  preferences: preloadPreferences,
  about: preloadAbout,
};

const loadPanoramaViewerModule = createRetryableModuleLoader(() => import("./views/PanoramaViewer"));

function preloadPanoramaViewer() {
  void loadPanoramaViewerModule()
    .then((module) => module.preloadPanoramaViewerRuntime())
    .catch(() => undefined);
}

const LazyPanoramaViewer = lazy(async () => ({
  default: (await loadPanoramaViewerModule()).PanoramaViewer,
}));

const LazyPanoramaViewerQaFixture = lazy(async () => ({
  default: (await loadPanoramaViewerModule()).PanoramaViewerQaFixture,
}));

type PanoramaViewerTarget = { path: string; src: string } | null;

function DownloadPreviewPanoramaViewer({
  runtimeStore,
  labels,
  onClose,
}: {
  runtimeStore: DownloadRuntimeStore;
  labels: PanoramaViewerProps["labels"];
  onClose: () => void;
}) {
  const path = useSyncExternalStore(runtimeStore.subscribe, runtimeStore.getPreviewImagePathSnapshot);
  const preview = useStickyPreviewImage(path, true);
  // While the next panorama is still being written, keep showing the previous
  // one instead of opening the viewer on an empty/racy asset URL.
  return <LazyPanoramaViewer path={preview.path || path} src={preview.src} labels={labels} onClose={onClose} />;
}

function DownloadPanoramaViewer({
  target,
  runtimeStore,
  labels,
  onClose,
}: {
  target: PanoramaViewerTarget;
  runtimeStore: DownloadRuntimeStore;
  labels: PanoramaViewerProps["labels"];
  onClose: () => void;
}) {
  if (target) return <LazyPanoramaViewer path={target.path} src={target.src} labels={labels} onClose={onClose} />;
  return <DownloadPreviewPanoramaViewer runtimeStore={runtimeStore} labels={labels} onClose={onClose} />;
}

const DEFAULT_LOCAL_SERVICE_URL = import.meta.env.VITE_PANOON_SERVICE_URL?.trim() || "http://127.0.0.1:8787";
type Language = Locale;

function workspaceNameFromPath(pathValue: string): string {
  const normalized = pathValue.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || normalized;
}

export default function App({
  initialLanguage,
  initialLanguageStorageValue,
  defaultWorkspaceRoot,
  userSettingsFile = null,
}: {
  initialLanguage: Language;
  initialLanguageStorageValue: string | null;
  /** Documents-based workspace root resolved during bootstrap. */
  defaultWorkspaceRoot: string;
  userSettingsFile?: UserSettingsFile | null;
}) {
  if (new URLSearchParams(window.location.search).get("qa") === "panorama-viewer") {
    const qaLabels = getI18nResource("en").panoramaViewer;
    return (
      <Suspense fallback={(
        <main className="viewer-qa-page">
          <div className="view-loading" role="status">
            <RefreshCcw size={18} aria-hidden="true" />
            <span>{qaLabels.loading}</span>
          </div>
        </main>
      )}>
        <LazyPanoramaViewerQaFixture />
      </Suspense>
    );
  }

  const [startupState] = useState(() => readAppStartupState({
    defaultNodeName: getI18nResource(initialLanguage).workers.defaultNodeName,
    serviceUrl: DEFAULT_LOCAL_SERVICE_URL,
    defaultWorkspaceRoot,
  }));
  const persistenceCoordinatorRef = useRef<ReturnType<typeof createAppPersistenceCoordinator> | null>(null);
  if (!persistenceCoordinatorRef.current) {
    persistenceCoordinatorRef.current = createAppPersistenceCoordinator({
      baseline: {
        ...startupState.storageBaseline,
        [languageStorageKey]: initialLanguageStorageValue,
      },
      languageKey: languageStorageKey,
    });
  }
  const [config, setConfigState] = useState<JobConfig>(startupState.config);
  const setConfig = useCallback((update: React.SetStateAction<JobConfig>) => setConfigState((current) => {
    return updateDownloadPreferences(current, typeof update === "function" ? update(current) : update, startupState.activeProfileId);
  }), [startupState.activeProfileId]);
  const workspaceActions = useWorkspaceController({ config, defaultWorkspaceRoot, onSetConfig: setConfig });
  const [profileState, setProfileState] = useState<PreferencesProfileState>({
    activeProfileId: startupState.activeProfileId,
    savedProfiles: startupState.savedProfiles,
  });
  const { activeProfileId, savedProfiles } = profileState;
  useEffect(() => {
    if (config.activeDownloadProfileId) setProfileState((current) => current.activeProfileId === config.activeDownloadProfileId
      ? current : { ...current, activeProfileId: config.activeDownloadProfileId! });
  }, [config.activeDownloadProfileId]);
  const [busy, setBusy] = useState(false);
  const [activeView, setActiveViewState] = useState<ActiveView>("area");
  const pluginSettingsTarget = useRef<string>();
  const [launchMode, setLaunchMode] = useState<"quick" | "project">(() => readLaunchSelection().launchMode);
  const [pendingProjectDir, setPendingProjectDir] = useState(() => readLaunchSelection().pendingProjectDir);
  const [projectSelectionId, setProjectSelectionId] = useState<string | null>(() => isTauri() && !isWebRuntime() ? null : "web");
  const configuredWorkspace = workspaceLabel(config);
  const activeWorkspace = launchMode === "project" && pendingProjectDir
    ? { name: workspaceNameFromPath(pendingProjectDir), path: pendingProjectDir }
    : configuredWorkspace;
  const [language, setLanguage] = useState<Language>(initialLanguage);
  const fileSettings = useUserSettingsFile(userSettingsFile, config, savedProfiles, language, (values) => {
    setConfigState(current => applyReloadedSettingsConfig(current, values.config));
    setProfileState(current => ({ ...current, savedProfiles: values.profiles }));
    if (values.language) setLanguage(values.language);
  });
  useDocumentLanguage(language);
  const [languageBusy, setLanguageBusy] = useState(false);
  useEffect(() => {
    if (!isTauri() || isWebRuntime()) return;
    const workspaceDirs = [configuredWorkspace.path, projectSelectionId && launchMode === "project" ? pendingProjectDir : ""].filter(Boolean);
    if (!workspaceDirs.length || launchMode === "project" && pendingProjectDir && !projectSelectionId) return;
    let cancelled = false;
    // Warm only explicit known outputs during idle time, before Agent is opened.
    const prefetch = () => {
      void import("./lib/agentOverviewLoading").then(module => {
        if (!cancelled) return module.prefetchAgentOverview(workspaceDirs);
      }).catch(() => undefined);
      void loadAIIntegrationModule().catch(() => undefined);
    };
    const scheduler = window as Window & { requestIdleCallback?: (callback: () => void, options: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
    const idle = scheduler.requestIdleCallback?.(prefetch, { timeout: 1500 });
    const timer = idle === undefined ? window.setTimeout(prefetch, 300) : undefined;
    return () => { cancelled = true; if (idle !== undefined) scheduler.cancelIdleCallback?.(idle); if (timer !== undefined) window.clearTimeout(timer); };
  }, [configuredWorkspace.path, projectSelectionId, launchMode, pendingProjectDir]);
  const toastController = useToastController({ language });
  const { toast, showToast, showActionToast, showErrorToast, holdToast, clearToast } = toastController;

  const [serviceUrl] = useState(DEFAULT_LOCAL_SERVICE_URL);
  const [areaCalibrationSamples, setAreaCalibrationSamples] = useState<AreaCalibrationSample[]>(startupState.areaCalibrationSamples);
  const [workersSetup, setWorkersSetup] = useState<WorkersSetupState>({
    nodeMode: startupState.workerSetup.nodeMode,
    controllerUrl: startupState.workerSetup.controllerUrl,
    controllerPort: startupState.workerSetup.controllerPort,
    pairingCode: startupState.workerSetup.pairingCode,
    controllerName: startupState.workerSetup.controllerName,
    nodeName: startupState.workerSetup.nodeName,
    maxWorkers: startupState.workerSetup.maxWorkers,
    proxyPort: startupState.workerSetup.proxyPort,
    storageMode: startupState.workerSetup.storageMode,
    outputDir: startupState.workerSetup.outputDir,
    pairedControllers: startupState.workerSetup.pairedControllers,
    storageValidation: null,
  });
  const [activityOperations, setActivityOperations] = useState<ActivityOperationsState>({
    verificationBusy: false,
    verificationReport: null,
    diagnosticsBusy: false,
    diagnosticsExportPath: "",
  });
  const sessionDownloadControlsRef = useRef<SessionDownloadControls | null>(null);
  const [panoramaViewerOpen, setPanoramaViewerOpen] = useState(false);
  const [panoramaViewerTarget, setPanoramaViewerTarget] = useState<PanoramaViewerTarget>(null);
  const [activityDataset, setActivityDataset] = useState<ActivityDatasetState>({
    manifestPath: "",
    filter: {
      query: "",
      status: "all",
      depthMapStatus: "all",
      missingOnly: false,
    },
    page: 1,
    browser: null,
    busy: false,
    error: "",
  });
  const uiText = getI18nResource(language);
  const navLabels = uiText.navigation;
  const viewLabels = uiText.views;
  const downloadLabels = uiText.download;
  const runStatusLabels = uiText.runStatus;
  const preferencesLabels = uiText.preferences;
  const workersText = uiText.workers;
  const areaActivityLabels = uiText.areaActivity;
  const depthPreviewLabels = uiText.depthPreview;
  const verificationLabels = uiText.verification;
  const serviceLabels = uiText.service;
  const aboutLabels = uiText.about;
  const diagnosticsLabels = uiText.diagnostics;
  const datasetLabels = uiText.datasetBrowser;
  const commonLabels = uiText.common;
  const feedback = uiText.feedback;
  const serviceHealthController = useServiceHealthController({
    serverUrl: serviceUrl,
    language,
    serviceLabels,
    feedback: toastController,
  });
  const { serviceHealth, refreshServiceStatus } = serviceHealthController;
  const { status: serviceStatus, error: serviceError, busy: serviceBusy } = serviceHealth;
  const autoControllerStartRef = useRef(false);
  const controllerStartPromiseRef = useRef<Promise<void> | null>(null);
  const ensureLocalController = useCallback(async () => {
    if (!isTauri()) return;
    if (await invoke<boolean>("runtime_maintenance_status")) throw new Error("应用正在维护，后台服务启动已暂停。");
    if (!controllerStartPromiseRef.current) {
      controllerStartPromiseRef.current = (async () => {
        // Background features share an existing controller's credentials. A new
        // service generates/migrates its six-digit code at the process boundary.
        const started: unknown = await invoke("ensure_local_service", {
          controllerPort: workersSetup.controllerPort, proxyPort: null, pairingCode: null,
        });
        // The desktop moves the controller when another program holds the port.
        const controllerPort = followControllerPort(started, workersSetup.controllerPort, setWorkersSetup, showToast, language);
        const { pairingCode } = await invoke<{ pairingCode: string }>("get_local_controller_pairing", { controllerPort });
        setWorkersSetup((current) => current.pairingCode === pairingCode ? current : { ...current, pairingCode });
        await refreshServiceStatus(true);
      })().finally(() => {
        controllerStartPromiseRef.current = null;
      });
    }
    await controllerStartPromiseRef.current;
  }, [language, refreshServiceStatus, showToast, workersSetup.controllerPort]);
  const { sourcePlugins, settingsPlugins, coreOperationsAvailable, ensurePluginController, invalidatePlugins } = usePluginFeatures(
    activeView, workersSetup.controllerPort, ensureLocalController,
  );
  const sessionServiceUrl = `http://127.0.0.1:${workersSetup.controllerPort}`;
  async function ensureSessionController() {
    await ensureLocalController();
  }
  useEffect(() => {
    if (autoControllerStartRef.current) return;
    autoControllerStartRef.current = true;
    ensureWorkerConnectionPolling(workersSetup.controllerPort);
  }, [workersSetup.controllerPort]);
  useEffect(() => {
    let previous = { launchMode, pendingProjectDir };
    return subscribeLaunchSelection((selection) => {
      const changed = previous.launchMode !== selection.launchMode
        || previous.pendingProjectDir !== selection.pendingProjectDir;
      previous = selection;
      setLaunchMode(selection.launchMode);
      setPendingProjectDir(selection.pendingProjectDir);
      setProjectSelectionId(selection.selectionId ?? "web");
      if (changed) setActiveView("area");
    }, showErrorToast);
  }, []);
  const autoServiceEnsureRef = useRef(false);
  useEffect(() => {
    if (autoServiceEnsureRef.current || !isTauri() || !projectSelectionId || launchMode !== "project" || activeView !== "area") return;
    autoServiceEnsureRef.current = true;
    // The local service powers the Area page (PanoID scans and area metadata jobs).
    // It starts on demand: here for the Area page, and through ensureSessionController
    // for Google metadata and controller-mode downloads.
    // Project opening should remain usable even when the optional local controller
    // is still cold or unavailable. Surface the error when a real area operation
    // needs the controller instead of interrupting the project-open flow.
    void ensureLocalController().catch(() => undefined);
  }, [activeView, ensureLocalController, launchMode, projectSelectionId, showErrorToast]);
  const { store: recentTasksStore, publishImageSnapshot } = useRecentTasksController({
    initialRecentTasks: startupState.recentTasks,
    onRecentTasksChange: (recentTasks) => persistenceCoordinatorRef.current?.persistRecentTasks(recentTasks),
  });
  const panoramaViewerLabels: PanoramaViewerProps["labels"] = {
    ...uiText.panoramaViewer,
    close: uiText.common.close,
    retry: uiText.common.retry,
    openFolder: uiText.common.openFolder,
  };
  const downloadController = useDownloadController({
    config,
    serviceUrl: sessionServiceUrl,
    controllerPort: workersSetup.controllerPort,
    ensureLocalController,
    onSetConfig: setConfig,
    onSetBusy: setBusy,
    language,
    sourceFilterName: downloadLabels.sourceFilterName,
    createRunProfileSnapshot,
    localizeError: localizeErrorDescriptionOnDemand,
    onParsed: (result, report) => showToast("success", feedback.parseTitle, formatTemplate(config.provider === "google" && config.sourceSizeMode === "auto" ? feedback.parseDescriptionAuto : feedback.parseDescription, {
      count: result.count,
      requests: report.estimatedTileRequests,
    })),
    onStarted: (kind) => showToast(
      "success",
      kind === "retry" ? feedback.retryStarted : kind === "resume" ? downloadLabels.resumeStarted : feedback.downloadStarted,
    ),
    onSnapshot: publishImageSnapshot,
    onError: showErrorToast,
  });
  const downloadViewController = useStableDownloadViewController(downloadController);
  const { preflight, activeJobId, runtimeStore, runProfiles, message, unknownTemplateTokens,
    startDownload, cancelJob, setJobPaused } = downloadController;
  const navigationDependenciesRef = useRef({
    serviceAttempted: serviceHealth.attempted,
    refreshServiceStatus,
  });
  navigationDependenciesRef.current.serviceAttempted = serviceHealth.attempted;
  navigationDependenciesRef.current.refreshServiceStatus = refreshServiceStatus;

  const setActiveView = useCallback((nextView: ActiveView) => {
    if (nextView !== "preferences") pluginSettingsTarget.current = undefined;
    const dependencies = navigationDependenciesRef.current;
    const needsService = nextView === "area" || nextView === "workers" || nextView === "activity" || nextView === "plugins";
    if (needsService && !dependencies.serviceAttempted) void dependencies.refreshServiceStatus(true);
    setActiveViewState(nextView);
  }, []);

  function selectDownloadProfile(id: string, provider: JobConfig["provider"]) {
    const targetConfig = downloadConfigForProvider(config, provider);
    const selection = selectPreferencesProfile({ ...profileState, activeProfileId: targetConfig.activeDownloadProfileId ?? "custom" }, id, targetConfig);
    if (!selection) return;
    if (provider === config.provider) setProfileState(selection.profileState);
    setConfig((current) => {
      const selectedConfig = downloadConfigForProvider(current, provider);
      const edited = selection.settings
        ? applyPreferencesProfileSettings(selectedConfig, selection.settings, id)
        : { ...selectedConfig, activeDownloadProfileId: id };
      return saveProviderDownloadConfig(current, edited);
    });
  }

  async function selectLanguage(nextLanguage: Language) {
    if (nextLanguage === language || languageBusy) return;
    setLanguageBusy(true);
    try {
      await loadI18nResource(nextLanguage);
      setLanguage(nextLanguage);
    } catch (error) {
      showErrorToast(error);
    } finally {
      setLanguageBusy(false);
    }
  }

  useEffect(() => {
    persistenceCoordinatorRef.current?.persist({
      config,
      savedProfiles,
      language,
      recentTasks: recentTasksStore.getSnapshot().recentTasks,
      workerSetup: {
        nodeMode: workersSetup.nodeMode,
        controllerUrl: workersSetup.controllerUrl,
        controllerPort: workersSetup.controllerPort,
        pairingCode: workersSetup.pairingCode,
        controllerName: workersSetup.controllerName,
        nodeName: workersSetup.nodeName,
        maxWorkers: workersSetup.maxWorkers,
        proxyPort: workersSetup.proxyPort,
        storageMode: workersSetup.storageMode,
        outputDir: workersSetup.outputDir,
        pairedControllers: workersSetup.pairedControllers,
      },
      areaCalibrationSamples,
    });
  }, [config, savedProfiles, language, workersSetup.nodeMode, workersSetup.controllerUrl, workersSetup.controllerPort, workersSetup.pairingCode, workersSetup.controllerName, workersSetup.nodeName, workersSetup.maxWorkers, workersSetup.proxyPort, workersSetup.storageMode, workersSetup.outputDir, workersSetup.pairedControllers, areaCalibrationSamples]);

  useEffect(() => persistenceCoordinatorRef.current?.attachLifecycle(), []);

  function clearAreaCalibration() {
    const previous = areaCalibrationSamples;
    setAreaCalibrationSamples([]);
    try {
      window.localStorage.removeItem(storageKeys.areaCalibration);
    } catch {
    }
    showActionToast({ title: preferencesLabels.areaCalibrationCleared, action: {
      label: commonLabels.undo, doneTitle: preferencesLabels.areaCalibrationRestored, onAction: () => setAreaCalibrationSamples(previous) } });
  }

  function openDatasetPanorama(path: string) {
    setPanoramaViewerTarget({ path, src: isTauri() ? convertFileSrc(path) : path });
    setPanoramaViewerOpen(true);
  }

  function retryDownloadFailures(categories: string[]) {
    const controls = sessionDownloadControlsRef.current;
    if (controls && controls.jobId === runtimeStore.getSnapshot()?.id) void controls.retry(categories);
    else void startDownload(true, categories);
  }

  function openDownloadDataset(status = "failed") {
    const manifestPath = runtimeStore.getSnapshot()?.manifestPath;
    if (!manifestPath) return;
    // Keep the activityDataset module out of the startup bundle: build the
    // browse state here instead of importing its helpers.
    setActivityDataset((current) => ({
      ...current,
      manifestPath,
      filter: { query: "", status, depthMapStatus: "all", missingOnly: false },
      page: 1,
      error: "",
    }));
    setActiveView("activity");
  }

  async function copyDownloadFailedIds() {
    const snapshot = runtimeStore.getSnapshot();
    const path = snapshot?.failedListPath ?? snapshot?.failedRetryPath;
    if (!path) return;
    try {
      const panoids = await invoke<string>("read_text_file", { path });
      await navigator.clipboard.writeText(panoids);
      showToast("success", datasetLabels.panoidCopied);
    } catch (error) {
      showErrorToast(error);
    }
  }

  function openDownloadFolder() {
    const outputDir = runtimeStore.getSnapshot()?.outputDir;
    if (!outputDir) return;
    void invoke("open_path", { path: outputDir }).catch(() => undefined);
  }

  const serviceStateLabel = serviceStatus?.ok ? serviceLabels.connected : serviceStatus || serviceError ? serviceLabels.needsAttention : serviceLabels.unavailable;
  const isActivityView = activeView === "activity";
  const baseViewCopy = activeView === "workers" ? workersText : viewLabels[activeView];
  const viewCopy = { ...baseViewCopy, description: "" };
  const downloadViewProps: DownloadViewProps | null = (activeView === "download") ? {
    config,
    sourcePlugins,
    onSetConfig: setConfig,
    busy,
    controller: downloadViewController,
    language,
    resource: uiText,
    onNavigate: setActiveView,
    onPreloadPreferences: preloadPreferences,
    showFeedback: false,
    onDownloadRetryFailed: retryDownloadFailures,
    onOpenDownloadDataset: openDownloadDataset,
    onCopyFailedPanoIds: copyDownloadFailedIds,
    onOpenDownloadViewer: openDatasetPanorama,
    onOpenOutputFolder: openDownloadFolder,
  } : null;
  const selectedSavedProfile = savedProfiles.find((profile) => profile.id === activeProfileId);
  const selectedBuiltInProfileLabels = isBuiltInProfileId(activeProfileId) ? preferencesLabels.builtInProfiles[activeProfileId] : null;
  const activeProfileLabels = activeProfileId === "custom"
    ? {
        label: preferencesLabels.customProfile,
        description: preferencesLabels.customProfileDescription,
      }
    : selectedSavedProfile
      ? {
          label: selectedSavedProfile.name,
          description: selectedSavedProfile.description || preferencesLabels.savedProfileDescription,
        }
      : selectedBuiltInProfileLabels ?? {
          label: preferencesLabels.customProfile,
          description: preferencesLabels.customProfileDescription,
        };
  const preferencesViewProps: PreferencesViewProps | null = activeView === "preferences" ? {
    config,
    sourcePlugins,
    settingsPlugins,
    pluginSettingsTarget: pluginSettingsTarget.current,
    settingsFile: fileSettings ? <UserSettingsFileControl settings={fileSettings} language={language} onError={showErrorToast} /> : undefined,
    onOpenPlugins: () => setActiveView("plugins"),
    onCheckMapillaryCredential: async () => {
      await ensureLocalController();
      return kernelApi.checkCredential(workersSetup.controllerPort, "mapillary", "accessToken");
    },
    progressOverlayEnabled: config.progressOverlayEnabled,
    normalizedWorkers: preflight?.normalizedWorkers,
    unknownTemplateTokens,
    profileState,
    language,
    languageBusy,
    areaCalibrationCount: areaCalibrationSamples.length,
    preferencesLabels,
    onSetProfileState: setProfileState,
    onSetConfig: setConfig,
    onShowToast: showToast,
    onSelectLanguage: selectLanguage,
    onClearAreaCalibration: clearAreaCalibration,
  } : null;
  const aboutViewProps: AboutViewProps | null = activeView === "about" ? {
    language,
    onShowToast: showToast,
    aboutLabels,
    commonLabels,
    onPreloadActivity: preloadActivity,
    onOpenDiagnostics: () => setActiveView("activity"),
    onPreloadAIIntegration: preloadAIIntegration,
    onOpenAIIntegration: () => setActiveView("ai"),
  } : null;
  const pluginsViewProps: PluginsViewProps | null = activeView === "plugins" ? {
    language,
    controllerPort: workersSetup.controllerPort,
    pluginsLabels: uiText.plugins,
    onEnsureService: ensurePluginController,
    onPluginsChanged: invalidatePlugins,
    onOpenSettings: (id) => {
      pluginSettingsTarget.current = id;
      setActiveView("preferences");
    },
    onShowToast: showToast,
    onShowError: showErrorToast,
  } : null;
  const workersViewProps: WorkersViewProps | null = activeView === "workers" ? {
    language,
    onOpenDownload: () => setActiveView("download"),
    workersSetup,
    onSetWorkersSetup: setWorkersSetup,
    distributedWorkersSupported: serviceStatus
      ? serviceStatus.distributedWorkersSupported !== false
      : !serviceBusy,
    workersUnitLabel: preferencesLabels.workers,
    workersLabels: workersText,
    onShowToast: showToast,
    onShowError: showErrorToast,
  } : null;
  const activityViewProps: ActivityViewProps | null = isActivityView ? {
    runtimeStore,
    activeJobId: runtimeStore.getSnapshot()?.id || activeJobId,
    busy,
    runProfiles,
    recentTasksStore,
    message,
    defaultPanoramaViewerOpen: panoramaViewerOpen && panoramaViewerTarget === null,
    activityOperations,
    onSetActivityOperations: setActivityOperations,
    diagnosticsContext: {
      serviceStatus,
      serviceError,
      serviceUrl,
      workerControllerUrl: workersSetup.controllerUrl,
      activeView,
      language,
      config,
      currentViewTitle: viewCopy.title,
    },
    serviceBusy,
    serviceStateLabel,
    activityDataset,
    runStatusLabels,
    areaActivityLabels,
    navLabels,
    panoramaViewerLabels,
    depthPreviewLabels,
    verificationLabels,
    diagnosticsLabels,
    datasetLabels,
    commonLabels,
    preferencesLabels,
    onRetryFailed: (categories) => {
      const controls = sessionDownloadControlsRef.current;
      if (controls && controls.jobId === runtimeStore.getSnapshot()?.id) void controls.retry(categories);
      else void startDownload(true, categories);
    },
    onSetActivityDataset: setActivityDataset,
    onCancelJob: () => {
      const controls = sessionDownloadControlsRef.current;
      if (controls && controls.jobId === runtimeStore.getSnapshot()?.id) void controls.cancel();
      else void cancelJob();
    },
    onSetJobPaused: async (paused) => {
      const snapshot = runtimeStore.getSnapshot();
      if (!snapshot) return;
      const controls = sessionDownloadControlsRef.current;
      if (controls && controls.jobId === snapshot.id) await controls.setPaused(paused);
      else await setJobPaused(paused);
    },
    onOpenArea: () => setActiveView("area"),
    onOpenPanoramaPreview: () => {
      setPanoramaViewerTarget(null);
      setPanoramaViewerOpen(true);
    },
    onPreloadPanoramaViewer: preloadPanoramaViewer,
    onRefreshService: () => { void refreshServiceStatus(); },
    onOpenDatasetPanorama: openDatasetPanorama,
    onShowToast: showToast,
    onShowError: showErrorToast,
    onLocalizeError: (error) => localizeErrorDescriptionOnDemand(error, language),
  } : null;
  function createRunProfileSnapshot(): RecentTaskProfileSummary {
    const builtInProfile = findBuiltInProfile(activeProfileId, config.provider);
    const savedProfile = savedProfiles.find((profile) => profile.id === activeProfileId);
    return {
      id: activeProfileId,
      name: savedProfile?.name ?? "",
      description: savedProfile?.description ?? "",
      kind: builtInProfile?.kind ?? savedProfile?.kind ?? "custom",
      settings: profileSettingsFromConfig(config),
    };
  }
  return (
    <ToastContext.Provider value={toastController}>
    <SidebarProvider
      className="app-shell"
      style={{ "--sidebar-width": "208px", "--sidebar-width-icon": "64px" } as React.CSSProperties}
    >
      <DesktopTitleBar resource={uiText} />
      <AppFeedback toast={toast} onDismiss={clearToast} onHold={holdToast} text={uiText} runtimeStore={runtimeStore} onNavigate={setActiveView} />
      {panoramaViewerOpen ? (
        <Suspense fallback={(
          <Dialog open onOpenChange={(open) => { if (!open) setPanoramaViewerOpen(false); }}>
            <DialogContent className="viewer-panel viewer-panel-loading" showCloseButton={false}>
              <DialogTitle className="sr-only">{panoramaViewerLabels.title}</DialogTitle>
              <div className="view-loading" role="status">
                <RefreshCcw size={18} aria-hidden="true" />
                <span>{panoramaViewerLabels.loading}</span>
              </div>
            </DialogContent>
          </Dialog>
        )}>
          <DownloadPanoramaViewer
            target={panoramaViewerTarget}
            runtimeStore={runtimeStore}
            labels={panoramaViewerLabels}
            onClose={() => {
              setPanoramaViewerOpen(false);
              setPanoramaViewerTarget(null);
            }}
          />
        </Suspense>
      ) : null}
      <AppSidebar
        activeView={activeView}
        resource={uiText}
        activeProfileLabel={activeProfileLabels.label}
        provider={config.provider}
        sourceSizeMode={config.sourceSizeMode}
        mapillaryImageSize={config.mapillary.imageSize}
        zoom={config.zoom}
        workers={config.workers}
        jpegQuality={config.jpegQuality}
        preloads={NAVIGATION_PRELOADS}
        onNavigate={setActiveView}
        workspaceName={activeWorkspace.name}
        workspacePath={activeWorkspace.path}
        onChooseWorkspaceRoot={workspaceActions.chooseRoot}
        onOpenWorkspaceFolder={workspaceActions.openFolder}
        onResetWorkspaceRoot={workspaceActions.resetRoot}
      />

      <SidebarInset className="workspace" data-slot="workspace" data-agent-workspace={activeView === "ai" ? "true" : undefined}>
        <AppTopbar
          activeView={activeView}
          resource={uiText}
          viewCopy={viewCopy}
          runtimeStore={runtimeStore}
          progressOverlayEnabled={config.progressOverlayEnabled}
          preloads={NAVIGATION_PRELOADS}
          onNavigate={setActiveView}
          onHome={undefined}
        />

        <div>
        <Suspense fallback={<ViewFallback label={commonLabels.loading} />}>
          <LazySessionWorkspace
            activeView={activeView}
            config={config}
            sourcePlugins={sourcePlugins}
            coreOperationsAvailable={coreOperationsAvailable}
            onSetConfig={setConfig}
            onRenamePaths={(previous, next) => {
              const relocate = <T extends string | null | undefined,>(path: T) => relocateSessionPath(path, previous, next);
              recentTasksStore.renamePaths(previous, next);
              setConfig((current) => ({ ...current, outputDir: relocate(current.outputDir), inputPaths: current.inputPaths.map(relocate) }));
              const snapshot = runtimeStore.getSnapshot();
              if (snapshot) runtimeStore.update({ ...snapshot, outputDir: relocate(snapshot.outputDir),
                manifestPath: relocate(snapshot.manifestPath), failedListPath: relocate(snapshot.failedListPath),
                failedRetryPath: relocate(snapshot.failedRetryPath), previewImagePath: relocate(snapshot.previewImagePath),
                depthMapPreviewPath: relocate(snapshot.depthMapPreviewPath) });
            }}
            activeProfileId={activeProfileId}
            profileOptions={[
              ...builtInProfiles.map((profile) => ({ id: profile.id, name: preferencesLabels.builtInProfiles[profile.id].label })),
              ...savedProfiles.map((profile) => ({ id: profile.id, name: profile.name })),
              { id: "custom", name: preferencesLabels.customProfile },
            ]}
            onSelectProfile={selectDownloadProfile}
            language={language}
            serviceUrl={sessionServiceUrl}
            controllerUrl={sessionServiceUrl}
            initialWorkspaceDir={projectSelectionId && launchMode === "project" ? pendingProjectDir : ""}
            projectSelectionId={projectSelectionId ?? ""}
            projectModeEnabled={Boolean(projectSelectionId) && launchMode === "project"}
            workersSetup={workersSetup}
            onSetWorkersSetup={setWorkersSetup}
            onBeforeFetch={ensureSessionController}
            onNavigate={setActiveView}
            onDownloadSnapshot={(snapshot, name) => { runtimeStore.update(snapshot); publishImageSnapshot(snapshot, undefined, name); }}
            onDownloadControls={(controls) => { sessionDownloadControlsRef.current = controls; }}
            downloadFeedback={(projectJobId, retryDisabled) => downloadViewProps ? <DownloadRunFeedback
              {...downloadViewProps}
              runtimeStore={runtimeStore}
              expectedJobId={projectJobId}
              externalJobId={activeJobId}
              retryDisabled={busy || retryDisabled}
            /> : null}
            externalDownload={downloadViewProps ? <DownloadView {...downloadViewProps} /> : null}
          />
        </Suspense>
        </div>
        <FirstPanoramaTourSlot
          language={language}
          projectDir={projectSelectionId && launchMode === "project" ? pendingProjectDir : ""}
          activeView={activeView}
          onNavigate={setActiveView}
          viewerOpen={panoramaViewerOpen}
          config={config}
          savedProfiles={savedProfiles}
          onSelectProfile={selectDownloadProfile}
          onRetrySources={invalidatePlugins}
        />

        {workersViewProps && (
          <Suspense fallback={<ViewFallback label={commonLabels.loading} />}>
            <LazyWorkersView {...workersViewProps} />
          </Suspense>
        )}

        {preferencesViewProps && (
          <Suspense fallback={<ViewFallback label={commonLabels.loading} />}>
            <LazyPreferencesView {...preferencesViewProps} />
          </Suspense>
        )}

        {activeView === "ai" && (
          <Suspense fallback={<ViewFallback label={commonLabels.loading} />}>
            <LazyAIIntegrationView
              language={language}
              workspaceContext={{
                projectPath: projectSelectionId && launchMode === "project" ? pendingProjectDir : undefined,
                projectName: projectSelectionId && launchMode === "project" ? activeWorkspace.name : undefined,
                workspaceRoot: configuredWorkspace.path,
              }}
              onOpenActivity={() => setActiveView("activity")}
            />
          </Suspense>
        )}

        {pluginsViewProps && (
          <Suspense fallback={<ViewFallback label={commonLabels.loading} />}>
            <LazyPluginsView {...pluginsViewProps} />
          </Suspense>
        )}

        {aboutViewProps && (
          <Suspense fallback={<ViewFallback label={commonLabels.loading} />}>
            <LazyAboutView {...aboutViewProps} />
          </Suspense>
        )}

        {activityViewProps && (
          <Suspense fallback={<ViewFallback label={commonLabels.loading} />}>
            <LazyActivityView {...activityViewProps} />
          </Suspense>
        )}

      </SidebarInset>
      <DesktopCloseDialog language={language} windowLabel="main" />
    </SidebarProvider>
    </ToastContext.Provider>
  );
}
