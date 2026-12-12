import { invoke, isTauri } from "../lib/invoke";
import { pairLanController } from "../lib/lanPairing";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { JobConfig } from "../lib/appStorage";
import { downloadConfigForProvider } from "../lib/downloadPreferences";
import { followedTaskStore } from "../lib/followedTasks";
import { KernelApiError, kernelApi } from "../lib/kernelApi";
import { readSourcePlugins, requireSourcePlugin, sourcePluginText, withAvailableDownloadAssets } from "../lib/sourcePlugins";
import { resolveNetworkProxy } from "../lib/networkProxy";
import { profileSettingsFromConfig } from "../lib/profiles";
import {
  ensureWorkerConnectionPolling,
  isRemoteControllerUrl,
  normalizeControllerUrl,
  parsePanoonJoinCommand,
  upsertPairedController,
  validPairingCode,
} from "../lib/workersSetup";
import type { WorkersSetupState } from "../controllers/workersController";
import type { ActiveView } from "./AppChrome";
import type { AcquisitionExecutionMode, MetadataWorkspaceData, SessionDownload } from "../models/metadataSession";
import type { JobSnapshot } from "../models/downloadSnapshot";
import { adaptSessionDownloadSnapshot, isQueuedSessionDownload, type DownloadProgress } from "./sessionDownloadSnapshot";
import type { Text } from "./sessionWorkspaceText";

export type SessionDownloadControls = {
  jobId: string;
  cancel: () => Promise<void>;
  setPaused: (paused: boolean) => Promise<void>;
  retry: (categories: string[]) => Promise<void>;
};

export type SessionDownloadRunnerDeps = {
  activeProfileId: string;
  config: JobConfig;
  text: Text;
  downloadMode: "local" | "controller" | "worker";
  downloadName: string;
  downloadNodeCount: number;
  downloadServer: string;
  workerControllerUrl: string;
  workerPairingCode: string;
  workerNodeName: string;
  workerJoinCommand: string;
  workerOutputDir: string;
  workersSetup: WorkersSetupState;
  workspaceRef: MutableRefObject<MetadataWorkspaceData | null>;
  workerLockedRef: MutableRefObject<boolean>;
  onBeforeFetch: () => Promise<void>;
  onNavigate: (view: ActiveView) => void;
  onSetWorkersSetup: Dispatch<SetStateAction<WorkersSetupState>>;
  request: (action: string, extra?: Record<string, unknown>, options?: { stage?: string; silent?: boolean }) => Promise<MetadataWorkspaceData>;
  adoptWorkspace: (value: MetadataWorkspaceData) => void;
  assertMetadataUnlocked: () => void;
  setActiveDownload: Dispatch<SetStateAction<SessionDownload | null>>;
  setDownloadProgress: Dispatch<SetStateAction<DownloadProgress | null>>;
  setDownloadNotice: Dispatch<SetStateAction<string>>;
  setDownloadName: Dispatch<SetStateAction<string>>;
  setWorkerControllerUrl: Dispatch<SetStateAction<string>>;
  setWorkerPairingCode: Dispatch<SetStateAction<string>>;
  setWorkerJoinCommand: Dispatch<SetStateAction<string>>;
  setError: Dispatch<SetStateAction<string>>;
};

export function createSessionDownloadRunner(deps: SessionDownloadRunnerDeps) {
  const {
    activeProfileId, config, text, downloadMode, downloadName, downloadNodeCount, downloadServer,
    workerControllerUrl, workerPairingCode, workerNodeName, workerJoinCommand, workerOutputDir, workersSetup, workspaceRef,
    workerLockedRef, onBeforeFetch, onNavigate, onSetWorkersSetup, request, adoptWorkspace,
    assertMetadataUnlocked, setActiveDownload, setDownloadProgress, setDownloadNotice, setDownloadName,
    setWorkerControllerUrl, setWorkerPairingCode, setWorkerJoinCommand, setError,
  } = deps;
  void activeProfileId;

  async function resolveWorkerController() {
    const enteredUrl = normalizeControllerUrl(workerControllerUrl);
    if (!validPairingCode(workerPairingCode)) throw new Error(text("请输入 4-64 位配对码（字母、数字、-、_）。", "Enter a 4-64 character pairing code (letters, numbers, -, _).", "Introduce un código de emparejamiento de 4 a 64 caracteres (letras, números, - y _).", "4～64 文字のペアリングコード（英字・数字・-・_）を入力してください。"));
    const saved = workersSetup.pairedControllers.find((entry) => entry.pairingCode === workerPairingCode.trim()
      && (!enteredUrl || normalizeControllerUrl(entry.url) === enteredUrl));
    // Use the same local controller port as the Nodes page.  This matters when
    // multiple dev windows run isolated services: the role guard must inspect
    // the correct local runtime instead of silently falling back to 8787.
    const report = await pairLanController(
      workerPairingCode,
      saved?.url || enteredUrl,
      saved?.controllerId,
      workersSetup.controllerPort,
    );
    if (!report.ok || !report.serverUrl) throw new Error([report.message, ...report.diagnostics.map((item) => item.message)].filter(Boolean).join("\n"));
    setWorkerControllerUrl(report.serverUrl);
    onSetWorkersSetup((state) => ({ ...state, pairedControllers: upsertPairedController(state.pairedControllers, { url: report.serverUrl,
      controllerId: report.controllerId, controllerName: report.controllerName,
      pairingCode: workerPairingCode, nodeName: workerNodeName, maxWorkers: state.maxWorkers, proxyPort: state.proxyPort }) }));
    return report;
  }
  async function rememberWorkerController() {
    await resolveWorkerController();
  }
  async function startWorkerConnection() {
    if (!Number.isInteger(workersSetup.maxWorkers) || workersSetup.maxWorkers < 1 || workersSetup.maxWorkers > 128) throw new Error(text("并行下载数需要为 1 至 128 的整数。", "Parallel downloads must be a whole number from 1 to 128.", "Las descargas paralelas deben ser un número entero de 1 a 128.", "並列ダウンロード数は 1～128 の整数にしてください。"));
    if (!isTauri()) throw new Error(text("浏览器预览无法启动本机工作节点，请在桌面应用中使用。", "Starting a local Worker requires the desktop app.", "Para iniciar un Worker local se necesita la aplicación de escritorio.", "ローカルの Worker を起動するにはデスクトップアプリが必要です。"));
    const report = await resolveWorkerController();
    await invoke("start_worker_node", { request: {
      serverUrl: report.serverUrl, pairingCode: workerPairingCode.trim(), controllerId: report.controllerId || undefined,
      nodeName: workerNodeName.trim() || workersSetup.nodeName,
      workers: workersSetup.maxWorkers, network: config.network, controllerPort: workersSetup.controllerPort,
    } });
    ensureWorkerConnectionPolling(workersSetup.controllerPort);
  }
  function applyJoinCommand() {
    const parsed = parsePanoonJoinCommand(workerJoinCommand);
    setWorkerControllerUrl(parsed.controllerUrl);
    setWorkerPairingCode(parsed.pairingCode);
    setWorkerJoinCommand("");
  }

  async function launchAcquisition(
    current: MetadataWorkspaceData,
    executionMode: AcquisitionExecutionMode,
    settings: JobConfig,
    resume?: SessionDownload,
    retryCategories?: string[],
    queue = false,
  ) {
    if (retryCategories?.length) throw new Error(text("请从下载记录重试全部失败的下载项。", "Use the download history to retry all failed items.", "Usa el historial de descargas para reintentar todos los elementos fallidos.", "失敗した項目をまとめて再試行するには、ダウンロード履歴を使ってください。"));
    const provider = settings.provider;
    await onBeforeFetch();
    let prepared = resume;
    if (!prepared) {
      const preparation = await request("session_prepare_download", {
        revision: current.revision, name: downloadName.trim(), mode: "local", engine: "acquisition",
        acquisitionExecution: executionMode, config: settings, queue,
      }, { stage: "prepare_download" });
      adoptWorkspace(preparation);
      prepared = preparation.download ?? undefined;
    }
    if (queue) return;
    if (!prepared?.outputDir) throw new Error(text("下载任务缺少输出目录。", "This download task has no output folder.", "Esta tarea de descarga no tiene carpeta de salida.", "このダウンロードタスクには出力フォルダーがありません。"));
    const port = workersSetup.controllerPort;
    const id = prepared.jobId ?? prepared.id;
    let task;
    if (resume) {
      task = await kernelApi.acquisition(port, id).catch((error: unknown) => {
        if (error instanceof KernelApiError && error.code === "task_not_found") return undefined;
        throw error;
      });
      if (task?.state === "paused") task = await kernelApi.controlAcquisition(port, id, "resume");
      else if (task && ["failed", "completed_with_errors", "cancelled"].includes(task.state)) {
        task = await kernelApi.controlAcquisition(port, id, "retry");
      }
    }
    if (!task) {
      const assets = [{ kind: "image" }];
      if (provider === "google" && (settings.saveDepthMaps || settings.saveDepthMapMetadata)) assets.push({ kind: "depth/gsv" });
      task = await kernelApi.startAcquisition(port, current.manifest.id, {
        taskId: id, workspaceDir: current.workspaceDir, revision: prepared.revision, assets,
        acquireSettings: {
          sourceSizeMode: settings.sourceSizeMode,
          zoom: settings.zoom, imageSize: settings.mapillary.imageSize,
          imageSubdir: prepared.imageSubdir,
          resizeWidth: settings.resizeWidth ?? 0, resizeHeight: settings.resizeHeight ?? 0,
          jpegQuality: settings.jpegQuality, namingTemplate: settings.namingTemplate,
          workers: settings.workers, metadataRetries: settings.metadataRetries, tileRetries: settings.tileRetries,
          ...(settings.autoWorkers ? { autoWorkers: true } : {}),
          saveDepthMaps: settings.saveDepthMaps, saveDepthMapMetadata: settings.saveDepthMapMetadata,
          panoramaMetadata: {
            xmp360: settings.writeXmp360, panoId: settings.writePanoId,
            copyright: settings.writeCopyright, software: settings.writeSoftware,
          },
        },
        output: { directory: prepared.outputDir, overwrite: settings.overwrite },
        execution: { mode: executionMode, network: settings.network, requestTimeoutSecs: settings.requestTimeoutSecs },
      });
    }
    const download: SessionDownload = { ...prepared, engine: "acquisition", acquisitionExecution: executionMode, jobId: task.id, state: task.state };
    const { progress, publishedSnapshot } = adaptSessionDownloadSnapshot(task, download);
    setActiveDownload(download);
    setDownloadProgress(progress);
    adoptWorkspace(await request("session_record_download", {
      downloadId: download.id, jobId: task.id, state: task.state, snapshot: publishedSnapshot,
      mode: "local", engine: "acquisition", acquisitionExecution: executionMode,
    }, { stage: "record_download" }));
  }

  async function launchDownload(resume?: SessionDownload, retryCategories?: string[], acquisition?: AcquisitionExecutionMode, queue = false) {
    setDownloadNotice("");
    const current = workspaceRef.current!;
    const queued = !!resume && isQueuedSessionDownload(resume);
    const downloadProvider = resume?.provider ?? current.provider;
    if (!downloadProvider) throw new Error(text("请选择元信息批次。", "Choose a metadata batch.", "Elige un lote de metadatos.", "メタデータのバッチを選択してください。"));
    let currentSettings = downloadConfigForProvider(config, downloadProvider);
    if (!resume && isTauri()) {
      const copy = sourcePluginText[text("zh", "en", "es", "ja") as keyof typeof sourcePluginText];
      const plugins = await requireSourcePlugin(downloadProvider, async () => {
        await onBeforeFetch();
        return readSourcePlugins(workersSetup.controllerPort);
      }, "image", copy);
      currentSettings = withAvailableDownloadAssets(currentSettings, plugins);
    }
    if (acquisition || resume?.engine === "acquisition") {
      assertMetadataUnlocked();
      await launchAcquisition(current, resume?.acquisitionExecution ?? acquisition ?? "local", resume?.config ?? currentSettings, resume, retryCategories, queue);
      return;
    }
    // GSV downloads run only as Kernel tasks (M5): an open LAN room does not
    // take them, and worker mode would run them on another controller. A
    // record the legacy engine started resumes as a Kernel task with the
    // record's ID in its folder, where finished images count as existing.
    if (downloadProvider === "google") {
      const remote = resume
        ? resume.mode === "distributed" && isRemoteControllerUrl(resume.serverUrl ?? "")
        : downloadMode === "worker";
      if (remote) throw new Error(sourcePluginText[text("zh", "en", "es", "ja") as keyof typeof sourcePluginText].remoteController);
      assertMetadataUnlocked();
      await launchAcquisition(current, "local",
        resume ? { ...(resume.config ?? currentSettings), provider: "google", overwrite: false } : currentSettings,
        resume ? { ...resume, jobId: undefined, engine: "acquisition", acquisitionExecution: "local" } : undefined,
        retryCategories, queue);
      return;
    }
    if (!Number.isInteger(downloadNodeCount) || downloadNodeCount < 1 || downloadNodeCount > 128) throw new Error(text("电脑数量需要为 1 至 128 的整数。", "The number of computers must be a whole number from 1 to 128.", "El número de equipos debe ser un número entero de 1 a 128.", "コンピューター数は 1～128 の整数にしてください。"));
    const resumedRemote = Boolean(resume && resume.mode === "distributed" && isRemoteControllerUrl(resume.serverUrl ?? ""));
    let requestedMode: "local" | "controller" | "worker" = resume
      ? resume.mode !== "distributed" ? "local" : resumedRemote ? "worker" : "controller"
      : downloadMode;

    // Give the local Worker and any Workers that join later the same task queue.
    if (!resume && requestedMode === "local" && downloadProvider === "mapillary" && isTauri()) {
      requestedMode = "controller";
    }
    if (workerLockedRef.current && requestedMode !== "worker") assertMetadataUnlocked();
    if (retryCategories?.length && requestedMode !== "local") throw new Error(text("分布式任务支持重试全部失败记录，请清除错误类型筛选。", "Distributed tasks retry all failed records. Clear the error category filter.", "Las tareas distribuidas reintentan todos los registros fallidos. Quita el filtro de categoría de error.", "分散タスクは失敗した記録をすべて再試行します。エラー種別の絞り込みを解除してください。"));
    let workerUrl = normalizeControllerUrl(resume?.serverUrl || workerControllerUrl);
    const workerCode = workerPairingCode.trim();
    if (requestedMode === "worker") {
      if (!validPairingCode(workerCode)) throw new Error(text("请输入 4-64 位配对码（字母、数字、-、_）。", "Enter a 4-64 character pairing code (letters, numbers, -, _).", "Introduce un código de emparejamiento de 4 a 64 caracteres (letras, números, - y _).", "4～64 文字のペアリングコード（英字・数字・-・_）を入力してください。"));
      workerUrl = (await resolveWorkerController()).serverUrl;
    }
    const backendMode: "local" | "distributed" = requestedMode === "local" ? "local" : "distributed";
    const serverUrl = requestedMode === "worker" ? workerUrl : downloadServer;
    const providerConfig = resume?.config
      ? { ...resume.config, ...profileSettingsFromConfig(resume.config), provider: downloadProvider }
      : currentSettings;
    const executionConfig = queued ? providerConfig : currentSettings;
    const sourceConfig: JobConfig = {
      ...providerConfig, provider: downloadProvider,
      workers: executionConfig.workers, autoWorkers: executionConfig.autoWorkers,
      metadataRetries: executionConfig.metadataRetries, tileRetries: executionConfig.tileRetries,
      requestTimeoutSecs: executionConfig.requestTimeoutSecs, network: queued ? providerConfig.network : config.network,
      mapillary: { ...providerConfig.mapillary, accessToken: config.mapillary.accessToken, bbox: null },
      ...(downloadProvider === "mapillary" ? { saveDepthMaps: false, saveDepthMapMetadata: false, lockAspectRatio: false } : {}),
      proxyUrl: await resolveNetworkProxy(queued ? providerConfig.network : config.network),
    };
    let prepared: SessionDownload;
    if (resume && requestedMode === "local") {
      prepared = resume;
      if (resume.state !== "prepared" && !queued && !resume.jobId) throw new Error(text("下载记录缺少原任务 ID，无法恢复。", "This download record has no original task ID, so it cannot be resumed.", "Este registro de descarga no tiene el ID de la tarea original y no se puede reanudar.", "このダウンロード記録には元のタスク ID がないため再開できません。"));
    } else {
      const preparation = await request("session_prepare_download", { downloadId: resume?.id, revision: current.revision, name: downloadName.trim(), mode: backendMode, serverUrl, config: sourceConfig, queue }, { stage: "prepare_download" });
      adoptWorkspace(preparation);
      prepared = { ...resume, ...preparation.download! };
    }
    if (queue) return;
    const indexedResume = requestedMode === "local" && Boolean(resume?.jobId) && !retryCategories;
    if (!prepared?.id || !prepared.outputDir || (!indexedResume && !prepared.inputPath)) throw new Error(text("下载任务缺少输入文件或输出目录。", "The download task has no input file or output folder.", "La tarea de descarga no tiene archivo de entrada o carpeta de salida.", "このダウンロードタスクには入力ファイルまたは出力フォルダーがありません。"));
    const downloadConfig: JobConfig = {
      ...sourceConfig, inputPaths: [prepared.inputPath], inlinePanoids: "",
      outputDir: requestedMode === "worker" && workerOutputDir.trim() ? workerOutputDir.trim() : prepared.outputDir,
      mapillary: { ...sourceConfig.mapillary, metadataDir: null, metadataFile: prepared.metadataFile || null, imageSubdir: prepared.imageSubdir || "mapillary" },
      ...(retryCategories || resume && requestedMode !== "local" ? { overwrite: false } : {}),
    };
    let jobId: string;
    if (requestedMode === "local") {
      jobId = await invoke<string>(retryCategories ? "retry_failed" : indexedResume ? "resume_download" : "start_download", {
        config: downloadConfig, ...(indexedResume || retryCategories ? { jobId: resume?.jobId } : {}),
        ...(retryCategories ? { retryCategories } : {}),
      });
      // 任务启动后立即显示进度，同时保存任务记录。
      setActiveDownload({ ...prepared, jobId, state: "running", mode: backendMode, serverUrl, config: downloadConfig });
      const snapshot = await invoke<JobSnapshot>("get_job_snapshot", { jobId });
      setDownloadProgress(snapshot);
      adoptWorkspace(await request("session_record_download", { downloadId: prepared.id, jobId, state: snapshot.state, mode: "local", snapshot }, { stage: "record_download" }));
      return;
    } else if (requestedMode === "controller") {
      await onBeforeFetch();
      jobId = await invoke<string>("create_session_distributed_download", { config: downloadConfig, serverUrl, name: prepared.name || undefined, nodeCount: downloadNodeCount });
      setActiveDownload({ ...prepared, jobId, state: "running", mode: backendMode, serverUrl, config: downloadConfig });
      setDownloadProgress(null);
      adoptWorkspace(await request("session_record_download", { downloadId: prepared.id, jobId, state: "running", mode: "distributed", serverUrl }, { stage: "record_download" }));
    } else {
      jobId = await invoke<string>("create_session_distributed_download", { config: downloadConfig, serverUrl, name: prepared.name || undefined, pairingCode: workerCode, nodeCount: downloadNodeCount });
      // Q8：任务在远端主控执行；本机不写任务记录，只读跟随全局进度。
      const now = Date.now();
      followedTaskStore.publish({
        id: jobId, name: prepared.name || downloadName.trim() || jobId,
        serverUrl, pairingCode: workerCode, state: "running",
        total: 0, completed: 0, success: 0, failed: 0, percent: 0,
        outputDir: downloadConfig.outputDir, startedAtMillis: now, updatedAtMillis: now,
      });
    }
    setActiveDownload({ ...prepared, jobId, state: "running", mode: backendMode, serverUrl, config: downloadConfig });
    setDownloadProgress(null);
    if (queued && requestedMode === "worker") {
      adoptWorkspace(await request("session_record_download", {
        downloadId: prepared.id, state: "prepared",
      }, { stage: "record_download" }));
    }
  }

  return { rememberWorkerController, startWorkerConnection, applyJoinCommand, launchDownload };
}
