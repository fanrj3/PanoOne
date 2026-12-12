import { invoke, isTauri } from "./lib/invoke";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { languageStorageKey, useDocumentLanguage, type Locale } from "./i18n";
import { writeLaunchSelection } from "./lib/appStorage";
import { loadRecentProjects, rememberRecentProject, removeRecentProject, type RecentProject } from "./lib/recentProjects";
import { isWebRuntime } from "./lib/webRuntime";
import { beginFirstPanoramaTour, createTourProject, useFirstPanoramaGuide } from "./lib/onboarding";
import { startProjectFailure, type StartProjectFailure } from "./lib/startProjectErrors";
import { startProjectBusyTransition } from "./lib/startProjectTransition";
import { StartBusyOverlay, StartView } from "./views/StartView";
import { Button } from "@/components/ui/button";
import { DesktopCloseDialog } from "./components/DesktopCloseDialog";

/** Resolves once the start page's images (earth poster, logo) can paint, or after `limitMs`. */
function startImagesReady(limitMs: number) {
  const images = Array.from(document.querySelectorAll<HTMLImageElement>(".start-window-shell img"));
  return Promise.race([
    Promise.all(images.map((image) => image.decode().catch(() => undefined))),
    new Promise<void>((resolve) => window.setTimeout(resolve, limitMs)),
  ]);
}

/**
 * 启动窗口：选择项目入口后，
 * 写好启动参数、显示主窗口并隐藏自己（主窗口的“主页”按钮会把这里重新显示）。
 */

export function StartWindow({ initialLanguage }: { initialLanguage: Locale }) {
  const [failure, setFailure] = useState<StartProjectFailure | null>(null);
  const [creating, setCreating] = useState(false);
  const [busyKind, setBusyKind] = useState<"create" | "open">("create");
  const [busyProject, setBusyProject] = useState<{ name: string; path: string } | null>(null);
  const [createProgress, setCreateProgress] = useState<{ stage?: string; completed?: number; total?: number }>({});
  const [createElapsed, setCreateElapsed] = useState(0);
  const [recentProjects, setRecentProjects] = useState<RecentProject[]>(() => loadRecentProjects());
  const [recentResetKey, setRecentResetKey] = useState(0);
  const [firstPanoramaGuide, setFirstPanoramaGuide] = useFirstPanoramaGuide();
  // Downloads run on the desktop Kernel only, so the browser runtime never offers the guide.
  // The card shows on a first visit; afterwards StartView keeps a quieter entry to repeat it.
  const tourAvailable = isTauri() && !isWebRuntime();
  const firstDownloadOffer = tourAvailable && recentProjects.length === 0
    && firstPanoramaGuide !== "done" && firstPanoramaGuide !== "dismissed";
  const operationLock = useRef(false);
  const language = initialLanguage;
  useDocumentLanguage(language);
  const text = (zh: string, en: string, es = en, ja = en) => ({ zh, en, es, ja }[language]);

  function showFailure(reason: unknown, operation: "open" | "create", path?: string) {
    setFailure(startProjectFailure(reason, operation, path));
    // invoke already records IPC failures; picker and browser errors also need
    // a diagnostic record without exposing their raw content in the launcher.
    if (!(reason && typeof reason === "object" && "panoonDiagnostics" in reason)) {
      void import("./lib/runtimeLogger").then(({ reportRuntimeError }) => {
        reportRuntimeError(reason, "START_PROJECT_FAILED", "start-project");
      }).catch(() => undefined);
    }
  }

  useEffect(() => {
    if (!creating) return;
    let disposed = false;
    let pollTimer: number;
    let elapsedTimer: number;
    const startedAt = Date.now();
    setCreateElapsed(0);
    async function poll() {
      try {
        const value = await invoke<{ stage?: string; completed?: number; total?: number }>("metadata_progress");
        if (!disposed) setCreateProgress(value);
      } catch {
        // The create request itself reports the real error.
      }
      if (!disposed) pollTimer = window.setTimeout(poll, 600);
    }
    void poll();
    elapsedTimer = window.setInterval(() => {
      if (!disposed) setCreateElapsed(Math.max(0, Math.round((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => {
      disposed = true;
      window.clearTimeout(pollTimer);
      window.clearInterval(elapsedTimer);
    };
  }, [creating]);

  function createStageLabel(stage?: string): string {
    if (stage === "starting") return text("正在启动元信息程序…", "Starting the metadata runtime…", "Iniciando el motor de metadatos…", "メタデータ処理を起動しています…");
    if (stage === "creating_project") return text("正在写入项目文件…", "Writing project files…", "Escribiendo los archivos del proyecto…", "プロジェクトファイルを書き込んでいます…");
    if (stage === "opening_project") return text("正在读取项目…", "Reading the project…", "Leyendo el proyecto…", "プロジェクトを読み込んでいます…");
    if (stage === "restoring_metadata") return text("正在检查已保存的采集记录…", "Checking saved collection records…", "Verificando los registros guardados…", "保存済みの取得記録を確認しています…");
    if (stage === "saving_metadata") return text("正在生成已有元信息结果…", "Preparing saved metadata results…", "Preparando los resultados guardados…", "保存済みのメタデータ結果を準備しています…");
    if (stage === "building_metadata_index") return text("正在建立元信息查询索引…", "Building the metadata index…", "Creando el índice de metadatos…", "メタデータ検索インデックスを作成しています…");
    return text("首次启动可能需要几秒…", "The first start may take a moment…", "El primer inicio puede tardar…", "初回起動には少し時間がかかります…");
  }

  function requestMetadataWhenIdle(request: Record<string, unknown>): Promise<unknown> {
    return invoke<unknown>("metadata_request", { request, waitForIdle: true });
  }

  async function beginProjectOperation(kind: "create" | "open", path: string) {
    const name = recentProjects.find((project) => project.path === path)?.name
      || path.split(/[\\/]/).filter(Boolean).pop() || path;
    // Prepare only the selected row's shared elements for the old snapshot.
    flushSync(() => setBusyProject({ name, path }));
    await startProjectBusyTransition(() => {
      setBusyKind(kind);
      setCreateProgress({ stage: "starting" });
      setCreating(true);
    });
  }

  async function stageWorkspace(projectDir: string, workspace: unknown) {
    if (!isTauri() || isWebRuntime()) return;
    await invoke("stage_project_workspace", { path: projectDir, workspace });
  }

  /**
   * Open a project on the Start page, keeping the progress overlay visible
   * until the runtime has finished inspecting it. The resulting workspace is
   * handed to the hidden main window so it does not spawn the runtime again.
   */
  async function openProjectFromStart(projectDir: string) {
    const target = projectDir.trim().replace(/[\\/]+$/, "");
    if (!target || operationLock.current) return;
    operationLock.current = true;
    setFailure(null);
    try {
      if (isWebRuntime()) {
        await openMain("project", target);
        return;
      }
      await beginProjectOperation("open", target);
      const workspace = await requestMetadataWhenIdle({
        action: "session_open", workspaceDir: target, operationModules: [],
      });
      const projectDir = (workspace as { workspaceDir?: unknown })?.workspaceDir;
      const openedDir = typeof projectDir === "string" && projectDir.trim() ? projectDir : target;
      await stageWorkspace(openedDir, workspace);
      await openMain("project", openedDir);
    } catch (reason) {
      showFailure(reason, "open", target);
    } finally {
      operationLock.current = false;
      setCreating(false);
      setBusyProject(null);
      setCreateProgress({});
    }
  }

  useEffect(() => {
    if (!isTauri()) return;
    // The transparent native window exposes only the rounded shell's corners;
    // each visible surface paints inside the shell's single rounded clip.
    // The window stays hidden until this call, so wait for the page's images:
    // it then opens on the earth and logo, not the bare scene colour.
    // Never wait more than a second.
    void startImagesReady(1000)
      .then(() => invoke("configure_start_window", { radius: Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--start-window-radius")) || 32, continuous: CSS.supports("corner-shape", "superellipse(1.25)") }))
      .catch(() => undefined);
    let disposed = false;
    let dispose: (() => void) | undefined;
    void listen("start-window-reset", () => {
      if (!operationLock.current) {
        setFailure(null);
        setRecentProjects(loadRecentProjects());
        setRecentResetKey(value => value + 1);
      }
    }).then((unlisten) => { if (disposed) unlisten(); else dispose = unlisten; });
    return () => { disposed = true; dispose?.(); };
  }, []);

  async function openMain(mode: "quick" | "project", projectDir = "") {
    writeLaunchSelection(mode, projectDir);
    try {
      window.localStorage.setItem(languageStorageKey, JSON.stringify(language));
    } catch {
      // The main window still falls back to its prepared locale when storage is unavailable.
    }
    if (mode === "project" && projectDir) setRecentProjects(rememberRecentProject(projectDir));
    if (isWebRuntime()) {
      // The browser has a single window: mark entry and reload into the workbench.
      document.cookie = "panoon_web_entered=1; path=/";
      window.location.assign("/");
      return;
    }
    // Rust 显示主窗口，并通过 IPC 传递项目选择。
    await invoke("show_main_window", { mode, projectDir });
    await getCurrentWindow().hide().catch(() => undefined);
  }

  /**
   * The tour creates its sample project under Documents\PanoOn without a folder
   * picker and opens it on the area page (docs/design/first-panorama-onboarding.md §5).
   */
  async function startFirstDownload() {
    if (operationLock.current) return;
    operationLock.current = true;
    setFailure(null);
    try {
      if (!isTauri() || isWebRuntime()) throw new Error("Desktop operation unavailable: creating a local project");
      await beginProjectOperation("create", text("纽约街区示例", "New York block sample", "Ejemplo de manzana de Nueva York", "ニューヨーク街区のサンプル"));
      const projectDir = await createTourProject(language);
      beginFirstPanoramaTour(projectDir);
      await openMain("project", projectDir);
    } catch (reason) {
      showFailure(reason, "create");
    } finally {
      operationLock.current = false;
      setCreating(false);
      setBusyProject(null);
      setCreateProgress({});
    }
  }

  function projectDirectoryFromFile(pathValue: string): string {
    const normalized = pathValue.trim().replace(/[\\/]+$/, "");
    const separatorIndex = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
    return separatorIndex > 0 ? normalized.slice(0, separatorIndex) : normalized;
  }

  async function createProject() {
    if (operationLock.current) return;
    operationLock.current = true;
    setFailure(null);
    try {
      if (!isTauri()) throw new Error("Desktop operation unavailable: creating a local project");
      const directory = await open({ directory: true, multiple: false });
      if (typeof directory !== "string" || !directory.trim()) return;
      const target = directory.trim().replace(/[\\/]+$/, "");
      await beginProjectOperation("create", target);
      const separator = target.includes("\\") ? "\\" : "/";
      const parts = target.split(/[\\/]/);
      const name = parts.length > 1 ? parts.pop() ?? "" : target;
      let parentDir = parts.join(separator);
      if (/^[A-Za-z]:$/.test(parentDir)) parentDir += separator;
      const workspace = await requestMetadataWhenIdle({
        action: "session_create", parentDir: parentDir || target, name, kind: "project",
      });
      // create_session 会为同名项目选择新目录，后续使用返回的项目路径。
      const sessionDir = (workspace as { workspaceDir?: unknown })?.workspaceDir;
      const projectDir = typeof sessionDir === "string" && sessionDir.trim() ? sessionDir : target;
      await stageWorkspace(projectDir, workspace);
      await openMain("project", projectDir);
    } catch (reason) {
      showFailure(reason, "create");
    } finally {
      operationLock.current = false;
      setCreating(false);
      setBusyProject(null);
      setCreateProgress({});
    }
  }

  const closeLabel = text("关闭", "Close", "Cerrar", "閉じる");
  return (
    <div className="start-window-shell">
      <DesktopCloseDialog language={language} windowLabel="start" />
      {!isWebRuntime() && <div className="start-drag-region" data-tauri-drag-region aria-hidden="true" />}
      {!isWebRuntime() && <Button type="button" variant="outline" size="icon" className="start-window-close" aria-label={closeLabel} title={closeLabel} onClick={() => { void getCurrentWindow().close(); }}><X size={16} /></Button>}
      <div className="start-window-content" aria-busy={creating} ref={(node) => { node?.toggleAttribute("inert", creating); }}>
        <StartView
          language={language}
          disabled={creating}
          transitionProjectPath={busyProject?.path}
          onNewProject={createProject}
          onOpenProject={openProjectFromStart}
          onOpenProjectFile={(projectFile) => openProjectFromStart(projectDirectoryFromFile(projectFile))}
          recentProjects={recentProjects}
          recentResetKey={recentResetKey}
          onOpenRecentProject={openProjectFromStart}
          onRemoveRecentProject={(directory) => setRecentProjects(removeRecentProject(directory))}
          onShowError={(reason) => showFailure(reason, "open")}
          failure={failure}
          onDismissError={() => setFailure(null)}
          onRetryOpen={openProjectFromStart}
          firstDownloadOffer={firstDownloadOffer}
          onStartFirstDownload={tourAvailable ? startFirstDownload : undefined}
          onDismissFirstDownload={() => setFirstPanoramaGuide("dismissed")}
        />
      </div>
      {creating && <StartBusyOverlay
        project={busyProject}
        label={busyKind === "open"
          ? text("正在打开项目…", "Opening project…", "Abriendo el proyecto…", "プロジェクトを開いています…")
          : text("正在创建项目…", "Creating project…", "Creando el proyecto…", "プロジェクトを作成しています…")}
        detail={createStageLabel(createProgress.stage)}
        elapsedSeconds={createElapsed}
        progress={createProgress.total ? { completed: createProgress.completed || 0, total: createProgress.total } : null}
      />}
    </div>
  );
}
