import { Download, Table2 } from "lucide-react";
import { HelpTip } from "./SessionIndicators";
import { SessionMapPopover } from "./SessionMap";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldLabel } from "@/components/ui/field";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { Locale } from "../i18n";
import { metadataCellPresentation, metadataColumnLabel, metadataVisibleColumns } from "../lib/metadataPresentation";
import type { MetadataWorkspaceData } from "../models/metadataSession";
import { useEffect, useId, useState, type ReactNode } from "react";
import { useDelayedFlag } from "../hooks/useDelayedFlag";
import "../components/feedback/loading-states.css";
import { countText, recordForms, type Text } from "./sessionWorkspaceText";

export function SessionMetadataInspection({ workspace, inputName, saved, columns, language, text, operationLabel, map, mapOpen, onMapOpen, mapPreview, mapPreviewCount, mapPreviewStep, busy, inspectPage, onDownload, secondaryActions }: {
  workspace: MetadataWorkspaceData;
  inputName: string;
  saved: boolean;
  columns: string[];
  language: Locale;
  text: Text;
  operationLabel: (name: string) => string;
  map: ReactNode;
  mapOpen: boolean;
  onMapOpen: (open: boolean) => void;
  mapPreview: boolean;
  mapPreviewCount?: number;
  mapPreviewStep?: number;
  busy: boolean;
  inspectPage: (page: number) => void;
  onDownload: () => void;
  secondaryActions: ReactNode;
}) {
  const count = workspace.summary.count.toLocaleString(language);
  const selectedRecords = countText(text, workspace.summary.count, { zh: "{n} 条", en: ["{n} selected record", "{n} selected records"], es: ["{n} registro seleccionado", "{n} registros seleccionados"], ja: "{n} 件" });
  const previewMatches = countText(text, mapPreviewCount ?? 0, { zh: "{n} 条", en: ["{n} match", "{n} matches"], es: ["{n} coincidencia", "{n} coincidencias"], ja: "{n} 件" });
  const rawValuesId = useId();
  const reportCaptionId = useId();
  const [showRawValues, setShowRawValues] = useState(false);
  // Changing page keeps the current rows readable, quietly dimmed, until the next page arrives.
  const [paging, setPaging] = useState(false);
  useEffect(() => { if (paging && !busy) setPaging(false); }, [paging, busy]);
  const pagingShown = useDelayedFlag(paging && busy);
  const goToPage = (page: number) => { setPaging(true); inspectPage(page); };
  const fieldLabels = new Map(workspace.fields?.map((field) => [field.key, field.label]));
  const visibleColumns = metadataVisibleColumns(columns, workspace.rows, workspace.summary.count, showRawValues);
  // Keep alignment stable across pages, including missing and raw values.
  const numericColumns = new Set(["longitude", "latitude", "year", "month", "heading", "width", "height"]);
  for (const field of workspace.fields ?? []) {
    if (field.declaredType === "number" || field.declaredType === "integer") numericColumns.add(field.key);
  }
  if (showRawValues) numericColumns.add("captured_at");
  else numericColumns.delete("captured_at");
  const tableCaption = showRawValues
    ? text(`当前版本：${inputName} · ${count} 条记录。当前显示原始字段值；拍摄时间戳的单位为毫秒。`, `Selected version: ${inputName} · ${count} records. Original field values; capture timestamps are in milliseconds.`, `Versión: ${inputName} · ${count} registros. Valores originales; marcas de captura en milisegundos.`, `選択中：${inputName} · ${count} 件。元のフィールド値を表示中。撮影タイムスタンプの単位はミリ秒です。`)
    : text(`当前版本：${inputName} · ${count} 条记录。拍摄时间以 UTC 显示，保留来源精度。`, `Selected version: ${inputName} · ${count} records. Capture times use UTC and retain source precision.`, `Versión: ${inputName} · ${count} registros. Las fechas usan UTC y conservan la precisión original.`, `選択中：${inputName} · ${count} 件。撮影時刻は UTC、精度は元データのままです。`);
  return <section className="session-card-region"><Card variant="flat" className="session-card metadata-inspection">
    <CardHeader className="session-card-header">
      <CardTitle className="session-card-title" role="heading" aria-level={2}>
        <Table2 size={17} aria-hidden="true" />{text("结果检查", "Inspect data", "Revisar datos", "データを確認")}
        <span className="metadata-inspection-count">{countText(text, workspace.summary.count, recordForms)}</span>
        <HelpTip name={saved ? text("已保存结果", "Saved result", "Resultado guardado", "保存済み結果") : text("原始元信息", "Original metadata", "Metadatos originales", "元メタデータ")} label={tableCaption + (visibleColumns.length < columns.length ? "\n" + text(
          "已隐藏空列。勾选“显示原始字段值”可查看全部列和完整坐标。",
          "Show original field values to see empty columns and full coordinates.",
          "Activa los valores originales para ver las columnas vacías y las coordenadas completas.",
          "元のフィールド値を表示すると、空の列と座標の全桁を確認できます。"
        ) : "")} />
      </CardTitle>
      <div className="session-actions metadata-table-tools">
        <Field orientation="horizontal" className="metadata-raw-toggle"><Checkbox id={rawValuesId} checked={showRawValues} onCheckedChange={(checked) => setShowRawValues(checked === true)} /><FieldLabel htmlFor={rawValuesId}>{text("显示原始字段值", "Show original field values", "Mostrar valores originales", "元のフィールド値を表示")}</FieldLabel></Field>
        <SessionMapPopover title={text("查看地图", "View map", "Ver mapa", "地図を表示")}
          text={text} open={mapOpen} onOpenChange={onMapOpen} align="end">{map}</SessionMapPopover>
        {secondaryActions}
        <Button data-metadata-download type="button" size="sm" variant="outline" disabled={busy || !workspace.summary.count} onClick={onDownload}>
          <Download aria-hidden="true" />{text("下载当前版本的影像", "Download selected images", "Descargar imágenes seleccionadas", "選択中の画像を取得")}
        </Button>
      </div>
    </CardHeader>
    <CardContent className="session-card-content">
    {!!workspace.report.length && <div className="session-table metadata-report" role="region" aria-labelledby={reportCaptionId} tabIndex={0}>
      <Table><TableCaption id={reportCaptionId}><span>{text("当前结果的逐步处理记录", "Processing history for this result", "Historial de procesamiento de este resultado", "この結果の処理履歴")}</span></TableCaption>
        <TableHeader><TableRow>
          <TableHead scope="col">{text("处理步骤", "Step", "Paso", "ステップ")}</TableHead>
          <TableHead numeric scope="col">{text("输入数量", "Input", "Entrada", "入力")}</TableHead>
          <TableHead numeric scope="col">{text("不支持数量", "Unsupported", "No compatibles", "未対応")}</TableHead>
          <TableHead numeric scope="col">{text("条件筛除数量", "Filtered", "Filtrados", "条件で除外")}</TableHead>
          <TableHead numeric scope="col">{text("保留数量", "Retained", "Conservados", "保持")}</TableHead>
          <TableHead scope="col">{text("不支持原因", "Unsupported reasons", "Motivos", "未対応の理由")}</TableHead>
        </TableRow></TableHeader>
        <TableBody>{workspace.report.map((report, index) => <TableRow key={index}>
          <TableCell>{operationLabel(report.name)}</TableCell>
          <TableCell numeric>{report.before}</TableCell>
          <TableCell numeric>{report.unsupportedCount ?? report.unsupported ?? 0}</TableCell>
          <TableCell numeric>{report.filteredCount ?? report.filtered ?? report.removed - (report.unsupportedCount ?? report.unsupported ?? 0)}</TableCell>
          <TableCell numeric>{report.after}</TableCell>
          <TableCell>{Object.entries(report.unsupportedReasons || report.missingFields || {}).map(([key, value]) => `${metadataColumnLabel(key, language)}: ${value}`).join(" · ") || "—"}</TableCell>
        </TableRow>)}</TableBody>
      </Table>
    </div>}
    {mapPreview && <div className="session-description" role="status" aria-live="polite">{text(`地图：步骤 ${mapPreviewStep} 的预览命中 ${mapPreviewCount?.toLocaleString(language)} 条；输入为「${inputName}」。表格仍显示 ${count} 条当前数据。`, `Map: ${previewMatches} through step ${mapPreviewStep}, from “${inputName}”. The table still shows ${selectedRecords}.`, `Mapa: ${previewMatches} hasta el paso ${mapPreviewStep}, de «${inputName}». La tabla muestra ${selectedRecords}.`, `地図：ステップ ${mapPreviewStep} までの命中 ${mapPreviewCount?.toLocaleString(language)} 件。入力は「${inputName}」。表は選択中の ${count} 件を表示します。`)}</div>}
    <div className={pagingShown ? "session-table loading-stale" : "session-table"} role="region" aria-busy={paging && busy} aria-label={text("当前版本数据表", "Selected version data table", "Tabla de la versión seleccionada", "選択中の版のデータ表")} tabIndex={0}><Table><TableCaption className="sr-only">{tableCaption}</TableCaption><TableHeader><TableRow>{visibleColumns.map((column) => <TableHead key={column} data-column={column} numeric={numericColumns.has(column)} scope="col">{showRawValues && column === "captured_at" ? text("原始拍摄时间戳（毫秒）", "Original capture timestamp (ms)", "Marca de captura original (ms)", "元の撮影タイムスタンプ（ミリ秒）") : metadataColumnLabel(column, language, fieldLabels.get(column))}</TableHead>)}</TableRow></TableHeader><TableBody>{workspace.rows.map((row, index) => <TableRow key={index}>{visibleColumns.map((column) => {
      const cell = metadataCellPresentation(column, row[column], language);
      if (showRawValues && cell.detail) return <TableCell key={column} data-column={column} numeric={numericColumns.has(column)}>{String(row[column])}</TableCell>;
      return <TableCell key={column} data-column={column} numeric={numericColumns.has(column)}>{cell.detail ? <Tooltip><TooltipTrigger asChild><span className="metadata-cell-detail" tabIndex={0}>{cell.text}</span></TooltipTrigger><TooltipContent><span className="whitespace-pre-wrap">{cell.detail}</span></TooltipContent></Tooltip> : cell.text}</TableCell>;
    })}</TableRow>)}</TableBody></Table></div>
    {workspace.summary.count > workspace.pageSize && <div className="session-actions metadata-pagination"><Button variant="outline" disabled={busy || workspace.page <= 1} onClick={() => goToPage(workspace.page - 1)}>{text("上一页", "Previous", "Anterior", "前へ")}</Button><span>{text(`第 ${workspace.page} / ${Math.max(1, Math.ceil(workspace.summary.count / workspace.pageSize))} 页`, `Page ${workspace.page} / ${Math.max(1, Math.ceil(workspace.summary.count / workspace.pageSize))}`, `Página ${workspace.page} / ${Math.max(1, Math.ceil(workspace.summary.count / workspace.pageSize))}`, `${workspace.page} / ${Math.max(1, Math.ceil(workspace.summary.count / workspace.pageSize))} ページ`)}</span><Button variant="outline" disabled={busy || workspace.page * workspace.pageSize >= workspace.summary.count} onClick={() => goToPage(workspace.page + 1)}>{text("下一页", "Next", "Siguiente", "次へ")}</Button></div>}

  </CardContent></Card></section>;
}
