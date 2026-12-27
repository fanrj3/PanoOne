import type { Dispatch, SetStateAction } from "react";
import { Check, ChevronDown, FileInput, FolderKanban, FolderOpen, Plus } from "lucide-react";
import { PressBusyIcon } from "../components/feedback/LoadingStates";
import { TaskMotion } from "@/components/feedback/TaskMotion";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Elapsed, ShowAfter } from "./SessionIndicators";
import { countText, formatEta, recordForms, sessionStatusLabel } from "./sessionWorkspaceText";
import type { ActiveView } from "./AppChrome";
import type { MetadataWorkspaceData } from "../models/metadataSession";
import type { MetadataProgress, ProjectLoadState } from "./sessionWorkspaceTypes";
import type { Text } from "./sessionWorkspaceText";
import type { Locale } from "../i18n";
import { SessionErrorNotice } from "./SessionErrorNotice";

export type SessionStatusRegionProps = {
  text: Text;
  language: Locale;
  projectLoad: ProjectLoadState | null;
  activeView: ActiveView;
  workerLocked: boolean;
  workspace: MetadataWorkspaceData | null;
  renameValue: string;
  setRenameValue: Dispatch<SetStateAction<string>>;
  busy: boolean;
  downloadRunning: boolean;
  desktop: boolean;
  onNavigate: (view: ActiveView) => void;
  /** Opens the external-list download section on the download page. */
  onOpenExternalDownload: () => void;
  chooseDirectory: (target: "parent" | "session") => Promise<void>;
  run: (action: string, extra?: Record<string, unknown>) => Promise<boolean>;
  error: string;
  setError: Dispatch<SetStateAction<string>>;
  progress: MetadataProgress;
  progressLabel: (stage?: string) => string;
  progressStepLabel: (step?: string) => string;
  progressStartedAt: number;
  metadataPending: boolean;
  cancelOperation: () => Promise<unknown>;
  downloadNotice: string;
  etaSeconds: number | null;
};

function metadataMotion(stage?: string) {
  switch (stage) {
    case "queued": return "queued";
    case "planning": case "processing_metadata": case "building_metadata_index":
    case "process": case "session_process": return "sorting";
    case "checking_journal": case "restoring_metadata": case "import": return "reviewing";
    case "finalizing_metadata": case "saving_metadata": case "record_download":
    case "session_record_download": case "cancelling": return "saving";
  }
}

export function SessionStatusRegion(props: SessionStatusRegionProps) {
  const {
    text,
    language,
    projectLoad,
    activeView,
    workerLocked,
    workspace,
    renameValue,
    setRenameValue,
    busy,
    downloadRunning,
    desktop,
    onNavigate,
    onOpenExternalDownload,
    chooseDirectory,
    run,
    error,
    setError,
    progress,
    progressLabel,
    progressStepLabel,
    progressStartedAt,
    metadataPending,
    downloadNotice,
    etaSeconds,
  } = props;
  const displayStage = progress.stage === "checking_journal" ? progress.stage
    : ["queued", "cancelling", "cancelled", "interrupted", "stop_failed", "failed"].includes(progress.state || "")
      ? progress.state : progress.stage;
  const motion = metadataMotion(displayStage);
  return (
    <>
      {/* Only the stage line is a live region: the elapsed timer ticks every second and must not be re-read. */}
      {projectLoad && <Card className="session-project-loading">
        <TaskMotion state="reviewing" size={38} className="text-primary" />
        <div className="session-project-loading-copy">
          <strong>{text("正在打开项目…", "Opening project…", "Abriendo el proyecto…", "プロジェクトを開いています…")}</strong>
          <span>{projectLoad.name}</span>
          <code>{projectLoad.path}</code>
        </div>
        <Elapsed since={projectLoad.startedAt} />
        {/* One live region for the stage and the late "may need a while" note; the timer stays outside it. */}
        <div className="session-project-loading-live" role="status">
        <p className="session-project-loading-stage">{progressLabel(progress.stage)}</p>
        <ShowAfter since={projectLoad.startedAt} afterMs={10_000}><p className="session-description">{text("首次启动元信息程序可能需要几十秒；完成后会自动加载项目内容。", "The metadata runtime may need a while on its first start. The project loads automatically when it is ready.", "El motor de metadatos puede tardar la primera vez. El proyecto se cargará automáticamente.", "初回起動時はメタデータ処理に時間がかかることがあります。完了すると自動でプロジェクトを読み込みます。")}</p></ShowAfter>
        </div>
      </Card>}
      {workerLocked && <Alert className="session-gate-banner" role="status"><AlertDescription>{text("本机作为工作节点连接了远端主控：元信息采集与处理已锁定，影像下载页仍可用。", "This device runs a Worker for a remote controller, so metadata collection and processing are locked. The download page stays available.", "Este dispositivo ejecuta un Worker para un controlador remoto: la recolección y el procesamiento de metadatos están bloqueados. La página de descarga sigue disponible.", "この端末はリモートコントローラーの Worker として動作中のため、メタデータの取得と処理はロックされています。ダウンロードページは利用できます。")}</AlertDescription></Alert>}
      {error && <SessionErrorNotice error={error} language={language} text={text} onDismiss={() => setError("")} />}
      {workspace && (activeView === "area" || activeView === "download") && <Collapsible className="session-project-overview" data-project-path={workspace.workspaceDir}>
        <div className="session-heading">
          <div className="session-actions min-w-0"><FolderKanban size={16} aria-hidden="true" /><strong className="session-project-name">{workspace.manifest.name}</strong><span className="session-description">{countText(text, workspace.manifest.batches.length, { zh: "{n} 个批次", en: ["{n} batch", "{n} batches"], es: ["{n} lote", "{n} lotes"], ja: "{n} バッチ" })}</span><span className="session-description">{sessionStatusLabel(text, workspace.manifest.status)}</span></div>
          <CollapsibleTrigger asChild><Button variant="ghost" size="sm">{text("项目详情", "Project details", "Detalles del proyecto", "プロジェクト詳細")}<ChevronDown size={14} aria-hidden="true" /></Button></CollapsibleTrigger>
        </div>
        <CollapsibleContent className="session-project-details">
          <p className="session-path-text session-project-path">{workspace.workspaceDir}</p>
          <div className="session-path"><label className="sr-only" htmlFor="area-project-name">{text("项目名称", "Project name", "Nombre del proyecto", "プロジェクト名")}</label><Input id="area-project-name" value={renameValue} onChange={event => setRenameValue(event.target.value)} /><Button disabled={busy || !renameValue.trim()} variant="outline" onClick={() => void run("session_rename", { name: renameValue.trim() })}><PressBusyIcon busy={busy}><Check aria-hidden="true" /></PressBusyIcon>{text("保存名称", "Save name", "Guardar nombre", "名前を保存")}</Button></div>
        </CollapsibleContent>
      </Collapsible>}
      {workspace && activeView !== "area" && activeView !== "download" && <section className="session-card-region">
        <Card className="session-card"><CardHeader className="session-card-header"><CardTitle className="session-card-title" role="heading" aria-level={2}><FolderKanban size={18} />{workspace ? workspace.manifest.name : text("未打开项目", "No project open", "Sin proyecto", "プロジェクト未開封")}</CardTitle><CardAction><div className="session-actions">
          {workspace && <><Badge variant="secondary" className="session-status-badge text-xs">{countText(text, workspace.manifest.batches.length, { zh: "{n} 个元信息批次", en: ["{n} metadata batch", "{n} metadata batches"], es: ["{n} lote de metadatos", "{n} lotes de metadatos"], ja: "メタデータバッチ {n} 件" })}</Badge><Badge variant="outline" className="session-status-badge text-xs">{sessionStatusLabel(text, workspace.manifest.status)}</Badge></>}
          {!workspace && <Button variant="outline" disabled={!desktop || busy || downloadRunning || workerLocked} onClick={() => void chooseDirectory("session").catch((reason) => setError(String(reason)))}><FolderOpen size={15} />{text("打开项目", "Open project", "Abrir proyecto", "プロジェクトを開く")}</Button>}
        </div></CardAction></CardHeader><CardContent className="session-card-content">
        {workspace ? <><p className="session-path-text session-project-path">{workspace.workspaceDir}</p><Collapsible><CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm">{text("修改项目名称", "Rename project", "Renombrar proyecto", "プロジェクト名を変更")}<ChevronDown size={14} aria-hidden="true" /></Button></CollapsibleTrigger><CollapsibleContent><div className="session-path"><Input aria-label={text("项目名称", "Project name", "Nombre del proyecto", "プロジェクト名")} value={renameValue} onChange={(event) => setRenameValue(event.target.value)} /><Button disabled={busy || !renameValue.trim()} variant="outline" onClick={() => void run("session_rename", { name: renameValue.trim() })}><PressBusyIcon busy={busy}><Check aria-hidden="true" /></PressBusyIcon>{text("保存名称", "Save name", "Guardar nombre", "名前を保存")}</Button></div></CollapsibleContent></Collapsible></> : <p className="session-description">{text("请从启动页新建或打开项目。", "Create or open a project from the Start window.", "Crea o abre un proyecto desde la ventana de inicio.", "スタート画面からプロジェクトを作成・開いてください。")}</p>}
        </CardContent></Card>
      </section>}
      {!workspace && !projectLoad && (activeView === "metadata" || activeView === "download") && <Empty className="session-empty-project border-0">
        <EmptyHeader>
          <EmptyMedia variant="icon"><FolderKanban aria-hidden="true" /></EmptyMedia>
          <EmptyTitle>{text("还没有打开项目", "No project is open", "No hay ningún proyecto abierto", "プロジェクトが開かれていません")}</EmptyTitle>
          <EmptyDescription>{activeView === "metadata"
            ? text("元信息处理需要先打开一个项目。也可以返回元信息采集，创建新的研究项目。", "Metadata processing starts after you open a project. You can also return to collection to create a research project.", "El procesamiento de metadatos comienza al abrir un proyecto. También puedes volver a la recopilación para crear uno.", "メタデータ処理にはプロジェクトを開く必要があります。取得に戻って研究プロジェクトを作成することもできます。")
            : text("打开项目后，可以下载项目里处理好的元信息；手头已有 panoid 清单或元信息文件时，也可以直接下载。", "Open a project to download its processed metadata, or download straight from a panoid list or metadata file you already have.", "Abre un proyecto para descargar sus metadatos procesados, o descarga directamente desde una lista de panoid o un archivo de metadatos.", "プロジェクトを開くと処理済みのメタデータを取得できます。panoid リストやメタデータファイルから直接取得することもできます。")}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent className="flex-row flex-wrap justify-center">
          <Button type="button" variant="default" disabled={busy || downloadRunning || workerLocked} onClick={() => onNavigate("area")}><Plus aria-hidden="true" />{text("新建项目", "New project", "Nuevo proyecto", "新しいプロジェクト")}</Button>
          <Button type="button" variant="outline" disabled={!desktop || busy || downloadRunning || workerLocked} onClick={() => void chooseDirectory("session").catch((reason) => setError(String(reason)))}><FolderOpen aria-hidden="true" />{text("打开项目", "Open project", "Abrir proyecto", "プロジェクトを開く")}</Button>
          {activeView === "download" && <Button type="button" variant="ghost" onClick={onOpenExternalDownload}><FileInput aria-hidden="true" />{text("从外部清单下载", "Download from a list", "Descargar desde una lista", "リストから取得")}</Button>}
        </EmptyContent>
      </Empty>}
      {metadataPending && progress.recovery?.nextRetryAtMillis && <Alert className="session-error" role="status"><AlertDescription>{text("正在自动恢复", "Recovering automatically", "Recuperando automáticamente", "自動復旧中")} · {text("连续失败次数", "Consecutive failures", "Fallos consecutivos", "連続失敗回数")}: {progress.recovery.consecutiveFailures} / 5 · {text("下次重试时间", "Next retry", "Próximo reintento", "次回の再試行")}: {new Date(progress.recovery.nextRetryAtMillis).toLocaleTimeString()} · {text("已保存数量", "Saved records", "Registros guardados", "保存済み件数")}: {progress.images ?? 0}</AlertDescription></Alert>}
      {(metadataPending || projectLoad) && progress.pollingError && <Alert className="session-error" variant="destructive" role="status"><AlertDescription>
        {text("进度连接中断，正在重新连接。", "Progress connection interrupted; reconnecting.", "Se interrumpió la conexión de progreso; reconectando.", "進捗の接続が途切れました。再接続しています。")}
        {progress.lastReceivedAtMillis && <> {text("距上次更新", "Since last update", "Desde la última actualización", "前回の更新から")}: <Elapsed since={progress.lastReceivedAtMillis} /></>}
        <p>{progress.pollingError}</p>
      </AlertDescription></Alert>}
      {downloadNotice && <Alert className="session-download-notice" role="status"><AlertDescription>{downloadNotice}</AlertDescription></Alert>}
      {/* The stage is announced when it changes; counts, rate, ETA and the timer update on every poll and stay out of the live region. */}
      {metadataPending && <Card size="sm" className="session-progress">
        <div className="session-heading"><span>
          {motion && <TaskMotion state={motion} size={26} className="mr-1.5 inline-block align-middle text-primary" />}
          <span role="status">{progressLabel(displayStage)}</span>
          {progress.state === "queued" && typeof progress.queue?.position === "number" && <> · {text("前面等待的任务", "Tasks ahead", "Tareas por delante", "先に待っているタスク")}: {progress.queue.position}</>}
          {progress.stage === "planning" && progress.state !== "queued" && typeof progress.planning?.processedCandidates === "number" && <> · {text("已处理候选位置", "Candidate locations processed", "Ubicaciones candidatas procesadas", "処理済みの候補地点")}: {progress.planning.processedCandidates}{progress.planning.totalCandidates ? ` / ${progress.planning.totalCandidates}` : ""}</>}
          {progress.step ? ` · ${progress.stepIndex ? `${progress.stepIndex}/${progress.stepTotal ?? progress.total ?? "?"} ` : ""}${progressStepLabel(progress.step)}` : ""}
          {progress.total ? ` · ${(progress.completed ?? 0).toLocaleString(language)} / ${progress.total.toLocaleString(language)}` : ""}
          {typeof progress.images === "number" ? ` · ${countText(text, progress.images, recordForms)}` : ""}
          {typeof progress.errorCount === "number" && progress.errorCount > 0 && <> · {text("失败请求", "Failed requests", "Solicitudes fallidas", "失敗したリクエスト")}: {progress.errorCount}</>}
          {typeof progress.rate === "number" && progress.rate > 0 ? ` · ${progress.rate.toFixed(1)}/s` : ""}
          {etaSeconds !== null ? ` · ${["building_metadata_index", "saving_metadata"].includes(displayStage ?? "") ? text("本阶段预计还需", "Stage ETA", "Tiempo restante de la etapa", "この段階の残り") : text("预计还需", "ETA", "Tiempo restante", "残り")} ${formatEta(etaSeconds, text)}` : ""}
          {progressStartedAt ? <> · <Elapsed since={progressStartedAt} /></> : null}
        </span><Button variant="outline" disabled={progress.state === "cancelling"} onClick={() => void props.cancelOperation().catch((reason) => setError(String(reason)))}>{text("取消操作", "Cancel operation", "Cancelar", "キャンセル")}</Button></div>
        {progress.stage === "checking_journal"
          ? progress.journalCheckProgress?.totalBytes
            ? <Progress value={Math.min(100, (progress.journalCheckProgress.checkedBytes / progress.journalCheckProgress.totalBytes) * 100)} />
            : <Progress />
          : progress.total ? <Progress value={Math.min(100, ((progress.completed || 0) / progress.total) * 100)} /> : <Progress />}
        {progress.planning?.resourceEstimate && <Alert className="session-download-notice" role="status"><AlertDescription>{text(
          `当前区域预计最多产生 ${progress.planning.resourceEstimate.estimatedPoints.toLocaleString(language)} 个采样点，规划及统计预计需要 ${Math.ceil(progress.planning.resourceEstimate.estimatedMemoryBytes / 1024 ** 2).toLocaleString(language)} MiB 内存。`,
          `Up to ${progress.planning.resourceEstimate.estimatedPoints.toLocaleString(language)} sampling points; estimated planning and statistics memory: ${Math.ceil(progress.planning.resourceEstimate.estimatedMemoryBytes / 1024 ** 2).toLocaleString(language)} MiB.`,
          `Hasta ${progress.planning.resourceEstimate.estimatedPoints.toLocaleString(language)} puntos de muestreo; memoria estimada para planificación y estadísticas: ${Math.ceil(progress.planning.resourceEstimate.estimatedMemoryBytes / 1024 ** 2).toLocaleString(language)} MiB.`,
          `採取地点は最大 ${progress.planning.resourceEstimate.estimatedPoints.toLocaleString(language)} 件、計画と集計の推定メモリは ${Math.ceil(progress.planning.resourceEstimate.estimatedMemoryBytes / 1024 ** 2).toLocaleString(language)} MiB です。`,
        )}</AlertDescription></Alert>}
        {progress.probeDensity?.excessive && <Alert className="session-download-notice" role="status"><AlertDescription>{text(
          `探测点数量为 ${progress.probeDensity.probeCount.toLocaleString(language)}，超过区域内预计 ${progress.probeDensity.estimatedCoverageTiles.toLocaleString(language)} 个瓦片数量的 ${progress.probeDensity.warningMultiple} 倍。采集继续执行，较密集的探测点会增加处理时间。`,
          `${progress.probeDensity.probeCount.toLocaleString(language)} probes exceed ${progress.probeDensity.warningMultiple} times the estimated ${progress.probeDensity.estimatedCoverageTiles.toLocaleString(language)} coverage tiles in this area. Collection continues; denser probing increases processing time.`,
          `${progress.probeDensity.probeCount.toLocaleString(language)} puntos superan ${progress.probeDensity.warningMultiple} veces las ${progress.probeDensity.estimatedCoverageTiles.toLocaleString(language)} teselas estimadas en el área. La recolección continúa; una mayor densidad aumenta el tiempo de procesamiento.`,
          `探測点 ${progress.probeDensity.probeCount.toLocaleString(language)} 件は、範囲内の推定タイル数 ${progress.probeDensity.estimatedCoverageTiles.toLocaleString(language)} 件の ${progress.probeDensity.warningMultiple} 倍を超えています。取得を続行します。探測点が密集すると処理時間が長くなります。`,
        )}</AlertDescription></Alert>}
        {progress.lastProgressAtMillis && progress.state === "running" && <p>{text("距最近有效进展", "Since last progress", "Desde el último avance", "最後の進捗から")}: <Elapsed since={progress.lastProgressAtMillis} /></p>}
        {progress.recentErrors?.length ? <Collapsible><CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm">{text("最近的请求错误", "Recent request errors", "Errores recientes de solicitudes", "最近のリクエストエラー")}<ChevronDown size={14} aria-hidden="true" /></Button></CollapsibleTrigger><CollapsibleContent>{progress.recentErrors.map((message, index) => <p key={`${index}-${message}`}>{message}</p>)}</CollapsibleContent></Collapsible> : null}
      </Card>}
    </>
  );
}
