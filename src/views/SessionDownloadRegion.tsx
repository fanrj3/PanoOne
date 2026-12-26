import { useEffect, useRef, useState, type CSSProperties, type Dispatch, type FocusEvent, type ReactNode, type SetStateAction } from "react";
import { flushSync } from "react-dom";
import { ChevronDown, Pause, Play, LoaderCircle } from "lucide-react";
import { invoke } from "../lib/invoke";
import { kernelApi, type AutoRemoteDestination } from "../lib/kernelApi";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldLegend, FieldSet, FieldTitle } from "@/components/ui/field";
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "@/components/ui/item";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { downloadSpecification, downloadStateLabel, validateDownloadFields, type DownloadFieldKey } from "../lib/sessionDownloadPresentation";
import { generatePairingCode } from "../lib/workersSetup";
import { writeClipboardText } from "../lib/clipboard";
import { isWebRuntime } from "../lib/webRuntime";
import { downloadConfigForProvider } from "../lib/downloadPreferences";
import { formatDuration } from "../lib/uiFormatters";
import { sourceRegionGeometry } from "../lib/regionGeometry";
import type { DistributedJobSnapshot, DistributedWorkersResponse, WorkersSetupState } from "../controllers/workersController";
import type { JobSnapshot } from "../models/downloadSnapshot";
import type { AcquisitionExecutionMode, MetadataProvider, SessionDownload } from "../models/metadataSession";
import type { MetadataWorkspaceData } from "../models/metadataSession";
import { SessionMap } from "./SessionMap";
import { followedTaskStore } from "../lib/followedTasks";
import { adaptSessionDownloadSnapshot, isQueuedSessionDownload, terminalStates, type DownloadProgress } from "./sessionDownloadSnapshot";
import type { ActiveView } from "./AppChrome";
import type { ProjectLoadState } from "./sessionWorkspaceTypes";
import { countText, recordForms, textLocale, uniqueIdForms, type Text } from "./sessionWorkspaceText";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "@/components/ui/select";

/** How a new project download runs: the automatic choice, this device only, or the remote executor queue. */
type ExecutionChoice = "auto" | "local" | "p4";

function downloadStateBadgeVariant(state: string) {
  if (state === "failed") return "destructive" as const;
  if (state === "completed") return "default" as const;
  if (["queued", "running", "pausing", "paused", "cancelling"].includes(state)) return "secondary" as const;
  return "outline" as const;
}

import { providerLabel, requiresLocalAcquisition, sourcePluginText, type SourcePluginStatus } from "../lib/sourcePlugins";
import { useAcquisitionFields } from "./SourceSettingFields";
import type { JobConfig } from "../lib/appStorage";

export type SessionDownloadRegionProps = {
  downloadSourceAvailable: boolean;
  sourcePlugins: SourcePluginStatus;
  onSetConfig: Dispatch<SetStateAction<JobConfig>>;
  workspace: MetadataWorkspaceData;
  inputName: string;
  activeView: ActiveView;
  busy: boolean;
  metadataPending: boolean;
  projectLoad: ProjectLoadState | null;
  desktop: boolean;
  downloadRunning: boolean;
  text: Text;
  downloadName: string;
  setDownloadName: Dispatch<SetStateAction<string>>;
  downloadMode: "local" | "controller" | "worker";
  setDownloadMode: Dispatch<SetStateAction<"local" | "controller" | "worker">>;
  controllerRunning: boolean;
  lanSharingEnabled: boolean;
  workersSetup: WorkersSetupState;
  onSetWorkersSetup: Dispatch<SetStateAction<WorkersSetupState>>;
  controllerUrl: string;
  controllerJoinCommand: string;
  controllerCommandCopied: boolean;
  setControllerCommandCopied: Dispatch<SetStateAction<boolean>>;
  distributedWorkers: DistributedWorkersResponse | null | undefined;
  workerControllerUrl: string;
  setWorkerControllerUrl: Dispatch<SetStateAction<string>>;
  workerPairingCode: string;
  setWorkerPairingCode: Dispatch<SetStateAction<string>>;
  workerNodeName: string;
  setWorkerNodeName: Dispatch<SetStateAction<string>>;
  workerOutputDir: string;
  setWorkerOutputDir: Dispatch<SetStateAction<string>>;
  workerJoinCommand: string;
  setWorkerJoinCommand: Dispatch<SetStateAction<string>>;
  applyJoinCommand: () => void;
  execute: (operation: () => Promise<void>) => Promise<boolean>;
  rememberWorkerController: () => Promise<void>;
  startWorkerConnection: () => Promise<void>;
  source: MetadataProvider;
  downloadSettingsProfileId: string;
  onSelectProfile: (id: string, provider: MetadataProvider) => void;
  downloadSettingsProvider: MetadataProvider;
  profileOptions: { id: string; name: string }[];
  downloadNodeCount: number;
  setDownloadNodeCount: Dispatch<SetStateAction<number>>;
  downloadSettings: ReturnType<typeof downloadConfigForProvider>;
  downloadStageLabel: (stage?: string) => string;
  activeDownload: SessionDownload | null;
  activeFollowed: boolean;
  downloadProgress: DownloadProgress | null;
  setDownloadProgress: Dispatch<SetStateAction<DownloadProgress | null>>;
  downloadPercent: number;
  downloadHistory: SessionDownload[];
  setActiveDownload: Dispatch<SetStateAction<SessionDownload | null>>;
  setError: Dispatch<SetStateAction<string>>;
  launchDownload: (resume?: SessionDownload, retryCategories?: string[], acquisition?: AcquisitionExecutionMode, queue?: boolean) => Promise<void>;
  queueNewDownloads: boolean;
  removeQueuedDownload: (download: SessionDownload) => Promise<void>;
  onNavigate: (view: ActiveView) => void;
  /** The run's preview or result (DownloadRunFeedback), shown right after the run card. */
  runFeedback?: ReactNode;
  /** The project's input card (choose metadata or a processing result), the first part of the setup. */
  inputCard?: ReactNode;
};

export function SessionDownloadRegion(props: SessionDownloadRegionProps) {
  const {
    workspace,
    inputName,
    activeView,
    busy,
    metadataPending,
    projectLoad,
    desktop,
    downloadRunning,
    text,
    downloadName,
    setDownloadName,
    downloadMode,
    setDownloadMode,
    controllerRunning,
    lanSharingEnabled,
    workersSetup,
    onSetWorkersSetup,
    controllerUrl,
    controllerJoinCommand,
    controllerCommandCopied,
    setControllerCommandCopied,
    distributedWorkers,
    workerControllerUrl,
    setWorkerControllerUrl,
    workerPairingCode,
    setWorkerPairingCode,
    workerNodeName,
    setWorkerNodeName,
    setWorkerOutputDir,
    workerJoinCommand,
    setWorkerJoinCommand,
    applyJoinCommand,
    execute,
    rememberWorkerController,
    startWorkerConnection,
    source,
    downloadSettingsProfileId,
    onSelectProfile,
    downloadSettingsProvider,
    profileOptions,
    downloadNodeCount,
    setDownloadNodeCount,
    downloadSettings,
    downloadStageLabel,
    activeDownload,
    activeFollowed,
    downloadProgress,
    setDownloadProgress,
    downloadPercent,
    downloadHistory,
    setActiveDownload,
    setError,
    launchDownload,
    queueNewDownloads,
    removeQueuedDownload,
    onNavigate,
    runFeedback,
    inputCard,
  } = props;
  const { downloadSourceAvailable, sourcePlugins } = props;
  const { fields, ready: settingsReady } = useAcquisitionFields(sourcePlugins, downloadSettings, props.onSetConfig, text("zh", "en", "es", "ja"));
  const pluginText = sourcePluginText[text("zh", "en", "es", "ja") as keyof typeof sourcePluginText];
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<DownloadFieldKey, string>>>({});
  const [manualOpen, setManualOpen] = useState(false);
  const [mapOpen, setMapOpen] = useState(false);
  const [executionChoice, setExecutionChoice] = useState<ExecutionChoice>("auto");
  const [pauseBusy, setPauseBusy] = useState(false);
  const [remoteDestination, setRemoteDestination] = useState<AutoRemoteDestination | null>(null);
  useEffect(() => {
    if (activeView !== "download" || !desktop) return;
    let active = true;
    void kernelApi.autoRemoteTransfers(workersSetup.controllerPort).then(status => {
      if (active) setRemoteDestination(status.destination ?? null);
    }).catch(() => { if (active) setRemoteDestination(null); });
    return () => { active = false; };
  }, [activeView, desktop, workersSetup.controllerPort]);
  const pauseBusyRef = useRef(false);
  const currentState = downloadProgress?.state || activeDownload?.state || "unknown";
  const paused = ["pausing", "paused"].includes(currentState);
  const pauseDescription = downloadProgress?.pauseReason === "output_disk_full"
    ? text("下载目标磁盘空间不足。释放空间后，点击“继续下载”即可从当前进度恢复。",
      "The download drive is full. Free up space, then select Resume download to continue from here.",
      "El disco de destino está lleno. Libera espacio y selecciona Continuar descarga para reanudarla.",
      "保存先のディスクがいっぱいです。空き容量を確保してから「ダウンロードを再開」を選んでください。")
    : downloadStateLabel(currentState, text);
  const canPause = downloadRunning && !["cancelling", "completed", "failed", "cancelled"].includes(currentState);
  const countWidth = Math.max(5, String(downloadProgress?.total ?? 0).length);
  // The run card is the only progress surface for a project run, so it carries the time left as well.
  const rate = downloadProgress?.imagesPerMinute ?? 0;
  const remaining = downloadProgress && rate > 0 && downloadProgress.total > downloadProgress.completed
    ? formatDuration(((downloadProgress.total - downloadProgress.completed) / rate) * 60, textLocale(text)) : "";
  // Once the task has stopped, the status line only repeats the badge unless it adds the failure clause.
  const statusRepeatsBadge = !paused && !downloadRunning && !(downloadProgress?.failed && currentState !== "completed_with_errors");
  async function togglePause() {
    if (!activeDownload?.jobId || pauseBusyRef.current) return;
    pauseBusyRef.current = true; setPauseBusy(true);
    try {
      await execute(async () => {
        const result = activeDownload.engine === "acquisition"
          ? await kernelApi.controlAcquisition(workersSetup.controllerPort, activeDownload.jobId!, paused ? "resume" : "pause")
          : await invoke<JobSnapshot | DistributedJobSnapshot>(activeDownload.mode === "distributed" ? "set_distributed_job_paused" : "set_download_paused", {
          jobId: activeDownload.jobId, paused: !paused,
          ...(activeDownload.mode === "distributed" ? { serverUrl: activeDownload.serverUrl,
            ...(activeFollowed ? { pairingCode: followedTaskStore.getSnapshot().find(task => task.id === activeDownload.jobId)?.pairingCode || workerPairingCode.trim() } : {}) } : {}),
        });
        setDownloadProgress(adaptSessionDownloadSnapshot(result, activeDownload).progress);
        setActiveDownload(current => current && current.jobId === activeDownload.jobId ? { ...current, state: result.state } : current);
      });
    } finally { pauseBusyRef.current = false; setPauseBusy(false); }
  }
  async function cancelDownload(download: SessionDownload) {
    if (download.engine === "acquisition" && download.jobId) {
      await kernelApi.controlAcquisition(workersSetup.controllerPort, download.jobId, "cancel");
    } else if (download.mode === "distributed") {
      const pairingCode = activeFollowed ? followedTaskStore.getSnapshot().find((task) => task.id === download.jobId)?.pairingCode || workerPairingCode.trim() : undefined;
      await invoke("cancel_session_distributed_download", { serverUrl: download.serverUrl, jobId: download.jobId, ...(pairingCode ? { pairingCode } : {}) });
    } else {
      await invoke("cancel_job", { jobId: download.jobId });
    }
  }
  const form = useRef<HTMLFieldSetElement>(null);
  const webRuntime = isWebRuntime();
  const usesLocalKernel = workspace.provider !== "mapillary";
  const localOnly = sourcePlugins && sourcePlugins !== "error" && requiresLocalAcquisition(sourcePlugins.sources, downloadSettingsProvider);
  const effectiveMode = !webRuntime && !localOnly && workspace.provider === "mapillary" && executionChoice === "auto" ? "controller" : "local";
  const specification = downloadSpecification(downloadSettings, text, effectiveMode);
  const validationInput = { mode: effectiveMode as "local" | "controller", nodeCount: downloadNodeCount, workerConcurrency: workersSetup.maxWorkers, controllerUrl: workerControllerUrl, pairingCode: workerPairingCode, controllerPairingCode: workersSetup.pairingCode };
  function clearField(key: DownloadFieldKey) { setFieldErrors(current => ({ ...current, [key]: undefined })); }
  function fieldProps(key: DownloadFieldKey) {
    return { id: `download-${key}`, "aria-invalid": Boolean(fieldErrors[key]), "aria-describedby": fieldErrors[key] ? `download-${key}-error` : undefined,
      onBlur: (event: FocusEvent<HTMLInputElement>) => {
        // Let submit validate atomically; adding an error on pointer blur could move its button.
        if ((event.relatedTarget as HTMLElement | null)?.closest("[data-download-submit]")) return;
        if (key === "joinCommand") return;
        const errors = validateDownloadFields(validationInput, text, key === "workerConcurrency" ? "startWorker" : "launch");
        setFieldErrors(current => ({ ...current, [key]: errors[key] }));
      },
    };
  }
  function validated(scope: "launch" | "saveController" | "startWorker", action: () => Promise<void>) {
    const errors = validateDownloadFields(validationInput, text, scope);
    const first = Object.keys(errors)[0] as DownloadFieldKey | undefined;
    flushSync(() => { setFieldErrors(errors); if (errors.controllerUrl || errors.pairingCode) setManualOpen(true); });
    if (first) { form.current?.querySelector<HTMLElement>(`#download-${first}`)?.focus(); return; }
    void execute(action);
  }
  const outputParent = `${workspace.workspaceDir.replace(/[\\/]$/, "")}/downloads`;

  const executionChoices: { value: ExecutionChoice; title: string; description: string }[] = !downloadSourceAvailable ? [] : localOnly ? [
    { value: "local", title: text("主控电脑", "Controller", "Controlador", "コントローラー"),
      description: text("此数据源仅支持在主控电脑上下载。", "This source downloads on the controller only.",
        "Este origen solo admite descargas en el controlador.", "この取得元ではコントローラー上でのみダウンロードできます。") },
  ] : [
    { value: "auto", title: text("自动（推荐）", "Automatic (recommended)", "Automático (recomendado)", "自動（推奨）"), description: webRuntime
      ? text("由服务器下载全部影像。", "The server downloads every image.", "El servidor descarga todas las imágenes.", "サーバーがすべての画像を取得します。")
      : usesLocalKernel
      ? text("在本机下载。要让其他电脑参与，请选择远程执行器。", "Downloads on this device. To let other computers help, choose Remote executors.", "Descarga en este equipo. Para que otros equipos ayuden, elige Ejecutores remotos.", "この端末で取得します。他のコンピューターにも処理させるには、リモート実行ノードを選んでください。")
      : lanSharingEnabled
      ? text("本机先开始下载，已配对的工作节点可以中途加入。", "This device starts downloading immediately, and paired Workers can join during the download.", "Este equipo empieza a descargar de inmediato y los nodos emparejados pueden unirse durante la descarga.", "この端末でダウンロードを開始し、ペアリング済みのワーカーは途中から参加できます。")
      : text("本机先开始下载。下载中也可以在节点页开启主控，让工作节点参与。", "This device starts downloading immediately. Open the controller on the Nodes page at any time to let Workers join.", "Este equipo empieza a descargar de inmediato. Activa el controlador en Nodos en cualquier momento para que se unan otros nodos.", "この端末でダウンロードを開始します。途中でもノード画面からコントローラーを公開してワーカーを参加させられます。") },
    ...(!webRuntime && !usesLocalKernel ? [{ value: "local" as const, title: text("只在本机下载", "This device only", "Solo este equipo", "この端末のみ"), description: text("全部影像由本机下载。", "This device downloads every image.", "Este equipo descarga todas las imágenes.", "この端末ですべての画像を取得します。") }] : []),
    ...(desktop ? [{ value: "p4" as const, title: text("远程执行器", "Remote executors", "Ejecutores remotos", "リモート実行ノード"), description: text("任务进入队列，等待已注册的远程执行器领取。", "The task waits in a queue until a registered remote executor claims it.", "La tarea espera en cola hasta que un ejecutor remoto registrado la tome.", "タスクはキューで待機し、登録済みのリモート実行ノードが引き受けます。") }] : []),
  ];
  const chosenExecution = executionChoices.some(choice => choice.value === executionChoice) ? executionChoice : executionChoices[0]?.value;
  function startDownload() {
    if (chosenExecution === "auto" && !webRuntime) {
      validated("launch", () => launchDownload(undefined, undefined, undefined, queueNewDownloads));
      return;
    }
    void execute(() => launchDownload(undefined, undefined, chosenExecution === "auto" ? "local" : chosenExecution, queueNewDownloads));
  }
  const destination = chosenExecution === "auto" && downloadMode === "worker" ? null : remoteDestination;
  const outputLocation = destination ? text("通过 AutoRemote 保存", "Save with AutoRemote", "Guardar con AutoRemote", "AutoRemote で保存") : webRuntime
    ? text("保存到服务器", "Save on the server", "Guardar en el servidor", "サーバーに保存")
    : text("保存到本机", "Save on this device", "Guardar en este equipo", "この端末に保存");
  function openDownloadOutput(path: string) {
    const action = webRuntime ? writeClipboardText(path) : invoke("open_path", { path });
    void action.catch((reason) => setError(String(reason)));
  }
  // The current task is shown once, in the run card, with the actions its history row had; the history lists the others.
  const activeRow = activeDownload ? downloadHistory.find((item) => item.id === activeDownload.id) : undefined;
  const historyRows = downloadHistory.filter((item) => item.id !== activeDownload?.id);
  function downloadActions(item: SessionDownload) {
    return <div className="session-actions session-download-actions"><Button variant="ghost" onClick={() => openDownloadOutput(item.outputDir)}>{webRuntime ? text("复制服务器路径", "Copy server path", "Copiar ruta del servidor", "サーバーのパスをコピー") : text("打开输出目录", "Open output directory", "Abrir carpeta de salida", "出力フォルダーを開く")}</Button>
          {isQueuedSessionDownload(item) && <Button variant="outline" disabled={busy} onClick={() => void execute(() => removeQueuedDownload(item))}>
            {text("移出队列", "Remove from queue", "Quitar de la cola", "キューから外す")}
          </Button>}
          {!downloadRunning && item.state !== "completed" && <>
          {item.mode === "distributed" && item.jobId && !terminalStates.includes(item.state || "") ? <Button disabled={busy} variant="outline" onClick={() => { setError(""); setActiveDownload({ ...item, state: "running" }); }}>{text("重新连接任务", "Reconnect to task", "Reconectar con la tarea", "タスクに再接続")}</Button> : <Button disabled={busy} variant="outline" onClick={() => void execute(() => launchDownload(item))}>{item.engine === "acquisition" && ["failed", "completed_with_errors", "cancelled"].includes(item.state || "")
            ? text("重试失败项", "Retry failed items", "Reintentar los elementos fallidos", "失敗した項目を再試行")
            : text("继续下载", "Resume download", "Continuar descarga", "ダウンロードを再開")}</Button>}
        </>}</div>;
  }
  const setup = <>
        {inputCard}
        <fieldset ref={form} className="session-disabled-fieldset session-download-form" disabled={busy || metadataPending || !!projectLoad || !desktop}>
          <legend className="sr-only">{text("下载任务影像", "Download task images", "Descargar imágenes", "画像を取得")}</legend>
          <Card variant="flat" className="session-card"><CardHeader className="session-card-header"><CardTitle className="session-card-title" role="heading" aria-level={2}>{text("下载任务影像", "Download task images", "Descargar imágenes", "画像を取得")}</CardTitle></CardHeader><CardContent className="session-card-content">
          <FieldGroup className="session-download-basics">
            <Field><FieldLabel htmlFor="download-name">{text("下载任务名称", "Download name", "Nombre de descarga", "ダウンロード名")}</FieldLabel><Input id="download-name" value={downloadName} placeholder={text("留空自动编号", "Automatic name if empty", "Vacío: nombre automático", "空欄で自動命名")} onChange={event => setDownloadName(event.target.value)} /></Field>
            <Field><FieldLabel htmlFor="download-preset">{text("档位", "Download preset", "Preajuste de descarga", "取得プリセット")}</FieldLabel><Select value={downloadSettingsProfileId} onValueChange={value => onSelectProfile(value, downloadSettingsProvider)}><SelectTrigger id="download-preset"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>{profileOptions.map(profile => <SelectItem key={profile.id} value={profile.id}>{profile.name}</SelectItem>)}</SelectGroup></SelectContent></Select></Field>
          </FieldGroup>
          {downloadSourceAvailable && fields}
          <ItemGroup className="session-download-summary" aria-label={text("启动前核对", "Review before starting", "Revisar antes de iniciar", "開始前の確認")}>
            <Item role="listitem" size="sm"><ItemContent><ItemTitle>{text("输入与来源", "Input and source", "Entrada y origen", "入力・取得元")}</ItemTitle><ItemDescription>{inputName} · {countText(text, workspace.summary.count, recordForms)} · {countText(text, workspace.summary.uniqueImages, uniqueIdForms)} · {providerLabel(downloadSettingsProvider, sourcePlugins, text("zh", "en", "es", "ja"))}</ItemDescription></ItemContent></Item>
            <Item role="listitem" size="sm"><ItemContent><ItemTitle>{outputLocation}</ItemTitle><ItemDescription>{destination ? text(
              `${destination.host}:${destination.remoteRoot} 下按任务建子目录。本地缓存位于 ${destination.cacheRoot}。`,
              `Task folders under ${destination.host}:${destination.remoteRoot}. Local cache in ${destination.cacheRoot}.`,
              `Carpetas por tarea en ${destination.host}:${destination.remoteRoot}. Caché local en ${destination.cacheRoot}.`,
              `${destination.host}:${destination.remoteRoot} にタスク別フォルダーを作成。ローカルキャッシュは ${destination.cacheRoot}。`) : text(`${outputParent} 下新建独立任务目录${source === "google" ? "，影像保存到其 images 子目录" : ""}（开始后确定）`, `A new task directory under ${outputParent}${source === "google" ? ", with an images subfolder" : ""} (created on start)`, `Nueva carpeta de tarea en ${outputParent}${source === "google" ? ", con subcarpeta images" : ""} (al iniciar)`, `${outputParent} に専用フォルダーを作成${source === "google" ? "（画像は images 内）" : ""}（開始時に確定）`)}</ItemDescription></ItemContent></Item>
            <Item role="listitem" size="sm"><ItemContent>
              <div className="session-heading"><ItemTitle>{text("下载规格与执行参数", "Image specification and execution", "Especificación y ejecución", "取得仕様・実行設定")}</ItemTitle><ItemActions><Button type="button" variant="link" size="sm" onClick={() => onNavigate("preferences")}>{text("修改下载参数", "Edit download settings", "Editar ajustes de descarga", "ダウンロード設定を編集")}</Button></ItemActions></div>
              <ItemDescription>{specification.source} · {specification.output} · {specification.execution}</ItemDescription>
            </ItemContent></Item>
          </ItemGroup>
          {executionChoices.length > 1 && <FieldSet className="session-execution">
            <FieldLegend variant="label">{text("执行方式", "How it runs", "Cómo se ejecuta", "実行方法")}</FieldLegend>
            <RadioGroup value={chosenExecution} onValueChange={value => setExecutionChoice(value as ExecutionChoice)} className="session-execution-choices">
              {executionChoices.map(choice => <FieldLabel key={choice.value} htmlFor={`download-execution-${choice.value}`}>
                <Field orientation="horizontal" data-checked={chosenExecution === choice.value ? "" : undefined}>
                  <RadioGroupItem value={choice.value} id={`download-execution-${choice.value}`} />
                  <FieldContent><FieldTitle>{choice.title}</FieldTitle><FieldDescription>{choice.description}</FieldDescription></FieldContent>
                </Field>
              </FieldLabel>)}
            </RadioGroup>
          </FieldSet>}
          {executionChoices.length === 1 && <p className="session-description session-execution-note">{executionChoices[0].description}</p>}
          {downloadSettingsProvider === "google" && downloadSettings.sourceSizeMode === "manual" && downloadSettings.zoom >= 3 && (downloadSettings.resizeWidth ?? 0) > 0 && (downloadSettings.resizeWidth ?? 0) <= 2048 && <p className="session-description session-warning">{text(`当前源图 zoom ${downloadSettings.zoom}，输出 ${downloadSettings.resizeWidth} × ${downloadSettings.resizeHeight}；zoom 2 已足够，可在下载参数中改回 zoom 2 或自动以减少瓦片量。`, `Zoom ${downloadSettings.zoom} for ${downloadSettings.resizeWidth} × ${downloadSettings.resizeHeight} output; zoom 2 is sufficient. Choose zoom 2 or Auto in settings to reduce tile downloads.`, "Un zoom 2 es suficiente para estas dimensiones; cambia a zoom 2 o Automático para reducir las teselas.", "この出力寸法には zoom 2 で十分です。設定で zoom 2 または自動を選ぶとタイル取得量を減らせます。")}</p>}
          {!downloadSourceAvailable && <p role="status" className="session-description">
            {sourcePlugins === undefined ? pluginText.loading : sourcePlugins === "error" ? pluginText.loadFailed : pluginText.unavailable}
          </p>}
          <Collapsible className="session-download-map" open={mapOpen} onOpenChange={setMapOpen}><CollapsibleTrigger asChild><Button type="button" variant="ghost" className="w-full justify-start">{text("在地图检查输入点位", "Inspect input locations on the map", "Ver ubicaciones en el mapa", "地図で入力位置を確認")}<ChevronDown className="ml-auto" size={14} aria-hidden="true" /></Button></CollapsibleTrigger><CollapsibleContent><SessionMap regionGeometry={sourceRegionGeometry(workspace.source)} points={workspace.points} active={activeView === "download" && mapOpen} editable={false} mode={null} onChange={() => undefined} text={text} /></CollapsibleContent></Collapsible>
          <div className="session-actions session-download-submit">
            <Button type="button" data-download-submit disabled={!workspace.summary.count || !downloadSourceAvailable || !settingsReady} onClick={startDownload}>
              {metadataPending ? text("正在准备下载…", "Preparing download…", "Preparando descarga…", "取得を準備中…")
                : queueNewDownloads ? text("加入下载队列", "Add to download queue", "Añadir a la cola", "取得キューに追加")
                : text("开始下载", "Start download", "Iniciar descarga", "ダウンロード開始")}
            </Button>
          </div>
          </CardContent></Card>
        </fieldset>
  </>;
  const run = <>
        {activeDownload && <section className="session-card-region session-run-group scroll-mt-4" id={`session-download-${activeDownload.id}`} data-followed={activeFollowed}>
          <Card className="session-card">
            <CardHeader className="session-card-header">
              <CardTitle className="session-card-title" role="heading" aria-level={2}>{activeDownload.name}</CardTitle>
              <div className="session-actions">
                <Badge variant={downloadStateBadgeVariant(currentState)}>{downloadStateLabel(currentState, text)}</Badge>
                {activeFollowed && <Badge variant="outline">{text("跟随（只读）", "Followed (read-only)", "Seguido (solo lectura)", "フォロー（読み取り専用）")}</Badge>}
              </div>
            </CardHeader>
            <CardContent className="session-card-content">
              <p className="session-path-text">{activeDownload.outputDir}</p>
              {/* Only the state or stage is announced; concurrency and MB/s change on every poll. */}
              {/* Visually hidden while it repeats the badge; it is still the run's status for screen readers. */}
              <p className={`session-description session-run-status${statusRepeatsBadge ? " sr-only" : ""}`}>
                {/* A fixed clause, not the count, so failures are announced once rather than on every poll. */}
                <span role="status">{paused ? pauseDescription : downloadRunning ? downloadStageLabel(downloadProgress?.stage) : downloadStateLabel(currentState, text)}{downloadProgress?.failed && currentState !== "completed_with_errors" ? (downloadProgress.recentErrors?.length
                  ? text("；部分影像下载失败，见“下载错误”", "; some images failed, see Download errors", "; algunas imágenes fallaron, consulta Errores de descarga", "。一部の画像が失敗しました（「ダウンロードエラー」を参照）")
                  : text("；部分影像下载失败", "; some images failed", "; algunas imágenes fallaron", "。一部の画像が失敗しました")) : null}</span>
                {!paused && downloadRunning ? <>{downloadProgress?.inFlightWorkers ? ` · ${countText(text, downloadProgress.inFlightWorkers, { zh: "{n} 个并行下载", en: ["{n} parallel download", "{n} parallel downloads"], es: ["{n} descarga en paralelo", "{n} descargas en paralelo"], ja: "並列ダウンロード {n} 件" })}` : ""}{downloadProgress?.bytesPerSecond ? ` · ${(downloadProgress.bytesPerSecond / 1_048_576).toFixed(2)} MB/s` : ""}{remaining ? ` · ${text(`预计剩余 ${remaining}`, `${remaining} left`, `quedan ${remaining}`, `残り ${remaining}`)}` : ""}{downloadProgress && downloadProgress.completed === 0 ? ` · ${text("首批影像完成后会显示进度与预览", "Progress and preview appear after the first images are ready", "El progreso y la vista previa aparecen tras las primeras imágenes", "最初の画像が完成すると進捗とプレビューが表示されます")}` : ""}</> : null}
              </p>
              {activeFollowed && <p className="session-description">{text("该任务由远端主控执行，本机只读显示全局进度。", "This task runs on the remote controller; progress is read-only on this device.", "La tarea se ejecuta en el controlador remoto; el progreso es de solo lectura en este dispositivo.", "このタスクはリモートコントローラーで実行されます。進捗はこの端末では読み取り専用です。")}</p>}
              {downloadProgress && <>
                <div className="session-run-progress">
                  <div className="session-heading session-run-counts" style={{ "--count-width": `${countWidth}ch` } as CSSProperties}>
                    <span><bdi>{downloadProgress.completed}</bdi> / <bdi>{downloadProgress.total}</bdi></span>
                    <strong className="session-progress-percent">{downloadProgress.total ? `${downloadPercent}%` : "—"}</strong>
                  </div>
                  {/* Unknown total: an indeterminate bar (no value), not a fixed 35% that reads as real progress. */}
                  <Progress className="download-progress-bar" data-state={downloadProgress.state}
                    data-indeterminate={!downloadProgress.total && downloadRunning && !paused ? "true" : undefined} value={downloadProgress.total ? downloadPercent : null}
                    aria-label={text("下载进度", "Download progress", "Progreso de descarga", "ダウンロード進捗")} />
                </div>
                <dl className="session-run-metrics">
                  <div><dt>{text("成功", "Success", "Correctas", "成功")}</dt><dd><bdi>{downloadProgress.success}</bdi></dd></div>
                  <div><dt>{text("已有文件", "Existing", "Ya existentes", "既存")}</dt><dd><bdi>{downloadProgress.exists}</bdi></dd></div>
                  <div><dt>{text("下载失败", "Download failed", "Error de descarga", "ダウンロード失敗")}</dt><dd><bdi>{downloadProgress.failed}</bdi></dd></div>
                </dl>
                {/* Only while a resumed run is going; before that, "this run" would read 0 / 0. Not live: it changes on every poll. */}
                {downloadRunning && (downloadProgress.restoredCompleted ?? 0) > 0 && <dl className="session-run-metrics session-run-resumed" aria-label={text("恢复下载进度", "Resumed download progress", "Progreso de la descarga reanudada", "再開後の取得進捗")}>
                  <div><dt>{text("历史已完成", "Previously completed", "Completadas anteriormente", "前回までの完了数")}</dt><dd>{(downloadProgress.restoredCompleted ?? 0).toLocaleString(textLocale(text))}</dd></div>
                  <div><dt>{text("本次已处理", "Processed this run", "Procesadas en esta ejecución", "今回の処理数")}</dt><dd>{(downloadProgress.runCompleted ?? 0).toLocaleString(textLocale(text))}</dd></div>
                  <div><dt>{text("本次新增", "Downloaded this run", "Descargadas en esta ejecución", "今回の取得数")}</dt><dd>{(downloadProgress.runSuccess ?? 0).toLocaleString(textLocale(text))}</dd></div>
                </dl>}
              </>}
              {!downloadRunning && activeRow ? downloadActions(activeRow) : null}
              <div className="session-run-controls" data-open={downloadRunning} aria-hidden={!downloadRunning}>
                <div className="session-run-controls-clip">
                  <div className="session-actions session-run-buttons">
                    <Button variant="secondary" aria-hidden={!canPause} disabled={!canPause || busy || pauseBusy}
                      title={activeDownload.engine === "acquisition" ? text("暂停下载并保留已完成的项目。", "Pause acquisition and keep completed items.", "Pausar la adquisición y conservar los elementos completados.", "完了した項目を保持して取得を一時停止します。") : text("暂停会在当前图片完成后生效，保留任务和进度。", "Pause after current images finish; keep this task and its progress.", "Pausar tras finalizar las imágenes actuales y conservar el progreso.", "処理中の画像を完了してから一時停止し、進捗を保持します。")} onClick={() => void togglePause()}>
                      {pauseBusy ? <LoaderCircle className="animate-spin" size={16} /> : paused ? <Play size={16} /> : <Pause size={16} />}
                      {paused ? text("继续下载", "Resume download", "Continuar descarga", "ダウンロードを再開") : text("暂停下载", "Pause download", "Pausar descarga", "一時停止")}
                    </Button>
                    <Button variant="ghost" disabled={!downloadRunning || busy || pauseBusy} onClick={() => void execute(() => cancelDownload(activeDownload))}>
                      {text("停止下载", "Stop download", "Detener descarga", "ダウンロードを停止")}
                    </Button>
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>
          {/* The run's preview or result follows its run card (and shares the tour's spotlight). */}
          {runFeedback}
        </section>}
        {!activeDownload && runFeedback}
        {/* Not an alert: the list grows on every poll; the status line above announces failures once. */}
        {!!downloadProgress?.recentErrors?.length && <section className="session-card-region"><Card variant="flat" className="session-card"><CardHeader className="session-card-header"><CardTitle className="session-card-title" role="heading" aria-level={2}>{text("下载错误", "Download errors", "Errores de descarga", "ダウンロードエラー")}</CardTitle></CardHeader><CardContent className="session-card-content">{downloadProgress.recentErrors.map((message, index) => <p className="wrap-anywhere" key={index}>{message}</p>)}</CardContent></Card></section>}
        {!!downloadProgress?.nodes?.length && <section className="session-card-region"><Card variant="flat" className="session-card"><CardHeader className="session-card-header"><CardTitle className="session-card-title" role="heading" aria-level={2}>{text("各节点进度", "Node progress", "Progreso por nodo", "ノード別の進捗")}</CardTitle></CardHeader><CardContent className="session-card-content session-download-rows">{downloadProgress.nodes.map((node) => <div key={node.nodeId} className="session-step"><strong>{distributedWorkers?.workers.find((worker) => worker.nodeId === node.nodeId)?.name || node.nodeId}</strong><Progress aria-label={`${distributedWorkers?.workers.find((worker) => worker.nodeId === node.nodeId)?.name || node.nodeId} · ${text("下载进度", "Download progress", "Progreso de descarga", "ダウンロード進捗")}`} value={Math.min(100, ((node.completed + node.failed) / (node.total || 1)) * 100)} /><span>{text("完成", "Completed", "Completadas", "完了")}: {node.completed} / {node.total} · {text("正在下载", "Running", "En curso", "実行中")}: {node.running} · {text("尚未开始", "Pending", "Pendientes", "未開始")}: {node.pending} · {text("失败", "Failed", "Fallidas", "失敗")}: {node.failed}</span></div>)}</CardContent></Card></section>}
  </>;
  const history = !!historyRows.length && <section className="session-card-region"><Card variant="flat" className="session-card"><CardHeader className="session-card-header"><CardTitle className="session-card-title" role="heading" aria-level={2}>{text("下载任务记录", "Download history", "Historial de descarga", "ダウンロード履歴")}</CardTitle></CardHeader><CardContent className="session-card-content session-download-rows">{historyRows.map((item) => <div className="session-step scroll-mt-4" id={`session-download-${item.id}`} key={item.id}><div className="session-heading"><strong>{item.name || item.id}</strong><Badge variant={downloadStateBadgeVariant(item.state || "prepared")}>{downloadStateLabel(item.state || "prepared", text)}</Badge></div><p className="session-path-text">{item.outputDir}</p>{downloadActions(item)}</div>)}</CardContent></Card></section>;
  // The setup on the left, the run (its card, then its preview or result) and the history on the right once both fit;
  // one column in that order in narrower windows, or when there is nothing for the right.
  return <div className="session-download-columns" data-split={!!activeDownload || !!historyRows.length}>
    <div className="session-download-column">{setup}</div>
    <div className="session-download-column">{run}{history}</div>
  </div>;
}
