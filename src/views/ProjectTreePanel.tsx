import { invoke, isTauri } from "../lib/invoke";
import { registerFileSearch } from "../components/scroll/scroll-marks";
import {
  ChevronRight,
  ChevronLeft,
  File as FileIcon,
  FileText,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  PanelRightClose,
  PanelRightOpen,
  RefreshCcw,
  Save,
  ArrowDown,
  ArrowUp,
  Pencil,
} from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { TaskMotion } from "@/components/feedback/TaskMotion";
import { BandSkeleton, BusyIcon, TurningIcon } from "../components/feedback/LoadingStates";
import { useDelayedFlag } from "../hooks/useDelayedFlag";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import {
  PROJECT_TREE_IMAGE_PREVIEW_MAX_BYTES,
  PROJECT_TREE_TEXT_PREVIEW_MAX_BYTES,
  PROJECT_TREE_TEXT_PREVIEW_MAX_CHARS,
  PROJECT_TREE_PAGE_SIZE,
  formatProjectTreeSize,
  formatProjectTreeJson,
  projectTreeFolderName,
  projectTreePreviewKind,
  type ProjectTreeDirectoryPage,
  type ProjectTreeEntry,
} from "../lib/projectTree";
import "./ProjectTreePanel.css";

type ProjectTreeText = (zh: string, en: string, es: string, ja: string) => string;

type PreviewState =
  | { phase: "loading"; entry: ProjectTreeEntry }
  | { phase: "text"; entry: ProjectTreeEntry; content: string; originalContent: string; truncated: boolean; saving: boolean; editing: boolean; saved?: boolean; saveError?: string }
  | { phase: "image"; entry: ProjectTreeEntry; dataUrl: string }
  | { phase: "overflow"; entry: ProjectTreeEntry }
  | { phase: "unsupported"; entry: ProjectTreeEntry }
  | { phase: "error"; entry: ProjectTreeEntry; message: string };

// 项目文件树按页读取目录，并提供文本编辑与图像预览。
const TREE_SKELETON_WIDTHS = [62, 48, 70, 40, 56];

/** Placeholder rows at the tree's own row height and indent: nothing for 300ms, then file-shaped rows. */
function ProjectTreeSkeleton({ depth, label }: { depth: number; label: string }) {
  const shown = useDelayedFlag(true, 300, 0);
  return (
    <div className="project-tree-skeleton" role="status" aria-busy="true" aria-label={label}>
      {shown ? TREE_SKELETON_WIDTHS.map((width, index) => (
        <div key={index} className="project-tree-skeleton-row" style={{ paddingLeft: `${8 + depth * 14 + 14 + 8}px` }}>
          <BandSkeleton className="project-tree-skeleton-icon" />
          <BandSkeleton className="project-tree-skeleton-name" style={{ width: `${width}%` }} />
        </div>
      )) : null}
    </div>
  );
}

/** Radix animates opening the folder. Its contents can arrive after that animation. */
function ProjectTreeBranchContents({ loading, children }: { loading: boolean; children: ReactNode }) {
  const content = useRef<HTMLDivElement>(null);
  const placeholderHeight = useRef<number | null>(null);
  useLayoutEffect(() => {
    const node = content.current;
    if (!node) return;
    const height = node.getBoundingClientRect().height;
    const before = placeholderHeight.current;
    placeholderHeight.current = loading ? height : null;
    if (loading || before === null || before === height || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const animation = node.animate([{ height: `${before}px` }, { height: `${height}px` }], {
      duration: 180, easing: "cubic-bezier(0.16, 1, 0.3, 1)",
    });
    return () => animation.cancel();
  }, [loading]);
  return <div className="project-tree-branch-contents" ref={content}>{children}</div>;
}

/** Counts in the interface language's digit grouping (1,234 / 1.234), not the system default. */
function formatCount(value: number) {
  return value.toLocaleString(typeof document !== "undefined" ? document.documentElement.lang || undefined : undefined);
}

export function ProjectTreePanel({ rootDir, text, hidden, refreshKey = "", initiallyOpen = true }: { rootDir: string; text: ProjectTreeText; hidden: boolean; refreshKey?: string; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [childrenByPath, setChildrenByPath] = useState<Record<string, ProjectTreeEntry[]>>({});
  const [pagesByPath, setPagesByPath] = useState<Record<string, Omit<ProjectTreeDirectoryPage, "entries">>>({});
  const [loadingByPath, setLoadingByPath] = useState<Record<string, boolean>>({});
  const [errorByPath, setErrorByPath] = useState<Record<string, string>>({});
  const [expandedByPath, setExpandedByPath] = useState<Record<string, boolean>>({});
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const previewLoadingShown = useDelayedFlag(preview?.phase === "loading");
  const [discardRequest, setDiscardRequest] = useState<{ preview: PreviewState; action: "close" | "view" } | null>(null);
  const [revealState, setRevealState] = useState<{ pending: boolean; error?: string }>({ pending: false });
  const [wrapLines, setWrapLines] = useState(true);
  const [formatJson, setFormatJson] = useState(true);
  const [findQuery, setFindQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(-1);
  const panelRef = useRef<HTMLElement | null>(null);
  const panelToggleRef = useRef<HTMLButtonElement | null>(null);
  const panelContentId = useId();
  const discardFocusRef = useRef<HTMLElement | null>(null);
  const previewOpenerRef = useRef<HTMLElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const previewSessionRef = useRef(0);
  const previewId = useId();
  const editorId = `${previewId}-text`;
  const findId = `${previewId}-find`;
  const findLabel = text("在文件中查找", "Find in file", "Buscar en archivo", "ファイル内を検索");
  const previousMatchLabel = text("上一个匹配", "Previous match", "Coincidencia anterior", "前の一致");
  const nextMatchLabel = text("下一个匹配", "Next match", "Siguiente coincidencia", "次の一致");
  const generationRef = useRef(0);
  const directoryRootRef = useRef<string | null>(null);
  const lastRefreshKey = useRef(refreshKey);

  function setPanelOpen(next: boolean) {
    if (!next && panelRef.current?.contains(document.activeElement)) {
      panelToggleRef.current?.focus({ preventScroll: true });
    }
    setOpen(next);
  }

  const loadDirectory = useCallback(async (directoryPath: string, page = 0) => {
    if (!isTauri()) return;
    const generation = generationRef.current;
    setLoadingByPath((current) => ({ ...current, [directoryPath]: true }));
    setErrorByPath((current) => ({ ...current, [directoryPath]: "" }));
    try {
      const result = await invoke<ProjectTreeDirectoryPage>("list_project_directory_page", { path: directoryPath, page, pageSize: PROJECT_TREE_PAGE_SIZE });
      if (generation !== generationRef.current) return;
      setChildrenByPath((current) => ({ ...current, [directoryPath]: result.entries }));
      setPagesByPath((current) => ({ ...current, [directoryPath]: { total: result.total, page: result.page, pageSize: result.pageSize } }));
    } catch (reason) {
      if (generation !== generationRef.current) return;
      setErrorByPath((current) => ({ ...current, [directoryPath]: String(reason instanceof Error ? reason.message : reason) }));
    } finally {
      if (generation === generationRef.current) {
        setLoadingByPath((current) => ({ ...current, [directoryPath]: false }));
      }
    }
  }, []);

  useEffect(() => {
    const rootChanged = directoryRootRef.current !== rootDir;
    if (rootChanged) {
      directoryRootRef.current = rootDir;
      generationRef.current += 1;
      setChildrenByPath({});
      setPagesByPath({});
      setLoadingByPath({});
      setErrorByPath({});
      setExpandedByPath({});
      setPreview(null);
      previewSessionRef.current += 1;
      setRevealState({ pending: false });
      setDiscardRequest(null);
      lastRefreshKey.current = refreshKey;
    }
    if (!hidden && open && rootDir && (rootChanged || (!childrenByPath[rootDir] && !loadingByPath[rootDir]))) void loadDirectory(rootDir);
  }, [hidden, open, rootDir, loadDirectory]);

  useEffect(() => {
    if (discardRequest && (!preview || preview !== discardRequest.preview || preview.phase !== "text" || preview.saving)) {
      setDiscardRequest(null);
    }
  }, [discardRequest, preview]);

  // session_create / session_fetch write new folders and files while the
  // workbench stays mounted. Refresh the visible branches when the manifest
  // revision changes so an initialized project no longer looks empty.
  useEffect(() => {
    if (!refreshKey || lastRefreshKey.current === refreshKey) return;
    lastRefreshKey.current = refreshKey;
    refresh();
  }, [refreshKey]);

  function refresh() {
    if (!rootDir) return;
    generationRef.current += 1;
    setLoadingByPath({});
    setErrorByPath({});
    if (hidden || !open) {
      setChildrenByPath({});
      setPagesByPath({});
      return;
    }
    const visible = new Set<string>();
    const collect = (path: string) => {
      visible.add(path);
      for (const entry of childrenByPath[path] || []) {
        if (entry.kind === "directory" && expandedByPath[entry.path]) collect(entry.path);
      }
    };
    collect(rootDir);
    setChildrenByPath((current) => Object.fromEntries(Object.entries(current).filter(([path]) => visible.has(path))));
    setPagesByPath((current) => Object.fromEntries(Object.entries(current).filter(([path]) => visible.has(path))));
    for (const directoryPath of visible) void loadDirectory(directoryPath, pagesByPath[directoryPath]?.page || 0);
  }

  function toggleDirectory(entry: ProjectTreeEntry) {
    const next = !expandedByPath[entry.path];
    setExpandedByPath((current) => ({ ...current, [entry.path]: next }));
    if (next && !childrenByPath[entry.path] && !loadingByPath[entry.path]) void loadDirectory(entry.path);
  }

  async function revealEntry(entry: ProjectTreeEntry) {
    const session = previewSessionRef.current;
    setRevealState({ pending: true });
    try {
      await invoke("open_path", { path: entry.path });
      if (session === previewSessionRef.current) setRevealState({ pending: false });
    } catch (reason) {
      if (session === previewSessionRef.current) setRevealState({ pending: false, error: String(reason instanceof Error ? reason.message : reason) });
    }
  }

  async function openPreview(entry: ProjectTreeEntry) {
    const session = ++previewSessionRef.current;
    const kind = projectTreePreviewKind(entry.name);
    const isCurrent = (state: PreviewState) => session === previewSessionRef.current && state.entry.path === entry.path;
    const failure = (reason: unknown): PreviewState => ({ phase: "error", entry, message: String(reason instanceof Error ? reason.message : reason) });
    setRevealState({ pending: false });
    setWrapLines(true);
    setFormatJson(true);
    setFindQuery("");
    setMatchIndex(-1);
    setPreview({ phase: "loading", entry });
    if (kind === "text") {
      if (entry.size > PROJECT_TREE_TEXT_PREVIEW_MAX_BYTES) {
        setPreview({ phase: "overflow", entry });
        return;
      }
      try {
        const content = await invoke<string>("read_text_file", { path: entry.path });
        setPreview((current) => current && isCurrent(current)
          ? {
              phase: "text",
              entry,
              content,
              originalContent: content,
              truncated: content.length > PROJECT_TREE_TEXT_PREVIEW_MAX_CHARS,
              saving: false,
              editing: false,
            }
          : current);
      } catch (reason) {
        setPreview((current) => current && isCurrent(current) ? failure(reason) : current);
      }
      return;
    }
    if (kind === "image") {
      if (entry.size > PROJECT_TREE_IMAGE_PREVIEW_MAX_BYTES) {
        setPreview({ phase: "overflow", entry });
        return;
      }
      try {
        const dataUrl = await invoke<string>("read_preview_image", { path: entry.path });
        setPreview((current) => current && isCurrent(current) ? { phase: "image", entry, dataUrl } : current);
      } catch (reason) {
        setPreview((current) => current && isCurrent(current) ? failure(reason) : current);
      }
      return;
    }
    setPreview({ phase: "unsupported", entry });
  }

  function closePreview(action: "close" | "view" = "close") {
    if (preview?.phase === "text" && preview.saving) return;
    if (preview?.phase === "text" && preview.content !== preview.originalContent) {
      discardFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      // A directory refresh leaves this preview intact; a new preview or edit
      // gets a new object and cannot be closed by an earlier confirmation.
      setDiscardRequest({ preview, action });
      return;
    }
    if (action === "view") {
      setPreview((current) => current?.phase === "text" ? { ...current, editing: false } : current);
    } else {
      previewSessionRef.current += 1;
      setPreview(null);
    }
  }

  function discardPreview() {
    if (!discardRequest) return;
    const request = discardRequest;
    if (preview !== request.preview || preview.phase !== "text" || preview.saving) {
      setDiscardRequest(null);
      return;
    }
    if (request.action === "close") previewSessionRef.current += 1;
    setPreview((current) => current === request.preview && current.phase === "text" && !current.saving
      ? request.action === "view" ? { ...current, content: current.originalContent, editing: false, saveError: undefined, saved: false } : null
      : current);
    setDiscardRequest(null);
  }

  async function saveTextPreview() {
    if (!preview || preview.phase !== "text" || !preview.editing || preview.content === preview.originalContent || preview.saving) return;
    const session = previewSessionRef.current;
    const entry = preview.entry;
    const contents = preview.content;
    setPreview((current) => current && current.phase === "text" && current.entry.path === entry.path
      ? { ...current, saving: true, saveError: undefined }
      : current);
    try {
      await invoke("write_text_file", { path: entry.path, contents });
      setPreview((current) => session === previewSessionRef.current && current && current.phase === "text" && current.entry.path === entry.path
        ? { ...current, originalContent: contents, saving: false, saveError: undefined, saved: true, truncated: current.content.length > PROJECT_TREE_TEXT_PREVIEW_MAX_CHARS }
        : current);
    } catch (reason) {
      setPreview((current) => session === previewSessionRef.current && current && current.phase === "text" && current.entry.path === entry.path
        ? { ...current, saving: false, saveError: String(reason instanceof Error ? reason.message : reason) }
        : current);
    }
  }

  function updateTextPreview(content: string) {
    setMatchIndex(-1);
    setPreview((current) => current && current.phase === "text" && current.editing
      ? { ...current, content, saved: false }
      : current);
  }

  function resetTextPreview() {
    setPreview((current) => current && current.phase === "text"
      ? { ...current, content: current.originalContent, saveError: undefined, saved: false }
      : current);
  }

  function handleEditorKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
      event.preventDefault();
      document.getElementById(findId)?.focus();
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void saveTextPreview();
    }
  }

  const rawContent = preview?.phase === "text" ? preview.content : "";
  const editing = preview?.phase === "text" && preview.editing;
  const formattedJson = useMemo(() => {
    if (preview?.phase !== "text" || editing || !/\.(geo)?json$/i.test(preview.entry.name)) return null;
    return formatProjectTreeJson(rawContent);
  }, [rawContent, editing, preview?.entry.name, preview?.phase]);
  const displayContent = !editing && formatJson && formattedJson !== null ? formattedJson : rawContent;
  const derivedView = displayContent !== rawContent;
  const lineCount = useMemo(() => rawContent.split("\n").length, [rawContent]);
  const matches = useMemo(() => {
    if (!findQuery) return [];
    const haystack = displayContent.toLocaleLowerCase(), needle = findQuery.toLocaleLowerCase();
    const found: number[] = [];
    for (let start = 0; start <= haystack.length - needle.length;) {
      const position = haystack.indexOf(needle, start);
      if (position < 0) break;
      found.push(position);
      start = position + Math.max(needle.length, 1);
    }
    return found;
  }, [displayContent, findQuery]);

  const selectMatch = useCallback((index: number, fromTrack = false) => {
    setMatchIndex(index);
    const editor = document.getElementById(editorId) as HTMLTextAreaElement | null;
    if (!editor) return;
    editor.focus({ preventScroll: true });
    editor.setSelectionRange(matches[index], matches[index] + findQuery.length);
    // Native textarea find selection does not reliably scroll in WebView2.
    // A temporary plain-text mirror measures the selected row without modifying the file.
    const mirror = document.createElement("div");
    const style = getComputedStyle(editor);
    Object.assign(mirror.style, { position: "fixed", visibility: "hidden", width: `${editor.clientWidth}px`, boxSizing: "border-box", font: style.font, lineHeight: style.lineHeight, letterSpacing: style.letterSpacing, padding: style.padding, tabSize: style.tabSize, whiteSpace: wrapLines ? "pre-wrap" : "pre", overflowWrap: wrapLines ? "anywhere" : "normal" });
    mirror.textContent = displayContent.slice(0, matches[index]);
    const marker = document.createElement("span");
    marker.textContent = displayContent.slice(matches[index], matches[index] + findQuery.length) || " ";
    mirror.append(marker);
    document.body.append(mirror);
    if (!fromTrack) editor.scrollTop = Math.max(0, marker.offsetTop - editor.clientHeight / 2);
    if (!wrapLines) editor.scrollLeft = Math.max(0, marker.offsetLeft - editor.clientWidth / 2);
    mirror.remove();
    if (gutterRef.current) gutterRef.current.scrollTop = editor.scrollTop;
  }, [displayContent, editorId, findQuery, matches, wrapLines]);

  function findMatch(direction: number) {
    if (!matches.length) return;
    selectMatch((matchIndex + direction + matches.length) % matches.length);
  }

  useLayoutEffect(() => {
    const editor = document.getElementById(editorId);
    if (!(editor instanceof HTMLTextAreaElement) || !matches.length) return;
    return registerFileSearch(editor, {
      offsets: matches, current: matchIndex, length: findQuery.length,
      select: index => selectMatch(index, true),
    });
  }, [editorId, matches, matchIndex, findQuery, selectMatch]);

  useEffect(() => {
    if (!preview) return;
    const frame = requestAnimationFrame(() => {
      document.getElementById(preview.phase === "text" ? editorId : `${previewId}-body`)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [preview?.entry.path, preview?.phase, editing, editorId, previewId]);

  useEffect(() => { setMatchIndex(-1); }, [displayContent]);

  useEffect(() => {
    const editor = document.getElementById(editorId);
    if (editor && gutterRef.current) gutterRef.current.scrollTop = editor.scrollTop;
  }, [wrapLines, derivedView, editorId]);

  function previewIcon(entry: ProjectTreeEntry): ReactNode {
    const kind = projectTreePreviewKind(entry.name);
    if (kind === "image") return <ImageIcon size={15} aria-hidden="true" />;
    if (kind === "text") return <FileText size={15} aria-hidden="true" />;
    return <FileIcon size={15} aria-hidden="true" />;
  }

  function renderBranch(directoryPath: string, depth: number): ReactNode {
    const entries = childrenByPath[directoryPath];
    const loading = loadingByPath[directoryPath];
    const error = errorByPath[directoryPath];
    if (error) {
      // Say which folder failed and offer the same Retry as the preview errors below; the reason stays visible.
      return <div className="project-tree-load-error" role="alert" style={{ paddingLeft: `${depth * 14}px` }}>
        <p className="project-tree-message">{text("无法读取此文件夹", "This folder could not be read", "No se pudo leer esta carpeta", "このフォルダーを読み込めませんでした")}</p>
        <p className="project-tree-message project-tree-error-detail">{error}</p>
        <Button type="button" variant="outline" size="sm" onClick={() => void loadDirectory(directoryPath, pagesByPath[directoryPath]?.page ?? 0)}>{text("重试", "Retry", "Reintentar", "再試行")}</Button>
      </div>;
    }
    if (loading && !entries) {
      return <ProjectTreeSkeleton depth={depth} label={text("加载中…", "Loading…", "Cargando…", "読み込み中…")} />;
    }
    if (!entries) return null;
    if (!entries.length) {
      return <p className="project-tree-message">{text("文件夹为空", "This folder is empty", "La carpeta está vacía", "フォルダーは空です")}</p>;
    }
    const pagination = pagesByPath[directoryPath];
    const pageCount = pagination ? Math.ceil(pagination.total / pagination.pageSize) : 1;
    const controls = pagination && pageCount > 1 ? <div className="project-tree-pagination" style={{ paddingLeft: `${8 + depth * 14}px` }}>
      <Button type="button" variant="ghost" size="icon-sm" disabled={loading || pagination.page === 0}
        aria-label={`${projectTreeFolderName(directoryPath)} · ${text("上一页", "Previous page", "Página anterior", "前のページ")}`}
        onClick={() => void loadDirectory(directoryPath, pagination.page - 1)}><ChevronLeft size={14} aria-hidden="true" /></Button>
      <span role="status">{formatCount(pagination.page + 1)} / {formatCount(pageCount)} · {formatCount(pagination.total)}</span>
      <Button type="button" variant="ghost" size="icon-sm" disabled={loading || pagination.page + 1 >= pageCount}
        aria-label={`${projectTreeFolderName(directoryPath)} · ${text("下一页", "Next page", "Página siguiente", "次のページ")}`}
        onClick={() => void loadDirectory(directoryPath, pagination.page + 1)}><ChevronRight size={14} aria-hidden="true" /></Button>
    </div> : null;
    return <div className="project-tree-page" aria-busy={loading}>{controls}{entries.map((entry) => {
      const isDirectory = entry.kind === "directory";
      const expanded = !!expandedByPath[entry.path];
      const row = (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="project-tree-row h-auto justify-start text-left font-normal"
            data-kind={isDirectory ? "directory" : "file"}
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            onClick={isDirectory ? undefined : (event) => { previewOpenerRef.current = event.currentTarget; void openPreview(entry); }}
          >
            {isDirectory
              ? <ChevronRight className="project-tree-chevron" size={14} aria-hidden="true" />
              : <span className="project-tree-row-spacer" aria-hidden="true" />}
            {isDirectory
              ? expanded ? <FolderOpen size={15} aria-hidden="true" /> : <Folder size={15} aria-hidden="true" />
              : previewIcon(entry)}
            <span className="project-tree-name">{entry.name}</span>
          </Button>
      );
      const rowWithTooltip = (
        <Tooltip>
          <TooltipTrigger asChild>
            {isDirectory ? <CollapsibleTrigger asChild>{row}</CollapsibleTrigger> : row}
          </TooltipTrigger>
          <TooltipContent className="project-tree-path-tooltip" side="left">{entry.path}</TooltipContent>
        </Tooltip>
      );
      return isDirectory ? (
        <Collapsible className="project-tree-node" key={entry.path} open={expanded} onOpenChange={() => toggleDirectory(entry)}>
          {rowWithTooltip}
          <CollapsibleContent className="project-tree-branch" aria-hidden={!expanded} {...(!expanded ? { inert: "" } : {})}>
            <ProjectTreeBranchContents loading={!!loadingByPath[entry.path] && !childrenByPath[entry.path]}>
              {renderBranch(entry.path, depth + 1)}
            </ProjectTreeBranchContents>
          </CollapsibleContent>
        </Collapsible>
      ) : <div className="project-tree-node" key={entry.path}>{rowWithTooltip}</div>;
    })}{controls}</div>;
  }

  const previewEntry = preview?.entry;

  return (
    <>
      <Collapsible open={open} onOpenChange={setPanelOpen} asChild>
        <aside ref={panelRef} className="project-tree-panel" hidden={hidden}>
          <div className="project-tree-header">
            <div className="project-tree-heading-viewport" aria-hidden={!open} {...(!open ? { inert: "" } : {})}>
              <div className="project-tree-panel-heading">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="project-tree-title rounded-sm outline-hidden focus-visible:ring-2 focus-visible:ring-ring" tabIndex={0}>{projectTreeFolderName(rootDir)}</span>
                  </TooltipTrigger>
                  <TooltipContent className="project-tree-path-tooltip" side="left">{rootDir}</TooltipContent>
                </Tooltip>
                <Button variant="ghost" size="icon" title={text("刷新", "Refresh", "Actualizar", "更新")} aria-label={text("刷新", "Refresh", "Actualizar", "更新")} onClick={refresh}>
                  <TurningIcon turning={!!loadingByPath[rootDir]}><RefreshCcw size={15} aria-hidden="true" /></TurningIcon>
                </Button>
              </div>
            </div>
            <CollapsibleTrigger asChild>
              <Button ref={panelToggleRef} className="project-tree-panel-toggle" variant="ghost" size="icon" aria-controls={panelContentId} aria-label={open
                ? text("收起文件树", "Hide file tree", "Ocultar el árbol de archivos", "ファイルツリーを隠す")
                : text("显示文件树", "Show file tree", "Mostrar el árbol de archivos", "ファイルツリーを表示")}>
                {open ? <PanelRightClose size={15} aria-hidden="true" /> : <PanelRightOpen size={15} aria-hidden="true" />}
              </Button>
            </CollapsibleTrigger>
          </div>
          <CollapsibleContent id={panelContentId} className="project-tree-panel-content" forceMount aria-hidden={!open} {...(!open ? { inert: "" } : {})}>
            <div className="project-tree-panel-reveal">
              <div className="project-tree-panel-clip">
                <div className="project-tree-body">{!hidden && (open || childrenByPath[rootDir]) ? renderBranch(rootDir, 0) : null}</div>
              </div>
            </div>
          </CollapsibleContent>
        </aside>
      </Collapsible>
      {preview && previewEntry ? (
        <Dialog open onOpenChange={(next) => { if (!next) closePreview(); }}>
          <DialogContent
            className="project-tree-preview"
            data-phase={preview.phase}
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              const opener = previewOpenerRef.current;
              if (opener?.isConnected && !opener.closest('[inert], [hidden]')) opener.focus({ preventScroll: true });
              else if (!panelRef.current?.hidden) panelToggleRef.current?.focus({ preventScroll: true });
            }}
          >
            <DialogHeader>
              <DialogTitle className="project-tree-preview-title">
                {previewIcon(previewEntry)}
                <span>{previewEntry.name}</span>
                {preview.phase === "text" && <span className="project-tree-preview-mode">{editing ? text("编辑原文件", "Editing source", "Editando original", "元ファイルを編集中") : text("只读查看", "Read only", "Solo lectura", "読み取り専用")}</span>}
                {preview.phase === "text" && preview.content !== preview.originalContent ? <Badge variant="secondary">{text("未保存", "Unsaved", "Sin guardar", "未保存")}</Badge> : null}
              </DialogTitle>
              <DialogDescription className="project-tree-preview-meta">
                {`${formatProjectTreeSize(previewEntry.size)} · ${previewEntry.path}`}
              </DialogDescription>
            </DialogHeader>
            <div className="project-tree-preview-body" id={`${previewId}-body`} tabIndex={-1} aria-busy={preview.phase === "loading" || (preview.phase === "text" && preview.saving)}>
            {preview.phase === "loading" && previewLoadingShown ? <div className="project-tree-preview-loading" role="status"><TaskMotion state="reviewing" size={26} /><span>{text("正在读取文件…", "Reading file…", "Leyendo archivo…", "ファイルを読み込み中…")}</span></div> : null}
            {preview.phase === "text" ? (
              <>
                <div className="project-tree-preview-toolbar">
                  <div className="project-tree-preview-tools">
                    <Field orientation="horizontal" className="project-tree-preview-option">
                      <Checkbox id={`${previewId}-wrap`} checked={wrapLines} onCheckedChange={(checked) => setWrapLines(checked === true)} />
                      <FieldLabel htmlFor={`${previewId}-wrap`}>{text("自动换行", "Wrap lines", "Ajustar líneas", "自動折り返し")}</FieldLabel>
                    </Field>
                    {!editing && formattedJson !== null ? <Field orientation="horizontal" className="project-tree-preview-option">
                      <Checkbox id={`${previewId}-format`} checked={formatJson} onCheckedChange={(checked) => setFormatJson(checked === true)} />
                      <FieldLabel htmlFor={`${previewId}-format`}>{text("格式化 JSON", "Format JSON", "Formatear JSON", "JSON 整形")}</FieldLabel>
                    </Field> : null}
                  </div>
                  <div className="project-tree-preview-find" role="search" aria-label={findLabel}>
                    <Input id={findId} aria-label={findLabel} placeholder={findLabel} value={findQuery}
                      onChange={(event) => { setFindQuery(event.target.value); setMatchIndex(-1); }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") { event.preventDefault(); findMatch(event.shiftKey ? -1 : 1); }
                        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setFindQuery(""); document.getElementById(editorId)?.focus(); }
                      }} />
                    <span className="project-tree-find-count" role="status">{findQuery ? matches.length ? `${matchIndex < 0 ? 0 : matchIndex + 1} / ${matches.length}` : text("无匹配", "No matches", "Sin resultados", "一致なし") : ""}</span>
                    <Button variant="ghost" size="icon" disabled={!matches.length} title={previousMatchLabel} aria-label={previousMatchLabel} onClick={() => findMatch(matchIndex < 0 ? 0 : -1)}><ArrowUp size={16} aria-hidden="true" /></Button>
                    <Button variant="ghost" size="icon" disabled={!matches.length} title={nextMatchLabel} aria-label={nextMatchLabel} onClick={() => findMatch(1)}><ArrowDown size={16} aria-hidden="true" /></Button>
                  </div>
                </div>
                <div className="project-tree-editor" data-saving={preview.saving ? "true" : "false"} data-gutter={!wrapLines && !derivedView ? "true" : "false"}>
                  {!wrapLines && !derivedView ? <div ref={gutterRef} className="project-tree-editor-gutter" aria-hidden="true">
                    {Array.from({ length: lineCount }, (_, index) => <span key={index}>{index + 1}</span>)}
                  </div> : null}
                  <Textarea
                    id={editorId}
                    className="project-tree-preview-text"
                    spellCheck={false}
                    wrap={wrapLines ? "soft" : "off"}
                    readOnly={!editing}
                    aria-label={previewEntry.name}
                    aria-describedby={`${previewId}-status`}
                    value={displayContent}
                    onChange={(event) => updateTextPreview(event.target.value)}
                    onKeyDown={handleEditorKeyDown}
                    onScroll={(event) => { if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop; }}
                  />
                </div>
                <div id={`${previewId}-status`} className="project-tree-editor-status">
                  {preview.saveError ? <div role="alert" className="project-tree-save-error">
                    <details>
                      <summary>{text("保存失败，修改仍保留", "Save failed; changes are kept", "No se pudo guardar; se conservan los cambios", "保存できませんでした。変更は保持されています")}</summary>
                      <div className="project-tree-save-details">{preview.saveError}</div>
                    </details>
                    <Button variant="outline" size="sm" disabled={preview.saving} onClick={() => void saveTextPreview()}>{text("重试", "Retry", "Reintentar", "再試行")}</Button>
                  </div> : <>
                    <span>{lineCount === 1
                      ? text("源文件 1 行", "1 source line", "1 línea original", "元ファイル 1 行")
                      : text(`源文件 ${formatCount(lineCount)} 行`, `${formatCount(lineCount)} source lines`, `${formatCount(lineCount)} líneas originales`, `元ファイル ${formatCount(lineCount)} 行`)}</span>
                    <span>{derivedView ? text("格式化仅用于查看，原文件未更改", "Formatted view · source unchanged", "Vista formateada · original sin cambios", "整形表示・元ファイルは変更されません") : text("原始内容", "Source content", "Contenido original", "元の内容")}</span>
                    <span role="status">{preview.saving ? text("正在保存…", "Saving…", "Guardando…", "保存中…") : preview.saved ? preview.content === preview.originalContent ? text("已保存", "Saved", "Guardado", "保存しました") : text("已保存上一版本，仍有未保存修改", "Previous version saved; newer changes are unsaved", "Versión anterior guardada; hay cambios sin guardar", "前の版を保存しました。新しい変更は未保存です") : ""}</span>
                  </>}
                </div>
              </>
            ) : null}
            {preview.phase === "image" ? <img className="project-tree-preview-image" src={preview.dataUrl} alt={previewEntry.name} /> : null}
            {preview.phase === "overflow" ? <p className="project-tree-message">{text("文件过大，无法预览", "This file is too large to preview", "El archivo es demasiado grande para previsualizarlo", "ファイルが大きすぎてプレビューできません")}</p> : null}
            {preview.phase === "unsupported" ? <p className="project-tree-message">{text("暂不支持预览此文件类型", "Preview is not available for this file type", "La vista previa no está disponible para este tipo de archivo", "この種類のファイルはプレビューに対応していません")}</p> : null}
            {preview.phase === "error" ? <Alert variant="destructive" className="project-tree-preview-error">
              <AlertTitle>{text("无法读取文件内容", "The file could not be read", "No se pudo leer el archivo", "ファイルを読み込めませんでした")}</AlertTitle>
              <AlertDescription>{preview.message}</AlertDescription>
              <Button variant="outline" size="sm" onClick={() => void openPreview(previewEntry)}>{text("重试", "Retry", "Reintentar", "再試行")}</Button>
            </Alert> : null}
            {revealState.error ? <Alert variant="destructive" className="project-tree-preview-error">
              <AlertTitle>{text("无法在文件管理器中显示", "Could not show the file in its folder", "No se pudo mostrar el archivo en su carpeta", "フォルダー内に表示できませんでした")}</AlertTitle>
              <AlertDescription>{revealState.error}</AlertDescription>
              <Button variant="outline" size="sm" onClick={() => void revealEntry(previewEntry)}>{text("重试", "Retry", "Reintentar", "再試行")}</Button>
            </Alert> : null}
            </div>
            <DialogFooter>
              <Button className="project-tree-reveal" variant="ghost" disabled={revealState.pending} onClick={() => void revealEntry(previewEntry)}>
                <BusyIcon busy={revealState.pending}><FolderOpen aria-hidden="true" /></BusyIcon>
                {text("在文件管理器中显示", "Show in folder", "Mostrar en la carpeta", "フォルダー内に表示")}
              </Button>
              {preview.phase === "text" && !editing ? <Button onClick={() => setPreview((current) => current?.phase === "text" ? { ...current, editing: true, saved: false } : current)}><Pencil size={15} aria-hidden="true" />{text("编辑文件", "Edit file", "Editar archivo", "ファイルを編集")}</Button> : null}
              {preview.phase === "text" && editing ? (
                <>
                  <Button variant="ghost" onClick={() => closePreview("view")} disabled={preview.saving}>{text("返回查看", "Back to preview", "Volver a la vista previa", "プレビューに戻る")}</Button>
                  <Button variant="ghost" onClick={resetTextPreview} disabled={preview.saving || preview.content === preview.originalContent}>
                    {text("撤销修改", "Revert", "Revertir", "元に戻す")}
                  </Button>
                  <Button className="project-tree-save" onClick={() => void saveTextPreview()} disabled={preview.saving || preview.content === preview.originalContent}
                    aria-busy={preview.saving} aria-label={preview.saving ? text("保存中…", "Saving…", "Guardando…", "保存中…") : undefined}>
                    <Save size={15} aria-hidden="true" />
                    <span>{text("保存", "Save", "Guardar", "保存")}</span>
                    {preview.saving && <TaskMotion state="saving" className="project-tree-save-spinner size-6" />}
                  </Button>
                </>
              ) : null}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
      <AlertDialog open={discardRequest !== null} onOpenChange={(next) => { if (!next) setDiscardRequest(null); }}>
        <AlertDialogContent onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          // Keep Escape local while the nested Radix layer index is stale.
          event.preventDefault();
          event.stopPropagation();
          setDiscardRequest(null);
        }} onCloseAutoFocus={(event) => {
          if (discardFocusRef.current?.isConnected) {
            event.preventDefault();
            discardFocusRef.current.focus();
          }
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>{text("放弃未保存的修改？", "Discard unsaved changes?", "¿Descartar cambios sin guardar?", "未保存の変更を破棄しますか？")}</AlertDialogTitle>
            <AlertDialogDescription>{discardRequest?.action === "view"
              ? text("返回查看会放弃尚未保存的修改。", "Returning to preview will discard changes you have not saved.", "Volver a la vista previa descartará los cambios sin guardar.", "プレビューに戻ると、保存していない変更は失われます。")
              : text("关闭文件会丢失尚未保存的修改。", "Closing this file will discard changes you have not saved.", "Al cerrar este archivo se perderán los cambios sin guardar.", "このファイルを閉じると、保存していない変更は失われます。")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{text("继续编辑", "Keep editing", "Seguir editando", "編集を続ける")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={discardPreview}>{text("放弃修改", "Discard changes", "Descartar cambios", "変更を破棄")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
