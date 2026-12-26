import { isTauri } from "@tauri-apps/api/core";
import { createUpdateRuntimeStore, type UpdateErrorStage } from "../models/updateSnapshot";

type UpdateDownloadEvent =
  | { event: "Started"; data: { contentLength?: number } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" };

type AvailableUpdate = {
  version: string;
  downloadAndInstall: (onEvent?: (event: UpdateDownloadEvent) => void) => Promise<void>;
};

export type UpdateCheckSource = "startup" | "manual";

export const updateRuntimeStore = createUpdateRuntimeStore();

let availableUpdate: AvailableUpdate | null = null;
let checkPromise: Promise<void> | null = null;
let installPromise: Promise<boolean> | null = null;

// Tauri reports the same error for a missing feed and other non-success
// statuses. Only an independent, successful GitHub response can confirm this.
async function noStableRelease(error: unknown): Promise<boolean> {
  const message = error instanceof Error ? error.message : String(error);
  if (message !== "Could not fetch a valid release JSON from the remote") return false;
  try {
    const { invoke } = await import("../lib/invoke");
    return await invoke<boolean>("github_has_no_stable_release") === true;
  } catch {
    return false;
  }
}

export function checkForUpdates(source: UpdateCheckSource = "manual") {
  if (installPromise) return installPromise.then(() => undefined);
  if (checkPromise) return checkPromise;
  const operation = (async () => {
    availableUpdate = null;
    updateRuntimeStore.publish({ state: "checking", version: "", error: "", errorStage: "", phase: "" });
    try {
      if (!isTauri()) {
        availableUpdate = null;
        updateRuntimeStore.publish({
          state: "current",
          version: "",
          errorStage: "",
          checkedAtMillis: Date.now(),
          noticeDismissed: source === "startup",
        });
        return;
      }
      const { check } = await import("@tauri-apps/plugin-updater");
      const update = await check();
      availableUpdate = update;
      updateRuntimeStore.publish({
        state: update ? "available" : "current",
        version: update?.version ?? "",
        error: "",
        errorStage: "",
        checkedAtMillis: Date.now(),
        noticeDismissed: false,
      });
    } catch (error) {
      if (await noStableRelease(error)) {
        updateRuntimeStore.publish({
          state: "unpublished", checkedAtMillis: Date.now(), noticeDismissed: true,
        });
        return;
      }
      updateRuntimeStore.publish({
        state: "error",
        version: "",
        error: String(error),
        errorStage: "checking",
        checkedAtMillis: Date.now(),
        noticeDismissed: source === "startup",
      });
    }
  })();
  checkPromise = operation;
  void operation.finally(() => {
    if (checkPromise === operation) checkPromise = null;
  });
  return operation;
}

export function installAvailableUpdate(): Promise<boolean> {
  if (installPromise) return installPromise;
  if (!availableUpdate) return Promise.resolve(false);
  const update = availableUpdate;
  const version = update.version;
  const operation = (async () => {
    let errorStage: UpdateErrorStage = "installing";
    updateRuntimeStore.publish({
      state: "installing",
      error: "",
      errorStage: "",
      noticeDismissed: true,
      phase: "downloading",
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
    });
    try {
      // 确认本次安装目录中的受管进程已经退出后，才能继续安装。
      const { invoke } = await import("../lib/invoke");
      await invoke("begin_runtime_maintenance");
      errorStage = "downloading";
      let downloadedBytes = 0;
      let totalBytes = 0;
      await update.downloadAndInstall((event) => {
        if (event.event === "Started") {
          totalBytes = event.data.contentLength ?? 0;
          updateRuntimeStore.publish({ phase: "downloading", totalBytes });
          return;
        }
        if (event.event === "Progress") {
          downloadedBytes += event.data.chunkLength ?? 0;
          const percent = totalBytes > 0
            ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
            : 0;
          updateRuntimeStore.publish({ phase: "downloading", downloadedBytes, percent });
          return;
        }
        errorStage = "installing";
        updateRuntimeStore.publish({ phase: "installing", percent: 100 });
      });
      errorStage = "installing";
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
      return true;
    } catch (error) {
      let message = String(error);
      try {
        const { invoke } = await import("../lib/invoke");
        await invoke("end_runtime_maintenance");
      } catch (maintenanceError) {
        message += `\n无法结束应用维护：${String(maintenanceError)}`;
      }
      updateRuntimeStore.publish({
        state: "error",
        version,
        error: message,
        errorStage,
        noticeDismissed: true,
        phase: "",
      });
      return false;
    }
  })();
  installPromise = operation;
  void operation.finally(() => {
    if (installPromise === operation) installPromise = null;
  });
  return operation;
}

export function dismissUpdateNotice() {
  updateRuntimeStore.publish({ noticeDismissed: true });
}
