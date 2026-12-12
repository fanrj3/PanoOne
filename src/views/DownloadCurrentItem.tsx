import { useId, useSyncExternalStore, useState } from "react";
import { AlertTriangle, FolderOpen, Globe2, ImageIcon, LoaderCircle } from "lucide-react";
import type { Locale } from "../i18n";
import type { DownloadRuntimeStore, JobSnapshot } from "../models/downloadSnapshot";
import { calculateDownloadProgress, isActiveDownloadState } from "../models/downloadSnapshot";
import { useStickyPreviewImage } from "../lib/previewLoading";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { GridReveal } from "@/components/ui/grid-reveal";
import { LiveCount, LiveCountPair } from "./LiveCount";
import "./DownloadCurrentItem.css";

type DownloadCurrentItemLabels = {
  title: string;
  currentTitle: string;
  finishedTitle: string;
  waiting: string;
  waitingForPreview: string;
  noPreview: string;
  previewAlt: string;
  loadingNext: string;
  previewFailed: string;
  viewCurrent: string;
  viewLast: string;
  openFolder: string;
  finishedStates: Record<string, string>;
};

const labels: Record<Locale, DownloadCurrentItemLabels> = {
  zh: {
    title: "当前对象",
    currentTitle: "正在处理",
    finishedTitle: "最后一张",
    waiting: "等待下载开始",
    waitingForPreview: "等待第一张全景",
    noPreview: "本次任务没有生成预览",
    previewAlt: "当前全景缩略图",
    loadingNext: "正在加载下一张",
    previewFailed: "缩略图暂时不可用",
    viewCurrent: "查看当前全景",
    viewLast: "查看最后一张",
    openFolder: "打开文件夹",
    finishedStates: { completed: "已完成", cancelled: "已取消", failed: "已失败" },
  },
  en: {
    title: "Current item",
    currentTitle: "Now processing",
    finishedTitle: "Last image",
    waiting: "Waiting for the download to start",
    waitingForPreview: "Waiting for the first panorama",
    noPreview: "This task produced no preview",
    previewAlt: "Current panorama thumbnail",
    loadingNext: "Loading the next image",
    previewFailed: "Thumbnail is temporarily unavailable",
    viewCurrent: "View current panorama",
    viewLast: "View last image",
    openFolder: "Open folder",
    finishedStates: { completed: "Completed", cancelled: "Cancelled", failed: "Failed" },
  },
  es: {
    title: "Elemento actual",
    currentTitle: "Procesando",
    finishedTitle: "Última imagen",
    waiting: "Esperando el inicio de la descarga",
    waitingForPreview: "Esperando la primera panorámica",
    noPreview: "Esta tarea no generó una vista previa",
    previewAlt: "Miniatura de la panorámica actual",
    loadingNext: "Cargando la siguiente imagen",
    previewFailed: "La miniatura no está disponible por ahora",
    viewCurrent: "Ver panorámica actual",
    viewLast: "Ver la última imagen",
    openFolder: "Abrir carpeta",
    finishedStates: { completed: "Completado", cancelled: "Cancelado", failed: "Fallido" },
  },
  ja: {
    title: "現在の項目",
    currentTitle: "処理中",
    finishedTitle: "最後の画像",
    waiting: "ダウンロードの開始を待機中",
    waitingForPreview: "最初のパノラマを待機中",
    noPreview: "このタスクではプレビューが作成されませんでした",
    previewAlt: "現在のパノラマのサムネイル",
    loadingNext: "次の画像を読み込み中",
    previewFailed: "サムネイルを一時的に表示できません",
    viewCurrent: "現在のパノラマを表示",
    viewLast: "最後の画像を表示",
    openFolder: "フォルダーを開く",
    finishedStates: { completed: "完了", cancelled: "キャンセル済み", failed: "失敗" },
  },
};

export type DownloadCurrentItemProps = {
  runtimeStore: DownloadRuntimeStore;
  language: Locale;
  stageLabels: Record<string, string>;
  onOpenViewer?: (imagePath: string) => void;
  onOpenFolder?: () => void;
  /** False when a run card right above already shows this run's progress bar and count. */
  showProgress?: boolean;
};

type LoadedPreview = {
  width: number;
  height: number;
};

/** File name of a Windows or POSIX path; an empty string when there is none. */
function fileNameFromPath(path: string): string {
  if (!path) return "";
  const trimmed = path.replace(/[\\/]+$/, "");
  const separator = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return separator >= 0 ? trimmed.slice(separator + 1) : trimmed;
}

/** Localized terminal-state badge ("finished" for an unknown terminal state). */
function finishedStateLabel(state: string, text: DownloadCurrentItemLabels): string {
  return text.finishedStates[state] ?? text.finishedTitle;
}

/**
 * Reusable "which panorama is being processed" card for the download progress
 * area. The card keeps its thumbnail frame at a fixed panorama aspect ratio, so
 * the layout never jumps while the first image is still loading.
 */
export function DownloadCurrentItem({
  runtimeStore,
  language,
  stageLabels,
  onOpenViewer,
  onOpenFolder,
  showProgress = true,
}: DownloadCurrentItemProps): JSX.Element {
  const text = labels[language];
  const titleId = useId();
  const state = useSyncExternalStore(runtimeStore.subscribe, runtimeStore.getStateSnapshot);
  const snapshot = useSyncExternalStore(runtimeStore.subscribe, runtimeStore.getSnapshot);
  const previewImagePath = useSyncExternalStore(runtimeStore.subscribe, runtimeStore.getPreviewImagePathSnapshot);
  const preview = useStickyPreviewImage(previewImagePath, true, true);
  const [loadedPreview, setLoadedPreview] = useState<LoadedPreview | null>(null);

  const finished = state !== "" && !isActiveDownloadState(state);
  const stage = snapshot?.stage ?? "";
  const percent = calculateDownloadProgress(snapshot);
  const fileName = fileNameFromPath(preview.path || previewImagePath);
  // Prefer the image that is actually on screen while the next one is racing
  // the file writer; the viewer accepts a plain file path.
  const displayedImagePath = preview.path || previewImagePath;
  const imageReady = preview.src !== "" && loadedPreview !== null;
  const dimensions = imageReady && loadedPreview && loadedPreview.width > 0 ? loadedPreview : null;
  const heading = state === "" ? text.title : finished ? text.finishedTitle : text.currentTitle;
  const pillLabel = state === ""
    ? ""
    : finished
      ? finishedStateLabel(state, text)
      : stageLabels[stage] ?? "";
  const placeholderLabel = state === ""
    ? text.waiting
    : finished && !previewImagePath
      ? text.noPreview
      : text.waitingForPreview;
  const placeholderBusy = !finished;
  // The grid only runs while a job can still produce a preview; idle states keep the static skeleton.
  const reveal = !preview.src && state !== "" && placeholderBusy;
  const statusTone = preview.failed && previewImagePath && !imageReady
    ? "warning"
    : preview.stale && !finished
      ? "info"
      : "";
  const statusLabel = statusTone === "warning" ? text.previewFailed : statusTone === "info" ? text.loadingNext : "";

  return (
    <Card className="download-current" size="sm" data-finished={finished} aria-labelledby={titleId}>
      <CardHeader className="download-current-head">
        <span className="download-current-icon" aria-hidden="true"><ImageIcon size={14} /></span>
        <div className="download-current-heading">
          <CardTitle id={titleId}>{heading}</CardTitle>
          <CardDescription className="download-current-file" title={displayedImagePath || undefined}>
            {fileName || placeholderLabel}
          </CardDescription>
        </div>
        {pillLabel ? (
          <CardAction className="download-current-badge">
          <Badge
            className="download-current-pill"
            data-state={finished ? state : undefined}
            variant={state === "failed" ? "destructive" : finished ? "outline" : "default"}
            title={pillLabel}
          >
            {pillLabel}
          </Badge>
          </CardAction>
        ) : null}
      </CardHeader>

      <CardContent className="download-current-content">
      <div
        className="download-current-frame"
        data-loaded={imageReady}
        aria-busy={!imageReady && statusTone !== "warning" && (placeholderBusy || preview.stale)}
      >
        {reveal ? <GridReveal className="download-current-reveal" src={null} aspect={2.65} /> : null}
        {preview.src ? (
          <img
            className="download-current-image"
            src={preview.src}
            alt={fileName || text.previewAlt}
            onLoad={({ currentTarget }) => setLoadedPreview({
              width: currentTarget.naturalWidth, height: currentTarget.naturalHeight,
            })}
          />
        ) : null}
        <div className="download-current-placeholder" aria-hidden={imageReady}>
          {reveal ? null : <Skeleton className="download-current-skeleton" />}
          {statusTone !== "warning" ? (
            <span className="download-current-placeholder-label">
              {placeholderBusy ? (
                <LoaderCircle className="animate-spin motion-reduce:animate-none" size={14} aria-hidden="true" />
              ) : (
                <ImageIcon size={14} aria-hidden="true" />
              )}
              {placeholderLabel}
            </span>
          ) : null}
        </div>
        {/* Always mounted: a live region that appears together with its text is often not announced. */}
        <div role="status">{statusLabel ? (
          <Badge
            className="download-current-status"
            data-tone={statusTone}
            variant={statusTone === "warning" ? "destructive" : "secondary"}
          >
            {statusTone === "warning" ? (
              <AlertTriangle size={12} data-icon="inline-start" aria-hidden="true" />
            ) : (
              <LoaderCircle className="animate-spin motion-reduce:animate-none" size={12} data-icon="inline-start" aria-hidden="true" />
            )}
            {statusLabel}
          </Badge>
        ) : null}</div>
      </div>

      {snapshot && (showProgress || dimensions) ? (
        <div className="download-current-progress">
          {showProgress ? <Progress value={percent} className="download-current-progress-track" aria-label={heading} /> : null}
          <div className="download-current-meta">
            {showProgress ? <span className="download-current-counts"><LiveCountPair completed={snapshot.completed} total={snapshot.total} /></span> : null}
            {dimensions ? (
              <span className="download-current-dimensions">
                {dimensions.width.toLocaleString(language)} × {dimensions.height.toLocaleString(language)}
              </span>
            ) : null}
            {showProgress ? <span className="download-current-percent"><LiveCount value={Math.round(percent)} suffix="%" /></span> : null}
          </div>
        </div>
      ) : null}
      </CardContent>

      {onOpenViewer || onOpenFolder ? (
        <CardFooter className="download-current-actions">
          {onOpenViewer ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={!displayedImagePath}
              title={finished ? text.viewLast : text.viewCurrent}
              onClick={() => {
                if (displayedImagePath) onOpenViewer(displayedImagePath);
              }}
            >
              <Globe2 size={14} aria-hidden="true" /> {finished ? text.viewLast : text.viewCurrent}
            </Button>
          ) : null}
          {onOpenFolder ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!snapshot?.outputDir}
              title={text.openFolder}
              onClick={onOpenFolder}
            >
              <FolderOpen size={14} aria-hidden="true" /> {text.openFolder}
            </Button>
          ) : null}
        </CardFooter>
      ) : null}
    </Card>
  );
}
