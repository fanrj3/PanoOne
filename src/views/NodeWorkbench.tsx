import { ArrowLeft, ArrowRight, Check, ChevronDown, Clipboard, Link2, LoaderCircle, MonitorUp, MoreHorizontal, Pause, Play, RefreshCcw, Server, TriangleAlert, Unplug } from "lucide-react";
import { DeleteButton } from "@/components/ui/delete-button";
import { TaskMotion } from "@/components/feedback/TaskMotion";
import { deleteConfirmLabels } from "@/lib/deleteConfirmLabels";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { invoke, isTauri } from "../lib/invoke";
import { followControllerPort, savingControllerPortMove } from "../lib/controllerPort";
import type { WorkersViewProps } from "./WorkersView";
import { NodeExecutors, nodeExecutorsLabel } from "./NodeExecutors";
import { copyOrShowText } from "../lib/manualCopy";
import { startVisiblePolling } from "../lib/visiblePolling";
import { formatBytes, formatSpeed } from "../lib/uiFormatters";
import { pairLanController, type LanPairingReport } from "../lib/lanPairing";
import { isSixDigitPairingCode } from "../lib/pairingCode";
import { ensureWorkerConnectionPolling, normalizeControllerUrl, publishWorkerConnections, removePairedController, upsertPairedController } from "../lib/workersSetup";
import { WORKERS_POLL_INTERVAL_MS, applyDistributedWorkerControlResponse, workersRuntimeStore, type DistributedWorkerControlResponse, type DistributedWorkersResponse, type NodeRuntimeStatus, type WorkerRuntimeConnection, type WorkersSnapshot } from "../controllers/workersController";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { OtpInput } from "@/components/ui/otp-input";
import { Progress } from "@/components/ui/progress";
import { Field, FieldLabel } from "@/components/ui/field";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import "../lib/workerOfflineNotifications";

type Flow = "controller" | "worker" | null;
type PairStep = "code" | "checking" | "name" | "starting" | "connected";
type ControllerJob = {
  jobId: string; state: string;
  progress: { total: number; completed: number; failed: number; cancelled?: number; percent: number; etaMillis?: number | null; bytesCompleted?: number; rateBytesPerSecond?: number };
  options?: { name?: string; outputDir?: string };
};
type RemoteRead = { workers: WorkersSnapshot[]; jobs: ControllerJob[]; pauseResume?: boolean; readAt?: number; error?: string };

const copyText = {
  zh: {
    roomTitle: "一起完成下载", roomHint: "邀请其他设备协助下载，或为主控贡献流量。", checkingRole: "正在恢复协作状态…", closeSharing: "关闭局域网", sharingOpen: "已开放局域网", sharingHelp: "工作节点可加入正在进行的 Mapillary 自动下载。影像保存在主控。", closingSharing: "正在关闭局域网…", roomClosed: "局域网已关闭", contributionOnly: "仅贡献流量，影像保存在主控",
    startController: "开启主控", connectController: "连接主控", back: "返回", controller: "主控", pairingCode: "配对码", controllerName: "主控名称", controllerNameHint: "为这台主控起个名称，方便其他设备识别。下次会保留。", confirmController: "确认并开启", controllerNameInvalid: "请输入 1 至 80 个字符的主控名称，不包含控制字符。",
    shareCode: "让另一台设备输入此配对码", copyCode: "复制配对码", copied: "已复制", waitingWorkers: "等待工作节点连接…", connectedWorkers: "已连接的工作节点",
    connectHint: "输入主控上的 6 位配对码", discover: "发现主控", handshake: "验证连接", protocol: "检查协议", startWorker: "启动工作节点",
    retry: "重试", foundController: "已找到主控", nameHint: "为本机起个名称，方便主控识别", workerName: "工作节点名称", confirm: "确认并连接",
    connected: "已连接", connecting: "正在连接…", reconnecting: "正在重连…", offline: "已离线", left: "已退出", paused: "已暂停", working: "正在贡献",
    images: "影像", contributed: "已贡献", speed: "贡献速率", currentTask: "主控任务", waitingTask: "等待主控分配任务…", progress: "总进度", remaining: "预计剩余", noEstimate: "计算中",
    manage: "管理连接", stop: "停止贡献", stopped: "已停止贡献", pause: "暂停贡献", resume: "恢复贡献", details: "连接详情", failed: "连接未成功", unavailable: "暂时无法更新连接状态", desktopOnly: "请在桌面应用中使用局域网协作。",
    saved: "已保存的主控", remove: "移除配对", stopBeforeRemove: "请先停止贡献，再移除配对。", readStale: "状态待更新", download: "前往影像下载", controllerStarting: "正在开启主控…", activeTasks: "进行中的任务", taskPause: "暂停任务", taskResume: "恢复任务",
    manualAddress: "无法自动发现？输入主控地址", addressPlaceholder: "http://192.168.1.20:8787", retryAddress: "使用地址重试",
    legacyTitle: "更新为 6 位配对码", legacyHelp: "当前主控使用旧版配对码。请先完成任务并让工作节点停止贡献，再更新配对码。", legacyRestart: "停止主控并更新配对码", legacyBusy: "主控仍有工作节点或任务在工作，请先停止贡献并完成任务。", externalController: "此主控由其他程序启动，请在原程序中停止后再开启主控。",
    unavailableRetrying: "暂时无法更新连接状态，正在重试…", controllerUnavailable: "主控不可用", stepDone: "已完成", stepFailed: "失败", stepActive: "进行中", stepPending: "未开始",
  },
  en: {
    roomTitle: "Download together", roomHint: "Invite other devices to help download, or contribute bandwidth to a controller.", checkingRole: "Restoring collaboration status…", closeSharing: "Close LAN", sharingOpen: "Open to LAN", sharingHelp: "Workers can join Mapillary downloads already running in Automatic mode. Images stay on the controller.", closingSharing: "Closing LAN sharing…", roomClosed: "LAN sharing is closed", contributionOnly: "Bandwidth contribution only · Images stay on the controller",
    startController: "Start controller", connectController: "Connect to controller", back: "Back", controller: "Controller", pairingCode: "Pairing code", controllerName: "Controller name", controllerNameHint: "Name this controller so other devices can recognize it. The name is saved for next time.", confirmController: "Confirm and start", controllerNameInvalid: "Enter a controller name of 1–80 characters without control characters.",
    shareCode: "Enter this code on another device", copyCode: "Copy pairing code", copied: "Copied", waitingWorkers: "Waiting for a Worker…", connectedWorkers: "Connected Workers",
    connectHint: "Enter the controller's 6-digit code", discover: "Discover controller", handshake: "Verify connection", protocol: "Check protocol", startWorker: "Start Worker",
    retry: "Retry", foundController: "Controller found", nameHint: "Name this device so the controller can recognize it", workerName: "Worker name", confirm: "Confirm and connect",
    connected: "Connected", connecting: "Connecting…", reconnecting: "Reconnecting…", offline: "Offline", left: "Left", paused: "Paused", working: "Contributing",
    images: "images", contributed: "Contributed", speed: "Contribution rate", currentTask: "Controller task", waitingTask: "Waiting for a task from the controller…", progress: "Overall progress", remaining: "Estimated time", noEstimate: "Calculating",
    manage: "Manage connection", stop: "Stop contributing", stopped: "Stopped contributing", pause: "Pause contribution", resume: "Resume contribution", details: "Connection details", failed: "Could not connect", unavailable: "Connection status could not be refreshed", desktopOnly: "Use the desktop app for LAN collaboration.",
    saved: "Saved controllers", remove: "Remove pairing", stopBeforeRemove: "Stop contributing before removing this pairing.", readStale: "Status needs updating", download: "Open image download", controllerStarting: "Starting controller…", activeTasks: "Active tasks", taskPause: "Pause task", taskResume: "Resume task",
    manualAddress: "Discovery blocked? Enter the controller address", addressPlaceholder: "http://192.168.1.20:8787", retryAddress: "Retry with address",
    legacyTitle: "Update to a 6-digit code", legacyHelp: "This controller uses a legacy code. Finish its tasks and stop Worker contributions before updating it.", legacyRestart: "Stop controller and update code", legacyBusy: "Workers or tasks are still active. Stop contributions and finish tasks first.", externalController: "This controller was started by another program. Stop it there before starting a new controller.",
    unavailableRetrying: "Connection status could not be refreshed. Retrying…", controllerUnavailable: "Controller unavailable", stepDone: "done", stepFailed: "failed", stepActive: "in progress", stepPending: "not started",
  },
  ja: {
    roomTitle: "複数の端末でダウンロード", roomHint: "ほかの端末にダウンロードを手伝ってもらうか、コントローラーに帯域を提供します。", checkingRole: "共同作業の状態を復元中…", closeSharing: "LAN 共有を終了", sharingOpen: "LAN に公開中", sharingHelp: "Worker は自動モードで実行中の Mapillary ダウンロードに参加できます。画像はコントローラーに保存されます。",
    closingSharing: "LAN 共有を終了中…", roomClosed: "LAN 共有を終了しました", contributionOnly: "帯域の提供のみ · 画像はコントローラーに保存されます", startController: "コントローラーを開始", connectController: "コントローラーに接続", back: "戻る", controller: "コントローラー", pairingCode: "ペアリングコード",
    controllerName: "コントローラー名", controllerNameHint: "ほかの端末が識別できるよう、このコントローラーに名前を付けます。名前は次回も使われます。", confirmController: "確認して開始", controllerNameInvalid: "コントローラー名は制御文字を含まない 1 から 80 文字で入力してください。", shareCode: "このコードをほかの端末で入力してください",
    copyCode: "ペアリングコードをコピー", copied: "コピーしました", waitingWorkers: "Worker の接続を待っています…", connectedWorkers: "接続中の Worker", connectHint: "コントローラーに表示された 6 桁のコードを入力", discover: "コントローラーを検出", handshake: "接続を確認", protocol: "プロトコルを確認",
    startWorker: "Worker を開始", retry: "再試行", foundController: "コントローラーが見つかりました", nameHint: "コントローラーが識別できるよう、この端末に名前を付けます", workerName: "Worker 名", confirm: "確認して接続", connected: "接続済み", connecting: "接続中…", reconnecting: "再接続中…",
    offline: "オフライン", left: "退出済み", paused: "一時停止中", working: "提供中", images: "枚", contributed: "提供済み", speed: "提供速度", currentTask: "コントローラーのタスク", waitingTask: "コントローラーからのタスクを待っています…", progress: "全体の進捗", remaining: "残り時間の目安", noEstimate: "計算中",
    manage: "接続を管理", stop: "提供を停止", stopped: "提供を停止しました", pause: "提供を一時停止", resume: "提供を再開", details: "接続の詳細", failed: "接続できませんでした", unavailable: "接続状態を更新できません", desktopOnly: "LAN での共同作業はデスクトップアプリで利用してください。", saved: "保存済みのコントローラー",
    remove: "ペアリングを削除", stopBeforeRemove: "ペアリングを削除する前に提供を停止してください。", readStale: "状態の更新が必要です", download: "画像のダウンロードを開く", controllerStarting: "コントローラーを開始中…", activeTasks: "実行中のタスク", taskPause: "タスクを一時停止", taskResume: "タスクを再開", manualAddress: "自動で見つからない場合はコントローラーのアドレスを入力",
    addressPlaceholder: "http://192.168.1.20:8787", retryAddress: "アドレスで再試行", legacyTitle: "6 桁のコードに更新", legacyHelp: "このコントローラーは旧形式のコードを使っています。タスクを完了し、Worker の提供を停止してから更新してください。", legacyRestart: "コントローラーを停止してコードを更新", legacyBusy: "Worker またはタスクがまだ動作中です。提供を停止し、タスクを完了してください。",
    externalController: "このコントローラーは別のプログラムが開始しました。そちらで停止してから新しいコントローラーを開始してください。", unavailableRetrying: "接続状態を更新できません。再試行中…", controllerUnavailable: "コントローラーを利用できません", stepDone: "完了", stepFailed: "失敗", stepActive: "実行中", stepPending: "未開始",
  },
  es: {
    roomTitle: "Descargar en equipo", roomHint: "Invita a otros dispositivos a ayudar con la descarga o aporta ancho de banda a un controlador.", checkingRole: "Restaurando el estado de colaboración…", closeSharing: "Cerrar LAN",
    sharingOpen: "Abierto a la LAN", sharingHelp: "Los Workers pueden unirse a las descargas de Mapillary que ya se ejecutan en modo automático. Las imágenes se guardan en el controlador.", closingSharing: "Cerrando el uso compartido en la LAN…",
    roomClosed: "Se cerró el uso compartido en la LAN", contributionOnly: "Solo aporta ancho de banda · Las imágenes se guardan en el controlador", startController: "Iniciar controlador", connectController: "Conectar a un controlador",
    back: "Volver", controller: "Controlador", pairingCode: "Código de emparejamiento", controllerName: "Nombre del controlador", controllerNameHint: "Pon un nombre a este controlador para que otros dispositivos lo reconozcan. Se guardará para la próxima vez.",
    confirmController: "Confirmar e iniciar", controllerNameInvalid: "Escribe un nombre de controlador de 1 a 80 caracteres, sin caracteres de control.", shareCode: "Escribe este código en otro dispositivo", copyCode: "Copiar código de emparejamiento",
    copied: "Copiado", waitingWorkers: "Esperando a un Worker…", connectedWorkers: "Workers conectados", connectHint: "Escribe el código de 6 dígitos del controlador", discover: "Buscar controlador", handshake: "Verificar conexión",
    protocol: "Comprobar protocolo", startWorker: "Iniciar Worker", retry: "Reintentar", foundController: "Controlador encontrado", nameHint: "Pon un nombre a este dispositivo para que el controlador lo reconozca", workerName: "Nombre del Worker",
    confirm: "Confirmar y conectar", connected: "Conectado", connecting: "Conectando…", reconnecting: "Reconectando…", offline: "Sin conexión", left: "Salió", paused: "En pausa", working: "Aportando", images: "imágenes", contributed: "Aportado",
    speed: "Velocidad de aporte", currentTask: "Tarea del controlador", waitingTask: "Esperando una tarea del controlador…", progress: "Progreso total", remaining: "Tiempo estimado", noEstimate: "Calculando", manage: "Gestionar conexión",
    stop: "Dejar de aportar", stopped: "Se dejó de aportar", pause: "Pausar aporte", resume: "Reanudar aporte", details: "Detalles de la conexión", failed: "No se pudo conectar", unavailable: "No se pudo actualizar el estado de la conexión",
    desktopOnly: "Usa la aplicación de escritorio para colaborar en la LAN.", saved: "Controladores guardados", remove: "Quitar emparejamiento", stopBeforeRemove: "Deja de aportar antes de quitar este emparejamiento.", readStale: "El estado necesita actualizarse",
    download: "Abrir descarga de imágenes", controllerStarting: "Iniciando el controlador…", activeTasks: "Tareas activas", taskPause: "Pausar tarea", taskResume: "Reanudar tarea", manualAddress: "Si no aparece, escribe la dirección del controlador",
    addressPlaceholder: "http://192.168.1.20:8787", retryAddress: "Reintentar con la dirección", legacyTitle: "Actualizar a un código de 6 dígitos", legacyHelp: "Este controlador usa un código antiguo. Termina sus tareas y detén los aportes de los Workers antes de actualizarlo.",
    legacyRestart: "Detener el controlador y actualizar el código", legacyBusy: "Aún hay Workers o tareas activos. Detén los aportes y termina las tareas primero.", externalController: "Otro programa inició este controlador. Detenlo allí antes de iniciar uno nuevo.",
    unavailableRetrying: "No se pudo actualizar el estado de la conexión. Reintentando…", controllerUnavailable: "Controlador no disponible", stepDone: "completado", stepFailed: "fallido", stepActive: "en curso", stepPending: "sin empezar",
  },
};

function endpoint(serverUrl: string, path: string) { return `${normalizeControllerUrl(serverUrl)}${path}`; }
async function readResponse<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.message || body?.error || `HTTP ${response.status}`);
  if (!body) throw new Error("Controller response could not be read.");
  return body as T;
}
async function requestWorkers(controllerUrl: string, pairingCode?: string) {
  return isTauri() ? invoke<DistributedWorkersResponse>("get_distributed_workers", { serverUrl: controllerUrl, ...(pairingCode ? { pairingCode } : {}) })
    : readResponse<DistributedWorkersResponse>(await fetch(endpoint(controllerUrl, "/v1/distributed/workers"), { cache: "no-store", headers: pairingCode ? { "x-panoon-pairing-code": pairingCode } : undefined }));
}
async function requestJobs(controllerUrl: string, pairingCode?: string) {
  return isTauri() ? invoke<{ jobs: ControllerJob[] }>("get_distributed_jobs", { serverUrl: controllerUrl, limit: 20, ...(pairingCode ? { pairingCode } : {}) })
    : readResponse<{ jobs: ControllerJob[] }>(await fetch(endpoint(controllerUrl, "/v1/distributed/jobs?limit=20"), { cache: "no-store", headers: pairingCode ? { "x-panoon-pairing-code": pairingCode } : undefined }));
}
async function requestWorkerControl(controllerUrl: string, nodeId: string, paused: boolean, pairingCode?: string) {
  if (isTauri()) return invoke<DistributedWorkerControlResponse>("set_distributed_worker_paused", { serverUrl: controllerUrl, nodeId, paused, ...(pairingCode ? { pairingCode } : {}) });
  return readResponse<DistributedWorkerControlResponse>(await fetch(endpoint(controllerUrl, `/v1/distributed/workers/${encodeURIComponent(nodeId)}/${paused ? "pause" : "resume"}`), { method: "POST", headers: pairingCode ? { "x-panoon-pairing-code": pairingCode } : undefined }));
}
async function timed<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([request, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Controller status read timed out.")), 10_000); })]); }
  finally { if (timer) clearTimeout(timer); }
}
function errorText(error: unknown) { return error instanceof Error ? error.message : String(error); }
function rate(worker?: WorkersSnapshot) { return worker?.online ? Math.max(0, worker.metrics.activeBytesPerSecond ?? worker.metrics.bytesPerSecond ?? 0) : 0; }
function processed(job: ControllerJob) { return Math.min(job.progress.total, job.progress.completed + job.progress.failed + (job.progress.cancelled ?? 0)); }
function duration(milliseconds: number | null | undefined, fallback: string) {
  if (milliseconds === undefined || milliseconds === null || !Number.isFinite(milliseconds)) return fallback;
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
}

type StageRect = { left: number; top: number; width: number; height: number };
function meaningfulStageTransition(previous: string | null, next: string) {
  if (!previous || previous === next) return false;
  if (previous === "code" && next === "checking") return false;
  if (previous === "name" && next === "starting") return false;
  if (previous === "starting" && next === "controller") return true;
  return previous === "entry" || next === "entry" || previous === "checking" || next === "name" || next === "connected" || previous === "connected" || next === "error";
}

export function NodeWorkbench({ language = "en", workersSetup, onSetWorkersSetup, distributedWorkersSupported, onOpenDownload, onShowToast, onShowError }: WorkersViewProps) {
  const { nodeRuntime, distributedWorkers, controlNodeId } = useSyncExternalStore(workersRuntimeStore.subscribe, workersRuntimeStore.getSnapshot);
  const copy = copyText[language] ?? copyText.en;
  const [flow, setFlow] = useState<Flow>(null);
  const [showExecutors, setShowExecutors] = useState(false);
  const executorEntry = useRef<HTMLButtonElement>(null);
  const [roleReady, setRoleReady] = useState(!isTauri());
  const [pairStep, setPairStep] = useState<PairStep>("code");
  const [code, setCode] = useState("");
  const [pairingReport, setPairingReport] = useState<LanPairingReport | null>(null);
  const [pairingError, setPairingError] = useState("");
  const [pairAddress, setPairAddress] = useState("");
  const [workerName, setWorkerName] = useState(workersSetup.nodeName);
  const [controllerName, setControllerName] = useState(workersSetup.controllerName || "PanoOne Controller");
  const [controllerNamePending, setControllerNamePending] = useState(false);
  const [startingController, setStartingController] = useState(false);
  const [closingController, setClosingController] = useState(false);
  const [controllerError, setControllerError] = useState("");
  const [legacyController, setLegacyController] = useState(false);
  const [effectivePairingCode, setEffectivePairingCode] = useState<string | null>(null);
  const [runtimeAt, setRuntimeAt] = useState<number | null>(null);
  const [workersAt, setWorkersAt] = useState<number | null>(null);
  const [runtimeError, setRuntimeError] = useState("");
  const [workersError, setWorkersError] = useState("");
  const [controllerJobs, setControllerJobs] = useState<ControllerJob[]>([]);
  const [remoteReads, setRemoteReads] = useState<Record<string, RemoteRead>>({});
  const [disconnecting, setDisconnecting] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  const [, refreshFreshness] = useState(0);
  const pairRevision = useRef(0);
  const pairInFlight = useRef(false);
  const roleMutation = useRef(false);
  const runtimeRevision = useRef(0);
  const activeRole = useRef<Flow>(null);
  const localIdentity = useRef<{ pairingCode: string; controllerId?: string; controllerName?: string } | null>(null);
  const knownJobs = useRef<Record<string, Set<string>>>({});
  const pairContext = useRef<{ code: string; expectedId?: string; address: string; saved: boolean } | null>(null);
  const refreshRef = useRef<(() => Promise<void>) | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const previousStageRef = useRef<string | null>(null);
  const previousAnchorRectRef = useRef<StageRect | null>(null);
  const stageAnimationRef = useRef<Animation | null>(null);
  const stageOriginRef = useRef<"controller" | "worker" | null>(null);
  const serverUrl = `http://127.0.0.1:${workersSetup.controllerPort}`;
  const controllerReadsSupported = isTauri() || distributedWorkersSupported;
  const runtimeCurrent = runtimeAt !== null && !runtimeError && Date.now() - runtimeAt < 6000;
  const workersCurrent = workersAt !== null && !workersError && Date.now() - workersAt < 6000;
  const connections = runtimeAt !== null ? nodeRuntime?.workers ?? [] : [];
  const connectionsKey = connections.map((connection) => `${connection.serverUrl}:${connection.nodeId ?? connection.nodeName}`).join("|");
  const pairingBusy = pairStep === "checking" || pairStep === "starting";
  const sharingEnabled = (nodeRuntime as (NodeRuntimeStatus & { lanSharingEnabled?: boolean }) | null)?.lanSharingEnabled === true;
  const roleActive = sharingEnabled || connections.length > 0;
  const controllerWorkers = workersAt === null ? [] : distributedWorkers?.workers ?? [];
  const stage = flow === null
    ? "entry"
    : flow === "controller"
      ? controllerNamePending ? "controller-name" : startingController ? "starting" : legacyController ? "controller" : controllerError ? "error" : "controller"
      : pairStep;

  useEffect(() => {
    const times = [runtimeAt, workersAt, ...Object.values(remoteReads).map((read) => read.readAt ?? null)].filter((value): value is number => value !== null);
    const expiry = Math.min(...times.map((value) => value + 6001).filter((value) => value > Date.now()));
    if (!Number.isFinite(expiry)) return;
    const timer = window.setTimeout(() => refreshFreshness((value) => value + 1), expiry - Date.now());
    return () => window.clearTimeout(timer);
  }, [runtimeAt, workersAt, remoteReads]);

  useEffect(() => {
    let cancelled = false;
    let pending: Promise<void> | null = null;
    const performRefresh = async () => {
      const revision = runtimeRevision.current;
      let runtime: NodeRuntimeStatus | null = null;
      if (isTauri()) {
        try {
          runtime = await timed(invoke<NodeRuntimeStatus>("get_node_runtime_status", { controllerPort: workersSetup.controllerPort }));
          if (cancelled || revision !== runtimeRevision.current || roleMutation.current) return;
          publishWorkerConnections(runtime.workers);
          workersRuntimeStore.update((current) => ({ ...current, nodeRuntime: runtime }));
          setRuntimeAt(Date.now()); setRuntimeError(""); setRoleReady(true);
          if (!roleMutation.current) {
            if ((runtime as NodeRuntimeStatus & { lanSharingEnabled?: boolean }).lanSharingEnabled) {
              activeRole.current = "controller";
              setControllerNamePending(false);
              setFlow("controller");
              if (!localIdentity.current) {
                try {
                  const identity = await invoke<{ pairingCode: string; controllerId?: string; controllerName?: string }>("get_local_controller_pairing", { controllerPort: workersSetup.controllerPort });
                  if (cancelled || revision !== runtimeRevision.current || roleMutation.current) return;
                  localIdentity.current = identity;
                  setEffectivePairingCode(identity.pairingCode); setLegacyController(!isSixDigitPairingCode(identity.pairingCode));
                  if (identity.controllerName) setControllerName(identity.controllerName);
                  onSetWorkersSetup((current) => current.pairingCode === identity.pairingCode && (!identity.controllerName || current.controllerName === identity.controllerName) ? current : { ...current, pairingCode: identity.pairingCode, ...(identity.controllerName ? { controllerName: identity.controllerName } : {}) });
                } catch (error) { if (!cancelled) setControllerError(errorText(error)); }
              }
            } else if (runtime.workers.length > 0) {
              activeRole.current = "worker";
              setFlow("worker"); setPairStep("connected");
            } else {
              if (activeRole.current === "controller") setFlow(null);
              if (activeRole.current === "worker") setPairStep("code");
              activeRole.current = null;
            }
          }
        } catch (error) { if (!cancelled) setRuntimeError(errorText(error)); }
      }
      if (cancelled || revision !== runtimeRevision.current || (runtime as (NodeRuntimeStatus & { lanSharingEnabled?: boolean }) | null)?.lanSharingEnabled !== true || runtime?.controllerRunning === false || !controllerReadsSupported) return;
      const [workers, jobs] = await Promise.allSettled([timed(requestWorkers(serverUrl)), timed(requestJobs(serverUrl))]);
      if (cancelled || revision !== runtimeRevision.current || roleMutation.current) return;
      if (workers.status === "fulfilled") {
        workersRuntimeStore.update((current) => ({ ...current, distributedWorkers: workers.value }));
        setWorkersAt(Date.now()); setWorkersError("");
      } else setWorkersError(errorText(workers.reason));
      if (jobs.status === "fulfilled") setControllerJobs(jobs.value.jobs ?? []);
    };
    const refresh = () => pending ?? (pending = performRefresh().finally(() => { pending = null; }));
    refreshRef.current = refresh;
    const stop = startVisiblePolling({ intervalMs: WORKERS_POLL_INTERVAL_MS, task: refresh });
    return () => { cancelled = true; refreshRef.current = null; stop(); };
  }, [serverUrl, workersSetup.controllerPort, controllerReadsSupported, onSetWorkersSetup]);

  useEffect(() => {
    if (flow !== "worker" || connections.length === 0 || !isTauri()) return;
    let cancelled = false;
    const refresh = async () => {
      const entries = await Promise.all(connections.map(async (connection) => {
        try {
          const saved = workersSetup.pairedControllers.find((entry) => connection.controllerId ? entry.controllerId === connection.controllerId : normalizeControllerUrl(entry.url) === normalizeControllerUrl(connection.serverUrl));
          const [workers, jobs] = await Promise.all([timed(requestWorkers(connection.serverUrl, saved?.pairingCode)), timed(requestJobs(connection.serverUrl, saved?.pairingCode))]);
          const ownWorker = workers.workers.find((worker) => connection.nodeId ? worker.nodeId === connection.nodeId : worker.name === connection.nodeName);
          const assigned = [ownWorker?.current?.jobId, ...(ownWorker?.currents ?? []).map((item) => item.jobId)].filter((id): id is string => Boolean(id));
          if (assigned.length) knownJobs.current[connection.serverUrl] = new Set(assigned);
          return [connection.serverUrl, { workers: workers.workers, jobs: jobs.jobs ?? [], pauseResume: workers.compatibility?.workerControl?.pauseResume, readAt: Date.now() }] as const;
        } catch (error) { return [connection.serverUrl, { workers: [], jobs: [], error: errorText(error) }] as const; }
      }));
      if (!cancelled) setRemoteReads(Object.fromEntries(entries));
    };
    const stop = startVisiblePolling({ intervalMs: WORKERS_POLL_INTERVAL_MS, task: refresh });
    return () => { cancelled = true; stop(); };
  }, [flow, connectionsKey, workersSetup.pairedControllers]);

  useLayoutEffect(() => {
    const stageRoot = stageRef.current;
    if (!stageRoot) return;
    const previousStage = previousStageRef.current;
    const previousRect = previousAnchorRectRef.current;
    const anchor = stageRoot.querySelector<HTMLElement>(
      stage === "entry" ? `[data-stage-trigger="${stageOriginRef.current ?? "worker"}"]`
        : flow === "controller" ? ".node-name-step, .node-share-code, .node-legacy-controller, .node-flow-status, [data-slot='alert']"
        : stage === "code" || stage === "checking" ? ".node-code-inputs"
        : stage === "name" || stage === "starting" ? ".node-name-step"
        : ".node-contribution, .node-waiting",
    );
    const rect = anchor?.getBoundingClientRect();
    const currentRect = rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : null;
    const preference = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const cancelAnimation = () => {
      stageAnimationRef.current?.cancel();
      stageAnimationRef.current = null;
    };
    if (anchor && previousRect && meaningfulStageTransition(previousStage, stage)) {
      const canAnimate = !preference?.matches && typeof anchor.animate === "function";
      if (canAnimate) {
        // Keep the next step tied to the previous control without scaling text.
        // Only the changing region moves; polling and network operations never wait.
        const dx = Math.max(-48, Math.min(48, previousRect.left - (currentRect?.left ?? previousRect.left)));
        const dy = Math.max(-64, Math.min(64, previousRect.top - (currentRect?.top ?? previousRect.top)));
        try {
          const animation = anchor.animate(
            [
              { transform: `translate(${dx}px, ${dy}px)`, opacity: 0.8, clipPath: "inset(0 0 8% 0 round 12px)" },
              { transform: "translate(0, 0)", opacity: 1, clipPath: "inset(0 0 0 0 round 12px)" },
            ],
            { duration: stage === "entry" ? 180 : 280, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
          );
          stageAnimationRef.current = animation;
          animation.addEventListener("finish", () => {
            animation.cancel();
            if (stageAnimationRef.current === animation) stageAnimationRef.current = null;
          }, { once: true });
        } catch { /* Motion is optional; the committed step stays visible. */ }
      }
    }
    preference?.addEventListener("change", cancelAnimation);
    previousStageRef.current = stage;
    previousAnchorRectRef.current = currentRect;
    return () => {
      cancelAnimation();
      preference?.removeEventListener("change", cancelAnimation);
    };
  }, [stage, flow]);

  function captureEntryOrigin(role: "controller" | "worker") {
    stageOriginRef.current = role;
    const rect = stageRef.current?.querySelector(`[data-stage-trigger="${role}"]`)?.getBoundingClientRect();
    if (rect) previousAnchorRectRef.current = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }

  function openController() {
    if (startingController || connections.length > 0) return;
    captureEntryOrigin("controller");
    setControllerName(workersSetup.controllerName || "PanoOne Controller");
    setControllerNamePending(true); setFlow("controller"); setControllerError("");
  }
  async function confirmController() {
    if (startingController || connections.length > 0) return;
    const name = controllerName.trim();
    if (!name || Array.from(name).length > 80 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) { setControllerError(copy.controllerNameInvalid); return; }
    roleMutation.current = true; runtimeRevision.current++;
    setControllerNamePending(false);
    setFlow("controller"); setControllerError(""); setEffectivePairingCode(null); setLegacyController(false); setStartingController(true);
    try {
      if (!isTauri()) throw new Error(copy.desktopOnly);
      onSetWorkersSetup((current) => ({ ...current, nodeMode: "controller" }));
      const started: unknown = await invoke("ensure_local_service", { controllerPort: workersSetup.controllerPort, pairingCode: null, proxyPort: null, controllerName: name });
      const controllerPort = followControllerPort(started, workersSetup.controllerPort, onSetWorkersSetup, onShowToast, language);
      const runtime = await invoke<NodeRuntimeStatus>("set_local_controller_sharing", { controllerPort, enabled: true, controllerName: name });
      activeRole.current = "controller";
      workersRuntimeStore.update((current) => ({ ...current, nodeRuntime: runtime }));
      setRuntimeAt(Date.now()); setRuntimeError("");
      const identity = await invoke<{ pairingCode: string; controllerId?: string; controllerName?: string }>("get_local_controller_pairing", { controllerPort });
      if (!identity.pairingCode) throw new Error(copy.unavailable);
      localIdentity.current = identity;
      setEffectivePairingCode(identity.pairingCode);
      const actualName = identity.controllerName || name;
      setControllerName(actualName);
      onSetWorkersSetup((current) => ({ ...current, pairingCode: identity.pairingCode, controllerName: actualName, nodeMode: "controller" }));
      if (!isSixDigitPairingCode(identity.pairingCode)) setLegacyController(true);
      await refreshRef.current?.();
    } catch (error) { setControllerNamePending(true); setControllerError(errorText(error)); }
    finally { roleMutation.current = false; setStartingController(false); }
  }
  async function closeController() {
    if (closingController || startingController) return;
    roleMutation.current = true; runtimeRevision.current++; setClosingController(true); setControllerError("");
    try {
      const runtime = await invoke<NodeRuntimeStatus>("set_local_controller_sharing", { controllerPort: workersSetup.controllerPort, enabled: false });
      activeRole.current = null;
      workersRuntimeStore.update((current) => ({ ...current, nodeRuntime: runtime, distributedWorkers: null }));
      setRuntimeAt(Date.now()); setRuntimeError(""); setWorkersAt(null); setControllerJobs([]);
      localIdentity.current = null; setEffectivePairingCode(null); setLegacyController(false); setCopied(false); setFlow(null);
      onShowToast("success", copy.roomClosed);
    } catch (error) { onShowError(error); }
    finally { roleMutation.current = false; setClosingController(false); }
  }
  async function restartLegacyController() {
    if (startingController) return;
    roleMutation.current = true; runtimeRevision.current++;
    setStartingController(true); setControllerError("");
    try {
      const currentRuntime = await invoke<NodeRuntimeStatus>("get_node_runtime_status", { controllerPort: workersSetup.controllerPort });
      if (currentRuntime.controllerRunning && !currentRuntime.controllerManaged) throw new Error(copy.externalController);
      if (currentRuntime.controllerRunning) {
        const [workers, jobs] = await Promise.all([requestWorkers(serverUrl), requestJobs(serverUrl)]);
        if (workers.workers.some((worker) => worker.online) || jobs.jobs.some((job) => ["queued", "running", "pausing", "stopping"].includes(job.state))) throw new Error(copy.legacyBusy);
      }
      if (currentRuntime.controllerRunning) await invoke("stop_controller_node", { controllerPort: workersSetup.controllerPort });
      const started: unknown = await invoke("ensure_local_service", { controllerPort: workersSetup.controllerPort, pairingCode: null, proxyPort: null, controllerName });
      const controllerPort = followControllerPort(started, workersSetup.controllerPort, onSetWorkersSetup, onShowToast, language);
      const runtime = await invoke<NodeRuntimeStatus>("set_local_controller_sharing", { controllerPort, enabled: true, controllerName });
      workersRuntimeStore.update((current) => ({ ...current, nodeRuntime: runtime }));
      const identity = await invoke<{ pairingCode: string; controllerId?: string; controllerName?: string }>("get_local_controller_pairing", { controllerPort });
      if (!identity.pairingCode) throw new Error(copy.unavailable);
      localIdentity.current = identity;
      setEffectivePairingCode(identity.pairingCode);
      const actualName = identity.controllerName || controllerName;
      setControllerName(actualName);
      onSetWorkersSetup((current) => ({ ...current, pairingCode: identity.pairingCode, controllerName: actualName, nodeMode: "controller" }));
      setLegacyController(!isSixDigitPairingCode(identity.pairingCode)); await refreshRef.current?.();
    } catch (error) { setControllerError(errorText(error)); }
    finally { roleMutation.current = false; setStartingController(false); }
  }
  function openWorker() {
    if (sharingEnabled) return;
    captureEntryOrigin("worker");
    setFlow("worker"); setPairStep(connections.length > 0 ? "connected" : "code");
    setPairingError(""); setPairingReport(null); setPairAddress(""); setCode(""); pairContext.current = null;
  }
  async function verifyCode(value: string, expectedId?: string, address = pairAddress, saved = false) {
    if (sharingEnabled || !(saved ? /^[A-Za-z0-9_-]{4,64}$/.test(value) : /^\d{6}$/.test(value)) || pairInFlight.current) return;
    pairContext.current = { code: value, expectedId, address, saved };
    const revision = ++pairRevision.current;
    pairInFlight.current = true; setCode(value); setPairingError(""); setPairingReport(null); setPairStep("checking");
    try {
      const report = await pairLanController(value, address, expectedId, workersSetup.controllerPort);
      if (revision !== pairRevision.current) return;
      setPairingReport(report);
      if (!report.ok || !report.serverUrl) throw new Error(report.message || copy.failed);
      setPairStep("name");
    } catch (error) {
      if (revision !== pairRevision.current) return;
      setPairingError(errorText(error)); setPairStep("code");
      if (saved) setCode("");
    } finally { if (revision === pairRevision.current) pairInFlight.current = false; }
  }
  async function confirmWorker() {
    if (sharingEnabled || !pairingReport?.ok || !workerName.trim() || pairingBusy) return;
    roleMutation.current = true; runtimeRevision.current++;
    setPairStep("starting"); setPairingError("");
    try {
      const response = await invoke<{ runtime: NodeRuntimeStatus }>("start_worker_node", { request: { serverUrl: pairingReport.serverUrl, pairingCode: code, controllerId: pairingReport.controllerId || undefined, nodeName: workerName.trim(), workers: workersSetup.maxWorkers, proxyPort: workersSetup.proxyPort, controllerPort: workersSetup.controllerPort } });
      activeRole.current = "worker";
      publishWorkerConnections(response.runtime.workers);
      workersRuntimeStore.update((current) => ({ ...current, nodeRuntime: response.runtime }));
      setRuntimeAt(Date.now()); setRuntimeError("");
      onSetWorkersSetup((current) => ({ ...current, pairedControllers: upsertPairedController(current.pairedControllers, { url: pairingReport.serverUrl, controllerId: pairingReport.controllerId, controllerName: pairingReport.controllerName, pairingCode: code, nodeName: workerName.trim(), maxWorkers: current.maxWorkers, proxyPort: current.proxyPort }) }));
      ensureWorkerConnectionPolling(workersSetup.controllerPort);
      await refreshRef.current?.(); setPairStep("connected");
    } catch (error) { setPairingError(errorText(error)); setPairStep("name"); }
    finally { roleMutation.current = false; }
  }
  function retryPair(address = pairAddress) {
    const attempt = pairContext.current;
    return verifyCode(attempt?.code || code, attempt?.expectedId, address, attempt?.saved ?? false);
  }
  function back() { if (roleActive) return; pairRevision.current++; pairInFlight.current = false; setFlow(null); setControllerNamePending(false); setPairStep("code"); setPairingError(""); setPairingReport(null); }
  async function copyCode() {
    if (!effectivePairingCode || !await copyOrShowText(effectivePairingCode, copy.copyCode)) return;
    setCopied(true);
    window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(false), 2000);
  }
  async function controlWorker(connection: WorkerRuntimeConnection | null, worker: WorkersSnapshot) {
    const target = connection?.serverUrl ?? serverUrl;
    const saved = connection ? workersSetup.pairedControllers.find((entry) => connection.controllerId ? entry.controllerId === connection.controllerId : normalizeControllerUrl(entry.url) === normalizeControllerUrl(target)) : undefined;
    workersRuntimeStore.update((current) => ({ ...current, controlNodeId: worker.nodeId }));
    try {
      const response = await requestWorkerControl(target, worker.nodeId, !worker.pauseRequested, saved?.pairingCode);
      if (connection) setRemoteReads((current) => ({ ...current, [target]: { ...current[target], workers: (current[target]?.workers ?? []).map((item) => item.nodeId === worker.nodeId ? { ...item, ...response.worker } : item) } }));
      else workersRuntimeStore.update((current) => applyDistributedWorkerControlResponse(current, response));
    } catch (error) { onShowError(error); }
    finally { workersRuntimeStore.update((current) => ({ ...current, controlNodeId: null })); }
  }
  async function disconnect(connection: WorkerRuntimeConnection) {
    roleMutation.current = true; runtimeRevision.current++;
    setDisconnecting(connection.serverUrl);
    try {
      const runtime = await invoke<NodeRuntimeStatus>("stop_worker_node", { controllerPort: workersSetup.controllerPort, serverUrl: connection.serverUrl });
      publishWorkerConnections(runtime.workers);
      workersRuntimeStore.update((current) => ({ ...current, nodeRuntime: runtime }));
      setRuntimeAt(Date.now()); setRuntimeError("");
      if (runtime.workers.length === 0) {
        activeRole.current = null;
        setPairStep("code"); setCode(""); setPairingReport(null); setPairingError(""); pairContext.current = null;
      }
      onShowToast("success", copy.stopped);
    } catch (error) { onShowError(error); }
    finally { roleMutation.current = false; setDisconnecting(null); }
  }
  async function controlJob(job: ControllerJob) {
    try {
      await invoke("set_distributed_job_paused", { serverUrl, jobId: job.jobId, paused: !["paused", "pausing"].includes(job.state), pairingCode: workersSetup.pairingCode });
      await refreshRef.current?.();
    } catch (error) { onShowError(error); }
  }
  function workerState(worker: WorkersSnapshot) {
    if (!workersCurrent) return copy.readStale;
    if (worker.connection?.status === "left") return copy.left;
    if (!worker.online) return copy.offline;
    return worker.pauseRequested || worker.state === "paused" ? copy.paused : worker.state === "running" ? copy.working : copy.connected;
  }
  const progressSteps = [copy.discover, copy.handshake, copy.protocol, copy.startWorker];
  const stepStatusLabel: Record<string, string> = { done: copy.stepDone, failed: copy.stepFailed, active: copy.stepActive, pending: copy.stepPending };
  const parenthetical = (text: string) => language === "zh" || language === "ja" ? `（${text}）` : ` (${text})`;
  return <div className="node-workbench node-simple" data-view-transition>
    <div ref={stageRef} className="node-stage" hidden={showExecutors} data-stage={stage} data-flow={flow ?? "entry"} data-origin={stageOriginRef.current ?? undefined} data-pair-step={flow === "worker" ? pairStep : undefined}>
    {!roleReady ? runtimeError ? <Alert variant="destructive"><TriangleAlert /><AlertTitle>{copy.unavailable}</AlertTitle><AlertDescription><p>{runtimeError}</p><Button type="button" variant="outline" size="sm" onClick={() => void refreshRef.current?.()}>{copy.retry}</Button></AlertDescription></Alert> : <p className="node-flow-status" role="status"><LoaderCircle className="animate-spin" aria-hidden="true" />{copy.checkingRole}</p> : flow === null ? <div className="node-entry" aria-label={language === "zh" ? "选择协作方式" : "Choose collaboration mode"}>
      <div className="node-room-intro"><h2>{copy.roomTitle}</h2><p>{copy.roomHint}</p></div>
      <Button className="node-entry-button" data-stage-trigger="controller" type="button" size="lg" onClick={() => void openController()}><Server aria-hidden="true" /><span>{copy.startController}</span><ArrowRight aria-hidden="true" /></Button>
      <Button className="node-entry-button" data-stage-trigger="worker" type="button" size="lg" variant="outline" onClick={openWorker}><Link2 aria-hidden="true" /><span>{copy.connectController}</span><ArrowRight aria-hidden="true" /></Button>
    </div> : <>
      <div className="node-flow-header">{!(flow === "controller" && sharingEnabled) && !(flow === "worker" && pairStep === "connected") && <Button type="button" variant="ghost" size="sm" disabled={pairStep === "starting" || startingController} onClick={back}><ArrowLeft aria-hidden="true" />{copy.back}</Button>}<h2>{flow === "controller" ? copy.startController : copy.connectController}</h2>{flow === "controller" && sharingEnabled && <Button className="node-close-sharing" type="button" variant="outline" size="sm" disabled={closingController} onClick={() => void closeController()}>{closingController ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}{closingController ? copy.closingSharing : copy.closeSharing}</Button>}</div>
      {flow === "controller" ? <section className="node-controller-simple" aria-label={copy.controller}>
        {controllerNamePending ? <form className="node-name-step" data-stage-anchor="controller-name" onSubmit={(event) => { event.preventDefault(); void confirmController(); }}><Field><FieldLabel htmlFor="node-controller-name">{copy.controllerName}</FieldLabel><Input id="node-controller-name" value={controllerName} autoFocus onChange={(event) => { setControllerName(Array.from(event.target.value).slice(0, 80).join("")); setControllerError(""); }} /><p>{copy.controllerNameHint}</p></Field>{controllerError && <Alert variant="destructive"><TriangleAlert /><AlertDescription>{controllerError}</AlertDescription></Alert>}<Button type="submit" disabled={!controllerName.trim()}><Server aria-hidden="true" />{copy.confirmController}</Button></form> : startingController ? <p className="node-flow-status" role="status"><LoaderCircle className="animate-spin" aria-hidden="true" />{copy.controllerStarting}</p> : legacyController ? <div className="node-legacy-controller"><h3>{copy.legacyTitle}</h3><p>{copy.legacyHelp}</p><code>{effectivePairingCode}</code>{controllerError && <Alert variant="destructive"><TriangleAlert /><AlertDescription>{controllerError}</AlertDescription></Alert>}<Button type="button" variant="outline" disabled={startingController} onClick={() => void restartLegacyController()}><RefreshCcw aria-hidden="true" />{copy.legacyRestart}</Button></div> : controllerError ? <Alert variant="destructive"><TriangleAlert /><AlertTitle>{copy.controllerUnavailable}</AlertTitle><AlertDescription>{controllerError}<Button type="button" variant="outline" size="sm" onClick={() => void openController()}>{copy.retry}</Button></AlertDescription></Alert> : <>
          <div className="node-room-banner"><h3>{controllerName}</h3><strong>{copy.sharingOpen}</strong><span>{copy.sharingHelp}</span></div>
          <div className="node-share-code" data-stage-anchor="pairing-code"><p>{copy.shareCode}</p><div className="node-code-display" aria-label={`${copy.pairingCode}: ${effectivePairingCode ?? ""}`}>{(effectivePairingCode ?? "").split("").map((digit, index) => <span key={index}>{digit}</span>)}</div><Button type="button" variant="ghost" size="sm" onClick={() => void copyCode()}>{copied ? <Check aria-hidden="true" /> : <Clipboard aria-hidden="true" />}{copied ? copy.copied : copy.copyCode}</Button><span className="sr-only" role="status">{copied ? copy.copied : ""}</span></div>
          <section className="node-peers" aria-labelledby={controllerWorkers.length > 0 ? "node-connected-workers" : undefined}>{controllerWorkers.length > 0 && <h3 id="node-connected-workers">{copy.connectedWorkers}<span>{controllerWorkers.filter((worker) => worker.online).length}</span></h3>}
            {controllerWorkers.length === 0 ? <p className="node-waiting" role="status"><TaskMotion state="pairing" size={30} />{copy.waitingWorkers}</p> : <div className="node-peer-list">{controllerWorkers.map((worker) => <div className="node-peer" key={worker.nodeId} data-online={worker.online}>
              <div className="node-peer-identity">
                {workersCurrent && !worker.online && worker.connection?.status !== "left"
                  ? <TaskMotion state="offline" size={28} />
                  : <MonitorUp aria-hidden="true" />}
                <div><strong>{worker.name}</strong><span><i data-online={worker.online} />{workerState(worker)}</span></div>
              </div>
              <dl className="node-peer-metrics"><div><dt>{copy.speed}</dt><dd>{workersCurrent ? formatSpeed(rate(worker)) : "—"}</dd></div><div><dt>{copy.contributed}</dt><dd>{worker.metrics.success.toLocaleString()} <span>{copy.images}</span></dd></div></dl>
              {distributedWorkers?.compatibility?.workerControl?.pauseResume && <Popover><PopoverTrigger asChild><Button className="node-peer-actions" type="button" variant="ghost" size="icon-sm" aria-label={`${copy.manage}: ${worker.name}`}><MoreHorizontal aria-hidden="true" /></Button></PopoverTrigger><PopoverContent align="end" className="node-action-popover"><Button type="button" variant="ghost" size="sm" disabled={!workersCurrent || controlNodeId !== null || worker.connection?.status === "left"} onClick={() => void controlWorker(null, worker)}>{worker.pauseRequested ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}{worker.pauseRequested ? copy.resume : copy.pause}</Button></PopoverContent></Popover>}
            </div>)}</div>}
          </section>
          {(runtimeError || workersError) && <Alert variant="destructive"><TriangleAlert /><AlertTitle>{copy.unavailable}</AlertTitle><AlertDescription>{runtimeError || workersError}<Button type="button" variant="outline" size="sm" onClick={() => void refreshRef.current?.()}>{copy.retry}</Button></AlertDescription></Alert>}
          {controllerWorkers.length > 0 && onOpenDownload && <Button className="node-download-link" type="button" variant="link" onClick={onOpenDownload}>{copy.download}<ArrowRight aria-hidden="true" /></Button>}
          {controllerWorkers.length > 0 && controllerJobs.some((job) => ["queued", "running", "pausing", "paused"].includes(job.state)) && <Collapsible className="node-secondary-details"><CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm">{copy.activeTasks}<ChevronDown aria-hidden="true" /></Button></CollapsibleTrigger><CollapsibleContent>{controllerJobs.filter((job) => ["queued", "running", "pausing", "paused"].includes(job.state)).map((job) => <div className="node-task-control" key={job.jobId}><span>{job.options?.name || job.jobId}</span><Button type="button" variant="ghost" size="sm" onClick={() => void controlJob(job)}>{["paused", "pausing"].includes(job.state) ? copy.taskResume : copy.taskPause}</Button></div>)}</CollapsibleContent></Collapsible>}
        </>}
      </section> : <section className="node-worker-simple">
        {pairStep !== "connected" ? <div className="node-pair-flow" data-stage-anchor="pairing-flow">
          {(pairStep === "code" || pairStep === "checking") && <><p className="node-pair-prompt" id="node-code-label">{copy.connectHint}</p><OtpInput role="group" aria-labelledby="node-code-label" className="node-code-inputs" length={6} type="numbers" size="lg" value={code} autoFocus disabled={pairingBusy} status={pairingError ? "error" : "idle"} slotLabel={(index, length) => ({ zh: `配对码第 ${index + 1} 位，共 ${length} 位`, en: `Pairing code digit ${index + 1} of ${length}`, es: `Dígito ${index + 1} de ${length} del código`, ja: `ペアリングコード ${length} 桁中 ${index + 1} 桁目` })[language] ?? `Pairing code digit ${index + 1} of ${length}`} onChange={(value) => { pairContext.current = null; setCode(value.replace(/\D/g, "")); setPairingError(""); setPairingReport(null); }} onComplete={(value) => void verifyCode(value)} /></>}
          {(pairStep !== "code" || pairingReport || pairingError) && <ol className="node-pair-steps" aria-label={copy.connecting}>{progressSteps.map((label, index) => {
            const done = pairStep === "name" || pairStep === "starting";
            const stages = index === 0 ? ["discovery"] : index === 1 ? ["network", "pairing", "identity"] : index === 2 ? ["protocol", "compatibility"] : [];
            const diagnostics = pairingReport?.diagnostics.filter((item) => stages.includes(item.stage));
            const failed = diagnostics?.some((item) => item.status === "failed");
            const passed = diagnostics?.length && diagnostics.every((item) => ["passed", "skipped"].includes(item.status));
            const status = failed ? "failed" : index < 3 && (done || passed) ? "done" : (pairStep === "checking" && index === 0) || (pairStep === "starting" && index === 3) ? "active" : "pending";
            return <li key={label} data-status={status}>{status === "failed" ? <TriangleAlert aria-hidden="true" /> : status === "done" ? <Check aria-hidden="true" /> : status === "active" ? <TaskMotion state="pairing" className="scale-125" /> : <span aria-hidden="true" />}{label}<span className="sr-only">{parenthetical(stepStatusLabel[status])}</span></li>;
          })}</ol>}
          {(pairStep === "name" || pairStep === "starting") && <form className="node-name-step" data-stage-anchor="worker-name" onSubmit={(event) => { event.preventDefault(); void confirmWorker(); }}><div><h3>{copy.foundController}</h3><p>{pairingReport?.controllerName || copy.controller}</p></div><Field><FieldLabel htmlFor="node-worker-name">{copy.workerName}</FieldLabel><Input id="node-worker-name" value={workerName} maxLength={80} disabled={pairStep === "starting"} autoFocus onChange={(event) => setWorkerName(event.target.value)} /><p>{copy.nameHint}</p></Field><Button type="submit" disabled={!workerName.trim() || pairStep === "starting"}>{pairStep === "starting" ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <ArrowRight aria-hidden="true" />}{copy.confirm}</Button></form>}
          {pairingError && <Alert variant="destructive"><TriangleAlert /><AlertTitle>{copy.failed}</AlertTitle><AlertDescription><p>{pairingError}</p>{pairStep === "code" && <Button type="button" variant="outline" size="sm" onClick={() => void retryPair()}>{copy.retry}</Button>}{pairingReport?.diagnostics?.length ? <Collapsible><CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm">{copy.details}<ChevronDown aria-hidden="true" /></Button></CollapsibleTrigger><CollapsibleContent>{pairingReport.diagnostics.map((item, index) => <p key={index}>{item.message}</p>)}</CollapsibleContent></Collapsible> : null}</AlertDescription></Alert>}
          {pairingError && <Collapsible className="node-manual-recovery"><CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm">{copy.manualAddress}<ChevronDown aria-hidden="true" /></Button></CollapsibleTrigger><CollapsibleContent><div className="node-manual-fields"><Input aria-label={copy.manualAddress} placeholder={copy.addressPlaceholder} value={pairAddress} onChange={(event) => setPairAddress(event.target.value)} /><Button type="button" variant="outline" disabled={!pairAddress.trim() || pairingBusy} onClick={() => void retryPair(pairAddress)}>{copy.retryAddress}</Button></div></CollapsibleContent></Collapsible>}
          {!isTauri() && <p className="node-muted">{copy.desktopOnly}</p>}
          {pairStep === "code" && workersSetup.pairedControllers.length > 0 && <Collapsible className="node-secondary-details"><CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm">{copy.saved}<ChevronDown aria-hidden="true" /></Button></CollapsibleTrigger><CollapsibleContent>{workersSetup.pairedControllers.map((entry) => {
            const name = entry.controllerName || entry.url;
            const active = connections.some((connection) => entry.controllerId && connection.controllerId === entry.controllerId || normalizeControllerUrl(connection.serverUrl) === normalizeControllerUrl(entry.url));
            return <div className="node-saved-controller" key={entry.controllerId || entry.url}><Button className="node-saved-name" type="button" variant="ghost" size="sm" onClick={() => { setWorkerName(entry.nodeName || workersSetup.nodeName); void verifyCode(entry.pairingCode, entry.controllerId, entry.url, true); }}>{name}</Button><DeleteButton size="sm" disabled={active} title={`${copy.remove}: ${name}`} labels={{ delete: `${copy.remove}: ${name}`, ...deleteConfirmLabels((zh, en, es, ja) => ({ zh, en, es, ja })[language] ?? en) }} onConfirm={() => onSetWorkersSetup((current) => ({ ...current, pairedControllers: removePairedController(current.pairedControllers, entry.url) }))} />{active && <p className="node-saved-note">{copy.stopBeforeRemove}</p>}</div>;
          })}</CollapsibleContent></Collapsible>}
        </div> : <div className="node-own-connections">{connections.length === 0 ? <div className="node-waiting"><p>{disconnecting ? copy.connecting : copy.waitingTask}</p><Button type="button" variant="outline" onClick={() => { setPairStep("code"); setCode(""); }}>{copy.connectController}</Button></div> : connections.map((connection) => {
          const remote = remoteReads[connection.serverUrl];
          const ownWorker = remote?.workers.find((worker) => connection.nodeId ? connection.nodeId === worker.nodeId : worker.name === connection.nodeName);
          const saved = workersSetup.pairedControllers.find((entry) => connection.controllerId ? entry.controllerId === connection.controllerId : normalizeControllerUrl(entry.url) === normalizeControllerUrl(connection.serverUrl));
          const taskIds = new Set([ownWorker?.current?.jobId, ...(ownWorker?.currents ?? []).map((item) => item.jobId)].filter(Boolean));
          const relevantIds = taskIds.size > 0 ? taskIds : knownJobs.current[connection.serverUrl];
          const jobs = remote?.jobs.filter((job) => relevantIds?.size ? relevantIds.has(job.jobId) : ["created", "queued", "running", "pausing", "paused"].includes(job.state)) ?? [];
          const remoteCurrent = remote?.readAt !== undefined && Date.now() - remote.readAt < 6000 && !remote.error;
          // The local worker can report a lost connection even while the controller is unreachable.
          const state = connection.connectionState;
          const reconnecting = runtimeCurrent && state === "reconnecting";
          const offline = runtimeCurrent && (state === "offline" || state === "disconnected"
            || (remoteCurrent && ownWorker?.online === false && ownWorker.connection?.status !== "left"));
          const connected = runtimeCurrent && !offline && (!state || state === "connected" || state === "online");
          const status = reconnecting ? copy.reconnecting : offline ? copy.offline
            : !runtimeCurrent || !remoteCurrent ? copy.readStale : state === "connecting" ? copy.connecting
            : !connected ? copy.reconnecting : ownWorker?.pauseRequested ? copy.paused : copy.connected;
          return <section className="node-contribution" data-stage-anchor="contribution" key={connection.serverUrl} aria-label={saved?.controllerName || copy.controller}>
            <div className="node-contribution-heading"><div><h3>{saved?.controllerName || copy.controller}</h3><p>
              {reconnecting || offline ? <TaskMotion state="offline" size={26} /> : <i data-online={connected && remoteCurrent} />}
              {status}<span>{connection.nodeName}</span>
            </p><small>{copy.contributionOnly}</small></div><Popover><PopoverTrigger asChild><Button className="node-peer-actions" type="button" variant="ghost" size="icon-sm" aria-label={copy.manage}><MoreHorizontal aria-hidden="true" /></Button></PopoverTrigger><PopoverContent align="end" className="node-action-popover">{ownWorker && remote?.pauseResume && <Button type="button" variant="ghost" size="sm" disabled={!connected || !remoteCurrent || controlNodeId !== null} onClick={() => void controlWorker(connection, ownWorker)}>{ownWorker.pauseRequested ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}{ownWorker.pauseRequested ? copy.resume : copy.pause}</Button>}<Button type="button" variant="ghost" size="sm" disabled={disconnecting !== null || !runtimeCurrent} onClick={() => void disconnect(connection)}><Unplug aria-hidden="true" />{copy.stop}</Button></PopoverContent></Popover></div>
            {jobs.length > 0 ? <div className="node-controller-tasks">{jobs.map((job) => <div className="node-live-task" key={job.jobId}><div><span>{job.options?.name || copy.currentTask}</span><strong>{Math.round(job.progress.percent || 0)}%</strong></div><Progress value={job.progress.percent || 0} aria-label={copy.progress} /><p><span>{processed(job).toLocaleString()} / {job.progress.total.toLocaleString()} {copy.images}</span><span>{["paused", "pausing"].includes(job.state) ? copy.paused : `${copy.remaining} ${duration(job.progress.etaMillis, copy.noEstimate)}`}</span></p></div>)}</div> : <p className="node-waiting">{copy.waitingTask}</p>}
            <dl className="node-contribution-metrics"><div><dt>{copy.speed}</dt><dd>{ownWorker && connected && remoteCurrent ? formatSpeed(rate(ownWorker)) : "—"}</dd></div><div><dt>{copy.contributed}</dt><dd>{ownWorker?.metrics.success.toLocaleString() ?? "—"}<span>{copy.images}</span></dd></div></dl>
            {(connection.lastError || remote?.error) && <Alert variant="destructive"><TriangleAlert /><AlertTitle>{copy.unavailableRetrying}</AlertTitle><AlertDescription>{connection.lastError || remote?.error}</AlertDescription></Alert>}
            <Collapsible className="node-secondary-details"><CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm">{copy.details}<ChevronDown aria-hidden="true" /></Button></CollapsibleTrigger><CollapsibleContent><p>{connection.serverUrl}</p>{ownWorker && <p>{formatBytes(ownWorker.metrics.totalBytes ?? 0)} · {ownWorker.metrics.failed} {language === "zh" ? "失败" : "failed"}</p>}</CollapsibleContent></Collapsible>
          </section>;
        })}</div>}
      </section>}
    </>}
    </div>
    {isTauri() && (showExecutors
      ? <NodeExecutors key={workersSetup.controllerPort} language={language} port={workersSetup.controllerPort}
          controllerRunning={nodeRuntime?.controllerRunning === true}
          onControllerStarted={() => void refreshRef.current?.()}
          onControllerPortMoved={savingControllerPortMove(onSetWorkersSetup, onShowToast, language)}
          onBack={() => { setShowExecutors(false); requestAnimationFrame(() => executorEntry.current?.focus()); }} />
      : <Button ref={executorEntry} className="node-p4-entry" type="button" variant="ghost" onClick={() => setShowExecutors(true)}>
          <MonitorUp aria-hidden="true" />{nodeExecutorsLabel(language)}<ArrowRight aria-hidden="true" />
        </Button>)}
  </div>;
}
