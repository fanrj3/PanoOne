import { isTauri } from "@tauri-apps/api/core";
import { DeleteButton } from "@/components/ui/delete-button";
import { deleteConfirmLabels } from "@/lib/deleteConfirmLabels";
import { open } from "@tauri-apps/plugin-dialog";
import { ArrowRight, ChevronDown, Earth, FileOutput, FolderClock, FolderKanban, FolderOpen, TriangleAlert, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { getI18nResource, type Locale } from "../i18n";
import type { RecentProject } from "../lib/recentProjects";
import { startProjectFailureCopy, type StartProjectFailure } from "../lib/startProjectErrors";
import appPackage from "../../package.json";
import panooneIconUrl from "../assets/panoone-start-mark.png";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item";
import { Progress } from "@/components/ui/progress";
import { TaskMotion } from "@/components/feedback/TaskMotion";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { StartEarthBackground } from "../components/StartEarthBackground";
import { useStartupAnimation } from "../lib/startupAppearance";
import "./StartView.css";

/**
 * Project entry surface, composed from official shadcn primitives.
 */

export type StartViewProps = {
  language: Locale;
  onNewProject: () => Promise<void> | void;
  onOpenProject: (directory: string) => Promise<void> | void;
  onOpenProjectFile: (projectFile: string) => Promise<void> | void;
  recentProjects: RecentProject[];
  onOpenRecentProject: (directory: string) => Promise<void> | void;
  onRemoveRecentProject: (directory: string) => void;
  onShowError: (error: unknown) => void;
  failure?: StartProjectFailure | null;
  onDismissError?: () => void;
  onRetryOpen?: (directory: string) => Promise<void> | void;
  disabled?: boolean;
  transitionProjectPath?: string;
  recentResetKey?: number;
  /** Offer the first-download guide (new users with no recent projects). */
  firstDownloadOffer?: boolean;
  /**
   * Starts the guide. When given and the offer is not shown, a quieter
   * "Guided tour" entry stays in the actions row, so the guide can be repeated.
   */
  onStartFirstDownload?: () => Promise<void> | void;
  onDismissFirstDownload?: () => void;
};

/** "12 sec" / "12秒" / "12 s" / "12 秒" in the document's language rather than a bare English "12s". */
function formatElapsedSeconds(seconds: number) {
  const locale = typeof document !== "undefined" ? document.documentElement.lang || undefined : undefined;
  return new Intl.NumberFormat(locale, { style: "unit", unit: "second", unitDisplay: "short" }).format(seconds);
}

/** Busy overlay shown while the sidecar creates or inspects a project. */
export function StartBusyOverlay({ operation = "open", label, detail, elapsedSeconds, progress, project }: { operation?: "create" | "open"; label: string; detail?: string; elapsedSeconds?: number; progress?: { completed: number; total: number } | null; project?: { name: string; path: string } | null }) {
  const statusRef = useRef<HTMLDivElement>(null);
  useEffect(() => { statusRef.current?.focus({ preventScroll: true }); }, []);
  return (
    <div className="start-busy-overlay" ref={statusRef} tabIndex={-1} role="status" aria-live="polite" aria-atomic="true">
      <Card className="start-busy-card" size="sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><TaskMotion state={operation === "create" ? "creating" : "reviewing"} size={30} className="text-primary" />{label}</CardTitle>
          {project && <CardDescription className="start-busy-project">
            <span className="start-busy-project-name text-base font-medium text-foreground" style={{ viewTransitionName: "start-project-name" }}>{project.name}</span>
            <span className="start-busy-project-path" title={project.path} style={{ viewTransitionName: "start-project-path" }}>{project.path}</span>
          </CardDescription>}
          {detail ? <CardDescription>{detail}</CardDescription> : null}
        </CardHeader>
        {(progress && progress.total > 0 || typeof elapsedSeconds === "number") && <CardContent className="grid gap-3">
          {progress && progress.total > 0 ? <Progress value={(progress.completed / progress.total) * 100} aria-label={label} /> : null}
          {/* The live region announces the step; the ticking seconds stay out of it. */}
          {typeof elapsedSeconds === "number" ? <p className="text-xs text-muted-foreground tabular-nums" aria-live="off">{formatElapsedSeconds(elapsedSeconds)}</p> : null}
        </CardContent>}
      </Card>
    </div>
  );
}

function relativeOpenedAt(openedAt: number, language: Locale): string {
  if (!openedAt) return "";
  const elapsed = Math.max(0, Date.now() - openedAt);
  const hours = Math.floor(elapsed / 3_600_000);
  if (hours < 1) return language === "zh" ? "刚刚" : language === "ja" ? "たった今" : language === "es" ? "Ahora" : "Just now";
  if (hours < 24) return language === "zh" ? `${hours} 小时前` : language === "ja" ? `${hours}時間前` : language === "es" ? `Hace ${hours} h` : `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return language === "zh" ? `${days} 天前` : language === "ja" ? `${days}日前` : language === "es" ? `Hace ${days} d` : `${days}d ago`;
}

export function StartView({ language, onNewProject, onOpenProject, onOpenProjectFile, recentProjects, onOpenRecentProject, onRemoveRecentProject, onShowError, failure, onDismissError, onRetryOpen, disabled = false, transitionProjectPath, recentResetKey = 0, firstDownloadOffer = false, onStartFirstDownload, onDismissFirstDownload }: StartViewProps) {
  const text = (zh: string, en: string, es = en, ja = en) => ({ zh, en, es, ja }[language]);
  const commonLabels = getI18nResource(language).common;
  const [startupAnimationEnabled] = useStartupAnimation();
  const [opening, setOpening] = useState(false);
  const [recentOpen, setRecentOpen] = useState(false);
  const entryLock = useRef(false);
  const openButton = useRef<HTMLButtonElement>(null);
  const newButton = useRef<HTMLButtonElement>(null);
  const recentToggle = useRef<HTMLButtonElement>(null);
  const recentButtons = useRef(new Map<string, HTMLButtonElement>());
  const errorCopy = failure ? startProjectFailureCopy(failure, language) : null;

  useEffect(() => {
    if (failure) document.getElementById("start-project-error")?.focus();
  }, [failure]);

  useEffect(() => {
    if (recentToggle.current?.closest(".start-recent")?.contains(document.activeElement)) {
      recentToggle.current.focus({ preventScroll: true });
    }
    setRecentOpen(false);
  }, [recentResetKey]);

  async function runEntry(action: () => Promise<void> | void) {
    if (disabled || entryLock.current) return;
    entryLock.current = true;
    setOpening(true);
    try {
      await action();
    } catch (reason) {
      onShowError(reason);
    } finally {
      entryLock.current = false;
      setOpening(false);
    }
  }

  async function chooseProject() {
    if (!isTauri()) {
      throw new Error("Desktop operation unavailable: opening a local project");
    }
    const directory = await open({ directory: true, multiple: false });
    if (typeof directory === "string" && directory.trim()) await onOpenProject(directory.trim());
  }

  async function chooseProjectFile() {
    if (!isTauri()) {
      throw new Error("Desktop operation unavailable: opening a local project file");
    }
    const file = await open({ multiple: false, filters: [{ name: "PanoOne project", extensions: ["pano"] }] });
    if (typeof file === "string" && file.trim()) await onOpenProjectFile(file.trim());
  }

  function removeRecent(path: string) {
    const index = recentProjects.findIndex((project) => project.path === path);
    const next = recentProjects[index + 1] ?? recentProjects[index - 1];
    onRemoveRecentProject(path);
    requestAnimationFrame(() => (next ? recentButtons.current.get(next.path) : openButton.current)?.focus());
  }

  const locked = disabled || opening;
  const showFirstDownload = Boolean(firstDownloadOffer && onStartFirstDownload);
  const showGuideEntry = Boolean(onStartFirstDownload) && !showFirstDownload;
  const dismissFirstDownloadLabel = text("不再显示", "Don't show again", "No volver a mostrar", "今後表示しない");

  function dismissFirstDownload() {
    onDismissFirstDownload?.();
    requestAnimationFrame(() => newButton.current?.focus());
  }

  return (
    <TooltipProvider delayDuration={250}>
    <div className="start-surface">
    <StartEarthBackground paused={!startupAnimationEnabled} />
    <div className="start-screen" data-view-transition data-busy={disabled}>
      <main className="start-hero">
        <section className="start-entry" aria-labelledby="start-project-title">
          <header className="start-brand">
            <img className="start-logo" src={panooneIconUrl} alt="" aria-hidden="true" />
            <h1 className="start-brand-mark" id="start-project-title">{commonLabels.appName}</h1>
            <Badge variant="outline" className="start-brand-version">{appPackage.version}</Badge>
          </header>
          {showFirstDownload && <Item variant="outline" className="start-first-download bg-background">
            <ItemMedia variant="icon"><Earth aria-hidden="true" /></ItemMedia>
            <ItemContent>
              <ItemTitle className="text-base" role="heading" aria-level={2}>{text("下载第一批街景", "Download your first street views", "Descarga tus primeras vistas de calle", "最初のストリートビューをダウンロード")}</ItemTitle>
              <ItemDescription>{text("跟着引导在纽约一个街区走一遍采集、处理和下载，约几分钟。会在“文档\\PanoOn”里建一个示例项目。", "Follow the guide through collection, processing and download for one block in New York. A few minutes. It creates a sample project in Documents\\PanoOn.", "Sigue la guía de recopilación, procesamiento y descarga en una manzana de Nueva York. Unos minutos. Crea un proyecto de ejemplo en Documentos\\PanoOn.", "ニューヨークの 1 街区で取得、処理、ダウンロードをガイドに沿って試します。数分かかります。「ドキュメント\\PanoOn」にサンプルプロジェクトを作成します。")}</ItemDescription>
            </ItemContent>
            <ItemActions className="start-first-download-actions">
              <Button type="button" disabled={locked} onClick={() => void runEntry(onStartFirstDownload!)}>{text("开始", "Start", "Empezar", "始める")}<ArrowRight data-icon="inline-end" aria-hidden="true" /></Button>
              <Tooltip><TooltipTrigger asChild>
                <Button type="button" variant="ghost" size="icon" disabled={locked} aria-label={dismissFirstDownloadLabel} onClick={dismissFirstDownload}><X aria-hidden="true" /></Button>
              </TooltipTrigger><TooltipContent>{dismissFirstDownloadLabel}</TooltipContent></Tooltip>
            </ItemActions>
          </Item>}
          <div className="start-actions">
            <Button ref={newButton} type="button" variant={showFirstDownload ? "outline" : "default"} size="lg" disabled={locked} onClick={() => void runEntry(onNewProject)}><FolderKanban data-icon="inline-start" aria-hidden="true" />{text("新建项目", "New project", "Nuevo proyecto", "新規プロジェクト")}</Button>
            <Button ref={openButton} type="button" variant="outline" size="lg" disabled={locked} onClick={() => void runEntry(chooseProject)}><FolderOpen data-icon="inline-start" aria-hidden="true" />{text("打开项目", "Open project", "Abrir proyecto", "プロジェクトを開く")}</Button>
            <Button type="button" variant="outline" size="lg" disabled={locked} onClick={() => void runEntry(chooseProjectFile)}><FileOutput data-icon="inline-start" aria-hidden="true" />{text("打开 .pano 文件", "Open .pano file", "Abrir archivo .pano", ".pano ファイルを開く")}</Button>
            {showGuideEntry && <Tooltip><TooltipTrigger asChild>
              <Button type="button" variant="ghost" size="lg" className="start-guide-entry" disabled={locked} onClick={() => void runEntry(onStartFirstDownload!)}><Earth data-icon="inline-start" aria-hidden="true" />{text("新手引导", "Guided tour", "Visita guiada", "ガイドツアー")}</Button>
            </TooltipTrigger><TooltipContent>{text("在纽约一个街区走一遍采集、处理和下载，会在“文档\\PanoOn”里新建一个示例项目", "Walk through collection, processing and download for one block in New York. It creates a new sample project in Documents\\PanoOn.", "Recorre la recopilación, el procesamiento y la descarga en una manzana de Nueva York. Crea un proyecto de ejemplo nuevo en Documentos\\PanoOn.", "ニューヨークの 1 街区で取得、処理、ダウンロードを試します。「ドキュメント\\PanoOn」に新しいサンプルプロジェクトを作成します。")}</TooltipContent></Tooltip>}
          </div>
        </section>
        {failure && errorCopy && <Alert id="start-project-error" className="start-project-error" tabIndex={-1}>
          <TriangleAlert aria-hidden="true" />
          <AlertTitle>{errorCopy.title}</AlertTitle>
          <AlertDescription>
            <p>{errorCopy.description}</p>
            {failure.path && <p className="start-error-path">{failure.path}</p>}
            <div className="start-error-actions">
              {errorCopy.canRetry && onRetryOpen && failure.path
                ? <Button type="button" variant="outline" disabled={locked} onClick={() => void runEntry(() => onRetryOpen(failure.path!))}>{text("重试打开", "Retry opening", "Reintentar", "再試行")}</Button>
                : failure.operation === "create"
                  // A failed new project needs another location, not the open-project picker.
                  ? <Button type="button" variant="outline" disabled={locked} onClick={() => void runEntry(onNewProject)}>{text("重新选择位置", "Choose another location", "Elegir otra ubicación", "場所を選び直す")}</Button>
                  : <Button type="button" variant="outline" disabled={locked} onClick={() => void runEntry(chooseProject)}>{text("重新选择项目", "Choose another project", "Elegir otro proyecto", "選び直す")}</Button>}
              <Button type="button" variant="ghost" disabled={locked} onClick={() => { onDismissError?.(); openButton.current?.focus(); }}>{text("关闭提示", "Dismiss", "Cerrar aviso", "閉じる")}</Button>
            </div>
          </AlertDescription>
        </Alert>}
        <Collapsible asChild open={recentOpen} onOpenChange={setRecentOpen}>
        <section className="start-recent" aria-labelledby="recent-projects-title">
          <h2 className="start-section-heading" id="recent-projects-title">
            <CollapsibleTrigger asChild>
              <Button ref={recentToggle} type="button" variant="outline" disabled={locked} className="start-recent-toggle group">
                <FolderClock data-icon="inline-start" aria-hidden="true" />
                {text("最近项目", "Recent projects", "Proyectos recientes", "最近のプロジェクト")}
                <Badge variant="secondary" className="start-recent-count">{recentProjects.length}</Badge>
                <ChevronDown data-icon="inline-end" aria-hidden="true" className="transition-transform group-data-[state=open]:rotate-180 motion-reduce:transition-none" />
              </Button>
            </CollapsibleTrigger>
          </h2>
          <CollapsibleContent className="start-recent-content" aria-hidden={!recentOpen} {...(!recentOpen ? { inert: "" } : {})}>
          <ScrollArea className="start-recent-scroll" data-recent-count={recentProjects.length}>
          {recentProjects.length > 0 ?
            <ItemGroup className="start-recent-list">
              {recentProjects.map((project) => {
                const openLabel = text(`打开 ${project.name}`, `Open ${project.name}`, `Abrir ${project.name}`, `${project.name} を開く`);
                const removeLabel = text(`移除 ${project.name}`, `Remove ${project.name}`, `Quitar ${project.name}`, `${project.name} を一覧から外す`);
                return <Item variant="outline" size="sm" className="start-recent-item bg-background" role="listitem" key={project.path}>
                  <ItemMedia variant="icon"><FolderOpen size={17} aria-hidden="true" /></ItemMedia>
                  <ItemContent>
                    <div className="start-recent-title-row">
                      <ItemTitle className="text-base" title={project.name} style={{ viewTransitionName: !disabled && project.path === transitionProjectPath ? "start-project-name" : undefined }}>{project.name}</ItemTitle>
                      <span className="start-recent-time text-muted-foreground">{relativeOpenedAt(project.openedAt, language)}</span>
                    </div>
                    <ItemDescription className="start-recent-path" title={project.path} style={{ viewTransitionName: !disabled && project.path === transitionProjectPath ? "start-project-path" : undefined }}>{project.path}</ItemDescription>
                  </ItemContent>
                  <ItemActions className="start-recent-actions">
                    <Tooltip><TooltipTrigger asChild>
                      <Button ref={(node) => { if (node) recentButtons.current.set(project.path, node); else recentButtons.current.delete(project.path); }} type="button" variant="outline" disabled={locked} aria-label={openLabel} onClick={() => void runEntry(() => onOpenRecentProject(project.path))}>{text("打开", "Open", "Abrir", "開く")}<ArrowRight data-icon="inline-end" aria-hidden="true" /></Button>
                    </TooltipTrigger><TooltipContent className="start-path-tooltip">{project.path}</TooltipContent></Tooltip>
                    <DeleteButton size="sm" disabled={locked} title={text("从最近项目移除，不删除文件", "Remove from recent projects; keep files", "Quitar de la lista sin borrar archivos", "一覧から外す（ファイルは保持）")} labels={{
                      delete: removeLabel,
                      ...deleteConfirmLabels(text),
                      // Removing a recent entry keeps the files: the confirm button is named "from the list", not "delete".
                      confirm: text("从列表移除", "Remove from list", "Quitar de la lista", "一覧から外す"),
                      deleted: text("已从列表移除", "Removed from list", "Quitado de la lista", "一覧から外しました"),
                    }} onConfirm={() => removeRecent(project.path)} />
                  </ItemActions>
                </Item>;
              })}
            </ItemGroup>
            : <Empty className="start-recent-empty bg-background"><EmptyHeader>
              <EmptyTitle className="text-base">{text("还没有最近项目", "No recent projects yet", "Aún no hay proyectos recientes", "最近のプロジェクトはありません")}</EmptyTitle>
              <EmptyDescription>{text("新建或打开项目后，会在这里保留入口。", "Projects appear here after you create or open them.", "Los proyectos aparecerán aquí cuando los crees o abras.", "作成または開いたプロジェクトがここに表示されます。")}</EmptyDescription>
            </EmptyHeader></Empty>}
          </ScrollArea>
          </CollapsibleContent>
        </section>
        </Collapsible>
      </main>
    </div>
    </div>
    </TooltipProvider>
  );
}
