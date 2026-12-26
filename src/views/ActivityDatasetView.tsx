import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  Database,
  Eye,
  FileCheck2,
  FileDown,
  FileText,
  FolderOpen,
  ImageIcon,
  RefreshCcw,
  Search,
} from "lucide-react";
import { invoke, isTauri } from "../lib/invoke";
import { save } from "@tauri-apps/plugin-dialog";
import { memo, useEffect, useRef, type Dispatch, type ReactNode, type SetStateAction } from "react";
import {
  ACTIVITY_DATASET_PAGE_SIZE,
  activityDatasetBrowseContext,
  activityDatasetBrowseDelay,
  setActivityDatasetPage,
  updateActivityDatasetFilter,
  type ActivityDatasetBrowseResult,
  type ActivityDatasetBrowserRow,
  type ActivityDatasetFilter,
  type ActivityDatasetState,
} from "../stores/activityDataset";
import type { I18nResource } from "../i18n";
import { compactPath, formatBytes, formatTemplate } from "../lib/uiFormatters";
import { copyOrShowText } from "../lib/manualCopy";
import { showInFolder } from "../lib/showInFolder";
import { useToast } from "../controllers/toastContext";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Item, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { Spinner } from "@/components/ui/spinner";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

type DatasetLabels = I18nResource["datasetBrowser"];
type CommonLabels = I18nResource["common"];

export type ActivityDatasetViewProps = {
  activityDataset: ActivityDatasetState;
  onSetActivityDataset: Dispatch<SetStateAction<ActivityDatasetState>>;
  datasetLabels: DatasetLabels;
  /** Readable names for row failure categories such as tile_error. */
  failureCategoryLabels: Record<string, string>;
  commonLabels: CommonLabels;
  onPreloadPanoramaViewer: () => void;
  onOpenDatasetPanorama: (path: string) => void;
  onShowToast: (tone: "success" | "warning" | "error" | "info", title: string, description?: string) => void;
  onShowError: (error: unknown) => void;
  onLocalizeError: (error: unknown) => Promise<string>;
};

/** A dataset row in its buttons' names: the ID its ID column shows, so the same four buttons in every row can be told apart. */
function datasetRowName(row: { sourceId?: string | null; panoid?: string | null; index: number }) {
  return row.sourceId || row.panoid || `#${row.index + 1}`;
}

function formatDimensionPair(width: number | string, height: number | string) {
  return `${width} \u00d7 ${height}`;
}

export const ActivityDatasetView = memo(function ActivityDatasetView({
  activityDataset,
  onSetActivityDataset,
  datasetLabels,
  failureCategoryLabels,
  commonLabels,
  onPreloadPanoramaViewer,
  onOpenDatasetPanorama,
  onShowToast,
  onShowError,
  onLocalizeError,
}: ActivityDatasetViewProps) {
  const toast = useToast();
  const {
    manifestPath: datasetManifestPath,
    filter: datasetFilter,
    browser: datasetBrowser,
    busy: datasetBusy,
    error: datasetError,
  } = activityDataset;
  const previousBrowseContextRef = useRef(activityDatasetBrowseContext(activityDataset));

  useEffect(() => {
    if (!activityDataset.manifestPath) return;

    const delay = activityDatasetBrowseDelay(previousBrowseContextRef.current, activityDataset);
    previousBrowseContextRef.current = activityDatasetBrowseContext(activityDataset);
    let cancelled = false;
    let timerId: number | undefined;

    onSetActivityDataset((current) => ({ ...current, busy: true, error: "" }));

    async function browseDataset() {
      try {
        if (!isTauri()) throw new Error("Desktop operation unavailable: browse a local dataset manifest.");
        const result = await invoke<ActivityDatasetBrowseResult>("browse_dataset_manifest", {
          request: {
            manifestPath: activityDataset.manifestPath,
            filter: activityDataset.filter,
            page: activityDataset.page,
            pageSize: ACTIVITY_DATASET_PAGE_SIZE,
          },
        });
        if (cancelled) return;
        onSetActivityDataset((current) => ({ ...current, browser: result }));
      } catch (error) {
        const messageText = await onLocalizeError(error);
        if (cancelled) return;
        onSetActivityDataset((current) => ({ ...current, error: messageText }));
        onShowError(error);
      } finally {
        if (!cancelled) onSetActivityDataset((current) => ({ ...current, busy: false }));
      }
    }

    if (delay > 0) timerId = window.setTimeout(() => { void browseDataset(); }, delay);
    else void browseDataset();

    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [activityDataset.manifestPath, activityDataset.filter, activityDataset.page, onSetActivityDataset]);

  function updateDatasetFilter(patch: Partial<ActivityDatasetFilter>) {
    onSetActivityDataset((current) => updateActivityDatasetFilter(current, patch));
  }

  function retryDataset() {
    // A fresh filter object re-runs the browse effect with the same request.
    onSetActivityDataset((current) => ({ ...current, filter: { ...current.filter } }));
  }

  function setDatasetPage(page: number) {
    onSetActivityDataset((current) => setActivityDatasetPage(current, page));
  }

  async function exportDatasetSelection() {
    if (!datasetManifestPath) return;
    onSetActivityDataset((current) => ({ ...current, busy: true }));
    let progressShown = false;
    try {
      if (!isTauri()) throw new Error("Desktop operation unavailable: export a local dataset selection.");
      const outputDir = datasetBrowser?.outputDir || datasetManifestPath.replace(/[\\/][^\\/]+$/, "");
      const separator = outputDir.includes("\\") ? "\\" : "/";
      const destinationPath = await save({
        defaultPath: `${outputDir}${outputDir.endsWith(separator) ? "" : separator}dataset-selection.csv`,
        filters: [{ name: "CSV", extensions: ["csv"] }],
      });
      if (!destinationPath) return;
      progressShown = true;
      await toast.showProgressToast(datasetLabels.exporting, async () => {
        const result = await invoke<{ txt: string; csv: string; count: number }>("export_dataset_selection", {
          request: { manifestPath: datasetManifestPath, filter: datasetFilter, destinationPath },
        });
        return {
          title: formatTemplate(datasetLabels.exportedRows, { count: result.count.toLocaleString() }),
          description: compactPath(result.csv),
          action: { label: datasetLabels.openContainingFolder, onAction: () => showInFolder(result.csv).catch(onShowError) },
        };
      });
    } catch (error) {
      // Once the progress toast is up, it turns into the error itself.
      if (!progressShown) onShowError(error);
    } finally {
      onSetActivityDataset((current) => ({ ...current, busy: false }));
    }
  }

  async function copyText(value: string, copiedMessage: string, dialogTitle: string) {
    if (await copyOrShowText(value, dialogTitle)) onShowToast("success", copiedMessage);
  }

  async function openDatasetPath(path: string) {
    try {
      if (!isTauri()) throw new Error("Desktop operation unavailable: open a local path.");
      await invoke("open_path", { path });
    } catch (error) {
      onShowError(error);
    }
  }

  function openDatasetPanorama(row: ActivityDatasetBrowserRow) {
    // A missing file is marked on its row and its viewer button is disabled.
    if (!row.exists) return;
    onOpenDatasetPanorama(row.absolutePath);
  }

  if (!datasetManifestPath) return null;

  const datasetStats: Array<[string, number, ReactNode]> = datasetBrowser ? [
    [datasetLabels.rows, datasetBrowser.filteredRows, <Database size={15} />],
    [datasetLabels.success, datasetBrowser.counts.success + datasetBrowser.counts.existing, <CheckCircle2 size={15} />],
    [datasetLabels.failed, datasetBrowser.counts.failed + datasetBrowser.counts.noMetadata + datasetBrowser.counts.noStreetview, <AlertTriangle size={15} />],
    [datasetLabels.missingFiles, datasetBrowser.counts.missingFiles, <FileCheck2 size={15} />],
    [datasetLabels.depthMaps, datasetBrowser.counts.depthSaved, <ImageIcon size={15} />],
  ] : [];
  const datasetStatusLabels: Record<string, string> = {
    success: datasetLabels.success,
    exists: datasetLabels.existing,
    existing: datasetLabels.existing,
    failed: datasetLabels.failed,
    no_metadata: datasetLabels.noMetadata,
    no_streetview: datasetLabels.noStreetView,
    missing: commonLabels.missing,
  };
  const datasetDepthStatusLabels: Record<string, string> = {
    saved: datasetLabels.saved,
    missing: commonLabels.missing,
    error: datasetLabels.error,
    disabled: datasetLabels.disabled,
  };

  return (
    <Card className="dataset-browser" variant="flat" size="sm">
      <CardHeader className="dataset-browser-head">
        <CardTitle><Database size={17} /> {datasetLabels.title}</CardTitle>
        <div className="dataset-browser-actions">
          <Button type="button" variant="outline" onClick={() => { void openDatasetPath(datasetBrowser?.outputDir || datasetManifestPath); }} disabled={!datasetBrowser || !isTauri()}>
            <FolderOpen size={16} /> {commonLabels.openFolder}
          </Button>
          <Button type="button" variant="default" onClick={() => { void exportDatasetSelection(); }} disabled={datasetBusy || !datasetBrowser?.filteredRows || !isTauri()}>
            <FileDown size={16} /> {datasetLabels.exportFiltered}
          </Button>
        </div>
        <p>{datasetBrowser?.manifestPath || datasetManifestPath}</p>
      </CardHeader>
      <CardContent className="dataset-browser-content">
      <div className="dataset-filters">
        <label>
          <span>{datasetBusy ? <Spinner className="size-[14px]" aria-hidden="true" /> : <Search size={14} aria-hidden="true" />} {datasetLabels.search}</span>
          <Input value={datasetFilter.query} onChange={(event) => updateDatasetFilter({ query: event.target.value })} placeholder={datasetLabels.searchPlaceholder} />
        </label>
        <label>
          <span>{datasetLabels.status}</span>
          <Select value={datasetFilter.status} onValueChange={(status) => updateDatasetFilter({ status })}>
            <SelectTrigger className="dataset-select-trigger"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{datasetLabels.all}</SelectItem>
              <SelectItem value="success">{datasetLabels.success}</SelectItem>
              <SelectItem value="exists">{datasetLabels.existing}</SelectItem>
              <SelectItem value="failed">{datasetLabels.failedGroup}</SelectItem>
              <SelectItem value="no_metadata">{datasetLabels.noMetadata}</SelectItem>
              <SelectItem value="no_streetview">{datasetLabels.noStreetView}</SelectItem>
            </SelectContent>
          </Select>
        </label>
        <label>
          <span>{datasetLabels.depth}</span>
          <Select value={datasetFilter.depthMapStatus} onValueChange={(depthMapStatus) => updateDatasetFilter({ depthMapStatus })}>
            <SelectTrigger className="dataset-select-trigger"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{datasetLabels.all}</SelectItem>
              <SelectItem value="saved">{datasetLabels.saved}</SelectItem>
              <SelectItem value="missing">{commonLabels.missing}</SelectItem>
              <SelectItem value="error">{datasetLabels.error}</SelectItem>
              <SelectItem value="disabled">{datasetLabels.disabled}</SelectItem>
            </SelectContent>
          </Select>
        </label>
        <label className="dataset-check">
          <Switch checked={datasetFilter.missingOnly} onCheckedChange={(missingOnly) => updateDatasetFilter({ missingOnly })} />
          <span>{datasetLabels.missingFilesOnly}</span>
        </label>
      </div>
      {datasetBrowser ? (
        <div className="dataset-stat-row">
          {datasetStats.map(([label, value, icon]) => (
            <Item className="dataset-stat" key={label} size="xs"><ItemContent><ItemTitle>{icon}{label}</ItemTitle><ItemDescription>{value.toLocaleString()}</ItemDescription></ItemContent></Item>
          ))}
        </div>
      ) : null}
      {datasetError ? (
        <Alert variant="destructive" className="dataset-error">
          <AlertTriangle aria-hidden="true" />
          <AlertTitle>{datasetLabels.loadFailed}</AlertTitle>
          <AlertDescription>{datasetError}</AlertDescription>
          <AlertAction>
            <Button type="button" variant="outline" size="sm" onClick={retryDataset} disabled={datasetBusy}>
              <RefreshCcw aria-hidden="true" /> {commonLabels.retry}
            </Button>
          </AlertAction>
        </Alert>
      ) : null}
      <span className="sr-only" role="status">{datasetBusy ? datasetLabels.loading : ""}</span>
      {datasetBrowser ? (
        <>
          <div className="dataset-table-wrap">
            <Table className="dataset-table">
              <TableHeader>
                <TableRow>
                  <TableHead>{datasetLabels.status}</TableHead>
                  <TableHead>{datasetLabels.panoid}</TableHead>
                  <TableHead>{datasetLabels.date}</TableHead>
                  <TableHead numeric>{datasetLabels.location}</TableHead>
                  <TableHead>{datasetLabels.file}</TableHead>
                  <TableHead numeric>{datasetLabels.size}</TableHead>
                  <TableHead>{datasetLabels.depth}</TableHead>
                  <TableHead>{datasetLabels.actions}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {datasetBrowser.rows.map((row) => (
                  <TableRow key={`${row.index}-${row.panoid}`} data-state={row.exists ? row.status : "missing"}>
                    <TableCell>
                      <Badge
                        className="dataset-status"
                        variant={!row.exists ? "outline" : ["failed", "no_metadata", "no_streetview"].includes(row.status) ? "destructive" : "default"}
                      >
                        {datasetStatusLabels[row.exists ? row.status : "missing"] ?? row.status}
                      </Badge>
                      {row.failureCategory ? <small>{failureCategoryLabels[row.failureCategory] ?? row.failureCategory}</small> : null}
                    </TableCell>
                    <TableCell><code>{row.sourceId || row.panoid || "\u2014"}</code><small>{row.provider === "mapillary" ? "Mapillary" : row.provider === "google" ? "Google Street View" : row.provider}</small></TableCell>
                    <TableCell>{row.year ? (row.month ? `${row.year}-${row.month}` : row.year) : "\u2014"}</TableCell>
                    <TableCell numeric>{row.lat && row.lon ? <><span>{row.lat},</span><span>{row.lon}</span></> : "\u2014"}</TableCell>
                    <TableCell>
                      <strong title={row.filename || undefined}>{row.filename ? compactPath(row.filename) : "\u2014"}</strong>
                      <small title={row.exists ? row.absolutePath || undefined : undefined}>{row.exists ? compactPath(row.absolutePath) : datasetLabels.fileMissing}</small>
                    </TableCell>
                    <TableCell numeric>
                      <span>{row.fileSize ? formatBytes(row.fileSize) : "\u2014"}</span>
                      <small>
                        {row.actualWidth && row.actualHeight
                          ? formatDimensionPair(row.actualWidth, row.actualHeight)
                          : row.expectedWidth && row.expectedHeight
                            ? `${formatDimensionPair(row.expectedWidth, row.expectedHeight)} ${datasetLabels.expected}`
                            : "\u2014"}
                      </small>
                    </TableCell>
                    <TableCell>
                      {row.depthMapStatus
                        ? <Badge variant={row.depthMapStatus === "error" ? "destructive" : row.depthMapStatus === "saved" ? "default" : "outline"}>{datasetDepthStatusLabels[row.depthMapStatus] ?? row.depthMapStatus}</Badge>
                        : "\u2014"}
                      <small>{row.depthMapExists ? datasetLabels.sidecarOk : row.depthMapPath ? datasetLabels.sidecarMissing : ""}</small>
                    </TableCell>
                    <TableCell>
                      <div className="dataset-row-actions">
                        <Button type="button" variant="secondary" size="icon-sm" title={row.exists ? datasetLabels.openViewer : datasetLabels.fileMissing} aria-label={`${datasetLabels.openViewer} ${datasetRowName(row)}`} onPointerEnter={row.exists ? onPreloadPanoramaViewer : undefined} onFocus={row.exists ? onPreloadPanoramaViewer : undefined} onClick={() => openDatasetPanorama(row)} disabled={!row.exists}>
                          <Eye size={15} />
                        </Button>
                        <Button type="button" variant="ghost" size="icon-sm" title={datasetLabels.openContainingFolder} aria-label={`${datasetLabels.openContainingFolder} ${datasetRowName(row)}`} onClick={() => { void openDatasetPath(row.exists ? row.absolutePath : datasetBrowser.outputDir); }} disabled={(!row.absolutePath && !datasetBrowser.outputDir) || !isTauri()}>
                          <FolderOpen size={15} />
                        </Button>
                        <Button type="button" variant="ghost" size="icon-sm" title={datasetLabels.copyPanoid} aria-label={`${datasetLabels.copyPanoid} ${datasetRowName(row)}`} onClick={() => { void copyText(row.panoid, datasetLabels.panoidCopied, datasetLabels.copyPanoid); }} disabled={!row.panoid}>
                          <Copy size={15} />
                        </Button>
                        <Button type="button" variant="ghost" size="icon-sm" title={datasetLabels.copyPath} aria-label={`${datasetLabels.copyPath} ${datasetRowName(row)}`} onClick={() => { void copyText(row.absolutePath, datasetLabels.pathCopied, datasetLabels.copyPath); }} disabled={!row.absolutePath}>
                          <FileText size={15} />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <div className="dataset-pagination">
            <span>
              {formatTemplate(datasetLabels.pageSummary, {
                page: datasetBrowser.page.toLocaleString(),
                pageCount: datasetBrowser.pageCount.toLocaleString(),
                filtered: datasetBrowser.filteredRows.toLocaleString(),
                total: datasetBrowser.totalRows.toLocaleString(),
              })}
            </span>
            <div>
              <Button type="button" variant="outline" onClick={() => setDatasetPage(Math.max(1, datasetBrowser.page - 1))} disabled={datasetBusy || datasetBrowser.page <= 1}>
                <ChevronLeft size={16} /> {commonLabels.previous}
              </Button>
              <Button type="button" variant="outline" onClick={() => setDatasetPage(Math.min(datasetBrowser.pageCount, datasetBrowser.page + 1))} disabled={datasetBusy || datasetBrowser.page >= datasetBrowser.pageCount}>
                {commonLabels.next} <ChevronRight size={16} />
              </Button>
            </div>
          </div>
        </>
      ) : null}
      </CardContent>
    </Card>
  );
});
