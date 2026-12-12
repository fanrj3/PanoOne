import { invoke, isTauri } from "./invoke";
import { listen } from "@tauri-apps/api/event";
import { readLaunchSelection } from "./appStorage";
import { isWebRuntime } from "./webRuntime";

export type LaunchSelection = { launchMode: "quick" | "project"; pendingProjectDir: string; selectionId?: string };
type DesktopLaunchSelection = { mode: "project"; projectDir: string; selectionId: string };

/** 桌面窗口读取本次启动中已经提交的选择，浏览器继续使用保存的选择。 */
export function subscribeLaunchSelection(onSelection: (selection: LaunchSelection) => void, onError: (reason: unknown) => void): () => void {
  const desktop = isTauri() && !isWebRuntime();
  let disposed = false;
  let generation = 0;
  function adopt(selection: DesktopLaunchSelection) {
    onSelection({ launchMode: "project", pendingProjectDir: selection.projectDir, selectionId: selection.selectionId });
  }
  async function syncSelection() {
    const current = ++generation;
    if (desktop) {
      const selection = await invoke<DesktopLaunchSelection | null>("get_launch_selection");
      if (!disposed && current === generation && selection) adopt(selection);
    } else if (!disposed) {
      onSelection(readLaunchSelection());
    }
  }
  function refreshSelection() {
    void syncSelection().catch((reason) => { if (!disposed) onError(reason); });
  }
  function onLaunchStorage(event: StorageEvent) {
    if (event.key === "panoon.launchMode" || event.key === "panoon.pendingProject") refreshSelection();
  }
  function onLaunchEvent(event: { payload: DesktopLaunchSelection }) {
    if (disposed) return;
    generation += 1;
    adopt(event.payload);
  }
  window.addEventListener("storage", onLaunchStorage);
  window.addEventListener("focus", refreshSelection);
  let unlisten: (() => void) | undefined;
  if (desktop) {
    void listen<DesktopLaunchSelection>("launch-selection", onLaunchEvent)
      .then((next) => {
        if (disposed) { next(); return; }
        unlisten = next;
        refreshSelection();
      }).catch((reason) => { if (!disposed) onError(reason); });
  } else refreshSelection();
  return () => {
    disposed = true;
    window.removeEventListener("storage", onLaunchStorage);
    window.removeEventListener("focus", refreshSelection);
    unlisten?.();
  };
}
