import { ArrowLeft, Clipboard, Link2, LoaderCircle, MonitorUp, MoreHorizontal, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { TaskMotion } from "@/components/feedback/TaskMotion";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { Locale } from "../i18n";
import { writeClipboardText } from "../lib/clipboard";
import { acceptControllerPort, type ControllerPortFallback } from "../lib/controllerPort";
import { invoke } from "../lib/invoke";
import { kernelApi, type ExecutorDirective, type NodePairing, type P4Executor } from "../lib/kernelApi";
import { startVisiblePolling } from "../lib/visiblePolling";

const copy = {
  en: {
    title: "Remote executors", back: "Back", pairing: "Pairing", loading: "Checking the controller…",
    open: "Open pairing window", close: "Close pairing window", code: "Pairing code",
    copyCode: "Copy code", copyLink: "Copy join link", copied: "Copied",
    closed: "Open a window to pair a Worker using its join link and code.",
    local: "This join link works on this computer only.",
    noLink: "The controller needs an advertised HTTPS address to create a join link.",
    expires: "Expires at", empty: "No remote executors are registered.", leases: "Active leases",
    capacity: "Concurrency", online: "Online", offline: "Offline", manage: "Manage executor",
    pause: "Pause", resume: "Resume", drain: "Drain", stop: "Stop",
    directive: "Requested", failed: "Could not read the controller. Retrying…",
  },
  zh: {
    title: "远程执行器", back: "返回", pairing: "配对", loading: "正在检查主控…",
    open: "打开配对窗口", close: "关闭配对窗口", code: "配对码",
    copyCode: "复制配对码", copyLink: "复制加入链接", copied: "已复制",
    closed: "打开窗口后，可用加入链接和配对码连接工作节点。",
    local: "此加入链接仅限本机使用。",
    noLink: "主控需要配置可访问的 HTTPS 地址才能生成加入链接。",
    expires: "到期时间", empty: "还没有远程执行器注册。", leases: "活动租约",
    capacity: "并发", online: "在线", offline: "离线", manage: "管理执行器",
    pause: "暂停", resume: "恢复", drain: "排空", stop: "停止",
    directive: "已请求", failed: "读取主控状态失败，正在重试…",
  },
  ja: {
    title: "リモート実行ノード", back: "戻る", pairing: "ペアリング", loading: "コントローラーを確認中…",
    open: "ペアリングを開始", close: "ペアリングを終了", code: "ペアリングコード",
    copyCode: "コードをコピー", copyLink: "参加リンクをコピー", copied: "コピーしました",
    closed: "ペアリングを開始し、参加リンクとコードで Worker を接続します。",
    local: "この参加リンクはこの端末でのみ使用できます。",
    noLink: "参加リンクの作成には到達可能な HTTPS アドレスの設定が必要です。",
    expires: "有効期限", empty: "登録済みのリモート実行ノードはありません。", leases: "有効なリース",
    capacity: "同時実行数", online: "オンライン", offline: "オフライン", manage: "実行ノードを管理",
    pause: "一時停止", resume: "再開", drain: "処理後に終了", stop: "停止",
    directive: "要求済み", failed: "コントローラーの状態を取得できません。再試行中…",
  },
  es: {
    title: "Ejecutores remotos", back: "Volver", pairing: "Emparejamiento", loading: "Comprobando el controlador…",
    open: "Abrir ventana de emparejamiento", close: "Cerrar ventana de emparejamiento", code: "Código de emparejamiento",
    copyCode: "Copiar código", copyLink: "Copiar enlace de unión", copied: "Copiado",
    closed: "Abre una ventana para emparejar un Worker con el enlace y el código.",
    local: "Este enlace solo funciona en este equipo.",
    noLink: "El controlador necesita una dirección HTTPS accesible para crear el enlace.",
    expires: "Caduca a las", empty: "No hay ejecutores remotos registrados.", leases: "Asignaciones activas",
    capacity: "Concurrencia", online: "En línea", offline: "Sin conexión", manage: "Gestionar ejecutor",
    pause: "Pausar", resume: "Reanudar", drain: "Finalizar tras las tareas", stop: "Detener",
    directive: "Solicitado", failed: "No se pudo consultar el controlador. Reintentando…",
  },
} satisfies Record<Locale, Record<string, string>>;

export const nodeExecutorsLabel = (language: Locale) => copy[language].title;

const directives: ExecutorDirective[] = ["pause", "resume", "drain", "stop"];
const offlineAfterMs = 45_000; // Active executors can go 15 seconds between heartbeats.
const closedPairing: NodePairing = { open: false };

interface NodeExecutorsProps {
  language: Locale;
  port: number;
  controllerRunning: boolean;
  onControllerStarted: () => void;
  /** Saves the port the desktop moved the controller to. */
  onControllerPortMoved: (fallback: ControllerPortFallback) => void;
  onBack: () => void;
}

export function NodeExecutors({ language, port, controllerRunning, onControllerStarted, onControllerPortMoved, onBack }: NodeExecutorsProps) {
  const labels = copy[language];
  const [pairing, setPairing] = useState<NodePairing | null>(null);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [executors, setExecutors] = useState<P4Executor[]>([]);
  const [readError, setReadError] = useState(false);
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<"code" | "link" | null>(null);
  const mutation = useRef({ revision: 0, pending: false });
  const backButton = useRef<HTMLButtonElement>(null);

  useEffect(() => { backButton.current?.focus(); }, []);

  useEffect(() => {
    let mounted = true;
    const stop = startVisiblePolling({
      intervalMs: 3000,
      task: async () => {
        const { revision, pending } = mutation.current;
        if (pending) return;
        const current = () => mounted && revision === mutation.current.revision;
        try {
          const [window, nodes] = controllerRunning ? await Promise.all([
            kernelApi.nodePairing(port),
            kernelApi.nodeExecutors(port),
          ]) : [closedPairing, []] as const;
          if (!current()) return;
          setPairing(window);
          setExpiresAt(window.open && window.remainingMs !== undefined ? Date.now() + window.remainingMs : null);
          setExecutors([...nodes]);
          setReadError(false);
          if (!window.open) setCopied(null);
        } catch {
          if (current()) setReadError(true);
        }
      },
    });
    return () => { mounted = false; stop(); };
  }, [controllerRunning, port]);

  async function act(action: () => Promise<void>) {
    if (mutation.current.pending) return;
    mutation.current = { pending: true, revision: mutation.current.revision + 1 };
    setBusy(true);
    setActionError("");
    try {
      await action();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      mutation.current.pending = false;
      setBusy(false);
    }
  }

  function changePairing(action: "open" | "close") {
    return act(async () => {
      let controllerPort = port;
      if (action === "open" && !controllerRunning) {
        const started: unknown = await invoke("ensure_local_service", { controllerPort: port, pairingCode: null, proxyPort: null });
        controllerPort = acceptControllerPort(started, port, onControllerPortMoved);
        onControllerStarted();
      }
      setPairing(await kernelApi.setNodePairing(controllerPort, action));
      setExpiresAt(null);
      setCopied(null);
      setReadError(false);
    });
  }

  function controlExecutor(node: P4Executor, directive: ExecutorDirective) {
    return act(async () => {
      await kernelApi.controlExecutor(port, node.nodeId, directive);
      setExecutors((current) => current.map((item) => item.nodeId === node.nodeId ? { ...item, directive } : item));
    });
  }

  async function copyValue(value: string, kind: "code" | "link") {
    setActionError("");
    try {
      await writeClipboardText(value);
      setCopied(kind);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  }

  const window = pairing?.open && !readError && (expiresAt === null || expiresAt > Date.now()) ? pairing : null;
  const joinUrl = window?.joinUrl;

  return <section className="node-p4" aria-labelledby="node-p4-heading">
    <div className="node-flow-header">
      <Button ref={backButton} type="button" variant="ghost" size="sm" disabled={busy} onClick={onBack}><ArrowLeft aria-hidden="true" />{labels.back}</Button>
      <h2 id="node-p4-heading">{labels.title}</h2>
    </div>
    <section className="node-p4-section" aria-labelledby="node-p4-pairing">
      <div className="node-p4-heading">
        <h3 id="node-p4-pairing">{labels.pairing}</h3>
        <Button type="button" variant={window ? "outline" : "default"} disabled={busy || readError || pairing === null}
          onClick={() => void changePairing(window ? "close" : "open")}>
          {busy && <LoaderCircle className="animate-spin" aria-hidden="true" />}
          {window ? labels.close : labels.open}
        </Button>
      </div>
      {window ? <>
        <dl className="node-p4-window">
          <div><dt>{labels.code}</dt><dd><code>{window.code}</code></dd></div>
          {expiresAt !== null && <div><dt>{labels.expires}</dt><dd>{new Date(expiresAt).toLocaleTimeString(language, { hour: "numeric", minute: "2-digit" })}</dd></div>}
        </dl>
        <div className="node-p4-actions">
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void copyValue(window.code, "code")}>
            <Clipboard aria-hidden="true" />{labels.copyCode}
          </Button>
          {joinUrl && <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void copyValue(joinUrl, "link")}>
            <Link2 aria-hidden="true" />{labels.copyLink}
          </Button>}
          <span role="status">{copied ? labels.copied : ""}</span>
        </div>
        {(!joinUrl || window.localOnly) && <p className="node-p4-muted">{joinUrl ? labels.local : labels.noLink}</p>}
      </> : !readError && <p className="node-p4-muted" role="status">{pairing === null ? labels.loading : labels.closed}</p>}
    </section>
    {(readError || actionError) && <Alert variant="destructive"><TriangleAlert /><AlertDescription>{actionError || labels.failed}</AlertDescription></Alert>}
    {executors.length === 0 && pairing !== null && !readError && <p className="node-p4-muted">{labels.empty}</p>}
    {executors.length > 0 && <ul className="node-peer-list node-p4-list">
      {executors.map((executor) => {
        const online = Date.now() - executor.lastSeenAt < offlineAfterMs;
        return <li className="node-peer" data-online={online} key={executor.nodeId}>
          <div className="node-peer-identity">
            {!online && !readError ? <TaskMotion state="offline" size={28} /> : <MonitorUp aria-hidden="true" />}
            <div><strong>{executor.nodeName}</strong><span><i data-online={online} />{online ? labels.online : labels.offline}</span>
              {executor.directive && <span>{labels.directive} · {labels[executor.directive]}</span>}
            </div>
          </div>
          <dl className="node-peer-metrics">
            <div><dt>{labels.capacity}</dt><dd>{executor.concurrency}</dd></div>
            <div><dt>{labels.leases}</dt><dd>{executor.activeLeases.length}</dd></div>
          </dl>
          <Popover>
            <PopoverTrigger asChild><Button type="button" variant="ghost" size="icon-sm" className="node-peer-actions"
              disabled={busy || readError} aria-label={`${labels.manage} · ${executor.nodeName}`}><MoreHorizontal aria-hidden="true" /></Button></PopoverTrigger>
            <PopoverContent align="end" className="node-action-popover">
              {directives.map((directive) => <Button key={directive} type="button" variant="ghost" size="sm"
                disabled={busy || readError || executor.directive === directive} onClick={() => void controlExecutor(executor, directive)}>
                {labels[directive]}
              </Button>)}
            </PopoverContent>
          </Popover>
        </li>;
      })}
    </ul>}
  </section>;
}
