import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { ArrowDown, Check, CircleAlert, Copy, File, MessageSquare, MoreHorizontal, RotateCcw, Square, Trash2, Volume2 } from "lucide-react";
import { useToast } from "@/controllers/toastContext";
import type { Locale } from "../../i18n";
import { writeClipboardText } from "../../lib/clipboard";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "../ui/alert-dialog";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "../ui/popover";
import { ScrollArea } from "../ui/scroll-area";
import { AgentPixelPlane, AgentTypingMatrix } from "./agent-visuals";
import { AgentMarkdown } from "./AgentMarkdown";
import { messageParts, useMessageReveal } from "./agent-message-reveal";
import { entranceFrames, exitAnimation, reducedMotion, useThreadMotion } from "./agent-motion";
import type { AgentProcessBreak } from "./agent-process-breaks";
import type { AgentContextSnapshot, AgentUsage } from '@/lib/agentContext';
import { attachmentSize, type AgentAttachment } from '@/lib/agentAttachments';
import { Item, ItemContent, ItemDescription, ItemMedia, ItemTitle } from '../ui/item';
import "./agent-bubbles.css";

export type BubbleMaterial = "solid" | "cirrus" | "pixel" | "aqua" | "gradient" | "skeuomorphic";
export type ThreadMessage = { id: string; role: "user" | "assistant"; text: string; createdAt: number; status?: "streaming" | "complete" | "error"; processBreaks?: AgentProcessBreak[]; attachments?: AgentAttachment[]; origin?: 'task_completion'; completionReportId?: string; model?: string; clientModel?: string; clientModelSource?: string; usage?: AgentUsage; context?: AgentContextSnapshot; startedAt?: number; firstTextAt?: number; completedAt?: number };
export type AgentThreadProps = { messages: ThreadMessage[]; material: BubbleMaterial; busy: boolean; language: Locale; renderProcess?(message: ThreadMessage): ReactNode; status?: ReactNode; onDelete(id: string): void; onRegenerate(id: string): void };
type Group = "single" | "first" | "middle" | "last";
type Departure = { message: ThreadMessage; top: number; width: number; group: Group; at: number };

const copy = {
  zh: { me: "你", ai: "Agent", menu: "消息操作", copy: "复制", copied: "已复制消息", copyFailed: "复制失败，请选中文本后重试。", regenerate: "重新生成", read: "朗读", stop: "停止朗读", speechUnavailable: "此设备不支持朗读", speechFailed: "朗读未能启动，请检查系统语音。", delete: "删除消息", latest: "回到最新消息", typing: "Agent 正在处理", empty: "从一个街景任务开始", description: "选择本机 Agent，描述研究区域、数据集或下载需求。Agent 可直接调用 PanoOne 的 MCP 工具。", failed: "此回复未完成", pending: "消息正在生成", conversation: "Agent 对话", deleteTitle: "删除这条消息？", deleteDescription: "将从本机对话记录中移除，无法恢复。", cancel: "取消" },
  en: { me: "You", ai: "Agent", menu: "Message actions", copy: "Copy", copied: "Message copied", copyFailed: "Could not copy. Select the text and try again.", regenerate: "Regenerate", read: "Read aloud", stop: "Stop reading", speechUnavailable: "Read aloud is unavailable on this device", speechFailed: "Could not start reading. Check your system voices.", delete: "Delete message", latest: "Jump to latest", typing: "Agent is working", empty: "Start with a street-view task", description: "Choose a local Agent and describe your study area, dataset or download. The Agent can call PanoOne MCP tools directly.", failed: "This reply did not complete", pending: "Generating message", conversation: "Agent conversation", deleteTitle: "Delete this message?", deleteDescription: "It is removed from this local conversation and cannot be restored.", cancel: "Cancel" },
  ja: { me: "あなた", ai: "Agent", menu: "メッセージ操作", copy: "コピー", copied: "コピーしました", copyFailed: "コピーできません。テキストを選択して再試行してください。", regenerate: "再生成", read: "読み上げ", stop: "読み上げを停止", speechUnavailable: "この端末は読み上げに対応していません", speechFailed: "読み上げを開始できません。音声設定を確認してください。", delete: "メッセージを削除", latest: "最新のメッセージへ", typing: "Agent が処理しています", empty: "ストリートビューの作業を始める", description: "ローカル Agent を選び、研究地域・データセット・ダウンロードの要望を入力します。PanoOne の MCP ツールを直接利用できます。", failed: "この返信は完了しませんでした", pending: "メッセージを生成中", conversation: "エージェントとの会話", deleteTitle: "このメッセージを削除しますか？", deleteDescription: "この端末の会話から削除され、元に戻せません。", cancel: "キャンセル" },
  es: { me: "Tú", ai: "Agent", menu: "Acciones del mensaje", copy: "Copiar", copied: "Mensaje copiado", copyFailed: "No se pudo copiar. Selecciona el texto e inténtalo de nuevo.", regenerate: "Regenerar", read: "Leer en voz alta", stop: "Detener lectura", speechUnavailable: "La lectura no está disponible en este dispositivo", speechFailed: "No se pudo iniciar la lectura. Revisa las voces del sistema.", delete: "Eliminar mensaje", latest: "Ir al último mensaje", typing: "El Agent está trabajando", empty: "Comienza con una tarea de Street View", description: "Elige un Agent local y describe tu zona de estudio, conjunto de datos o descarga. El Agent puede usar las herramientas MCP de PanoOne directamente.", failed: "Esta respuesta no se completó", pending: "Generando mensaje", conversation: "Conversación con el agente", deleteTitle: "¿Eliminar este mensaje?", deleteDescription: "Se quita de esta conversación local y no se puede recuperar.", cancel: "Cancelar" },
} as const;
type Labels = typeof copy[Locale];

function groupAt(messages: ThreadMessage[], index: number): Group {
  const role = messages[index].role;
  const before = messages[index - 1]?.role === role, after = messages[index + 1]?.role === role;
  return before ? after ? "middle" : "last" : after ? "first" : "single";
}

const MessageWords = memo(function MessageWords({ text, material, animate }: { text: string; material: BubbleMaterial; animate: boolean }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const parts = animate ? messageParts(text) : [];
  useMessageReveal(ref, text, material, animate);
  // Completed history remains selectable text, without a span for every CJK character.
  // Only a bounded tail needs individual nodes for a newly arriving reply.
  const tailStart = Math.max(0, parts.length - 64);
  return <p ref={ref} className="agent-message-text">{animate ? <>{parts.slice(0, tailStart).join("")}{parts.slice(tailStart).map((part, index) => /\s/u.test(part[0]) ? <Fragment key={tailStart + index}>{part}</Fragment> : <span key={tailStart + index} data-agent-word={tailStart + index}>{part}</span>)}</> : text}</p>;
});

function MessageRow({ message, group, material, labels, language, busy, selected, dimmed, animate, departure, speaking, canSpeak, onMenu, onCopy, onRead, onDelete, onRegenerate, onDeparted }: {
  message: ThreadMessage; group: Group; material: BubbleMaterial; labels: Labels; language: Locale; busy: boolean; selected: boolean; dimmed: boolean; animate: boolean; departure?: Departure; speaking: boolean; canSpeak: boolean;
  onMenu(open: boolean): void; onCopy(): void; onRead(): void; onDelete(): void; onRegenerate(): void; onDeparted(): void;
}) {
  const bubble = useRef<HTMLElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const pressTimer = useRef<ReturnType<typeof setTimeout>>();
  const pressAnimation = useRef<Animation>();
  const pointer = useRef({ x: 0, y: 0 });
  const returnFocus = useRef<HTMLElement | null>(null);
  const restoreMenuFocus = useRef(true);
  const menuAnchor = useRef<{ getBoundingClientRect(): DOMRect; contextElement?: HTMLElement }>({
    getBoundingClientRect: () => bubble.current?.getBoundingClientRect() ?? new DOMRect(),
  });
  const previousText = useRef(Boolean(message.text));
  const mounted = useRef(false);
  const hasText = Boolean(message.text);
  const newReply = message.role === "assistant" && !previousText.current && hasText;
  const wordAnimation = useRef(animate || !hasText);

  useEffect(() => {
    const element = bubble.current;
    if (!element || !hasText) { mounted.current = true; return; }
    if ((!mounted.current && animate) || newReply) {
      const { frames, options } = entranceFrames(material, message.role === "assistant");
      const animation = element.animate(frames, options);
      animation.onfinish = () => animation.cancel();
    }
    previousText.current = hasText;
    mounted.current = true;
  }, [hasText]);

  useEffect(() => {
    if (!departure || !bubble.current) return;
    const animation = exitAnimation(bubble.current, material);
    animation.onfinish = onDeparted;
    return () => { animation.cancel(); };
  }, [departure]);
  useEffect(() => () => { clearTimeout(pressTimer.current); pressAnimation.current?.cancel(); }, []);
  useEffect(() => {
    if (!shell.current) return;
    pressAnimation.current?.cancel();
    if (!reducedMotion() && selected) pressAnimation.current = shell.current.animate([{ transform: "scale(.96)" }, { transform: "scale(1.03)" }], { duration: 220, easing: "cubic-bezier(.22,1,.36,1)", fill: "forwards" });
  }, [selected]);

  const cancelPress = () => {
    clearTimeout(pressTimer.current);
    if (!selected) pressAnimation.current?.cancel();
  };
  const anchorMenu = (target: HTMLElement, point?: { x: number; y: number }) => {
    returnFocus.current = target;
    restoreMenuFocus.current = true;
    const initial = target.getBoundingClientRect();
    const offset = point ? { x: point.x - initial.left, y: point.y - initial.top } : undefined;
    // One Radix virtual anchor handles each invocation. Keep pointer coordinates
    // relative to the message so scrolling and material scale transforms cannot
    // leave the popover attached to a stale viewport origin.
    menuAnchor.current = {
      contextElement: target,
      getBoundingClientRect: () => {
        const rect = target.getBoundingClientRect();
        return offset ? new DOMRect(rect.left + offset.x, rect.top + offset.y, 0, 0) : rect;
      },
    };
  };
  const openMessageMenu = (point?: { x: number; y: number }) => {
    if (departure || !bubble.current) return;
    anchorMenu(bubble.current, point);
    onMenu(true);
  };
  const pointerDown = (event: ReactPointerEvent) => {
    if (event.button !== 0 || departure) return;
    pointer.current = { x: event.clientX, y: event.clientY };
    if (shell.current && !reducedMotion()) pressAnimation.current = shell.current.animate([{ transform: "scale(1)" }, { transform: "scale(.96)" }], { duration: 420, fill: "forwards", easing: "ease-out" });
    pressTimer.current = setTimeout(() => { if (window.getSelection()?.isCollapsed !== false) openMessageMenu(pointer.current); }, 460);
  };
  const pending = !hasText && message.status === "streaming";
  const departureStyle = departure ? { position: "absolute", top: departure.top, width: departure.width, margin: 0, pointerEvents: "none" } as CSSProperties : undefined;
  const date = Number.isFinite(message.createdAt) ? new Date(message.createdAt) : null;

  if (message.role === 'user' && message.origin === 'task_completion') return <div className="agent-task-completion-marker" data-agent-row={message.id} role="status"><Check className="size-3.5" />{{zh: '下载任务已结束，正在汇报结果。', en: 'Download ended. Reporting the results.', es: 'Descarga finalizada. Informando resultados.', ja: '取得が終了しました。結果を報告します。'}[language]}</div>;

  return <div className="agent-message-row" data-agent-row={message.id} data-role={message.role} data-group={group} data-selected={selected || undefined} data-dimmed={dimmed || undefined} data-departing={departure ? "true" : undefined} data-delete-at={departure?.at} style={departureStyle}>
    <div className="agent-bubble-shell" ref={shell}>
      <Popover open={selected && !departure} onOpenChange={onMenu}>
        <PopoverAnchor virtualRef={menuAnchor} />
          <article ref={bubble} className={`agent-bubble${pending ? " agent-bubble-pending" : ""}`} data-role={message.role} data-group={group} data-status={message.status} data-pixel-bubble={material === "pixel" && !pending ? "true" : undefined} tabIndex={departure ? -1 : 0} aria-label={`${message.role === "user" ? labels.me : labels.ai}${message.status === "error" ? ` · ${labels.failed}` : ""}`}
            onContextMenu={event => { event.preventDefault(); openMessageMenu(event.detail === 0 && event.clientX === 0 && event.clientY === 0 ? undefined : { x: event.clientX, y: event.clientY }); }}
            onKeyDown={event => { if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) { event.preventDefault(); openMessageMenu(); } }}
            onPointerDown={pointerDown}
            onPointerMove={event => { if (Math.hypot(event.clientX - pointer.current.x, event.clientY - pointer.current.y) > 8) cancelPress(); }}
            onPointerUp={cancelPress} onPointerCancel={cancelPress} onPointerLeave={cancelPress}>
            <span className="sr-only">{date && !Number.isNaN(date.getTime()) ? <time dateTime={date.toISOString()}>{date.toLocaleString(language)}</time> : null}</span>
            {message.attachments?.length ? <div className="agent-message-attachments">{message.attachments.map(file => <Item key={file.id} size="sm" className="min-w-0 p-0 text-inherit" data-message-attachment={file.id}><ItemMedia>{file.previewDataUrl && /^data:image\/(?:png|jpeg);base64,/.test(file.previewDataUrl) ? <img src={file.previewDataUrl} alt="" className="size-10 rounded object-cover" /> : <File className="size-4" />}</ItemMedia><ItemContent className="min-w-0"><ItemTitle className="block break-all text-xs">{file.name}</ItemTitle><ItemDescription className="text-xs text-inherit">{attachmentSize(file.size)}</ItemDescription></ItemContent></Item>)}</div> : null}
            {pending ? <AgentTypingMatrix material={material} label={labels.typing} /> : message.role === "assistant" ? <AgentMarkdown text={message.text || (message.status === "error" ? labels.failed : "")} streaming={message.status === "streaming"} processBreaksKey={message.processBreaks?.length ? JSON.stringify(message.processBreaks) : undefined} material={material} animate={wordAnimation.current} language={language} /> : <MessageWords text={message.text} material={material} animate={wordAnimation.current} />}
            {message.status === "error" ? <CircleAlert className="agent-message-error-mark" aria-hidden="true" /> : null}
          </article>
        {!departure && !pending ? <PopoverTrigger asChild><Button variant="ghost" size="icon-sm" className="agent-message-more" aria-label={labels.menu} onClick={event => anchorMenu(event.currentTarget)}><MoreHorizontal aria-hidden="true" /></Button></PopoverTrigger> : null}
        <PopoverContent side="bottom" align={message.role === "user" ? "end" : "start"} sideOffset={10} collisionPadding={12} hideWhenDetached className="agent-message-menu" data-material={material} aria-label={labels.menu}
          onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); onMenu(false); } }}
          onInteractOutside={() => { restoreMenuFocus.current = false; }}
          onCloseAutoFocus={event => { event.preventDefault(); if (restoreMenuFocus.current) returnFocus.current?.focus({ preventScroll: true }); }}>
          <Button variant="ghost" className="agent-menu-action" disabled={!hasText} onClick={onCopy}><Copy aria-hidden="true" />{labels.copy}</Button>
          <Button variant="ghost" className="agent-menu-action" disabled={busy || message.role !== "assistant"} onClick={() => { onMenu(false); onRegenerate(); }}><RotateCcw aria-hidden="true" />{labels.regenerate}</Button>
          {canSpeak ? <Button variant="ghost" className="agent-menu-action" disabled={!hasText} onClick={onRead}>{speaking ? <Square aria-hidden="true" /> : <Volume2 aria-hidden="true" />}{speaking ? labels.stop : labels.read}</Button> : null}
          <Button variant="ghost" className="agent-menu-action agent-menu-delete" disabled={message.status === "streaming" || busy} onClick={onDelete}><Trash2 aria-hidden="true" />{labels.delete}</Button>
        </PopoverContent>
      </Popover>
    </div>
  </div>;
}

export const AgentThread = memo(function AgentThread({ messages, material, busy, language, renderProcess, status, onDelete, onRegenerate }: AgentThreadProps) {
  const labels = copy[language] || copy.en;
  const feedback = useToast();
  const stage = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const currentMaterial = useRef(material); currentMaterial.current = material;
  const scrollViewport = useRef<HTMLDivElement | null>(null);
  const pinned = useRef(true);
  const seen = useRef(new Set(messages.map(message => message.id)));
  const deletionPosition = useRef<number | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ message: ThreadMessage; group: Group } | null>(null);
  const deleteReturn = useRef<HTMLElement | null>(null);
  const [departures, setDepartures] = useState<Departure[]>([]);
  const [away, setAway] = useState(false);
  const [speaking, setSpeaking] = useState<string | null>(null);
  const spoken = useRef<SpeechSynthesisUtterance | null>(null);
  const canSpeak = typeof window !== "undefined" && "speechSynthesis" in window && "SpeechSynthesisUtterance" in window;
  const departingIds = new Set(departures.map(item => item.message.id));
  // The live status already covers the wait for the first token. Keep the
  // typing matrix for threads without a status line.
  const liveStatus = busy && !!status;
  const visible = messages.filter(message => !departingIds.has(message.id)
    && !(liveStatus && message.role === "assistant" && message.status === "streaming" && !message.text && !message.attachments?.length));
  const showPending = busy && !liveStatus && !visible.some(message => message.role === "assistant" && message.status === "streaming");
  const layoutKey = visible.map(message => `${message.id}:${message.text.length}:${message.status}`).join("|") + `:${showPending}:${liveStatus}:${departures.length}`;

  const syncLayout = useCallback(() => {
    const host = scrollViewport.current;
    const thread = content.current;
    const targetScroll = host ? Math.max(0, host.scrollHeight - host.clientHeight) : 0;
    const needsScroll = Boolean(host && pinned.current && Math.abs(host.scrollTop - targetScroll) > 1);
    const gradient = thread && currentMaterial.current === "gradient" ? (() => {
      const top = thread.getBoundingClientRect().top;
      const height = `${thread.offsetHeight}px`;
      const bubbles = [...thread.querySelectorAll<HTMLElement>(".agent-bubble")].flatMap(bubble => {
        const row = bubble.closest<HTMLElement>("[data-agent-row]");
        return row ? [{ bubble, top: `${bubble.getBoundingClientRect().top - top}px`, height: `${bubble.offsetHeight}px` }] : [];
      });
      return { height, bubbles };
    })() : null;
    // Read every row before writing any style, so long gradient histories do
    // not force a separate synchronous layout for each message.
    if (needsScroll && host) host.scrollTop = targetScroll;
    if (thread && gradient) {
      if (thread.style.getPropertyValue("--thread-height") !== gradient.height) thread.style.setProperty("--thread-height", gradient.height);
      for (const entry of gradient.bubbles) {
        if (entry.bubble.style.getPropertyValue("--top") !== entry.top) entry.bubble.style.setProperty("--top", entry.top);
        if (entry.bubble.style.getPropertyValue("--bubble-height") !== entry.height) entry.bubble.style.setProperty("--bubble-height", entry.height);
      }
    }
  }, []);
  useThreadMotion(content, material, layoutKey, deletionPosition, syncLayout);

  useLayoutEffect(() => {
    const host = stage.current?.querySelector<HTMLDivElement>("[data-slot=scroll-area-viewport]");
    if (!host || !stage.current) return;
    scrollViewport.current = host;
    const onScroll = () => {
      pinned.current = host.scrollHeight - host.scrollTop - host.clientHeight < 72;
      setAway(!pinned.current);
    };
    const observer = new ResizeObserver(() => { content.current?.style.setProperty("--agent-viewport-height", `${host.clientHeight}px`); syncLayout(); });
    observer.observe(host);
    host.addEventListener("scroll", onScroll, { passive: true });
    syncLayout();
    return () => { observer.disconnect(); host.removeEventListener("scroll", onScroll); };
  }, [syncLayout]);
  useLayoutEffect(() => { for (const message of messages) seen.current.add(message.id); syncLayout(); }, [layoutKey, syncLayout]);
  useEffect(() => {
    const host = stage.current;
    if (!host || reducedMotion()) return;
    const animation = host.animate([{ opacity: .35 }, { opacity: 1 }], { duration: 240, easing: "ease-out" });
    return () => animation.cancel();
  }, [material]);
  useEffect(() => () => { if (spoken.current && canSpeak) window.speechSynthesis.cancel(); }, [canSpeak]);
  useEffect(() => { if (menu && !messages.some(message => message.id === menu)) setMenu(null); }, [messages, menu]);

  const copyMessage = async (message: ThreadMessage) => {
    const previousFocus = document.activeElement as HTMLElement | null;
    try { await writeClipboardText(message.text); feedback.showToast("success", labels.copied); }
    catch { feedback.showToast("error", labels.copyFailed); }
    finally { setMenu(null); previousFocus?.focus({ preventScroll: true }); }
  };
  const readMessage = (message: ThreadMessage) => {
    if (!canSpeak) return;
    window.speechSynthesis.cancel();
    if (speaking === message.id) { spoken.current = null; setSpeaking(null); return; }
    const utterance = new SpeechSynthesisUtterance(message.text);
    utterance.lang = { en: "en-US", zh: "zh-CN", ja: "ja-JP", es: "es-ES" }[language];
    const voice = window.speechSynthesis.getVoices().find(item => item.lang.toLowerCase().startsWith(language));
    if (voice) utterance.voice = voice;
    utterance.onend = () => { if (spoken.current === utterance) { spoken.current = null; setSpeaking(null); } };
    utterance.onerror = event => { if (spoken.current === utterance) { spoken.current = null; setSpeaking(null); if (event.error !== "canceled" && event.error !== "interrupted") feedback.showToast("error", labels.speechFailed); } };
    spoken.current = utterance;
    setSpeaking(message.id);
    window.speechSynthesis.speak(utterance);
  };
  const deleteMessage = (message: ThreadMessage, group: Group) => {
    const row = content.current ? [...content.current.querySelectorAll<HTMLElement>("[data-agent-row]")].find(item => item.dataset.agentRow === message.id) : null;
    setMenu(null);
    if (!row) { onDelete(message.id); return; }
    deletionPosition.current = row.offsetTop;
    setDepartures(current => [...current, { message, group, top: row.offsetTop, width: row.offsetWidth, at: performance.now() }]);
    if (speaking === message.id && canSpeak) { window.speechSynthesis.cancel(); spoken.current = null; setSpeaking(null); }
    onDelete(message.id);
  };
  // Deleting a message cannot be undone, so the menu asks first. Focus goes back to the
  // bubble on cancel, or to a neighbouring bubble (else the composer) after deleting.
  const requestDelete = (message: ThreadMessage, group: Group) => {
    deleteReturn.current = content.current?.querySelector<HTMLElement>(`[data-agent-row="${CSS.escape(message.id)}"] article`) ?? null;
    setMenu(null);
    setPendingDelete({ message, group });
  };
  const confirmDelete = () => {
    const target = pendingDelete;
    if (!target) return;
    const bubbles = [...(content.current?.querySelectorAll<HTMLElement>("[data-agent-row]:not([data-departing]) article") ?? [])];
    const index = bubbles.findIndex(bubble => bubble.closest<HTMLElement>("[data-agent-row]")?.dataset.agentRow === target.message.id);
    deleteReturn.current = (index < 0 ? null : bubbles[index + 1] ?? bubbles[index - 1] ?? null) ?? document.getElementById("agent-draft");
    setPendingDelete(null);
    deleteMessage(target.message, target.group);
  };
  const renderMessage = (message: ThreadMessage, group: Group, departure?: Departure) => <MessageRow key={message.id} message={message} group={group} material={material} language={language} labels={labels} busy={busy} selected={menu === message.id} dimmed={Boolean(menu && menu !== message.id)} animate={!seen.current.has(message.id)} departure={departure} speaking={speaking === message.id} canSpeak={canSpeak}
    onMenu={open => setMenu(open ? message.id : null)} onCopy={() => { void copyMessage(message); }} onRead={() => readMessage(message)} onDelete={() => requestDelete(message, group)} onRegenerate={() => onRegenerate(message.id)} onDeparted={() => setDepartures(current => current.filter(item => item.message.id !== message.id))} />;

  return <div className="agent-thread" data-material={material}>
    <div className="agent-thread-stage" ref={stage}>
      <AgentPixelPlane viewport={stage} active={material === "pixel"} />
      <ScrollArea className="agent-thread-scroll">
        <div className="agent-thread-content" ref={content} role="log" aria-label={labels.conversation} aria-live="polite" aria-relevant="additions text" aria-busy={busy}>
          {visible.length === 0 && !busy ? <Empty className="agent-thread-empty"><EmptyHeader><EmptyMedia variant="icon"><MessageSquare aria-hidden="true" /></EmptyMedia><EmptyTitle>{labels.empty}</EmptyTitle><EmptyDescription>{labels.description}</EmptyDescription></EmptyHeader></Empty> : null}
          {visible.map((message, index) => <Fragment key={message.id}>{renderMessage(message, groupAt(visible, index))}{renderProcess?.(message)}</Fragment>)}
          {showPending ? <div className="agent-message-row agent-standalone-pending" data-role="assistant" data-agent-row="__agent-pending"><AgentTypingMatrix material={material} label={labels.typing} /></div> : null}
          {liveStatus ? <div className="agent-message-row agent-live-status-row" data-role="assistant" data-agent-row="__agent-status">{status}</div> : null}
          {departures.map(item => renderMessage(item.message, item.group, item))}
        </div>
      </ScrollArea>
      {away ? <Button className="agent-jump-latest" variant="secondary" size="sm" onClick={() => { pinned.current = true; setAway(false); const host = scrollViewport.current; if (host) host.scrollTo({ top: host.scrollHeight, behavior: reducedMotion() ? "auto" : "smooth" }); }}><ArrowDown aria-hidden="true" />{labels.latest}</Button> : null}
    </div>
    <AlertDialog open={pendingDelete !== null} onOpenChange={open => { if (!open) setPendingDelete(null); }}>
      <AlertDialogContent data-agent-message-delete-confirm onCloseAutoFocus={event => { event.preventDefault(); const target = deleteReturn.current; deleteReturn.current = null; if (target?.isConnected) target.focus({ preventScroll: true }); }}>
        <AlertDialogHeader><AlertDialogTitle>{labels.deleteTitle}</AlertDialogTitle><AlertDialogDescription>{labels.deleteDescription}</AlertDialogDescription></AlertDialogHeader>
        <AlertDialogFooter><AlertDialogCancel>{labels.cancel}</AlertDialogCancel><AlertDialogAction variant="destructive" onClick={confirmDelete}><Trash2 aria-hidden="true" />{labels.delete}</AlertDialogAction></AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
});
