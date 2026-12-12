import {
  CheckCircle2,
  CircleDot,
  ClipboardCheck,
  FolderOpen,
  HardDrive,
  Network,
  Pause,
  Play,
  RefreshCcw,
  Server,
  UploadCloud,
} from "lucide-react";
import { invoke, isTauri } from "../lib/invoke";
import { open } from "@tauri-apps/plugin-dialog";
import { useEffect, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";
import { PressBusyIcon, TurningIcon } from "../components/feedback/LoadingStates";
import type { I18nResource } from "../i18n";
import { startVisiblePolling } from "../lib/visiblePolling";
import { formatBytes, formatSpeed, formatTemplate } from "../lib/uiFormatters";
import { copyOrShowText } from "../lib/manualCopy";
import {
  WORKERS_POLL_INTERVAL_MS,
  applyDistributedWorkerControlResponse,
  updateWorkersSetup,
  workersRuntimeStore,
  type DistributedWorkerControlResponse,
  type DistributedWorkersResponse,
  type WorkersSetupPatch,
  type WorkersSetupState,
  type WorkersSnapshot,
  type WorkersStorageValidation,
} from "../controllers/workersController";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import "./WorkersView.css";
import { NodeWorkbench } from "./NodeWorkbench";
import "../lib/workerOfflineNotifications";

type WorkersLabels = I18nResource["workers"];

export type WorkersViewProps = {
  language?: import("../i18n").Locale;
  onOpenDownload?: () => void;
  workersSetup: WorkersSetupState;
  onSetWorkersSetup: Dispatch<SetStateAction<WorkersSetupState>>;
  distributedWorkersSupported: boolean;
  workersUnitLabel: string;
  workersLabels: WorkersLabels;
  onShowToast: (tone: "success" | "warning" | "error" | "info", title: string, description?: string) => void;
  onShowError: (error: unknown) => void;
};

function quoteShell(value: string) {
  const safe = value.trim();
  if (!safe) return "\"\"";
  return `"${safe.replace(/"/g, "\\\"")}"`;
}

function distributedEndpoint(controllerUrl: string, path: string) {
  return `${controllerUrl.trim().replace(/\/+$/, "")}${path}`;
}

async function readDistributedResponse<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as T | { error?: string; message?: string } | null;
  if (!response.ok) {
    const detail = body && typeof body === "object" && ("message" in body || "error" in body)
      ? body.message || body.error
      : "";
    throw new Error(`Distributed worker service returned ${response.status}${detail ? `: ${detail}` : ""}.`);
  }
  if (!body) throw new Error("Distributed worker response could not be read.");
  return body as T;
}

async function requestDistributedWorkers(controllerUrl: string) {
  if (isTauri()) {
    return invoke<DistributedWorkersResponse>("get_distributed_workers", {
      serverUrl: controllerUrl,
    });
  }
  const response = await fetch(distributedEndpoint(controllerUrl, "/v1/distributed/workers"), {
    cache: "no-store",
  });
  return readDistributedResponse<DistributedWorkersResponse>(response);
}

async function requestDistributedWorkerControl(controllerUrl: string, nodeId: string, paused: boolean) {
  if (isTauri()) {
    return invoke<DistributedWorkerControlResponse>("set_distributed_worker_paused", {
      serverUrl: controllerUrl,
      nodeId,
      paused,
    });
  }
  const action = paused ? "pause" : "resume";
  const response = await fetch(
    distributedEndpoint(controllerUrl, `/v1/distributed/workers/${encodeURIComponent(nodeId)}/${action}`),
    { method: "POST" },
  );
  return readDistributedResponse<DistributedWorkerControlResponse>(response);
}

type WorkersSetupPanelProps = Pick<
  WorkersViewProps,
  "workersSetup" | "onSetWorkersSetup" | "workersLabels" | "onShowToast" | "onShowError"
>;

function WorkersSetupPanel({
  workersSetup,
  onSetWorkersSetup,
  workersLabels,
  onShowToast,
  onShowError,
}: WorkersSetupPanelProps) {
  const {
    controllerUrl,
    pairingCode,
    nodeName,
    maxWorkers,
    proxyPort,
    storageMode,
    outputDir,
    storageValidation,
  } = workersSetup;
  const busy = useSyncExternalStore(
    workersRuntimeStore.subscribe,
    workersRuntimeStore.getBusySnapshot,
  );

  function updateSetup(patch: WorkersSetupPatch) {
    onSetWorkersSetup((current) => updateWorkersSetup(current, patch));
  }

  async function chooseOutput() {
    // The button is disabled outside the desktop app and says why.
    if (!isTauri()) return;
    const selected = await open({ directory: true, multiple: false });
    if (typeof selected === "string") updateSetup({ outputDir: selected });
  }

  async function validateStorage() {
    workersRuntimeStore.update((current) => ({ ...current, busy: true }));
    try {
      const result = isTauri()
        ? await invoke<WorkersStorageValidation>("validate_worker_storage_path", { path: outputDir, mode: storageMode })
        : {
            path: outputDir,
            exists: Boolean(outputDir.trim()),
            isDir: Boolean(outputDir.trim()),
            writable: Boolean(outputDir.trim()),
            mode: storageMode,
            message: workersLabels.browserStorageCheck,
          };
      // The result stays next to the folder field until the path changes.
      onSetWorkersSetup((current) => ({ ...current, storageValidation: result }));
    } catch (error) {
      onShowError(error);
    } finally {
      workersRuntimeStore.update((current) => ({ ...current, busy: false }));
    }
  }

  async function copyCommand(command: string) {
    if (await copyOrShowText(command, workersLabels.commandPreview)) onShowToast("success", workersLabels.copyCommand);
  }

  const workerCommand = [
    "panoon-worker",
    "run",
    "--server",
    quoteShell(controllerUrl),
    "--pairing-code",
    quoteShell(pairingCode),
    "--name",
    quoteShell(nodeName),
    "--workers",
    String(maxWorkers),
    "--interval-ms",
    "1000",
    "--max-tasks",
    "0",
    "--real",
    "--proxy-port",
    String(proxyPort ?? ""),
    ...(storageMode === "shared-folder" && outputDir.trim() ? ["--output", quoteShell(outputDir)] : []),
  ].filter(Boolean).join(" ");
  const storageReady = storageMode === "upload-back" || Boolean(storageValidation?.writable);

  return (
    <section className="worker-setup-section">
      <div className="workbench-section-heading worker-section-heading">
        <div>
          <h2><Server size={18} /> {workersLabels.setupTitle}</h2>
          <p>{workersLabels.setupDescription}</p>
        </div>
      </div>
      <div className="worker-section-body">
        <FieldGroup className="worker-form-grid">
          <Field>
            <FieldLabel>{workersLabels.controllerUrl}</FieldLabel>
            <Input value={controllerUrl} onChange={(event) => updateSetup({ controllerUrl: event.target.value })} />
          </Field>
          <Field>
            <FieldLabel>{workersLabels.pairingCode}</FieldLabel>
            <Input value={pairingCode} onChange={(event) => updateSetup({ pairingCode: event.target.value })} />
          </Field>
          <Field>
            <FieldLabel>{workersLabels.nodeName}</FieldLabel>
            <Input value={nodeName} onChange={(event) => updateSetup({ nodeName: event.target.value })} />
          </Field>
          <Field>
            <FieldLabel>{workersLabels.maxWorkers}</FieldLabel>
            <Input type="number" min={1} max={128} value={maxWorkers} onChange={(event) => updateSetup({ maxWorkers: Math.max(1, Number(event.target.value) || 1) })} />
          </Field>
          <Field>
            <FieldLabel>{workersLabels.proxyPort}</FieldLabel>
            <Input type="number" min={1} max={65535} step={1} value={proxyPort ?? ""} placeholder="7717" onChange={(event) => { const value = event.target.value; updateSetup({ proxyPort: value === "" ? null : Number(value) }); }} />
          </Field>
        </FieldGroup>
        <Card className="worker-storage-panel" size="sm" data-ready={storageReady}>
          <CardHeader className="worker-storage-head">
            <div>
              <CardTitle className="flex items-center gap-2"><HardDrive size={16} /> {workersLabels.storageMode}</CardTitle>
              <CardDescription>{storageMode === "shared-folder" ? workersLabels.sharedFolderHelp : workersLabels.uploadBackHelp}</CardDescription>
            </div>
            <CardAction>
            <Badge variant={storageReady ? "default" : "outline"}>{storageReady ? workersLabels.storageReady : workersLabels.storageNeedsCheck}</Badge>
            </CardAction>
          </CardHeader>
          <CardContent className="worker-storage-content">
          <ToggleGroup
            className="worker-mode-switch"
            type="single"
            variant="outline"
            spacing={0}
            value={storageMode}
            onValueChange={(value) => {
              if (value) updateSetup({ storageMode: value as WorkersSetupState["storageMode"] });
            }}
          >
            <ToggleGroupItem value="upload-back">
              <UploadCloud size={15} /> {workersLabels.uploadBack}
            </ToggleGroupItem>
            <ToggleGroupItem value="shared-folder">
              <FolderOpen size={15} /> {workersLabels.sharedFolder}
            </ToggleGroupItem>
          </ToggleGroup>
          {storageMode === "shared-folder" ? (
            <Field className="worker-output-row" orientation="horizontal" aria-label={workersLabels.outputFolder}>
              <Button type="button" variant="outline" disabled={!isTauri()} title={!isTauri() ? workersLabels.browserStorageCheck : undefined} onClick={() => { void chooseOutput(); }}>
                <FolderOpen size={16} /> {workersLabels.chooseFolder}
              </Button>
              <Input aria-label={workersLabels.outputFolder} value={outputDir} onChange={(event) => updateSetup({ outputDir: event.target.value })} placeholder={workersLabels.outputFolder} />
              <Button type="button" onClick={() => { void validateStorage(); }} disabled={busy}>
                <PressBusyIcon busy={busy}><CheckCircle2 size={16} /></PressBusyIcon> {workersLabels.validateFolder}
              </Button>
            </Field>
          ) : (
            <Item className="worker-upload-note" variant="muted">
              <ItemMedia variant="icon"><UploadCloud size={16} /></ItemMedia>
              <ItemContent><ItemDescription>{workersLabels.uploadBackReady}</ItemDescription></ItemContent>
            </Item>
          )}
          {storageValidation ? (
            <Item className="worker-validation" data-state={storageValidation.writable ? "ok" : "warn"} variant="outline">
              <ItemContent><ItemDescription>{storageValidation.message}</ItemDescription></ItemContent>
            </Item>
          ) : null}
          </CardContent>
        </Card>
        <Card className="worker-command-panel" size="sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><ClipboardCheck size={16} /> {workersLabels.commandPreview}</CardTitle>
            <CardDescription>{storageMode === "shared-folder" ? workersLabels.sharedFolderHelp : workersLabels.uploadBackHelp}</CardDescription>
          </CardHeader>
          <CardContent className="worker-command-content">
          <Item variant="muted"><ItemContent><code title={workerCommand}>{workerCommand}</code></ItemContent></Item>
          <Button type="button" variant="outline" onClick={() => { void copyCommand(workerCommand); }}>
            <ClipboardCheck size={16} /> {workersLabels.copyCommand}
          </Button>
          </CardContent>
        </Card>
      </div>
    </section>
  );
}

type WorkersRuntimePanelProps = Pick<
  WorkersViewProps,
  "distributedWorkersSupported" | "workersUnitLabel" | "workersLabels" | "onShowToast" | "onShowError"
> & { controllerUrl: string };

function WorkersRuntimePanel({
  controllerUrl,
  distributedWorkersSupported,
  workersUnitLabel,
  workersLabels,
  onShowToast,
  onShowError,
}: WorkersRuntimePanelProps) {
  const { distributedWorkers, busy, controlNodeId } = useSyncExternalStore(
    workersRuntimeStore.subscribe,
    workersRuntimeStore.getSnapshot,
  );
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (!distributedWorkersSupported) return;
    let cancelled = false;
    // Explicit refresh reports connectivity errors; background monitoring stays quiet.
    const stopPolling = startVisiblePolling({
      intervalMs: WORKERS_POLL_INTERVAL_MS,
      task: async () => {
        const response = await requestDistributedWorkers(controllerUrl);
        if (!cancelled) workersRuntimeStore.update((current) => ({ ...current, distributedWorkers: response }));
      },
    });
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [controllerUrl, distributedWorkersSupported]);

  async function refreshWorkers() {
    setRefreshing(true);
    workersRuntimeStore.update((current) => ({ ...current, busy: true }));
    try {
      const response = await requestDistributedWorkers(controllerUrl);
      // The list and its online count update in place.
      workersRuntimeStore.update((current) => ({ ...current, distributedWorkers: response }));
    } catch (error) {
      onShowError(error);
    } finally {
      setRefreshing(false);
      workersRuntimeStore.update((current) => ({ ...current, busy: false }));
    }
  }

  async function controlWorker(worker: WorkersSnapshot, paused: boolean) {
    workersRuntimeStore.update((current) => ({ ...current, controlNodeId: worker.nodeId }));
    try {
      const response = await requestDistributedWorkerControl(controllerUrl, worker.nodeId, paused);
      // The worker's row shows its new state.
      workersRuntimeStore.update((current) => applyDistributedWorkerControlResponse(current, response));
    } catch (error) {
      onShowError(error);
    } finally {
      workersRuntimeStore.update((current) => ({ ...current, controlNodeId: null }));
    }
  }

  const workerStatusLabel = distributedWorkers
    ? `${distributedWorkers.summary.online}/${distributedWorkers.summary.total} ${workersLabels.online}${distributedWorkers.summary.paused ? ` \u00b7 ${distributedWorkers.summary.paused} ${workersLabels.paused}` : ""}`
    : workersLabels.noWorkers;
  const workerStateLabels: Record<string, string> = {
    idle: workersLabels.idle,
    running: workersLabels.running,
    pausing: workersLabels.pausing,
    paused: workersLabels.paused,
    stopping: workersLabels.stopping,
    error: workersLabels.error,
  };

  return (
    <section className="worker-runtime-section">
      <div className="workbench-section-heading worker-section-heading">
        <div>
          <h2><Network size={18} /> {workersLabels.connectedWorkers}</h2>
          <p>{workerStatusLabel}</p>
        </div>
        <Button type="button" variant="outline" onClick={() => { void refreshWorkers(); }} disabled={busy || !distributedWorkersSupported}>
          <TurningIcon turning={refreshing}><RefreshCcw size={15} /></TurningIcon> {workersLabels.refreshWorkers}
        </Button>
      </div>
      <div className="worker-section-body">
        {distributedWorkers?.workers.length ? (
          <ItemGroup className="worker-list">
            {distributedWorkers.workers.map((worker) => (
              <Item className="worker-row" variant="outline" key={worker.nodeId} data-online={worker.online} data-paused={worker.pauseRequested}>
                <ItemMedia className="worker-node-icon" variant="icon"><Server size={17} /></ItemMedia>
                <ItemContent>
                  <ItemTitle>{worker.name}</ItemTitle>
                  <ItemDescription>{formatTemplate(workersLabels.workerVersion, { nodeId: worker.nodeId, version: worker.version })}</ItemDescription>
                  {worker.current?.panoid && (
                    <ItemDescription className="worker-current-task">
                      <span>
                        {workersLabels.currentTask}
                        {(worker.activeTasks ?? worker.currents?.length ?? 1) > 1
                          ? ` × ${worker.activeTasks ?? worker.currents?.length}`
                          : ""}
                      </span>
                      <code title={(worker.currents ?? [worker.current]).map((item) => item.panoid).join("\n")}>
                        {worker.current.panoid}
                        {(worker.activeTasks ?? worker.currents?.length ?? 1) > 1
                          ? ` +${(worker.activeTasks ?? worker.currents?.length ?? 1) - 1}`
                          : ""}
                      </code>
                    </ItemDescription>
                  )}
                </ItemContent>
                <div className="worker-row-metrics">
                  <Badge variant={worker.online ? "default" : "outline"}>{worker.online ? workersLabels.online : workersLabels.offline}</Badge>
                  <Badge variant={worker.state === "error" ? "destructive" : worker.state === "running" ? "default" : "secondary"}>{workerStateLabels[worker.state] ?? worker.state}</Badge>
                  <Badge variant="secondary">{worker.capacity.maxWorkers} {workersUnitLabel}</Badge>
                  <Badge variant="outline">{formatSpeed(worker.metrics.bytesPerSecond)}</Badge>
                </div>
                <ItemActions className="worker-row-actions">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={`${worker.pauseRequested ? workersLabels.resumeWorker : workersLabels.pauseWorker} ${worker.name}`}
                    title={worker.pauseRequested ? workersLabels.resumeWorker : workersLabels.pauseWorker}
                    disabled={busy || controlNodeId !== null || distributedWorkers.compatibility?.workerControl?.pauseResume !== true}
                    onClick={() => { void controlWorker(worker, !worker.pauseRequested); }}
                  >
                    {worker.pauseRequested ? <Play size={14} /> : <Pause size={14} />}
                    {worker.pauseRequested ? workersLabels.resumeWorker : workersLabels.pauseWorker}
                  </Button>
                </ItemActions>
              </Item>
            ))}
          </ItemGroup>
        ) : (
          <Item className="worker-empty" variant="outline">
            <ItemMedia variant="icon"><CircleDot size={18} /></ItemMedia>
            <ItemContent>
              <ItemTitle>{workersLabels.noWorkers}</ItemTitle>
              <ItemDescription>{workersLabels.setupDescription}</ItemDescription>
            </ItemContent>
          </Item>
        )}
      </div>
    </section>
  );
}

export function WorkersView({
  language,
  onOpenDownload,
  workersSetup,
  onSetWorkersSetup,
  distributedWorkersSupported,
  workersUnitLabel,
  workersLabels,
  onShowToast,
  onShowError,
}: WorkersViewProps) {
  return <NodeWorkbench
    language={language}
    onOpenDownload={onOpenDownload}
    workersSetup={workersSetup}
    onSetWorkersSetup={onSetWorkersSetup}
    distributedWorkersSupported={distributedWorkersSupported}
    workersUnitLabel={workersUnitLabel}
    workersLabels={workersLabels}
    onShowToast={onShowToast}
    onShowError={onShowError}
  />;
}
