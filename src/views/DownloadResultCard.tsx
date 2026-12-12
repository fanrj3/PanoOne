import {
  AlertTriangle,
  CheckCheck,
  CheckCircle2,
  ClipboardCopy,
  Database,
  FolderOpen,
  Globe2,
  Layers,
  ListChecks,
  RefreshCcw,
} from "lucide-react";
import type { Locale } from "../i18n";
import type { JobSnapshot } from "../models/downloadSnapshot";
import { formatTemplate } from "../lib/uiFormatters";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Item, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item";
import "./DownloadResultCard.css";

const labels = {
  zh: {
    title: "本次任务结果",
    failureSummary: "失败 {count}",
    noFailures: "没有失败项",
    categoryGroup: "失败分类",
    stageGroup: "阶段失败（最多 3 项）",
    noMetadata: "无元信息",
    noStreetview: "无街景",
    failed: "下载失败",
    retryCategory: "{label}（{count}）：重试此类别",
    retryAll: "重试全部失败项",
    openDataset: "打开数据集",
    copyFailed: "复制失败 PanoID",
    viewPanorama: "查看全景",
    openFolder: "打开文件夹",
    success: "成功",
    exists: "已存在",
    total: "总计",
    stages: {
      preflight: "预检",
      metadata: "元信息",
      tiles: "瓦片",
      write: "写入",
      done: "完成",
    } as Record<string, string>,
  },
  en: {
    title: "Task results",
    failureSummary: "{count} failed",
    noFailures: "No failures",
    categoryGroup: "Failure categories",
    stageGroup: "Stage failures (up to 3)",
    noMetadata: "No metadata",
    noStreetview: "No Street View",
    failed: "Download failed",
    retryCategory: "{label} ({count}): retry this category",
    retryAll: "Retry all failed items",
    openDataset: "Open dataset",
    copyFailed: "Copy failed PanoIDs",
    viewPanorama: "View panorama",
    openFolder: "Open folder",
    success: "Succeeded",
    exists: "Already existed",
    total: "Total",
    stages: {
      preflight: "Preflight",
      metadata: "Metadata",
      tiles: "Tiles",
      write: "Write",
      done: "Done",
    } as Record<string, string>,
  },
  es: {
    title: "Resultados de la tarea",
    failureSummary: "{count} con error",
    noFailures: "Sin fallos",
    categoryGroup: "Categorías de fallos",
    stageGroup: "Fallos por etapa (máx. 3)",
    noMetadata: "Sin metadatos",
    noStreetview: "Sin Street View",
    failed: "Error de descarga",
    retryCategory: "{label} ({count}): reintentar esta categoría",
    retryAll: "Reintentar todos los fallos",
    openDataset: "Abrir conjunto de datos",
    copyFailed: "Copiar PanoID con error",
    viewPanorama: "Ver panorámica",
    openFolder: "Abrir carpeta",
    success: "Correctas",
    exists: "Ya existían",
    total: "Total",
    stages: {
      preflight: "Verificación",
      metadata: "Metadatos",
      tiles: "Mosaicos",
      write: "Escritura",
      done: "Finalizado",
    } as Record<string, string>,
  },
  ja: {
    title: "今回のタスクの結果",
    failureSummary: "失敗 {count} 件",
    noFailures: "失敗はありません",
    categoryGroup: "失敗カテゴリ",
    stageGroup: "ステージ別の失敗（最大 3 件）",
    noMetadata: "メタデータなし",
    noStreetview: "ストリートビューなし",
    failed: "ダウンロード失敗",
    retryCategory: "{label}（{count} 件）：このカテゴリを再試行",
    retryAll: "失敗した項目をすべて再試行",
    openDataset: "データセットを開く",
    copyFailed: "失敗した PanoID をコピー",
    viewPanorama: "パノラマを表示",
    openFolder: "フォルダーを開く",
    success: "成功",
    exists: "既存",
    total: "合計",
    stages: {
      preflight: "事前チェック",
      metadata: "メタデータ",
      tiles: "タイル",
      write: "書き込み",
      done: "完了",
    } as Record<string, string>,
  },
} as const;

const MAX_STAGE_CHIPS = 3;
const RETRY_ALL_CATEGORY = "all";

type FailureChip = {
  /** Value forwarded to onRetryFailed; snapshot buckets and stage keys stay raw. */
  category: string;
  label: string;
  count: number;
  kind: "no-metadata" | "no-streetview" | "failed" | "stage";
};

export type DownloadResultCardProps = {
  snapshot: JobSnapshot | null;
  language: Locale;
  retryDisabled?: boolean;
  onRetryFailed?: (categories: string[]) => void;
  onOpenDataset?: () => void;
  onCopyFailed?: () => void;
  /** Opens the first downloaded image; offered when the run has a success or an existing file. */
  onOpenViewer?: () => void;
  onOpenFolder?: () => void;
};

export function DownloadResultCard(props: DownloadResultCardProps): JSX.Element | null {
  const { snapshot, language, retryDisabled = false, onRetryFailed, onOpenDataset, onCopyFailed, onOpenViewer, onOpenFolder } = props;
  const text = labels[language];
  if (!snapshot) return null;

  const failureChips: FailureChip[] = [
    { category: "no_metadata", label: text.noMetadata, count: snapshot.noMetadata, kind: "no-metadata" },
    { category: "no_streetview", label: text.noStreetview, count: snapshot.noStreetview, kind: "no-streetview" },
    { category: "failed", label: text.failed, count: snapshot.failed, kind: "failed" },
  ];
  const categoryChips = failureChips.filter((chip) => chip.count > 0);

  const failureTotal = categoryChips.reduce((total, chip) => total + chip.count, 0);
  const hasCompletionData = failureTotal > 0
    || snapshot.completed > 0
    || snapshot.success > 0
    || snapshot.exists > 0;
  if (!hasCompletionData) return null;

  const stageChips: FailureChip[] = snapshot.stageProgress
    .filter((stage) => stage.failed > 0)
    .slice(0, MAX_STAGE_CHIPS)
    .map((stage) => ({
      category: stage.key,
      label: text.stages[stage.key] ?? stage.label,
      count: stage.failed,
      kind: "stage",
    }));

  const summaryItems = [
    { key: "success", label: text.success, value: snapshot.success, icon: <CheckCircle2 size={16} /> },
    { key: "exists", label: text.exists, value: snapshot.exists, icon: <CheckCheck size={16} /> },
    { key: "total", label: text.total, value: snapshot.total, icon: <Database size={16} /> },
  ];
  const hasActions = Boolean(onRetryFailed && failureTotal > 0) || Boolean(onOpenDataset) || Boolean(onCopyFailed)
    || Boolean(onOpenViewer) || Boolean(onOpenFolder);

  function renderChip(chip: FailureChip) {
    const variant = chip.kind === "stage" ? "secondary" : "destructive";
    const content = (
      <>
        {onRetryFailed
          ? <RefreshCcw size={12} data-icon="inline-start" aria-hidden="true" />
          : chip.kind === "stage"
            ? <Layers size={12} data-icon="inline-start" aria-hidden="true" />
            : <AlertTriangle size={12} data-icon="inline-start" aria-hidden="true" />}
        <span>{chip.label}</span>
        <strong className="download-result-chip-count">{chip.count.toLocaleString(language)}</strong>
      </>
    );
    const chipKey = `${chip.kind}-${chip.category}`;
    if (!onRetryFailed) {
      return (
        <Badge variant={variant} key={chipKey}>
          {content}
        </Badge>
      );
    }
    const hint = formatTemplate(text.retryCategory, { label: chip.label, count: chip.count.toLocaleString(language) });
    return (
      <Button
        key={chipKey}
        type="button"
        variant="outline"
        size="xs"
        title={hint}
        aria-label={hint}
        disabled={retryDisabled}
        onClick={() => { onRetryFailed?.([chip.category]); }}
      >
        {content}
      </Button>
    );
  }

  return (
    <Card
      className="download-result-card"
      size="sm"
      data-state={snapshot.state}
      data-failed={failureTotal > 0}
      aria-labelledby="download-result-title"
    >
      <CardHeader className="download-result-head">
        <CardTitle className="download-result-heading" id="download-result-title">
          <span className="download-result-heading-icon"><ListChecks size={17} aria-hidden="true" /></span>
          {text.title}
        </CardTitle>
        <CardAction>
        <Badge variant={failureTotal > 0 ? "destructive" : "default"}>
          {failureTotal > 0
            ? <AlertTriangle size={14} data-icon="inline-start" aria-hidden="true" />
            : <CheckCircle2 size={14} data-icon="inline-start" aria-hidden="true" />}
          {failureTotal > 0 ? formatTemplate(text.failureSummary, { count: failureTotal.toLocaleString(language) }) : text.noFailures}
        </Badge>
        </CardAction>
      </CardHeader>
      <CardContent className="download-result-content">
      <ItemGroup className="download-result-summary">
        {summaryItems.map((item) => (
          <Item className="download-result-metric" variant="muted" data-metric={item.key} size="sm" key={item.key}>
            <ItemMedia variant="icon">{item.icon}</ItemMedia>
            <ItemContent>
              <ItemDescription>{item.label}</ItemDescription>
              <ItemTitle>{item.value.toLocaleString(language)}</ItemTitle>
            </ItemContent>
          </Item>
        ))}
      </ItemGroup>
      {failureTotal > 0 ? (
        <div className="download-result-failures">
          <div className="download-result-chip-group">
            <span className="download-result-chip-caption">{text.categoryGroup}</span>
            <div className="download-result-chip-row">{categoryChips.map(renderChip)}</div>
          </div>
          {stageChips.length > 0 ? (
            <div className="download-result-chip-group">
              <span className="download-result-chip-caption">{text.stageGroup}</span>
              <div className="download-result-chip-row">{stageChips.map(renderChip)}</div>
            </div>
          ) : null}
        </div>
      ) : null}
      </CardContent>
      {hasActions ? (
        <CardFooter className="download-result-actions">
          {onRetryFailed && failureTotal > 0 ? (
            <Button type="button" variant="secondary" disabled={retryDisabled} onClick={() => { onRetryFailed?.([RETRY_ALL_CATEGORY]); }}>
              <RefreshCcw size={16} aria-hidden="true" /> {text.retryAll}
            </Button>
          ) : null}
          {onOpenViewer ? (
            <Button type="button" variant="secondary" data-download-view onClick={onOpenViewer}>
              <Globe2 size={16} aria-hidden="true" /> {text.viewPanorama}
            </Button>
          ) : null}
          {onOpenFolder ? (
            <Button type="button" variant="outline" onClick={onOpenFolder}>
              <FolderOpen size={16} aria-hidden="true" /> {text.openFolder}
            </Button>
          ) : null}
          {onOpenDataset ? (
            <Button type="button" variant="outline" onClick={onOpenDataset}>
              <Database size={16} aria-hidden="true" /> {text.openDataset}
            </Button>
          ) : null}
          {onCopyFailed ? (
            <Button type="button" variant="outline" onClick={onCopyFailed}>
              <ClipboardCopy size={16} aria-hidden="true" /> {text.copyFailed}
            </Button>
          ) : null}
        </CardFooter>
      ) : null}
    </Card>
  );
}
