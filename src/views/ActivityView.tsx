import { LiveCount } from "./LiveCount";
import {
  Activity,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Copy,
  Database,
  FileCheck2,
  FileDown,
  FileJson,
  FolderOpen,
  Globe2,
  ImageIcon,
  ListChecks,
  LoaderCircle,
  MapPinned,
  MonitorUp,
  Pause,
  Play,
  Pencil,
  RefreshCcw,
  Square,
  CircleDot,
  Trash2,
} from "lucide-react";
import { convertFileSrc, invoke, isTauri } from "../lib/invoke";
import { exportRuntimeDiagnostics } from "../lib/diagnosticInvoke";
import { RuntimeDiagnosticsPanel } from "../components/RuntimeDiagnosticsPanel";
import { useEffect, useId, useRef, useState, useSyncExternalStore, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { openActivityDataset, type ActivityDatasetState } from "../stores/activityDataset";
import { ActivityDatasetView } from "./ActivityDatasetView";
import {
  buildActivityDiagnosticsRequest,
  buildActivityDiagnosticsSummary,
  type ActivityDiagnosticsContext,
  type ActivityDiagnosticsInput,
} from "./activityDiagnostics";
import { calculateDownloadProgress, type DownloadRuntimeStore, type JobSnapshot, type JobStageProgress } from "../models/downloadSnapshot";
import type { I18nResource } from "../i18n";
import { isFollowedTaskActive, followedTaskStore, type FollowedTask } from "../lib/followedTasks";
import { agentFollowedTaskProgress, startAgentFollowedTaskPolling } from "../lib/agentFollowedTaskPolling";
import { syncAgentFollowedTasks } from "../lib/agentFollowedTask";
import { HelpTip } from "./SessionIndicators";
import type { AgentSession } from "../lib/agentChat";
import { useStickyPreviewImage, useThrottledPreviewDataUrl } from "../lib/previewLoading";
import { BusyIcon } from "../components/feedback/LoadingStates";
import { isBuiltInProfileId } from "../lib/profiles";
import { presentRecentTask } from "../stores/recentTaskPresentation";
import type { RecentTaskProfileSummary } from "../stores/recentTasks";
import type { RecentTasksStore } from "../stores/recentTasksStore";
import { useToast } from "../controllers/toastContext";
import { copyOrShowText } from "../lib/manualCopy";
import { showInFolder } from "../lib/showInFolder";
import { compactPath, formatBytes, formatDateTime, formatSpeed, formatTemplate } from "../lib/uiFormatters";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemFooter, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item";
import { Progress } from "@/components/ui/progress";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import "./ActivityView.css";

export type VerificationReport = {
  schemaVersion: number;
  checked: number;
  valid: number;
  missing: number;
  corrupt: number;
  dimensionMismatch: number;
  nearBlank: number;
  exportedPath?: string | null;
};

export type ActivityOperationsState = {
  verificationBusy: boolean;
  verificationReport: VerificationReport | null;
  diagnosticsBusy: boolean;
  diagnosticsExportPath: string;
};

type TaskCard = {
  id: string;
  kind: "image" | "area";
  title: ReactNode;
  state: string;
  progress: number;
  done: boolean;
  hasFailures: boolean;
  description?: ReactNode;
  metrics: { label: string; value: ReactNode; warning?: boolean }[];
  stages?: JobStageProgress[];
  footer: ReactNode;
  actions?: ReactNode;
};

type RunStatusLabels = I18nResource["runStatus"];
type AreaActivityLabels = I18nResource["areaActivity"];
type NavigationLabels = I18nResource["navigation"];
type PanoramaViewerLabels = I18nResource["panoramaViewer"];
type DepthPreviewLabels = I18nResource["depthPreview"];
type VerificationLabels = I18nResource["verification"];
type DiagnosticsLabels = I18nResource["diagnostics"];
type DatasetLabels = I18nResource["datasetBrowser"];
type CommonLabels = I18nResource["common"];
type PreferencesLabels = I18nResource["preferences"];

const activityCopy = {
  en: {
    tasks: "Tasks", verify: "Verify output", diagnostics: "Diagnostics",
    details: "Troubleshoot and view diagnostics",
    restoredCompleted: "Previously completed",
    runCompleted: "Processed this time",
    runSuccess: "Downloaded this time",
    removed: "Removed “{name}” from recent tasks",
    restored: "Restored to recent tasks",
  },
  zh: {
    tasks: "任务", verify: "输出验证", diagnostics: "诊断",
    details: "排障与查看详细诊断",
    restoredCompleted: "历史已完成",
    runCompleted: "本次已处理",
    runSuccess: "本次新增",
    removed: "已从最近任务中移除“{name}”",
    restored: "已恢复到最近任务",
  },
  ja: {
    tasks: "タスク", verify: "出力検証", diagnostics: "診断",
    details: "トラブルシューティングと診断の詳細",
    restoredCompleted: "前回までの完了数",
    runCompleted: "今回の処理数",
    runSuccess: "今回の取得数",
    removed: "最近のタスクから「{name}」を外しました",
    restored: "最近のタスクに戻しました",
  },
  es: {
    tasks: "Tareas", verify: "Verificar archivos", diagnostics: "Diagnóstico",
    details: "Solucionar problemas y ver diagnósticos",
    restoredCompleted: "Completadas anteriormente",
    runCompleted: "Procesadas esta vez",
    runSuccess: "Descargadas esta vez",
    removed: "Se quitó «{name}» de las tareas recientes",
    restored: "Restaurada en las tareas recientes",
  },
};

type ActivityCopy = typeof activityCopy.en;

export type ActivityViewProps = {
  runtimeStore: DownloadRuntimeStore;
  activeJobId: string | null;
  busy: boolean;
  runProfiles: Record<string, RecentTaskProfileSummary>;
  recentTasksStore: RecentTasksStore;
  message: string;
  defaultPanoramaViewerOpen: boolean;
  activityOperations: ActivityOperationsState;
  onSetActivityOperations: Dispatch<SetStateAction<ActivityOperationsState>>;
  diagnosticsContext: ActivityDiagnosticsContext;
  serviceBusy: boolean;
  serviceStateLabel: string;
  activityDataset: ActivityDatasetState;
  runStatusLabels: RunStatusLabels;
  areaActivityLabels: AreaActivityLabels;
  navLabels: NavigationLabels;
  panoramaViewerLabels: PanoramaViewerLabels;
  depthPreviewLabels: DepthPreviewLabels;
  verificationLabels: VerificationLabels;
  diagnosticsLabels: DiagnosticsLabels;
  datasetLabels: DatasetLabels;
  commonLabels: CommonLabels;
  preferencesLabels: PreferencesLabels;
  onRetryFailed: (categories: string[]) => void;
  onSetActivityDataset: Dispatch<SetStateAction<ActivityDatasetState>>;
  onCancelJob: () => void;
  onSetJobPaused?: (paused: boolean) => Promise<void>;
  onOpenArea: () => void;
  onOpenPanoramaPreview: () => void;
  onPreloadPanoramaViewer: () => void;
  onRefreshService: () => void;
  onOpenDatasetPanorama: (path: string) => void;
  onShowToast: (tone: "success" | "warning" | "error" | "info", title: string, description?: string) => void;
  onShowError: (error: unknown) => void;
  onLocalizeError: (error: unknown) => Promise<string>;
  initialPanel?: "tasks" | "diagnostics";
};

function formatRecentError(line: string): { head: string; tail: string; full: string } {
  const urlMatch = line.match(/^(.*?) for url \((https?:\/\/[^)\s]+)\)$/);
  if (!urlMatch) return { head: line, tail: "", full: line };
  let short = urlMatch[2];
  try {
    const parsed = new URL(short);
    parsed.searchParams.delete("pb");
    short = parsed.toString();
  } catch {
    // Preserve the raw URL when it cannot be parsed.
  }
  if (short.length > 90) short = `${short.slice(0, 90)}\u2026`;
  return { head: urlMatch[1], tail: short, full: line };
}

function renderTaskCard(card: TaskCard, runStatusLabels: RunStatusLabels) {
  return (
    <Card variant="flat" className="task-card" data-kind={card.kind} size="sm" key={card.id}>
      <CardHeader className="task-card-head">
        <div className="activity-job-heading">
          <CardTitle className="task-card-title">{card.title}</CardTitle>
          <span className="activity-job-state" data-warning={card.hasFailures}>{card.state}</span>
        </div>
        <div className="activity-job-actions">
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="ghost" size="sm">{runStatusLabels.moreDetails}<ChevronDown aria-hidden="true" /></Button>
            </PopoverTrigger>
            <PopoverContent align="end" collisionPadding={12} className="activity-task-popover" aria-label={runStatusLabels.moreDetails}>
              {card.footer}
            </PopoverContent>
          </Popover>
          {card.actions}
        </div>
      </CardHeader>
      <CardContent className="task-card-content">
      {!card.done && <div className="progress-row">
        <Progress value={card.progress} className="task-card-progress" aria-label={typeof card.title === "string" ? card.title : runStatusLabels.downloadStatus} />
        <strong>{card.progress.toFixed(0)}%</strong>
      </div>}
      <ItemGroup className="metrics">
        {card.metrics.map(metric => (
          <Item className="metric" size="xs" key={metric.label} data-warning={metric.warning}>
            <ItemContent><ItemTitle>{metric.label}</ItemTitle><ItemDescription>{metric.value}</ItemDescription></ItemContent>
          </Item>
        ))}
        {card.description && <CardDescription className="task-card-description">{card.description}</CardDescription>}
      </ItemGroup>
      {card.stages?.length ? (
        <div className="stage-stepper">
          {card.stages.map((stage) => {
            const stageProgress = stage.total > 0 ? Math.min(100, ((stage.completed + stage.failed) / stage.total) * 100) : 0;
            return (
              <Item className="stage-step" size="xs" data-state={stage.state} key={`${card.id}-${stage.key}`}>
                <ItemContent><ItemTitle>{stage.label}</ItemTitle><ItemDescription>{stage.completed.toLocaleString()} / {stage.total.toLocaleString()}</ItemDescription>
                <Progress className="stage-track" value={stageProgress} aria-label={stage.label} />
                {stage.failed ? <Badge variant="destructive">{formatTemplate(runStatusLabels.stageFailedCount, { count: stage.failed.toLocaleString() })}</Badge> : null}</ItemContent>
              </Item>
            );
          })}
        </div>
      ) : null}
      </CardContent>
    </Card>
  );
}

function formatRunProfileName(profile: RecentTaskProfileSummary, preferencesLabels: PreferencesLabels) {
  return isBuiltInProfileId(profile.id)
    ? preferencesLabels.builtInProfiles[profile.id].label
    : profile.id === "custom" ? preferencesLabels.customProfile : profile.name;
}

type ActivityAreaTaskProps = {
  runtimeStore: DownloadRuntimeStore;
  recentTasksStore: RecentTasksStore;
  runStatusLabels: RunStatusLabels;
  areaActivityLabels: AreaActivityLabels;
  navLabels: NavigationLabels;
  commonLabels: CommonLabels;
  onOpenArea: () => void;
};

function ActivityAreaTask({
  runtimeStore,
  recentTasksStore,
  runStatusLabels,
  areaActivityLabels,
  navLabels,
  commonLabels,
  onOpenArea,
}: ActivityAreaTaskProps) {
  const hasImageTask = useSyncExternalStore(
    runtimeStore.subscribe,
    runtimeStore.getHasSnapshot,
  );
  const areaActivity = useSyncExternalStore(
    recentTasksStore.subscribe,
    recentTasksStore.getAreaActivitySnapshot,
  );
  if (!areaActivity) {
    if (hasImageTask) return null;
    return (
      <Item className="activity-empty"><CircleDot size={18} /><ItemContent><ItemTitle>{runStatusLabels.waitingForRun}</ItemTitle><ItemDescription>{runStatusLabels.waitingForRunDescription}</ItemDescription></ItemContent></Item>
    );
  }

  const progress = areaActivity.totalLocations
    ? Math.min(100, (areaActivity.checkedLocations / areaActivity.totalLocations) * 100)
    : 0;
  const stateLabel = runStatusLabels.states[areaActivity.state as keyof typeof runStatusLabels.states]
    ?? areaActivity.state
    ?? commonLabels.idle;
  return renderTaskCard({
    id: areaActivity.jobId,
    kind: "area",
    title: areaActivityLabels.title,
    state: stateLabel,
    done: areaActivity.state === "completed" || areaActivity.state === "completed_with_errors",
    hasFailures: areaActivity.errorCount > 0,
    progress,
    metrics: [
      { label: areaActivityLabels.checked, value: `${areaActivity.checkedLocations.toLocaleString()} / ${areaActivity.totalLocations.toLocaleString()}` },
      { label: areaActivityLabels.unique, value: areaActivity.uniquePanoIds.toLocaleString() },
      { label: areaActivityLabels.errors, value: areaActivity.errorCount.toLocaleString(), warning: areaActivity.errorCount > 0 },
      ...(areaActivity.requestsPerSecond > 0 ? [{ label: areaActivityLabels.rate, value: areaActivity.requestsPerSecond.toLocaleString(undefined, { maximumFractionDigits: 1 }) }] : []),
    ],
    footer: (
      <div className="job-footer">
        <span>{areaActivityLabels.description}</span>
        <span>{areaActivity.stage}</span>
        {areaActivity.outputPath ? <span>{areaActivityLabels.output}: <code>{areaActivity.outputPath}</code></span> : null}
      </div>
    ),
    actions: (
      <div className="control-row task-actions">
        <Button type="button" variant="outline" onClick={onOpenArea}>
          <MapPinned size={16} /> {navLabels.area}
        </Button>
      </div>
    ),
  }, runStatusLabels);
}

type ActivityRecentRunsProps = {
  recentTasksStore: RecentTasksStore;
  runStatusLabels: RunStatusLabels;
  areaActivityLabels: AreaActivityLabels;
  datasetLabels: DatasetLabels;
  commonLabels: CommonLabels;
  preferencesLabels: PreferencesLabels;
  copy: ActivityCopy;
  onOpenDataset: (manifestPath?: string | null) => void;
};

const RECENT_RUNS_PAGE_SIZE = 5;

function ActivityRecentRuns({
  recentTasksStore,
  runStatusLabels,
  areaActivityLabels,
  datasetLabels,
  commonLabels,
  preferencesLabels,
  copy,
  onOpenDataset,
}: ActivityRecentRunsProps) {
  const recentTasks = useSyncExternalStore(
    recentTasksStore.subscribe,
    recentTasksStore.getRecentTasksSnapshot,
  );
  const [requestedPage, setRequestedPage] = useState(1);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const toast = useToast();
  const focusRef = useRef<{
    opener: HTMLButtonElement | null;
    nextTaskId: string | null;
    removed: boolean;
    restoreDetails: boolean;
  }>({ opener: null, nextTaskId: null, removed: false, restoreDetails: false });
  const headingRef = useRef<HTMLSpanElement>(null);
  const detailRemoveRef = useRef<HTMLButtonElement>(null);
  const taskButtonsRef = useRef(new Map<string, HTMLButtonElement>());
  const labels = {
    imageTitle: runStatusLabels.downloadStatus,
    areaTitle: areaActivityLabels.title,
    states: runStatusLabels.states,
    completedWithFailures: runStatusLabels.completedWithFailures,
    total: runStatusLabels.total,
    success: runStatusLabels.success,
    failed: runStatusLabels.failed,
    written: runStatusLabels.written,
    checked: areaActivityLabels.checked,
    unique: areaActivityLabels.unique,
    errors: areaActivityLabels.errors,
  };
  const pageCount = Math.max(1, Math.ceil(recentTasks.length / RECENT_RUNS_PAGE_SIZE));
  const page = Math.min(requestedPage, pageCount);
  const pageTasks = recentTasks.slice(
    (page - 1) * RECENT_RUNS_PAGE_SIZE,
    page * RECENT_RUNS_PAGE_SIZE,
  );
  const selectedTask = selectedTaskId
    ? recentTasks.find((task) => task.id === selectedTaskId) ?? null
    : null;
  const selectedPresentation = selectedTask ? presentRecentTask(selectedTask, labels) : null;

  function commitRename(taskId: string, rawName: string) {
    recentTasksStore.renameTask(taskId, rawName);
  }

  function deleteTask(taskId: string) {
    const currentTasks = recentTasksStore.getRecentTasksSnapshot();
    const removedIndex = currentTasks.findIndex((task) => task.id === taskId);
    const remainingTasks = currentTasks.filter((task) => task.id !== taskId);
    const nextIndex = Math.min(
      removedIndex < 0 ? (page - 1) * RECENT_RUNS_PAGE_SIZE : removedIndex,
      remainingTasks.length - 1,
    );
    focusRef.current.removed = true;
    focusRef.current.nextTaskId = remainingTasks[nextIndex]?.id ?? null;
    setRequestedPage(Math.max(1, Math.floor(nextIndex / RECENT_RUNS_PAGE_SIZE) + 1));
    if (selectedTaskId === taskId) setSelectedTaskId(null);
    recentTasksStore.removeTask(taskId);
  }

  /** Removing a run only drops its record (files stay on disk), so it happens at once and offers Undo. */
  function requestRemoval(taskId: string, title: string, opener: HTMLButtonElement, fromDetails = false) {
    const currentTasks = recentTasksStore.getRecentTasksSnapshot();
    const index = currentTasks.findIndex((task) => task.id === taskId);
    const removed = currentTasks[index];
    focusRef.current = { opener, nextTaskId: null, removed: false, restoreDetails: false };
    deleteTask(taskId);
    // From the details Dialog, its close handler moves focus once the Dialog releases it.
    if (!fromDetails) window.requestAnimationFrame(focusHistory);
    if (!removed) return;
    toast.showActionToast({
      title: formatTemplate(copy.removed, { name: title }),
      action: {
        label: commonLabels.undo,
        doneTitle: copy.restored,
        onAction: () => { recentTasksStore.restoreTask(removed, index); },
      },
    });
  }

  function focusHistory() {
    const { opener, nextTaskId, removed } = focusRef.current;
    const target = (removed && nextTaskId ? taskButtonsRef.current.get(nextTaskId) : null)
      ?? (!removed && opener?.isConnected ? opener : null)
      ?? taskButtonsRef.current.values().next().value
      ?? headingRef.current;
    target?.focus();
  }

  return (
    <Card className="recent-runs activity-recent-runs" data-empty={recentTasks.length === 0} variant="flat" size="sm">
      <CardHeader><CardTitle role="heading" aria-level={2}><span className="flex items-center gap-2" ref={headingRef} tabIndex={-1}><ListChecks size={16} /> {runStatusLabels.recentRuns}{recentTasks.length > 0 && <span className="recent-run-count">{recentTasks.length}</span>}</span></CardTitle></CardHeader>
      <CardContent className="recent-runs-content">
      {recentTasks.length ? (
        <>
          <div className="recent-run-list">
            {pageTasks.map((task) => {
              const presentation = presentRecentTask(task, labels);
              const finished = task.schemaVersion === 2 && ["completed", "completed_with_errors"].includes(task.stateKey);
              const partial = finished && task.kind === "image" && task.statistics.failed > 0;
              return (
                <Item className="recent-run" size="sm" key={task.id}>
                  <Button
                    type="button"
                    variant="ghost"
                    className="recent-run-open-button"
                    ref={(element) => {
                      if (element) taskButtonsRef.current.set(task.id, element);
                      else taskButtonsRef.current.delete(task.id);
                    }}
                    aria-label={`${runStatusLabels.viewDetails}: ${presentation.title}`}
                    onClick={(event) => {
                      focusRef.current = { opener: event.currentTarget, nextTaskId: null, removed: false, restoreDetails: false };
                      setSelectedTaskId(task.id);
                    }}
                  >
                    <span className="recent-run-primary">
                      <strong>{presentation.title}</strong>
                      <span title={task.outputPath || undefined}>{formatDateTime(task.startedAtMillis)}</span>
                    </span>
                  </Button>
                  <div className="recent-run-status">
                    <span className="activity-job-state" data-warning={partial}>{presentation.state}</span>
                    {!finished && <div className="recent-run-progress">
                      <Progress value={task.progress} aria-label={presentation.title} />
                      <span>{task.progress.toFixed(0)}%</span>
                    </div>}
                  </div>
                  <div className="recent-run-meta">
                    <span className="recent-run-rename-open">
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        title={`${runStatusLabels.renameRun}: ${presentation.title}`}
                        aria-label={`${runStatusLabels.renameRun}: ${presentation.title}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          focusRef.current = { opener: event.currentTarget, nextTaskId: null, removed: false, restoreDetails: false };
                          setSelectedTaskId(task.id);
                        }}
                      >
                        <Pencil size={14} />
                      </Button>
                    </span>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      className="recent-run-delete"
                      title={`${runStatusLabels.deleteRun}: ${presentation.title}`}
                      aria-label={`${runStatusLabels.deleteRun}: ${presentation.title}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        requestRemoval(task.id, presentation.title, event.currentTarget);
                      }}
                    >
                      <Trash2 size={14} />
                    </Button>
                  </div>
                </Item>
              );
            })}
          </div>
          {pageCount > 1 && <div className="recent-run-pagination">
            <span>{formatTemplate(runStatusLabels.pageSummary, {
              page,
              pages: pageCount,
              count: recentTasks.length,
            })}</span>
            <div>
              <Button
                type="button"
                size="icon-sm"
                variant="outline"
                title={commonLabels.previous}
                aria-label={commonLabels.previous}
                disabled={page <= 1}
                onClick={() => setRequestedPage(Math.max(1, page - 1))}
              >
                <ChevronLeft size={15} />
              </Button>
              <Button
                type="button"
                size="icon-sm"
                variant="outline"
                title={commonLabels.next}
                aria-label={commonLabels.next}
                disabled={page >= pageCount}
                onClick={() => setRequestedPage(Math.min(pageCount, page + 1))}
              >
                <ChevronRight size={15} />
              </Button>
            </div>
          </div>}
        </>
      ) : (
        <p>{runStatusLabels.noRecentRuns}</p>
      )}
      </CardContent>
      <Dialog open={Boolean(selectedTask)} onOpenChange={(open) => { if (!open) setSelectedTaskId(null); }}>
        {selectedTask && selectedPresentation ? (
          <DialogContent
            className="recent-run-dialog"
            onOpenAutoFocus={(event) => {
              if (focusRef.current.restoreDetails) {
                event.preventDefault();
                focusRef.current.restoreDetails = false;
                detailRemoveRef.current?.focus();
              }
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              focusHistory();
            }}
          >
            <DialogHeader>
              <DialogTitle>{selectedPresentation.title}</DialogTitle>
              <DialogDescription>{selectedPresentation.state} {"\u00b7"} {selectedTask.progress.toFixed(0)}%</DialogDescription>
            </DialogHeader>
            <dl className="recent-run-details">
              <div><dt>{runStatusLabels.started}</dt><dd>{formatDateTime(selectedTask.startedAtMillis)}</dd></div>
              <div><dt>{runStatusLabels.updated}</dt><dd>{formatDateTime(selectedTask.updatedAtMillis)}</dd></div>
              <div className="recent-run-detail-wide"><dt>{runStatusLabels.outputPath}</dt><dd>{selectedTask.outputPath || "\u2014"}</dd></div>
              {selectedTask.manifestPath ? (
                <div className="recent-run-detail-wide"><dt>{runStatusLabels.manifestPath}</dt><dd>{selectedTask.manifestPath}</dd></div>
              ) : null}
              {selectedTask.profile ? (
                <div className="recent-run-detail-wide">
                  <dt>{runStatusLabels.profile}</dt>
                  <dd>
                    {formatRunProfileName(selectedTask.profile, preferencesLabels)} {"\u00b7"} Z{selectedTask.profile.settings.zoom}
                    {" \u00b7 "}{formatTemplate(preferencesLabels.workersCount, { n: selectedTask.profile.settings.workers })}
                    {" \u00b7 "}JPEG {selectedTask.profile.settings.jpegQuality}
                  </dd>
                </div>
              ) : null}
              {selectedPresentation.metrics.map((metric) => (
                <div key={`${selectedTask.id}-detail-${metric.label}`}><dt>{metric.label}</dt><dd>{metric.value}</dd></div>
              ))}
            </dl>
            <form
              className="recent-run-rename"
              onSubmit={(event) => {
                event.preventDefault();
                commitRename(selectedTask.id, String(new FormData(event.currentTarget).get("taskName") ?? ""));
              }}
            >
              <Input
                key={`${selectedTask.id}:${selectedTask.name ?? ""}`}
                name="taskName"
                defaultValue={selectedTask.name ?? ""}
                placeholder={runStatusLabels.renamePlaceholder}
                aria-label={`${runStatusLabels.renameRun}: ${selectedPresentation.title}`}
              />
              <Button type="submit" variant="outline" aria-label={`${runStatusLabels.renameSave}: ${selectedPresentation.title}`}>
                <Check size={14} /> {runStatusLabels.renameSave}
              </Button>
            </form>
            <div className="recent-run-dialog-actions">
              {selectedTask.manifestPath ? (
                <Button type="button" variant="secondary" onClick={() => onOpenDataset(selectedTask.manifestPath)}>
                  <Database size={14} /> {datasetLabels.openDataset}
                </Button>
              ) : null}
              <Button
                ref={detailRemoveRef}
                type="button"
                variant="ghost"
                className="recent-run-dialog-delete"
                aria-label={`${runStatusLabels.deleteRun}: ${selectedPresentation.title}`}
                onClick={(event) => requestRemoval(selectedTask.id, selectedPresentation.title, event.currentTarget, true)}
              >
                <Trash2 size={14} /> {runStatusLabels.deleteRun}
              </Button>
            </div>
          </DialogContent>
        ) : null}
      </Dialog>
    </Card>
  );
}

function ActivityRecentTaskCount({ recentTasksStore }: { recentTasksStore: RecentTasksStore }) {
  return useSyncExternalStore(
    recentTasksStore.subscribe,
    recentTasksStore.getRecentTaskCountSnapshot,
  ).toLocaleString();
}

function ActivityDownloadRate({
  runtimeStore,
  runStatusLabels,
}: {
  runtimeStore: DownloadRuntimeStore;
  runStatusLabels: RunStatusLabels;
}) {
  const snapshot = useSyncExternalStore(runtimeStore.subscribe, runtimeStore.getSnapshot);
  if (!snapshot) return null;
  return (
    <span className="status-rate" title={runStatusLabels.statusDescription}>
      {formatTemplate(runStatusLabels.imagesPerMinute, { speed: formatSpeed(snapshot.bytesPerSecond), rate: snapshot.imagesPerMinute.toFixed(1) })}
    </span>
  );
}

// Subscribe to the displayed name only. Renaming an entry updates the header without
// subscribing the entire activity page to every history change.
function ActivityDownloadName({ recentTasksStore, id, fallback }: { recentTasksStore: RecentTasksStore; id: string; fallback: string }) {
  const name = useSyncExternalStore(recentTasksStore.subscribe, () => recentTasksStore.getRecentTasksSnapshot().find(task => task.id === id)?.name);
  return <>{name?.trim() || fallback}</>;
}

type ActivityDownloadTaskProps = {
  recentTasksStore: RecentTasksStore;
  runtimeStore: DownloadRuntimeStore;
  activeJobId: string | null;
  busy: boolean;
  runProfiles: Record<string, RecentTaskProfileSummary>;
  message: string;
  runStatusLabels: RunStatusLabels;
  preferencesLabels: PreferencesLabels;
  commonLabels: CommonLabels;
  onRetryFailed: (categories: string[]) => void;
  onCancelJob: () => void;
  onSetJobPaused?: (paused: boolean) => Promise<void>;
  onShowError: (error: unknown) => void;
  language: string;
  onOpenDataset: (manifestPath?: string | null) => void;
};

function ActivityDownloadTask({
  recentTasksStore,
  runtimeStore,
  activeJobId,
  busy,
  runProfiles,
  message,
  runStatusLabels,
  preferencesLabels,
  commonLabels,
  onRetryFailed,
  onCancelJob,
  onSetJobPaused,
  onShowError,
  language,
  onOpenDataset,
}: ActivityDownloadTaskProps) {
  const snapshot = useSyncExternalStore(runtimeStore.subscribe, runtimeStore.getSnapshot);
  const [retryCategories, setRetryCategories] = useState<string[]>([]);
  const [expandedError, setExpandedError] = useState<string | null>(null);
  const [controlling, setControlling] = useState(false);
  const controllingRef = useRef(false);
  const retryLabelId = useId();
  const toast = useToast();

  async function copyFailure(text: string) {
    if (await copyOrShowText(text, runStatusLabels.copyFailure)) toast.showToast("success", commonLabels.copied);
  }

  if (!snapshot) return null;

  const isCancellingDownload = snapshot.state === "cancelling";
  const paused = ["pausing", "paused"].includes(snapshot.state);
  const resumable = ["queued", "running", "pausing", "paused"].includes(snapshot.state);
  const pauseLabel = language === "zh" ? paused ? "继续下载" : "暂停下载"
    : language === "ja" ? paused ? "ダウンロードを再開" : "一時停止"
      : language === "es" ? paused ? "Continuar descarga" : "Pausar descarga"
        : paused ? "Resume download" : "Pause download";
  const progress = calculateDownloadProgress(snapshot);
  const jobState = runStatusLabels.states[snapshot.state as keyof typeof runStatusLabels.states] ?? snapshot.state;
  const imageTaskProfile = runProfiles[snapshot.id];
  const resumeLabels = activityCopy[language as keyof typeof activityCopy] || activityCopy.en;
  const retryCategoryOptions = [
    { key: "metadata_error", label: runStatusLabels.retryCategories.metadata_error },
    { key: "no_metadata", label: runStatusLabels.retryCategories.no_metadata },
    { key: "no_streetview", label: runStatusLabels.retryCategories.no_streetview },
    { key: "tile_error", label: runStatusLabels.retryCategories.tile_error },
    { key: "download_error", label: runStatusLabels.retryCategories.download_error },
    { key: "integrity_error", label: runStatusLabels.retryCategories.integrity_error },
  ];

  const done = snapshot.state === "completed" || snapshot.state === "completed_with_errors";
  const canRetry = Boolean(snapshot.failedListPath || snapshot.failedRetryPath);
  const imageTaskCard: TaskCard = {
    id: snapshot.id,
    kind: "image",
    title: <ActivityDownloadName recentTasksStore={recentTasksStore} id={snapshot.id} fallback={runStatusLabels.downloadStatus} />,
    description: snapshot.state === "running" ? <ActivityDownloadRate runtimeStore={runtimeStore} runStatusLabels={runStatusLabels} /> : null,
    state: done && snapshot.failed > 0 ? runStatusLabels.completedWithFailures : jobState,
    done,
    hasFailures: snapshot.failed > 0 || snapshot.state === "failed" || snapshot.state === "completed_with_errors",
    progress,
    metrics: [
      { label: done ? runStatusLabels.total : runStatusLabels.completed, value: done ? <LiveCount value={snapshot.total} /> : <><LiveCount value={snapshot.completed} /> / {snapshot.total.toLocaleString()}</> },
      { label: runStatusLabels.success, value: <LiveCount value={snapshot.success} /> },
      ...(snapshot.restoredCompleted > 0 ? [
        { label: resumeLabels.restoredCompleted, value: <LiveCount value={snapshot.restoredCompleted} /> },
        { label: resumeLabels.runCompleted, value: <LiveCount value={snapshot.runCompleted} /> },
        { label: resumeLabels.runSuccess, value: <LiveCount value={snapshot.runSuccess} /> },
      ] : []),
      { label: runStatusLabels.failed, value: <LiveCount value={snapshot.failed} />, warning: snapshot.failed > 0 },
      { label: runStatusLabels.written, value: formatBytes(snapshot.bytesWritten) },
    ],
    stages: snapshot.stageProgress,
    footer: (
      <div className="job-footer">
        {snapshot.startedAtMillis > 0 && <span>{runStatusLabels.started} {formatDateTime(snapshot.startedAtMillis)}</span>}
        {snapshot.outputDir && <span>{runStatusLabels.outputPath} <code>{snapshot.outputDir}</code></span>}
        {imageTaskProfile ? <span>{runStatusLabels.profile}: <strong>{formatRunProfileName(imageTaskProfile, preferencesLabels)}</strong></span> : null}
        {snapshot.manifestPath && <span>{runStatusLabels.manifest} <code>{snapshot.manifestPath}</code></span>}
        {canRetry && <span>{runStatusLabels.failedList} <code>{snapshot.failedListPath || snapshot.failedRetryPath}</code></span>}
        {snapshot.lastCancelCheckMillis ? <span>{runStatusLabels.lastStopCheck}: <strong>{formatDateTime(snapshot.lastCancelCheckMillis)}</strong></span> : null}
      </div>
    ),
    actions: (
      <div className="control-row task-actions">
        {canRetry && <Popover>
          <PopoverTrigger asChild>
            <Button type="button" disabled={busy} variant="outline"><RefreshCcw />{runStatusLabels.retryFailed}<ChevronDown /></Button>
          </PopoverTrigger>
          <PopoverContent align="end" collisionPadding={12} className="activity-task-popover retry-filter" aria-labelledby={retryLabelId}>
            <span id={retryLabelId} className="retry-filter-label">{runStatusLabels.retryCategoriesLabel}</span>
            <ToggleGroup className="retry-filter-row" type="multiple" aria-labelledby={retryLabelId} value={retryCategories} onValueChange={setRetryCategories}>
              {retryCategoryOptions.map(option => (
                <ToggleGroupItem key={option.key} value={option.key}>{option.label}</ToggleGroupItem>
              ))}
            </ToggleGroup>
            <PopoverClose asChild>
              <Button type="button" disabled={busy} onClick={() => onRetryFailed(retryCategories)}>{runStatusLabels.retryFailed}</Button>
            </PopoverClose>
          </PopoverContent>
        </Popover>}
        {snapshot.manifestPath && <Button onClick={() => onOpenDataset(snapshot.manifestPath)} variant="outline"><Database size={16} /> {runStatusLabels.browseDataset}</Button>}
        {(resumable || isCancellingDownload) && <Button
          onClick={onCancelJob}
          disabled={!snapshot.id || controlling || isCancellingDownload}
          variant="outline"
        >
          <Square size={16} /> {isCancellingDownload ? runStatusLabels.stopping : runStatusLabels.stop}
        </Button>}
        {onSetJobPaused && resumable && <Button variant="default"
          disabled={controlling} onClick={async () => {
          if (controllingRef.current) return;
          controllingRef.current = true; setControlling(true);
          try { await onSetJobPaused(!paused); } catch (error) { onShowError(error); }
          finally { controllingRef.current = false; setControlling(false); }
        }}><BusyIcon busy={controlling}>{paused ? <Play size={16} /> : <Pause size={16} />}</BusyIcon>{pauseLabel}</Button>}
      </div>
    ),
  };

  return (
    <>
      {renderTaskCard(imageTaskCard, runStatusLabels)}
      <div role="status">{message ? <Item className="activity-message" variant="muted"><ItemContent><ItemDescription>{message}</ItemDescription></ItemContent></Item> : null}</div>
      <div className="activity-download-errors" role={snapshot.recentErrors.length ? "region" : undefined}
        aria-label={snapshot.recentErrors.length ? runStatusLabels.recentFailures : undefined}>
        {snapshot.recentErrors.length > 0 && <div className="errors">
          <h3><Badge variant="destructive"><AlertTriangle data-icon="inline-start" /> {runStatusLabels.recentFailures}</Badge></h3>
          {snapshot.recentErrors.map((line) => {
            const parsed = formatRecentError(line);
            const expanded = expandedError === line;
            return (
              <Collapsible
                key={line}
                className="error-line"
                data-expanded={expanded}
                open={expanded}
                onOpenChange={(open) => setExpandedError(open ? line : null)}
              >
                <CollapsibleTrigger asChild>
                  <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="error-toggle"
                  aria-expanded={expanded}
                >
                  <ChevronRight size={13} className={expanded ? "error-chevron rotate" : "error-chevron"} />
                  <span className="error-head">{parsed.head}</span>
                  {parsed.tail ? <span className="error-url"> {"\u00b7"} {parsed.tail}</span> : null}
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <Item className="error-detail" variant="outline">
                    <ItemContent><code>{parsed.full}</code></ItemContent>
                    <ItemActions><Button type="button" size="sm" variant="ghost" className="error-copy" onClick={() => { void copyFailure(parsed.full); }}>
                      <Copy size={13} /> {commonLabels.copy}
                    </Button></ItemActions>
                  </Item>
                </CollapsibleContent>
              </Collapsible>
            );
          })}
        </div>}
      </div>
    </>
  );
}

type ActivityFollowedTasksProps = {
  language: string;
  runStatusLabels: RunStatusLabels;
  onShowToast: ActivityViewProps["onShowToast"];
  onShowError: (error: unknown) => void;
};

const agentFollowCopy = {
  zh: { title: "任务跟踪", banner: "Agent 发起的下载在显示的本机服务中执行。此处读取实时进度，取消会发送到该任务的服务。", badge: "Agent 发起 · 本机", stale: "进度暂未更新，保留上次快照", retry: "重新检查" },
  en: { title: "Tracked tasks", banner: "Agent downloads run on the local service shown below. Progress and cancellation use that task’s service.", badge: "Agent · Local service", stale: "Progress unavailable; showing the last snapshot", retry: "Check again" },
  es: { title: "Seguimiento de tareas", banner: "Las descargas del Agent se ejecutan en el servicio local indicado. El progreso y la cancelación usan ese servicio.", badge: "Agent · Servicio local", stale: "Sin actualización; se muestra la última instantánea", retry: "Comprobar de nuevo" },
  ja: { title: "タスクの追跡", banner: "Agent の取得は表示されたローカルサービスで実行します。進捗の確認とキャンセルにはそのサービスを使います。", badge: "Agent · ローカル", stale: "進捗を更新できません。前回の状態を表示中", retry: "再確認" },
};

const FOLLOWED_TASKS_PAGE_SIZE = 6;

function followedTaskHasErrors(task: FollowedTask) {
  return task.failed > 0 || ["completed_with_errors", "failed", "interrupted"].includes(task.state);
}

function FollowedTaskList({ tasks, renderTask, language, pageSummary }: {
  tasks: FollowedTask[];
  renderTask: (task: FollowedTask) => ReactNode;
  language: string;
  pageSummary: string;
}) {
  const [requestedPage, setRequestedPage] = useState(1);
  const pages = Math.ceil(tasks.length / FOLLOWED_TASKS_PAGE_SIZE);
  const page = Math.max(1, Math.min(requestedPage, pages));
  const offset = (page - 1) * FOLLOWED_TASKS_PAGE_SIZE;
  const previous = ({ zh: "上一页", en: "Previous page", es: "Página anterior", ja: "前のページ" })[language] ?? "Previous page";
  const next = ({ zh: "下一页", en: "Next page", es: "Página siguiente", ja: "次のページ" })[language] ?? "Next page";
  return <>
    <ul className="activity-followed-list">
      {tasks.slice(offset, offset + FOLLOWED_TASKS_PAGE_SIZE).map(task => <li key={task.id}>{renderTask(task)}</li>)}
    </ul>
    {pages > 1 && <div className="recent-run-pagination">
      <span role="status">{formatTemplate(pageSummary, { page, pages, count: tasks.length })}</span>
      <div>
        <Button type="button" variant="outline" size="icon-sm" aria-label={previous} title={previous} disabled={page === 1} onClick={() => setRequestedPage(page - 1)}>
          <ChevronLeft size={15} aria-hidden="true" />
        </Button>
        <Button type="button" variant="outline" size="icon-sm" aria-label={next} title={next} disabled={page === pages} onClick={() => setRequestedPage(page + 1)}>
          <ChevronRight size={15} aria-hidden="true" />
        </Button>
      </div>
    </div>}
  </>;
}

export function ActivityFollowedTasks({ language, runStatusLabels, onShowToast, onShowError }: ActivityFollowedTasksProps) {
  const followedTasks = useSyncExternalStore(followedTaskStore.subscribe, followedTaskStore.getSnapshot);
  const host = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [controlling, setControlling] = useState<Set<string>>(new Set());
  const controlPending = useRef(new Set<string>());
  const actionText = (zh: string, en: string, es: string, ja: string) => ({ zh, en, es, ja }[language] ?? en);
  const trackedTasks = followedTasks.filter(isFollowedTaskActive);
  const archivedTasks = followedTasks.filter(task => !isFollowedTaskActive(task));
  const errorTasks = archivedTasks.filter(followedTaskHasErrors).length;
  const activeAgentTasks = followedTasks.filter(task => task.source === "agent" && isFollowedTaskActive(task)).map(task => `${task.serverUrl}/${task.id}`).join("|");
  const hasAgent = followedTasks.some(task => task.source === "agent");
  const hasRemote = followedTasks.some(task => task.source !== "agent");
  const copy = agentFollowCopy[language as keyof typeof agentFollowCopy] ?? agentFollowCopy.en;
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    // Read saved summaries only; Activity does not discover or start a client.
    void invoke<{ sessions: AgentSession[] }>("agent_request", { request: { action: "list" } }).then(data => {
      if (!disposed && Array.isArray(data?.sessions)) syncAgentFollowedTasks(data.sessions);
    }).catch(() => { /* Persisted snapshots remain available when history is offline. */ });
    return () => { disposed = true; };
  }, []);
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!isTauri() || !visible || !activeAgentTasks) return undefined;
    return startAgentFollowedTaskPolling({
      store: followedTaskStore,
      read: (serverUrl, jobId) => invoke("get_distributed_job", { serverUrl, jobId }),
    });
  }, [visible, activeAgentTasks, refreshRevision]);
  if (!followedTasks.length) return <div ref={host} />;
  async function cancelFollowed(task: FollowedTask) {
    if (!isTauri() || controlPending.current.has(task.id)) return;
    controlPending.current.add(task.id); setControlling(new Set(controlPending.current));
    const previousState = task.state;
    followedTaskStore.updateProgress(task.id, { state: "cancelling" });
    try {
      await invoke("cancel_session_distributed_download", { serverUrl: task.serverUrl, jobId: task.jobId ?? task.id, pairingCode: task.pairingCode });
      onShowToast("success", runStatusLabels.followedCancel, task.name);
    } catch (error) {
      const current = followedTaskStore.getSnapshot().find(item => item.id === task.id && item.serverUrl === task.serverUrl);
      if (current?.state === "cancelling") followedTaskStore.updateProgress(task.id, { state: previousState });
      onShowError(error);
    } finally { controlPending.current.delete(task.id); setControlling(new Set(controlPending.current)); }
  }
  async function pauseFollowed(task: FollowedTask, paused: boolean) {
    if (!isTauri() || controlPending.current.has(task.id)) return;
    controlPending.current.add(task.id); setControlling(new Set(controlPending.current));
    try {
      const response = await invoke("set_distributed_job_paused", { serverUrl: task.serverUrl, jobId: task.jobId ?? task.id, pairingCode: task.pairingCode, paused });
      const progress = agentFollowedTaskProgress(response, task.jobId ?? task.id);
      if (!progress) throw new Error(actionText("服务返回的任务状态无效，请重新检查。", "Invalid task response. Check again.", "Respuesta de tarea no válida. Comprueba de nuevo.", "ジョブの応答が無効です。再確認してください。"));
      followedTaskStore.updateProgress(task.id, progress);
      setRefreshRevision(value => value + 1);
    } catch (error) { onShowError(error); }
    finally { controlPending.current.delete(task.id); setControlling(new Set(controlPending.current)); }
  }
  function renderTask(task: FollowedTask) {
    const live = isFollowedTaskActive(task);
    const active = live && task.state !== "cancelling";
    const paused = ["pausing", "paused"].includes(task.state);
    const controlBusy = controlling.has(task.id);
    const percent = Math.round(task.percent);
    const state = runStatusLabels.states[task.state as keyof typeof runStatusLabels.states] ?? task.state;
    return (
      <Item className="activity-followed-run" data-live={live} size="xs">
        <div className="recent-run-primary">
          <strong>{task.name}</strong>
          <span>{task.serverUrl} {"\u00b7"} {task.jobId ?? task.id}</span>
          <span className="followed-badge">{task.source === "agent" ? copy.badge : runStatusLabels.followedBadge}</span>
        </div>
        <div className="followed-status">
          <span className="followed-state" data-error={followedTaskHasErrors(task)}>
            {followedTaskHasErrors(task) && <AlertTriangle size={14} aria-hidden="true" />}
            {state}{task.state === "failed" && task.failed > 0 ? ` (${task.failed.toLocaleString()})` : ""}
          </span>
          {task.state !== "failed" && task.failed > 0 && <span className="followed-failures">{runStatusLabels.failed} {task.failed.toLocaleString()}</span>}
        </div>
        <div className="followed-count">
          <span>{task.completed.toLocaleString()} / {task.total.toLocaleString()} {"\u00b7"} {percent}%</span>
          {live && <Progress value={percent} aria-label={task.name} />}
        </div>
        {active && isTauri() && <div className="followed-actions">
          <Button type="button" variant="secondary" size="sm" disabled={controlBusy} onClick={() => { void pauseFollowed(task, !paused); }} title={paused ? actionText("继续原任务，保留已下载图片和进度", "Continue this task with saved progress", "Continuar la tarea con su progreso", "進捗を保持して同じジョブを再開") : actionText("正在处理的图片完成后暂停", "Pause after in-flight images finish", "Pausar al terminar las imágenes en curso", "処理中の画像が完了したら一時停止")}>
            <BusyIcon busy={controlBusy} className="size-3.5">{paused ? <Play size={14} /> : <Pause size={14} />}</BusyIcon>{paused ? actionText("继续", "Resume", "Reanudar", "再開") : actionText("暂停", "Pause", "Pausar", "一時停止")}
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={controlBusy} onClick={() => { void cancelFollowed(task); }}>
            <Square size={14} /> {runStatusLabels.followedCancelAction}
          </Button>
        </div>}
        {task.source === "agent" && live && <div role="status" className="followed-feedback empty:sr-only">
          {task.refreshFailed && <ItemFooter className="justify-start gap-2">
            <span className="text-xs text-muted-foreground">{copy.stale}</span>
            <Button variant="ghost" size="sm" onClick={() => setRefreshRevision(value => value + 1)}><RefreshCcw size={14} aria-hidden="true" />{copy.retry}</Button>
          </ItemFooter>}
        </div>}
      </Item>
    );
  }
  return (
    <div ref={host}><Card className="recent-runs activity-followed-runs" data-tracking={trackedTasks.length > 0} variant="flat" size="sm">
      {trackedTasks.length > 0 && <CardHeader><CardTitle className="flex items-center gap-2">
        <MonitorUp size={16} /> {hasAgent ? copy.title : runStatusLabels.followedTitle} ({trackedTasks.length})
        <HelpTip name={hasAgent ? copy.title : runStatusLabels.followedTitle} label={[hasAgent ? copy.banner : "", hasRemote ? runStatusLabels.followedBanner : ""].filter(Boolean).join(" ")} />
      </CardTitle></CardHeader>}
      <CardContent className="recent-runs-content">
        {trackedTasks.length > 0 && <FollowedTaskList tasks={trackedTasks} renderTask={renderTask} language={language} pageSummary={runStatusLabels.pageSummary} />}
        {archivedTasks.length > 0 && <Collapsible className="activity-followed-archive" defaultOpen={trackedTasks.length === 0}>
          <CollapsibleTrigger asChild><Button className="followed-history-toggle" type="button" variant="ghost" size="sm">
            <ChevronDown size={14} aria-hidden="true" />{runStatusLabels.followedHistory} ({archivedTasks.length})
            {errorTasks > 0 && <span className="followed-errors"><AlertTriangle size={14} aria-hidden="true" />{runStatusLabels.followedErrors} ({errorTasks})</span>}
          </Button></CollapsibleTrigger>
          <CollapsibleContent>
            <FollowedTaskList tasks={archivedTasks} renderTask={renderTask} language={language} pageSummary={runStatusLabels.pageSummary} />
          </CollapsibleContent>
        </Collapsible>}
      </CardContent>
    </Card></div>
  );
}

function ActivityPreviewPanels({
  runtimeStore,
  defaultPanoramaViewerOpen,
  runStatusLabels,
  panoramaViewerLabels,
  depthPreviewLabels,
  onOpenPanoramaPreview,
  onPreloadPanoramaViewer,
}: {
  runtimeStore: DownloadRuntimeStore;
  defaultPanoramaViewerOpen: boolean;
  runStatusLabels: RunStatusLabels;
  panoramaViewerLabels: PanoramaViewerLabels;
  depthPreviewLabels: DepthPreviewLabels;
  onOpenPanoramaPreview: () => void;
  onPreloadPanoramaViewer: () => void;
}) {
  const snapshot = useSyncExternalStore(runtimeStore.subscribe, runtimeStore.getSnapshot);
  const hasSnapshot = snapshot !== null;
  const previewImagePath = useSyncExternalStore(runtimeStore.subscribe, runtimeStore.getPreviewImagePathSnapshot);
  const depthMapPreviewPath = useSyncExternalStore(runtimeStore.subscribe, runtimeStore.getDepthMapPreviewPathSnapshot);
  const preview = useStickyPreviewImage(previewImagePath, !defaultPanoramaViewerOpen, true);
  const depthPreviewDataUrl = useThrottledPreviewDataUrl(depthMapPreviewPath, true);
  if (!hasSnapshot) return null;
  const previewPercent = snapshot?.total ? Math.round((snapshot.completed / snapshot.total) * 100) : 0;
  const depthPreviewImageSrc = depthPreviewDataUrl || (depthMapPreviewPath ? convertFileSrc(depthMapPreviewPath) : "");

  return (
    <>
      {(previewImagePath || preview.src) && <Card className="panorama-preview" size="sm">
        <CardHeader className="panorama-preview-head">
          <CardTitle><ImageIcon size={15} /> {runStatusLabels.panoramaPreview}</CardTitle>
          <CardDescription>{preview.path ? compactPath(preview.path) : previewImagePath ? compactPath(previewImagePath) : runStatusLabels.previewWaiting}</CardDescription>
        </CardHeader>
        <CardContent className="panorama-preview-content">
        {preview.src ? (
          <>
            <div className="panorama-preview-frame" aria-busy={preview.stale && !preview.failed}>
              <img src={preview.src} alt={runStatusLabels.panoramaPreview} />
            </div>
            <Button type="button" variant="secondary" onPointerEnter={onPreloadPanoramaViewer} onFocus={onPreloadPanoramaViewer} onClick={onOpenPanoramaPreview}>
              <Globe2 size={16} /> {panoramaViewerLabels.title}
            </Button>
          </>
        ) : (
          <Item className="panorama-preview-empty" variant="muted" aria-busy="true">
            <ItemMedia variant="icon"><LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden="true" /></ItemMedia>
            <ItemContent><ItemDescription>{runStatusLabels.previewWaiting} · {previewPercent}%</ItemDescription></ItemContent>
          </Item>
        )}
        </CardContent>
      </Card>}

      {depthPreviewImageSrc && <Card className="panorama-preview depth-preview" size="sm">
        <CardHeader className="panorama-preview-head">
          <CardTitle><ImageIcon size={15} /> {depthPreviewLabels.title}</CardTitle>
          <CardDescription>{depthMapPreviewPath ? compactPath(depthMapPreviewPath) : depthPreviewLabels.waiting}</CardDescription>
        </CardHeader>
        <CardContent className="panorama-preview-content">
        <img src={depthPreviewImageSrc} alt={depthPreviewLabels.title} />
        </CardContent>
      </Card>}
    </>
  );
}

function ActivityVerificationPanel({
  runtimeStore,
  activityOperations,
  onSetActivityOperations,
  verificationLabels,
  onShowToast,
  onShowError,
}: {
  runtimeStore: DownloadRuntimeStore;
  activityOperations: ActivityOperationsState;
  onSetActivityOperations: Dispatch<SetStateAction<ActivityOperationsState>>;
  verificationLabels: VerificationLabels;
  onShowToast: ActivityViewProps["onShowToast"];
  onShowError: (error: unknown) => void;
}) {
  const manifestPath = useSyncExternalStore(runtimeStore.subscribe, runtimeStore.getManifestPathSnapshot);
  const { verificationBusy, verificationReport } = activityOperations;

  async function verifyCurrentOutput() {
    if (!manifestPath) return;
    onSetActivityOperations((current) => ({ ...current, verificationBusy: true }));
    try {
      const report = await invoke<VerificationReport>("verify_output", { manifestPath });
      onSetActivityOperations((current) => ({ ...current, verificationReport: report }));
      onShowToast(
        "success",
        verificationLabels.completed,
        `${verificationLabels.valid}: ${report.valid.toLocaleString()} / ${report.checked.toLocaleString()}`,
      );
    } catch (error) {
      onShowError(error);
    } finally {
      onSetActivityOperations((current) => ({ ...current, verificationBusy: false }));
    }
  }

  async function openVerificationReport() {
    if (!verificationReport?.exportedPath) return;
    try {
      await invoke("open_path", { path: verificationReport.exportedPath });
    } catch (error) {
      onShowError(error);
    }
  }

  const verificationStats = verificationReport ? [
    [verificationLabels.checked, verificationReport.checked],
    [verificationLabels.valid, verificationReport.valid],
    [verificationLabels.missing, verificationReport.missing],
    [verificationLabels.corrupt, verificationReport.corrupt],
    [verificationLabels.dimensionMismatch, verificationReport.dimensionMismatch],
    [verificationLabels.nearBlank, verificationReport.nearBlank],
  ] : [];

  return (
    <Card className="output-verification" variant="flat" size="sm">
      <CardHeader className="output-verification-head">
        <div>
          <CardTitle><FileCheck2 size={16} /> {verificationLabels.title}</CardTitle>
          <CardDescription>{verificationLabels.description}</CardDescription>
        </div>
        <Button type="button" variant="default" onClick={verifyCurrentOutput} disabled={verificationBusy || !manifestPath || !isTauri()} title={!manifestPath ? verificationLabels.noManifest : undefined}>
          <ClipboardCheck size={16} /> {verificationBusy ? verificationLabels.running : verificationLabels.action}
        </Button>
      </CardHeader>
      <CardContent className="output-verification-content">
      {verificationReport ? (
        <>
          <ItemGroup className="verification-grid">
            {verificationStats.map(([label, value]) => (
              <Item key={label} size="xs"><ItemContent><ItemTitle>{label}</ItemTitle><ItemDescription>{Number(value).toLocaleString()}</ItemDescription></ItemContent></Item>
            ))}
          </ItemGroup>
          {verificationReport.exportedPath ? (
            <Item className="verification-report-path" variant="muted">
              <ItemContent><ItemTitle>{verificationLabels.exported}</ItemTitle><ItemDescription><code>{verificationReport.exportedPath}</code></ItemDescription></ItemContent>
              <ItemActions><Button type="button" variant="outline" onClick={openVerificationReport} disabled={!isTauri()}>
                <FolderOpen size={16} /> {verificationLabels.openReport}
              </Button></ItemActions>
            </Item>
          ) : null}
        </>
      ) : (
        <p className="verification-empty">{manifestPath || verificationLabels.noManifest}</p>
      )}
      </CardContent>
    </Card>
  );
}

function ActivityDownloadState({
  runtimeStore,
  noActiveJob,
}: {
  runtimeStore: DownloadRuntimeStore;
  noActiveJob: string;
}) {
  return useSyncExternalStore(runtimeStore.subscribe, runtimeStore.getStateSnapshot) || noActiveJob;
}

export function ActivityView({
  runtimeStore,
  activeJobId,
  busy,
  runProfiles,
  recentTasksStore,
  message,
  defaultPanoramaViewerOpen,
  activityOperations,
  onSetActivityOperations,
  diagnosticsContext,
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
  onRetryFailed,
  onSetActivityDataset,
  onCancelJob,
  onSetJobPaused,
  onOpenArea,
  onOpenPanoramaPreview,
  onPreloadPanoramaViewer,
  onOpenDatasetPanorama,
  onShowToast,
  onShowError,
  onLocalizeError,
  initialPanel = "tasks",
}: ActivityViewProps) {
  const {
    diagnosticsBusy,
    diagnosticsExportPath,
  } = activityOperations;
  const datasetError = activityDataset.error;
  const copy = activityCopy[diagnosticsContext.language as keyof typeof activityCopy] ?? activityCopy.en;
  const toast = useToast();

  function openDatasetBrowser(manifestPath?: string | null) {
    if (!manifestPath) return;
    onSetActivityDataset((current) => openActivityDataset(current, manifestPath));
  }

  async function copyText(value: string, copiedMessage: string, dialogTitle: string) {
    if (await copyOrShowText(value, dialogTitle)) onShowToast("success", copiedMessage);
  }

  function createDiagnosticsInput(): ActivityDiagnosticsInput {
    const { recentTasks, areaActivity } = recentTasksStore.getSnapshot();
    return {
      ...diagnosticsContext,
      snapshot: runtimeStore.getSnapshot(),
      areaActivity,
      datasetError,
      recentTaskCount: recentTasks.length,
      serviceStateLabel,
    };
  }

  function copyDiagnosticsSummary() {
    void copyText(
      buildActivityDiagnosticsSummary(createDiagnosticsInput(), diagnosticsLabels),
      diagnosticsLabels.summaryCopied,
      diagnosticsLabels.summaryTitle,
    );
  }

  async function exportDiagnosticsBundle() {
    onSetActivityOperations((current) => ({ ...current, diagnosticsBusy: true }));
    try {
      await toast.showProgressToast(diagnosticsLabels.exporting, async () => {
        const request = buildActivityDiagnosticsRequest(createDiagnosticsInput());
        const result = await exportRuntimeDiagnostics(request);
        onSetActivityOperations((current) => ({ ...current, diagnosticsExportPath: result.path }));
        return {
          title: diagnosticsLabels.exported,
          description: compactPath(result.path),
          action: { label: commonLabels.showInFolder, onAction: () => showInFolder(result.path).catch(onShowError) },
        };
      });
    } catch {
      // The progress toast has already turned into the error.
    } finally {
      onSetActivityOperations((current) => ({ ...current, diagnosticsBusy: false }));
    }
  }

  return (
    <section className="activity-workbench" data-view-transition>
      <Tabs className="activity-tabs" defaultValue={initialPanel}>
        <TabsList variant="line" aria-label={navLabels.activity}>
          <TabsTrigger value="tasks"><ListChecks aria-hidden="true" />{copy.tasks}</TabsTrigger>
          <TabsTrigger value="verification"><FileCheck2 aria-hidden="true" />{copy.verify}</TabsTrigger>
          <TabsTrigger value="diagnostics"><Activity aria-hidden="true" />{copy.diagnostics}</TabsTrigger>
        </TabsList>
        {/* Keep history position, filters and open rows intact when inspecting output or service logs. */}
        <TabsContent value="tasks" className="activity-workbench-body" forceMount>
          <div className="activity-layout">
            <section className="activity-main">
              <ActivityAreaTask
                runtimeStore={runtimeStore}
                recentTasksStore={recentTasksStore}
                runStatusLabels={runStatusLabels}
                areaActivityLabels={areaActivityLabels}
                navLabels={navLabels}
                commonLabels={commonLabels}
                onOpenArea={onOpenArea}
              />
              <ActivityDownloadTask
                recentTasksStore={recentTasksStore}
                runtimeStore={runtimeStore}
                activeJobId={activeJobId}
                busy={busy}
                runProfiles={runProfiles}
                message={message}
                runStatusLabels={runStatusLabels}
                preferencesLabels={preferencesLabels}
                commonLabels={commonLabels}
                onRetryFailed={onRetryFailed}
                onCancelJob={onCancelJob}
                onSetJobPaused={onSetJobPaused}
                onShowError={onShowError}
                language={diagnosticsContext.language}
                onOpenDataset={openDatasetBrowser}
              />

              <ActivityFollowedTasks
                language={diagnosticsContext.language}
                runStatusLabels={runStatusLabels}
                onShowToast={onShowToast}
                onShowError={onShowError}
              />

              <ActivityDatasetView
                activityDataset={activityDataset}
                onSetActivityDataset={onSetActivityDataset}
                datasetLabels={datasetLabels}
                failureCategoryLabels={runStatusLabels.retryCategories}
                commonLabels={commonLabels}
                onPreloadPanoramaViewer={onPreloadPanoramaViewer}
                onOpenDatasetPanorama={onOpenDatasetPanorama}
                onShowToast={onShowToast}
                onShowError={onShowError}
                onLocalizeError={onLocalizeError}
              />

              <ActivityRecentRuns
                recentTasksStore={recentTasksStore}
                runStatusLabels={runStatusLabels}
                areaActivityLabels={areaActivityLabels}
                datasetLabels={datasetLabels}
                commonLabels={commonLabels}
                preferencesLabels={preferencesLabels}
                copy={copy}
                onOpenDataset={openDatasetBrowser}
              />
            </section>

            <aside className="activity-side">
              <ActivityPreviewPanels
                runtimeStore={runtimeStore}
                defaultPanoramaViewerOpen={defaultPanoramaViewerOpen}
                runStatusLabels={runStatusLabels}
                panoramaViewerLabels={panoramaViewerLabels}
                depthPreviewLabels={depthPreviewLabels}
                onOpenPanoramaPreview={onOpenPanoramaPreview}
                onPreloadPanoramaViewer={onPreloadPanoramaViewer}
              />
            </aside>
          </div>
        </TabsContent>
        <TabsContent value="verification">
          <ActivityVerificationPanel
            runtimeStore={runtimeStore}
            activityOperations={activityOperations}
            onSetActivityOperations={onSetActivityOperations}
            verificationLabels={verificationLabels}
            onShowToast={onShowToast}
            onShowError={onShowError}
          />
        </TabsContent>
        <TabsContent value="diagnostics">
          <Collapsible defaultOpen>
            <Card className="diagnostics-panel" variant="flat" size="sm">
              <CardHeader className="diagnostics-head">
                <div>
                  <CardTitle><FileJson size={16} /> {diagnosticsLabels.title}</CardTitle>
                  <CardDescription>{diagnosticsLabels.description}</CardDescription>
                </div>
                <Badge variant="outline">{diagnosticsLabels.safeBadge}</Badge>
              </CardHeader>
              <CardContent className="diagnostics-content">
                <Item className="diagnostics-summary" size="xs">
                  <ItemContent>
                    <ItemTitle>{diagnosticsLabels.service}</ItemTitle>
                    <ItemDescription>{serviceStateLabel}</ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <CollapsibleTrigger asChild>
                      <Button type="button" variant="ghost" className="diagnostics-details-trigger">
                        <ChevronDown size={16} aria-hidden="true" /> {copy.details}
                      </Button>
                    </CollapsibleTrigger>
                  </ItemActions>
                </Item>
                <CollapsibleContent>
                  <div className="diagnostics-details">
                    <RuntimeDiagnosticsPanel />
                    <div className="diagnostics-actions">
                      <Button type="button" variant="outline" onClick={copyDiagnosticsSummary}>
                        <Copy size={16} /> {diagnosticsLabels.copySummary}
                      </Button>
                      <Button type="button" variant="secondary" onClick={exportDiagnosticsBundle} disabled={diagnosticsBusy}>
                        <FileDown size={16} /> {diagnosticsBusy ? diagnosticsLabels.exporting : diagnosticsLabels.exportBundle}
                      </Button>
                    </div>
                    <ItemGroup className="diagnostics-readout">
                      <Item size="xs"><ItemContent><ItemTitle>{diagnosticsLabels.activeJob}</ItemTitle><ItemDescription><ActivityDownloadState runtimeStore={runtimeStore} noActiveJob={diagnosticsLabels.noActiveJob} /></ItemDescription></ItemContent></Item>
                      <Item size="xs"><ItemContent><ItemTitle>{diagnosticsLabels.recentTasks}</ItemTitle><ItemDescription><ActivityRecentTaskCount recentTasksStore={recentTasksStore} /></ItemDescription></ItemContent></Item>
                    </ItemGroup>
                    {diagnosticsExportPath ? (
                      <Item className="diagnostics-export-path" variant="muted">
                        <ItemContent><ItemTitle>{diagnosticsLabels.lastExport}</ItemTitle><ItemDescription><code>{diagnosticsExportPath}</code></ItemDescription></ItemContent>
                      </Item>
                    ) : null}
                  </div>
                </CollapsibleContent>
              </CardContent>
            </Card>
          </Collapsible>
        </TabsContent>
      </Tabs>
    </section>
  );
}
