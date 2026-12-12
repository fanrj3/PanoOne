import { invoke } from "../lib/invoke";
import { KernelApiError, kernelApi } from "../lib/kernelApi";
import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { isRemoteControllerUrl } from "../lib/workersSetup";
import { followedTaskStore } from "../lib/followedTasks";
import type { DistributedJobSnapshot } from "../controllers/workersController";
import type { JobSnapshot } from "../models/downloadSnapshot";
import type { MetadataWorkspaceData, SessionDownload } from "../models/metadataSession";
import { adaptSessionDownloadSnapshot, terminalStates, type DownloadProgress } from "./sessionDownloadSnapshot";
import type { ActiveView } from "./AppChrome";
import type { SessionDownloadControls } from "./sessionDownloadRunner";
import type { Text } from "./sessionWorkspaceText";

// Feature 140: the active-download poller is a named hook with the reviewed
// `[activeDownload?.jobId, activeDownload?.state, desktop]` lifecycle contract.
export type SessionDownloadPollingOptions = {
    activeDownload: SessionDownload | null;
    desktop: boolean;
    controllerPort: number;
    ensureController: () => Promise<void>;
    text: Text;
    workspaceRef: MutableRefObject<MetadataWorkspaceData | null>;
    requestBusy: MutableRefObject<boolean>;
    request: (action: string, extra?: Record<string, unknown>, options?: { stage?: string; silent?: boolean }) => Promise<MetadataWorkspaceData>;
    adoptWorkspace: (progress: MetadataWorkspaceData) => void;
    execute: (operation: () => Promise<void>) => Promise<boolean>;
    launchDownload: (resume?: SessionDownload, retryCategories?: string[]) => Promise<void>;
    onNavigate: (view: ActiveView) => void;
    snapshotCallback: MutableRefObject<(snapshot: JobSnapshot, name?: string) => void>;
    controlsCallback: MutableRefObject<(controls: SessionDownloadControls) => void>;
    setActiveDownload: Dispatch<SetStateAction<SessionDownload | null>>;
    setDownloadProgress: Dispatch<SetStateAction<DownloadProgress | null>>;
    setError: Dispatch<SetStateAction<string>>;
    setDownloadNotice: Dispatch<SetStateAction<string>>;
};

export function useSessionDownloadPolling(options: SessionDownloadPollingOptions) {
  const {
    activeDownload,
    desktop,
    controllerPort,
    ensureController,
    text,
    workspaceRef,
    requestBusy,
    request,
    adoptWorkspace,
    execute,
    launchDownload,
    onNavigate,
    snapshotCallback,
    controlsCallback,
    setActiveDownload,
    setDownloadProgress,
    setError,
    setDownloadNotice,
  } = options;

  useEffect(() => {
    if (!activeDownload?.jobId || !desktop || terminalStates.includes(activeDownload.state || "")) return;
    let disposed = false;
    let timer: number;
    let failures = 0;
    let pollingError = "";
    let controlRevision = 0;
    const download = activeDownload;
    const acquisition = download.engine === "acquisition";
    let needsController = acquisition;
    const sessionDir = workspaceRef.current!.workspaceDir;
    const followed = download.mode === "distributed" && isRemoteControllerUrl(download.serverUrl ?? "");
    function publish(snapshot: JobSnapshot) {
      if (followed) {
        // Q8: followed remote jobs stay read-only on this device; progress is
        // published to the follow store instead of local task history.
        followedTaskStore.updateProgress(download.jobId ?? "", {
          state: snapshot.state, total: snapshot.total, completed: snapshot.completed,
          success: snapshot.success, failed: snapshot.failed,
          percent: snapshot.total > 0 ? Math.round((snapshot.completed / snapshot.total) * 100) : 0,
        });
        return;
      }
      controlsCallback.current({
        jobId: snapshot.id,
        cancel: async () => { await execute(async () => {
          if (acquisition) await kernelApi.controlAcquisition(controllerPort, snapshot.id, "cancel");
          else if (download.mode === "distributed") await invoke("cancel_session_distributed_download", { serverUrl: download.serverUrl, jobId: download.jobId });
          else await invoke("cancel_job", { jobId: download.jobId });
        }); },
        setPaused: async (paused) => { await execute(async () => {
          const revision = ++controlRevision;
          const result = acquisition
            ? await kernelApi.controlAcquisition(controllerPort, snapshot.id, paused ? "pause" : "resume")
            : download.mode === "distributed"
            ? await invoke<DistributedJobSnapshot>("set_distributed_job_paused", { serverUrl: download.serverUrl, jobId: download.jobId, paused })
            : await invoke<JobSnapshot>("set_download_paused", { jobId: download.jobId, paused });
          if (disposed || revision !== controlRevision) return;
          controlRevision++;
          const { progress, publishedSnapshot } = adaptSessionDownloadSnapshot(result, download);
          setDownloadProgress(progress);
          snapshotCallback.current(publishedSnapshot, download.name);
        }); },
        retry: async (categories) => { await execute(async () => {
          if (workspaceRef.current?.workspaceDir !== sessionDir) adoptWorkspace(await request("session_inspect", { workspaceDir: sessionDir, operationModules: [] }));
          await launchDownload(download, categories);
          onNavigate("download");
        }); },
      });
      snapshotCallback.current(snapshot, download.name);
    }
    async function poll() {
      const revision = controlRevision;
      // Pause/resume may finish while a read or its recovery path is waiting.
      // Ignore both stale values and stale failures; only a fresh read may
      // replace the confirmed control result or record an interruption.
      const superseded = () => {
        if (disposed) return true;
        if (revision === controlRevision) return false;
        timer = window.setTimeout(poll, 1200);
        return true;
      };
      try {
        if (needsController) {
          await ensureController();
          if (superseded()) return;
          needsController = false;
        }
        const snapshot = acquisition
          ? await kernelApi.acquisition(controllerPort, download.jobId!)
          : download.mode === "distributed"
          ? await invoke<DistributedJobSnapshot>("get_distributed_job", { serverUrl: download.serverUrl, jobId: download.jobId })
          : await invoke<JobSnapshot>("get_job_snapshot", { jobId: download.jobId });
        if (superseded()) return;
        failures = 0;
        if (pollingError) {
          const recoveredError = pollingError;
          setError((current) => current === recoveredError ? "" : current);
          pollingError = "";
        }
        const { progress, publishedSnapshot } = adaptSessionDownloadSnapshot(snapshot, download);
        publish(publishedSnapshot);
        setDownloadProgress(progress);
        if (terminalStates.includes(progress.state)) {
          if (!requestBusy.current) {
            requestBusy.current = true;
            try {
              if (followed) {
                followedTaskStore.updateProgress(download.jobId ?? "", { state: progress.state });
                if (!disposed) setActiveDownload({ ...download, state: progress.state });
              } else {
                const next = await request("session_record_download", {
                  workspaceDir: sessionDir, downloadId: download.id, state: progress.state,
                  snapshot: acquisition ? publishedSnapshot : snapshot,
                });
                if (!disposed) {
                  adoptWorkspace(next);
                  setActiveDownload({ ...download, state: progress.state });
                  if (download.mode === "distributed") publish({ ...publishedSnapshot, manifestPath: next.manifest.downloads?.find((item) => item.id === download.id)?.manifestPath || null, failedListPath: progress.failed ? `${download.outputDir}/failed_panoids.txt` : null });
                }
              }
            } finally { requestBusy.current = false; }
            return;
          }
        }
      } catch (reason) {
        if (superseded()) return;
        if (!disposed) {
          const message = String(reason);
          const jobMissing = acquisition
            ? reason instanceof KernelApiError && reason.code === "task_not_found"
            : /job was not found|job not found|(?:distributed_)?job_not_found|任务.*不存在|不存在.*任务/i.test(message);
          if (jobMissing) {
            setError((current) => current === pollingError ? "" : current);
            if (!followed) {
              while (requestBusy.current && !disposed && revision === controlRevision) await new Promise((resolve) => window.setTimeout(resolve, 80));
              if (superseded()) return;
              requestBusy.current = true;
              try {
                const next = await request("session_record_download", { workspaceDir: sessionDir, downloadId: download.id, state: "interrupted" }, { silent: true });
                if (superseded()) return;
                adoptWorkspace(next);
              } catch (saveError) {
                if (superseded()) return;
                setError(String(saveError));
                const current = workspaceRef.current;
                if (current?.workspaceDir === sessionDir) {
                  adoptWorkspace({ ...current, manifest: { ...current.manifest, downloads: current.manifest.downloads?.map((item) => item.id === download.id ? { ...item, state: "interrupted" } : item) } });
                }
              } finally { requestBusy.current = false; }
            } else {
              followedTaskStore.updateProgress(download.jobId ?? "", { state: "interrupted" });
            }
            if (superseded()) return;
            setDownloadProgress((current) => current ? { ...current, state: "interrupted" } : current);
            setDownloadNotice(acquisition ? text(
              "下载任务已中断。可从下载记录重新开始下载。",
              "The download task was interrupted. Restart it from the download history.", "La tarea de descarga se interrumpió. Reiníciala desde el historial de descargas.", "ダウンロードタスクが中断されました。ダウンロード履歴から再開してください。",
            ) : text(
              "下载任务已中断（应用重启后原内存任务已不存在）。可在下方下载记录中点击“继续下载”，从断点恢复。",
              "The download was interrupted because the in-memory job no longer exists after the app restarted. Use “Resume download” in the download history below to continue from the checkpoint.",
              "La descarga se interrumpió porque la tarea en memoria ya no existe tras reiniciar. Usa “Continuar descarga” en el historial para reanudarla.",
              "アプリ再起動後、メモリ上のタスクが存在しないためダウンロードが中断されました。下の履歴の「ダウンロードを再開」から続行できます。",
            ));
            setActiveDownload({ ...download, state: "interrupted" });
            return;
          } else {
            failures += 1;
            if (!followed && (acquisition || download.mode === "distributed")) needsController = true;
            pollingError = message;
            setError(message);
          }
        }
      }
      if (!disposed) timer = window.setTimeout(poll, Math.min(30_000, 1200 * 2 ** Math.min(failures, 5)));
    }
    void poll();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [activeDownload?.jobId, activeDownload?.state, desktop, controllerPort]);
}
