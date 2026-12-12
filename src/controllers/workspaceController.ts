import { invoke, isTauri } from "../lib/invoke";
import { open } from "@tauri-apps/plugin-dialog";
import { useMemo, useRef, type Dispatch, type SetStateAction } from "react";
import type { JobConfig } from "../lib/appStorage";
import { workspaceDir, workspaceImageDir } from "../lib/workspace";

/**
 * Resolve the Documents-based default workspace root once during bootstrap, so
 * a fresh install already owns a workspace. Returns "" when no root can be
 * resolved, which leaves the explicit empty state in place.
 */
export async function resolveDefaultWorkspaceRoot(): Promise<string> {
  if (!isTauri()) return "";
  try {
    return (await invoke<string>("default_workspace_root")).trim();
  } catch {
    return "";
  }
}

/** Point a config at a workspace root while keeping the current workspace name. */
export function applyWorkspaceRoot(config: JobConfig, workspaceRoot: string): JobConfig {
  return { ...config, workspaceRoot, outputDir: workspaceImageDir(workspaceRoot, config.workspaceName) };
}

export type WorkspaceActions = {
  chooseRoot: () => void;
  openFolder: () => void;
  resetRoot: () => void;
};

/**
 * Global workspace actions for the application shell. Handlers stay stable so
 * the memoized sidebar does not re-render on unrelated App updates.
 */
export function useWorkspaceController({
  config,
  defaultWorkspaceRoot,
  onSetConfig,
}: {
  config: JobConfig;
  defaultWorkspaceRoot: string;
  onSetConfig: Dispatch<SetStateAction<JobConfig>>;
}): WorkspaceActions {
  const latestRef = useRef({ config, defaultWorkspaceRoot, onSetConfig });
  latestRef.current = { config, defaultWorkspaceRoot, onSetConfig };
  return useMemo<WorkspaceActions>(() => ({
    chooseRoot: () => {
      if (!isTauri()) return;
      void open({ directory: true, multiple: false }).then((selected) => {
        if (typeof selected !== "string") return;
        latestRef.current.onSetConfig((current) => applyWorkspaceRoot(current, selected));
      }).catch(() => {});
    },
    openFolder: () => {
      const latest = latestRef.current;
      if (!isTauri() || !latest.config.workspaceRoot.trim()) return;
      // Materialize the workspace first so the folder always exists to open.
      void invoke<string>("ensure_workspace", {
        root: latest.config.workspaceRoot,
        name: latest.config.workspaceName,
      }).then((workspace) => invoke("open_path", { path: workspace })).catch(() => {});
    },
    resetRoot: () => {
      const latest = latestRef.current;
      if (!latest.defaultWorkspaceRoot) return;
      latest.onSetConfig((current) => applyWorkspaceRoot(current, latest.defaultWorkspaceRoot));
    },
  }), []);
}

/** Workspace label data for the shell: folder name plus its absolute folder. */
export function workspaceLabel(config: JobConfig) {
  const path = workspaceDir(config.workspaceRoot, config.workspaceName);
  const segments = path.split(/[\\/]/);
  return { name: segments[segments.length - 1] ?? "", path };
}
