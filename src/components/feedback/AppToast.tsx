import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Check, CircleAlert, Info, LoaderCircle, TriangleAlert, X } from "lucide-react";
import { toastDuration, type ToastState } from "../../controllers/toastController";
import { Button } from "@/components/ui/button";
import "./feedback.css";

type AppToastProps = {
  toast: ToastState | null;
  closeLabel: string;
  onDismiss: () => void;
  onHold: (held: boolean) => void;
};

type RenderedToast = { id: number; key: string; clone: HTMLElement; line: HTMLElement; width: number };

const ENTER_EASING = "cubic-bezier(0.25, 0.1, 0.25, 1)";
const SHEET_EASING = "cubic-bezier(0.32, 0.72, 0, 1)";

function prefersReducedMotion() {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

function contentKey(toast: ToastState) {
  return [toast.kind, toast.tone, toast.title, toast.description ?? "", toast.action?.label ?? ""].join("\u0000");
}

/** A status toast enters with a sheen; a result that replaces work in place gets one too. Waiting choices do not. */
function isDone(toast: ToastState) {
  return toast.tone === "success" && !toast.countdown && toast.kind !== "progress";
}

function animate(element: Element, frames: Keyframe[], options: KeyframeAnimationOptions) {
  return typeof element.animate === "function" ? element.animate(frames, options) : null;
}

function playSheen(toastElement: HTMLElement, delay: number) {
  const sheen = toastElement.querySelector<HTMLElement>(".app-toast-sheen");
  if (!sheen || prefersReducedMotion()) return;
  animate(sheen, [{ transform: "translateX(-120%)" }, { transform: "translateX(120%)" }], { duration: 900, delay, easing: "ease-out" });
}

function ToastIcon({ toast, held }: { toast: ToastState; held: boolean }) {
  if (toast.kind === "progress") {
    return <span className="app-toast-icon" data-tone="info"><LoaderCircle className="app-toast-spin" aria-hidden="true" /></span>;
  }
  if (toast.countdown) return <ToastCountdown durationMs={toastDuration(toast)} held={held} />;
  const Icon = toast.tone === "error" ? CircleAlert : toast.tone === "warning" ? TriangleAlert : toast.tone === "info" ? Info : Check;
  return <span className="app-toast-icon" data-tone={toast.tone}><Icon aria-hidden="true" /></span>;
}

function ToastCountdown({ durationMs, held }: { durationMs: number; held: boolean }) {
  const [seconds, setSeconds] = useState(Math.ceil(durationMs / 1_000));
  const elapsedRef = useRef(0);
  useEffect(() => {
    if (held) return;
    let last = performance.now();
    const timer = window.setInterval(() => {
      const now = performance.now();
      elapsedRef.current += now - last;
      last = now;
      setSeconds(Math.max(1, Math.ceil((durationMs - elapsedRef.current) / 1_000)));
    }, 200);
    return () => window.clearInterval(timer);
  }, [durationMs, held]);
  return (
    <span className="app-toast-ring" aria-hidden="true" style={{ "--toast-ring-ms": `${durationMs}ms` } as React.CSSProperties}>
      <svg viewBox="0 0 24 24">
        <circle className="app-toast-ring-track" cx="12" cy="12" r="10" />
        <circle className="app-toast-ring-arc" cx="12" cy="12" r="10" pathLength={100} />
      </svg>
      <span className="app-toast-ring-seconds">{seconds}</span>
    </span>
  );
}

export function AppToast({ toast, closeLabel, onDismiss, onHold }: AppToastProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const toastRef = useRef<HTMLDivElement>(null);
  const renderedRef = useRef<RenderedToast | null>(null);
  const swipeRef = useRef<{ pointerId: number; startX: number } | null>(null);
  const [held, setHeld] = useState(false);

  function hold(next: boolean) {
    setHeld(next);
    onHold(next);
  }

  useLayoutEffect(() => {
    const host = hostRef.current;
    const element = toastRef.current;
    const before = renderedRef.current;
    const reduced = prefersReducedMotion();
    const nextKey = toast ? contentKey(toast) : "";
    const snapshot: RenderedToast | null = toast && element ? {
      id: toast.id,
      key: nextKey,
      clone: element.cloneNode(true) as HTMLElement,
      line: element.querySelector<HTMLElement>(".app-toast-line")?.cloneNode(true) as HTMLElement,
      width: element.getBoundingClientRect().width,
    } : null;

    if (host && before && (!toast || before.id !== toast.id)) {
      const ghost = before.clone;
      ghost.classList.add("app-toast-ghost");
      ghost.setAttribute("aria-hidden", "true");
      ghost.inert = true;
      host.append(ghost);
      const leaving = animate(ghost, reduced
        ? [{ opacity: 1 }, { opacity: 0 }]
        : [{ opacity: 1, transform: "none", filter: "blur(0)" }, { opacity: 0, transform: "translateY(-6px)", filter: "blur(6px)" }],
      { duration: reduced ? 150 : 220, easing: "ease-in", fill: "forwards" });
      if (leaving) leaving.finished.then(() => ghost.remove(), () => ghost.remove());
      else ghost.remove();
    }

    if (toast && element) {
      // A new toast may appear under a resting pointer; hold it the same way as a hover.
      const pointerInside = element.matches(":hover") || element.contains(document.activeElement);
      if (pointerInside !== held || !before || before.id !== toast.id) hold(pointerInside);
      if (!before || before.id !== toast.id) {
        animate(element, reduced
          ? [{ opacity: 0 }, { opacity: 1 }]
          : [
            { opacity: 0, transform: "translateY(-10px) scale(0.96)", filter: "blur(8px)" },
            { opacity: 1, offset: 0.7 },
            { opacity: 1, transform: "none", filter: "blur(0)" },
          ],
        { duration: reduced ? 150 : 500, easing: ENTER_EASING });
        if (isDone(toast)) playSheen(element, 120);
      } else if (before.key !== nextKey && before.line) {
        const line = element.querySelector<HTMLElement>(".app-toast-line");
        const oldLine = before.line;
        oldLine.classList.add("app-toast-line-ghost");
        oldLine.setAttribute("aria-hidden", "true");
        element.append(oldLine);
        if (reduced || !line) {
          oldLine.remove();
          if (line) animate(line, [{ opacity: 0 }, { opacity: 1 }], { duration: 150 });
        } else {
          const oldIcon = oldLine.querySelector(".app-toast-icon, .app-toast-ring");
          if (oldIcon) animate(oldIcon, [{ transform: "none", filter: "blur(0)" }, { transform: "scale(0.5)", filter: "blur(4px)" }], { duration: 180, easing: "ease-in", fill: "forwards" });
          const out = animate(oldLine, [
            { opacity: 1, transform: "translateY(-50%)", filter: "blur(0)" },
            { opacity: 0, transform: "translateY(calc(-50% - 5px))", filter: "blur(4px)" },
          ], { duration: 180, easing: "ease-in", fill: "forwards" });
          if (out) out.finished.then(() => oldLine.remove(), () => oldLine.remove());
          else oldLine.remove();
          animate(line, [
            { opacity: 0, transform: "translateY(5px)", filter: "blur(4px)" },
            { opacity: 1, transform: "none", filter: "blur(0)" },
          ], { duration: 300, delay: 100, easing: "ease-out", fill: "backwards" });
          const newIcon = line.querySelector(".app-toast-icon, .app-toast-ring");
          if (newIcon) animate(newIcon, [{ transform: "rotate(-40deg) scale(0.5)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 300, delay: 100, easing: SHEET_EASING, fill: "backwards" });
          const width = element.getBoundingClientRect().width;
          if (Math.abs(width - before.width) > 0.5) {
            animate(element, [{ width: `${before.width}px` }, { width: `${width}px` }], { duration: 380, easing: SHEET_EASING });
          }
        }
        if (isDone(toast)) playSheen(element, 200);
      }
    }
    renderedRef.current = snapshot;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toast]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.stopPropagation();
      onDismiss();
    }
  }

  function startSwipe(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== "touch") return;
    swipeRef.current = { pointerId: event.pointerId, startX: event.clientX };
  }

  function endSwipe(event: PointerEvent<HTMLDivElement>) {
    const swipe = swipeRef.current;
    swipeRef.current = null;
    if (swipe && swipe.pointerId === event.pointerId && Math.abs(event.clientX - swipe.startX) > 48) onDismiss();
  }

  // Every result can be dismissed; only work under way has nothing to close.
  const closable = !!toast && toast.kind !== "progress";
  const fullText = toast ? [toast.title, toast.description].filter(Boolean).join(" · ") : "";

  return (
    <div ref={hostRef} className="app-toast-host" data-slot="app-toast-host">
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">{toast && toast.kind !== "progress" ? fullText : ""}</div>
      {toast ? (
        <div
          ref={toastRef}
          className="app-toast"
          data-tone={toast.tone}
          data-kind={toast.kind ?? "status"}
          data-held={held ? "true" : undefined}
          onPointerEnter={() => hold(true)}
          onPointerLeave={() => hold(false)}
          onFocus={() => hold(true)}
          onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) hold(false); }}
          onKeyDown={handleKeyDown}
          onPointerDown={startSwipe}
          onPointerUp={endSwipe}
          onPointerCancel={() => { swipeRef.current = null; }}
        >
          <div className="app-toast-line" title={fullText}>
            <ToastIcon toast={toast} held={held} />
            <span className="app-toast-text">
              <span className="app-toast-title">{toast.title}</span>
              {toast.description ? <span className="app-toast-description">{toast.description}</span> : null}
            </span>
            {toast.action || closable ? (
              <span className="app-toast-actions">
                {toast.action ? (
                  <Button type="button" variant="ghost" size="sm" className="app-toast-button" onClick={() => { void toast.action?.onAction(); }}>
                    {toast.action.label}
                  </Button>
                ) : null}
                {closable ? (
                  <Button type="button" variant="ghost" size="icon-sm" className="app-toast-button app-toast-close" aria-label={closeLabel} title={closeLabel} onClick={onDismiss}>
                    <X aria-hidden="true" />
                  </Button>
                ) : null}
              </span>
            ) : null}
          </div>
          <span className="app-toast-sheen" aria-hidden="true" />
        </div>
      ) : null}
    </div>
  );
}
