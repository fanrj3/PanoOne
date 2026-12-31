import {
  Activity,
  Bot,
  ChevronDown,
  CircleArrowUp,
  CircleCheck,
  CircleDot,
  CirclePause,
  CircleSlash,
  CircleX,
  Copy,
  Download,
  Database,
  FolderTree,
  Gauge,
  Home,
  Info,
  MapPinned,
  Minus,
  Puzzle,
  Server,
  Square,
  Settings2,
  TriangleAlert,
  Undo2,
  X,
} from "lucide-react";
import { invoke, isTauri } from "../lib/invoke";
import { setTheme as setAppTheme } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import { useTheme } from "next-themes";
import { usePalettePreferences } from "../components/AppThemeProvider";
import { normalizeTheme } from "../lib/themePreferences";
import type { DownloadRuntimeStore } from "../models/downloadSnapshot";
import { updateRuntimeStore } from "../controllers/updateController";
import type { I18nResource } from "../i18n";
import { areaJobStore } from "../models/areaJobSnapshot";
import { workerConnectionStore } from "../lib/workersSetup";
import { isWebRuntime } from "../lib/webRuntime";
import { watchClearChrome } from "../lib/windowChrome";
import { watchWorkspaceHeader } from "../lib/workspaceHeader";
import { projectFlowStatusStore, type ProjectFlowStatus } from "../lib/projectFlowStatus";
import { formatTemplate } from "../lib/uiFormatters";
import {
  areaDownloadProgress,
  imageDownloadProgress,
  isActiveDesktopProgress,
  selectDesktopTaskProgress,
  type DesktopTaskProgress,
} from "../models/desktopTaskProgress";
import { Progress } from "@/components/ui/progress";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import { NotificationBell } from "../components/feedback/NotificationStack";

export type ActiveView = "download" | "metadata" | "area" | "workers" | "activity" | "ai" | "plugins" | "preferences" | "about";
export type NavigationPreloads = Partial<Record<ActiveView, () => void>>;
type NavigationCommand = (view: ActiveView) => void;

type NavigationItem = { view: ActiveView; Icon: typeof Download };
type NavigationGroupId = "pipeline" | "execution" | "system";

/** The sidebar groups pages by what the researcher is doing: the data pipeline, running work, and the app itself. */
const NAVIGATION_GROUPS: Array<{ id: NavigationGroupId; items: NavigationItem[] }> = [
  { id: "pipeline", items: [{ view: "area", Icon: MapPinned }, { view: "metadata", Icon: Database }, { view: "download", Icon: Download }] },
  { id: "execution", items: [{ view: "workers", Icon: Server }, { view: "activity", Icon: Activity }, { view: "ai", Icon: Bot }] },
  { id: "system", items: [{ view: "plugins", Icon: Puzzle }, { view: "preferences", Icon: Settings2 }, { view: "about", Icon: Info }] },
];

const NAVIGATION_ITEMS: NavigationItem[] = NAVIGATION_GROUPS.flatMap(({ items }) => items);

function formatFlowCount(value: number) {
  const locale = typeof document !== "undefined" ? document.documentElement.lang || undefined : undefined;
  return new Intl.NumberFormat(locale, value >= 100_000 ? { notation: "compact", maximumFractionDigits: 1 } : {}).format(value);
}

/** The open project's progress on a pipeline page, or null for pages (and states) without one. */
function flowStatusText(view: ActiveView, status: ProjectFlowStatus | null, resource: I18nResource) {
  if (!status) return null;
  const copy = resource.projectFlow;
  const notStarted = { text: copy.notStarted, live: false };
  const done = (template: string, count: number) => ({ text: formatTemplate(template, { count: formatFlowCount(count) }), live: false });
  if (view === "area") return status.batches ? done(status.batches === 1 ? copy.batch : copy.batches, status.batches) : notStarted;
  if (view === "metadata") return status.processedRecords !== null ? done(status.processedRecords === 1 ? copy.record : copy.records, status.processedRecords) : notStarted;
  if (view === "download") {
    if (status.downloading) return { text: copy.downloading, live: true };
    return status.downloadedImages !== null ? done(status.downloadedImages === 1 ? copy.image : copy.images, status.downloadedImages) : notStarted;
  }
  return null;
}

/** macOS uses its native title bar (traffic lights + rounded corners); custom chrome is for Windows/Linux. */
function isMacOSWebview(): boolean {
  return typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent);
}

export const DesktopTitleBar = memo(function DesktopTitleBar({ resource }: { resource: I18nResource }) {
  const [maximized, setMaximized] = useState(false);
  const desktop = isTauri();
  const nativeMacWindow = desktop && isMacOSWebview();
  const { theme, forcedTheme } = useTheme();
  const { palette } = usePalettePreferences();
  // Only Catppuccin fixes the scheme by flavor. Other palettes briefly force
  // the first paint, but System must keep tracking macOS after startup.
  const nativeTheme = normalizeTheme(palette === "catppuccin" ? forcedTheme : theme);

  useLayoutEffect(() => {
    if (!nativeMacWindow || isWebRuntime()) return;
    void setAppTheme(nativeTheme === "system" ? null : nativeTheme).catch((error) => {
      console.warn("Could not apply the macOS title bar theme", error);
    });
  }, [nativeMacWindow, nativeTheme]);

  useLayoutEffect(() => {
    if (!desktop || nativeMacWindow) return;
    document.documentElement.dataset.windowChrome = "custom";
    const stopClearChrome = watchClearChrome();
    const appWindow = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    const syncMaximized = () => {
      void appWindow.isMaximized().then(setMaximized).catch(() => undefined);
    };
    syncMaximized();
    void appWindow.onResized(syncMaximized).then((next) => { unlisten = next; }).catch(() => undefined);
    return () => {
      unlisten?.();
      stopClearChrome();
      delete document.documentElement.dataset.windowChrome;
    };
  }, [desktop, nativeMacWindow]);

  async function minimizeWindow() {
    if (!desktop) return;
    await getCurrentWindow().minimize();
  }

  async function toggleMaximizeWindow() {
    if (!desktop) return;
    const appWindow = getCurrentWindow();
    await appWindow.toggleMaximize();
    setMaximized(await appWindow.isMaximized());
  }

  async function closeWindow() {
    if (!desktop) return;
    await getCurrentWindow().close();
  }

  if (nativeMacWindow) return null;

  return (
    <div className="desktop-titlebar" data-tauri-drag-region aria-label={resource.common.appName}>
      <div
        className="desktop-titlebar-drag-region"
        data-tauri-drag-region
      />
      <div className="desktop-window-controls">
        <Button type="button" variant="ghost" size="icon" title={resource.appShell.minimizeWindow} aria-label={resource.appShell.minimizeWindow} onClick={() => { void minimizeWindow(); }}><Minus /></Button>
        <Button type="button" variant="ghost" size="icon" title={resource.appShell.maximizeWindow} aria-label={resource.appShell.maximizeWindow} onClick={() => { void toggleMaximizeWindow(); }}>{maximized ? <Copy className="desktop-restore-icon" /> : <Square />}</Button>
        <Button type="button" variant="ghost" size="icon" className="desktop-window-close" title={resource.appShell.closeWindow} aria-label={resource.appShell.closeWindow} onClick={() => { void closeWindow(); }}><X /></Button>
      </div>
    </div>
  );
});

function calculateDownloadProgress(progress: DesktopTaskProgress | null) {
  return progress?.percent ?? 0;
}

/** A finished, stopped or paused task shows its outcome in the collapsed status, not a percentage that reads as running. */
const SETTLED_TASK_ICONS: Partial<Record<string, typeof CircleCheck>> = {
  completed: CircleCheck,
  failed: CircleX,
  cancelled: CircleSlash,
  pausing: CirclePause,
  paused: CirclePause,
};

function navigationLabel(resource: I18nResource, view: ActiveView) {
  return view === "workers" ? resource.workers.nav : resource.navigation[view];
}

async function openStartWindowFromSidebar() {
  if (isWebRuntime()) {
    window.location.assign("/?window=start");
    return;
  }
  if (!isTauri()) return;
  await invoke("reset_start_window");
  const start = await WebviewWindow.getByLabel("start");
  if (!start) return;
  await start.show();
  await start.setFocus();
  await getCurrentWindow().hide();
}

function useUpdateAvailableVersion() {
  return useSyncExternalStore(updateRuntimeStore.subscribe, updateRuntimeStore.getSnapshot).version || null;
}

function NavigationButtons({
  items,
  activeView,
  resource,
  preloads,
  onNavigate,
  updateAvailableVersion,
}: {
  items: NavigationItem[];
  activeView: ActiveView;
  resource: I18nResource;
  preloads: NavigationPreloads;
  onNavigate: NavigationCommand;
  updateAvailableVersion?: string | null;
}) {
  const { isMobile, setOpenMobile } = useSidebar();
  const workerLocked = useSyncExternalStore(
    workerConnectionStore.subscribe,
    workerConnectionStore.getRemoteWorkerActiveSnapshot,
  );
  const flowStatus = useSyncExternalStore(projectFlowStatusStore.subscribe, projectFlowStatusStore.getSnapshot);

  return items.map(({ view, Icon }) => {
    const active = activeView === view;
    const preload = preloads[view];
    const label = navigationLabel(resource, view);
    const locked = workerLocked && (view === "area" || view === "metadata");
    // A locked page says why in place of its progress line, so the disabled item is not a dead end.
    const flow = locked ? { text: resource.projectFlow.lockedRemote, live: false } : flowStatusText(view, flowStatus, resource);
    const flowId = flow ? `app-nav-status-${view}` : undefined;
    return (
      <SidebarMenuItem key={view}>
        <SidebarMenuButton
          type="button"
          className="app-nav-item"
          isActive={active}
          // aria-disabled, not disabled: the item stays focusable, so its tooltip can say why it is locked.
          aria-disabled={locked || undefined}
          tooltip={flow ? `${label} · ${flow.text}` : label}
          aria-current={active ? "page" : undefined}
          aria-describedby={flowId}
          data-has-status={flow ? true : undefined}
          data-update-available={view === "about" && !!updateAvailableVersion}
          onPointerEnter={preload}
          onFocus={preload}
          onClick={() => {
            if (locked) return;
            onNavigate(view);
            if (isMobile) setOpenMobile(false);
          }}
        >
          <Icon aria-hidden="true" />
          {flow ? (
            // The status line is the button's description, not part of its name.
            <span className="app-nav-text">
              <span>{label}</span>
              <span id={flowId} className="app-flow-status" aria-hidden="true" data-live={flow.live || undefined}>{flow.text}</span>
            </span>
          ) : <span>{label}</span>}
        </SidebarMenuButton>
        {view === "about" && updateAvailableVersion ? (
          <SidebarMenuBadge className="app-update-nav-badge">{resource.updates.badge}</SidebarMenuBadge>
        ) : null}
      </SidebarMenuItem>
    );
  });
}

export type AppSidebarProps = {
  activeView: ActiveView;
  resource: I18nResource;
  activeProfileLabel: string;
  provider: string;
  sourceSizeMode: "manual" | "auto";
  mapillaryImageSize: string;
  zoom: number;
  workers: number;
  jpegQuality: number;
  preloads: NavigationPreloads;
  onNavigate: NavigationCommand;
  workspaceName: string;
  workspacePath: string;
  onChooseWorkspaceRoot: () => void;
  onOpenWorkspaceFolder: () => void;
  onResetWorkspaceRoot: () => void;
};

export const AppSidebar = memo(function AppSidebar({
  activeView,
  resource,
  activeProfileLabel,
  provider,
  sourceSizeMode,
  mapillaryImageSize,
  zoom,
  workers,
  jpegQuality,
  preloads,
  onNavigate,
  workspaceName,
  workspacePath,
  onChooseWorkspaceRoot,
  onOpenWorkspaceFolder,
  onResetWorkspaceRoot,
}: AppSidebarProps) {
  const { state } = useSidebar();
  const updateAvailableVersion = useUpdateAvailableVersion();
  const [profileOpen, setProfileOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const toggleLabel = state === "collapsed" ? resource.appShell.expandSidebar : resource.appShell.collapseSidebar;
  const sourceLabel = provider !== "google" && provider !== "mapillary" ? provider : sourceSizeMode === "auto"
    ? resource.preferences.sourceSizeAuto
    : provider === "mapillary"
      ? `Mapillary ${mapillaryImageSize}`
      : `${resource.preferences.googleZoom} ${zoom}`;

  return (
    <Sidebar
      className="app-sidebar"
      collapsible="icon"
      mobileTitle={resource.appShell.mainNavigation}
      mobileDescription={resource.appShell.subtitle}
    >
      <SidebarHeader className="app-sidebar-header">
        <strong className="sidebar-brand">{resource.common.appName}</strong>
        <span className="sidebar-header-actions">
          <Button type="button" variant="ghost" size="icon" className="sidebar-home-button" aria-label={resource.appShell.home} title={resource.appShell.home} onClick={() => { void openStartWindowFromSidebar(); }}>
            <Home aria-hidden="true" />
          </Button>
          <SidebarTrigger className="sidebar-main-trigger" aria-label={toggleLabel} title={toggleLabel} />
        </span>
      </SidebarHeader>
      <SidebarContent>
        <nav className="app-nav" aria-label={resource.appShell.mainNavigation}>
          {NAVIGATION_GROUPS.map(({ id, items }) => (
            <SidebarGroup key={id} className="app-nav-group">
              <SidebarGroupLabel id={`app-nav-group-${id}`}>{resource.projectFlow.groups[id]}</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu className="nav-list" aria-labelledby={`app-nav-group-${id}`}>
                  <NavigationButtons
                    items={items}
                    activeView={activeView}
                    resource={resource}
                    preloads={preloads}
                    onNavigate={onNavigate}
                    updateAvailableVersion={updateAvailableVersion}
                  />
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          ))}
        </nav>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu className="gap-1">
          <SidebarMenuItem>
            <Popover open={workspaceOpen} onOpenChange={setWorkspaceOpen}>
              <PopoverTrigger asChild>
                <SidebarMenuButton
                  className="sidebar-workspace"
                  size="lg"
                  title={workspacePath}
                >
                  <FolderTree aria-hidden="true" />
                  <span className="sidebar-profile-copy">
                    <small>{resource.appShell.workspace}</small>
                    <strong>{workspaceName || "—"}</strong>
                    <small>{workspacePath || "—"}</small>
                  </span>
                </SidebarMenuButton>
              </PopoverTrigger>
              <PopoverContent
                className="sidebar-workspace-popover"
                side="right"
                align="end"
                sideOffset={12}
                aria-label={resource.appShell.workspace}
              >
                <div className="sidebar-profile-popover-head">
                  <FolderTree aria-hidden="true" />
                  <div>
                    <small>{resource.appShell.workspace}</small>
                    <strong>{workspaceName}</strong>
                  </div>
                </div>
                <p className="sidebar-workspace-path">{workspacePath}</p>
                <div className="sidebar-workspace-actions">
                  <Button type="button" variant="outline" onClick={onChooseWorkspaceRoot}>{resource.appShell.changeWorkspaceRoot}</Button>
                  <Button type="button" variant="outline" onClick={onOpenWorkspaceFolder}>{resource.appShell.openWorkspaceFolder}</Button>
                  <Button type="button" variant="ghost" onClick={onResetWorkspaceRoot}>{resource.appShell.resetWorkspaceRoot}</Button>
                </div>
              </PopoverContent>
            </Popover>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <Popover open={profileOpen} onOpenChange={setProfileOpen}>
              <PopoverTrigger asChild>
                <SidebarMenuButton
                  className="sidebar-profile"
                  size="lg"
                  title={activeProfileLabel}
                >
                  <Gauge aria-hidden="true" />
                  <span className="sidebar-profile-copy">
                    <small>{resource.appShell.currentProfile}</small>
                    <strong>{activeProfileLabel}</strong>
                    <small>{formatTemplate(resource.appShell.profileSummary, { source: sourceLabel, workers, quality: jpegQuality })}</small>
                  </span>
                </SidebarMenuButton>
              </PopoverTrigger>
              <PopoverContent
                className="sidebar-profile-popover"
                side="right"
                align="end"
                sideOffset={12}
                aria-label={resource.appShell.currentProfile}
              >
                <div className="sidebar-profile-popover-head">
                  <Gauge aria-hidden="true" />
                  <div>
                    <small>{resource.appShell.currentProfile}</small>
                    <strong>{activeProfileLabel}</strong>
                  </div>
                </div>
                <dl>
                  <div><dt>{resource.preferences.sourceSizeMode}</dt><dd>{sourceLabel}</dd></div>
                  <div><dt>{resource.preferences.workersLabel}</dt><dd>{workers}</dd></div>
                  <div><dt>{resource.preferences.jpegQuality}</dt><dd>{jpegQuality}</dd></div>
                </dl>
              </PopoverContent>
            </Popover>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
});

export type AppTopbarProps = {
  activeView: ActiveView;
  resource: I18nResource;
  viewCopy: { title: string; description: string };
  runtimeStore: DownloadRuntimeStore;
  progressOverlayEnabled: boolean;
  preloads: NavigationPreloads;
  onNavigate: NavigationCommand;
  onHome?: () => void;
};

function AppDownloadStatus({
  activeView,
  runtimeStore,
  resource,
  progressOverlayEnabled,
}: {
  activeView: ActiveView;
  runtimeStore: DownloadRuntimeStore;
  resource: I18nResource;
  progressOverlayEnabled: boolean;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    originX: number;
    originY: number;
    startX: number;
    startY: number;
    rect: DOMRect;
    moved: boolean;
  } | null>(null);
  const suppressToggleRef = useRef(false);
  const downloadSnapshot = useSyncExternalStore(runtimeStore.subscribe, runtimeStore.getSnapshot);
  const areaSnapshot = useSyncExternalStore(areaJobStore.subscribe, areaJobStore.getSnapshot);
  const progress = selectDesktopTaskProgress(
    downloadSnapshot ? imageDownloadProgress(downloadSnapshot) : null,
    areaSnapshot ? areaDownloadProgress(areaSnapshot) : null,
    activeView === "area",
  );
  const snapshot = progress;
  const state = progress?.state ?? "";
  const isRunning = isActiveDesktopProgress(progress);
  // A download that finished with failures gets the warning icon, color and label, not the green check.
  const withFailures = progress?.kind === "download" && state === "completed" && !!downloadSnapshot?.failed;
  const stateLabels = progress?.kind === "area" ? resource.areaJob.states : resource.runStatus.states;
  const jobState = state
    ? (withFailures ? resource.runStatus.completedWithFailures : stateLabels[state as keyof typeof stateLabels] ?? state)
    : resource.common.idle;
  const progressPercent = Math.round(calculateDownloadProgress(snapshot));
  const progressCount = snapshot
    ? `${snapshot.completed.toLocaleString()} / ${snapshot.total.toLocaleString()}`
    : "0 / 0";
  const taskOutcome = withFailures ? "completed-with-failures" : state;
  const SettledIcon = isRunning ? undefined : withFailures ? TriangleAlert : SETTLED_TASK_ICONS[state];
  const progressStyle = {
    "--task-offset-x": `${position.x}px`,
    "--task-offset-y": `${position.y}px`,
  } as CSSProperties;
  const hasCustomPosition = Math.abs(position.x) > 0.5 || Math.abs(position.y) > 0.5;

  function startDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.button !== 0) return;
    const container = event.currentTarget.closest<HTMLElement>(".topbar-progress");
    dragRef.current = {
      pointerId: event.pointerId,
      originX: position.x,
      originY: position.y,
      startX: event.clientX,
      startY: event.clientY,
      rect: container?.getBoundingClientRect() ?? event.currentTarget.getBoundingClientRect(),
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const deltaX = event.clientX - drag.startX;
    const deltaY = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(deltaX, deltaY) < 4) return;
    drag.moved = true;
    setIsDragging(true);
    const margin = 8;
    const minDeltaX = margin - drag.rect.left;
    const maxDeltaX = window.innerWidth - margin - drag.rect.right;
    const minDeltaY = margin - drag.rect.top;
    const maxDeltaY = window.innerHeight - margin - drag.rect.bottom;
    setPosition({
      x: drag.originX + Math.min(maxDeltaX, Math.max(minDeltaX, deltaX)),
      y: drag.originY + Math.min(maxDeltaY, Math.max(minDeltaY, deltaY)),
    });
  }

  function finishDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    suppressToggleRef.current = drag.moved;
    dragRef.current = null;
    setIsDragging(false);
    window.setTimeout(() => { suppressToggleRef.current = false; }, 0);
  }

  useEffect(() => {
    if (!progress || !isTauri()) return;
    void invoke("sync_download_progress", { progress, progressOverlayEnabled }).catch(() => undefined);
  }, [progress, progressOverlayEnabled]);

  if (!snapshot) {
    // Nothing has run yet: name the state, with nothing to open or drag.
    return (
      <span className="topbar-progress" data-idle="true" data-state="closed" role="status" aria-label={jobState} title={jobState}>
        <span className="topbar-progress-idle-dot" aria-hidden="true" />
      </span>
    );
  }

  return (
    <Collapsible
      asChild
      className="topbar-progress"
      data-active={isRunning}
      data-task-state={taskOutcome || undefined}
      data-dragging={isDragging}
      open={isOpen}
      style={progressStyle}
    >
      <Card size="sm">
      <Button
        type="button"
        variant="ghost"
        className="topbar-progress-trigger"
        aria-label={snapshot ? `${jobState}, ${progressPercent}%` : jobState}
        aria-expanded={isOpen}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onClick={() => {
          if (!suppressToggleRef.current) setIsOpen((current) => !current);
        }}
      >
        <span className="topbar-progress-orb" aria-hidden="true">{SettledIcon ? <SettledIcon /> : `${progressPercent}%`}</span>
        <span className="topbar-progress-status"><CircleDot size={15} /> <span>{jobState}</span></span>
        <span className="topbar-progress-summary">
          {snapshot ? `${progressPercent}%` : jobState}
          <ChevronDown className="topbar-progress-chevron" size={15} />
        </span>
      </Button>
      <CollapsibleContent className="topbar-progress-content">
        <div className="topbar-progress-row">
          <span className="topbar-progress-copy">{progressCount}</span>
          <Progress
            className="topbar-progress-track"
            value={calculateDownloadProgress(snapshot)}
            aria-label={jobState}
          />
          {hasCustomPosition ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              className="topbar-progress-reset"
              title={resource.appShell.resetProgressPosition}
              aria-label={resource.appShell.resetProgressPosition}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                setPosition({ x: 0, y: 0 });
              }}
            >
              <Undo2 size={14} />
            </Button>
          ) : null}
        </div>
      </CollapsibleContent>
      </Card>
    </Collapsible>
  );
}

export const AppTopbar = memo(function AppTopbar({
  activeView,
  resource,
  viewCopy,
  runtimeStore,
  progressOverlayEnabled,
  preloads,
  onNavigate,
  onHome,
}: AppTopbarProps) {
  const { state, isMobile, openMobile } = useSidebar();
  const updateAvailableVersion = useUpdateAvailableVersion();
  const sidebarOpen = isMobile ? openMobile : state === "expanded";
  const toggleLabel = sidebarOpen ? resource.appShell.collapseSidebar : resource.appShell.expandSidebar;
  const ActiveViewIcon = NAVIGATION_ITEMS.find(({ view }) => view === activeView)?.Icon ?? Download;

  useLayoutEffect(() => {
    document.querySelector<HTMLElement>('[data-slot="workspace"]')?.scrollTo({ top: 0 });
  }, [activeView]);

  // Cards that stick while the page scrolls stick below this header (src/lib/workspaceHeader.ts).
  // The Agent page's header does not stick, so the offset follows the view.
  const headerRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => headerRef.current ? watchWorkspaceHeader(headerRef.current) : undefined, [activeView]);

  return (
    <header ref={headerRef} className="topbar" data-slot="topbar">
      {isMobile ? <SidebarTrigger className="sidebar-main-trigger" aria-label={toggleLabel} title={toggleLabel} /> : null}
      <div className="topbar-copy" key={activeView}>
        <div className="topbar-title-row">
          <ActiveViewIcon aria-hidden="true" />
          <h1>{viewCopy.title}</h1>
          {updateAvailableVersion ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="topbar-update-available"
              title={resource.updates.openUpdate}
              onPointerEnter={preloads.about}
              onFocus={preloads.about}
              onClick={() => onNavigate("about")}
            >
              <CircleArrowUp aria-hidden="true" />
              <span>{resource.updates.badge}</span>
              <strong>{updateAvailableVersion}</strong>
            </Button>
          ) : null}
        </div>
        <p>{viewCopy.description}</p>
      </div>
      <div className="topbar-actions">
        {onHome ? (
          <Button type="button" variant="ghost" size="icon-sm" className="topbar-home" aria-label={resource.appShell.home} title={resource.appShell.home} onClick={onHome}>
            <Home aria-hidden="true" />
          </Button>
        ) : null}
        <NotificationBell labels={resource.notifications} language={resource.notifications.locale} />
        <AppDownloadStatus
          activeView={activeView}
          runtimeStore={runtimeStore}
          resource={resource}
          progressOverlayEnabled={progressOverlayEnabled}
        />
      </div>
    </header>
  );
});
