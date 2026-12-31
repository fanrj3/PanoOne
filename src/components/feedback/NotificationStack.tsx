import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent } from "react";
import { CircleArrowUp, Images, Map as MapIcon, Network, Server, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { TaskMotion } from "./TaskMotion";
import { RingingBell, RollingCount } from "@/components/ui/bell-motion";
import {
  formatNotificationTime,
  notificationStore,
  runNotificationAction,
  titleWithCount,
  type AppNotification,
} from "../../controllers/notificationController";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import "./feedback.css";

export type NotificationLabels = {
  region: string;
  bell: string;
  empty: string;
  close: string;
  clearAll: string;
};

const SHEET_EASING = "cubic-bezier(0.32, 0.72, 0, 1)";
const PEEK = 12;
const GAP = 8;
const VISIBLE_IN_STACK = 3;
const SUCCESS_DISPLAY_MS = 5000;

function prefersReducedMotion() {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

function useNotifications() {
  return useSyncExternalStore(notificationStore.subscribe, notificationStore.getSnapshot);
}

/** Re-renders relative times while there is something to show. */
function useMinuteTick(active: boolean) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setTick((value) => value + 1), 30_000);
    return () => window.clearInterval(timer);
  }, [active]);
}

function NotificationIcon({ item }: { item: AppNotification }) {
  if (item.kind === "worker" && item.tone === "warning") {
    return <span className="app-notification-picture" data-tone={item.tone}>
      <TaskMotion key={item.createdAtMillis} state="offline" size={28} />
    </span>;
  }
  const Icon = item.kind === "download" ? Images
    : item.kind === "area" ? MapIcon
      : item.kind === "remote" ? Network
        : item.kind === "worker" ? Server
          : CircleArrowUp;
  return <span className="app-notification-picture" data-tone={item.tone}><Icon aria-hidden="true" /></span>;
}

function NotificationContent({ item, language, onAction }: {
  item: AppNotification;
  language: string;
  onAction: (index: number) => void;
}) {
  return (
    <div className="app-notification-inner">
      <NotificationIcon item={item} />
      <div className="app-notification-copy">
        <div className="app-notification-head">
          <span className="app-notification-title">{item.title}</span>
          <time className="app-notification-time" dateTime={new Date(item.createdAtMillis).toISOString()}>
            {formatNotificationTime(item.createdAtMillis, language)}
          </time>
        </div>
        {item.body ? <p className="app-notification-body">{item.body}</p> : null}
      </div>
      {item.actions.length ? (
        <div className="app-notification-actions">
          {item.actions.map((action, index) => (
            <Button
              key={action.label}
              type="button"
              size="sm"
              variant={index === item.actions.length - 1 ? "default" : "outline"}
              className="app-notification-button"
              onClick={() => onAction(index)}
            >
              {action.label}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The on-screen stack, top right on every page. Mounted once by the app shell. */
export function NotificationStack({ labels, language }: { labels: NotificationLabels; language: string }) {
  const snapshot = useNotifications();
  const items = snapshot.items.filter((item) => item.onScreen);
  const [open, setOpen] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const hostRef = useRef<HTMLDivElement>(null);
  const clearRef = useRef<HTMLButtonElement>(null);
  const cardsRef = useRef(new Map<string, HTMLDivElement>());
  const knownRef = useRef(new Set<string>());
  const leavingRef = useRef(new Set<string>());
  const swipeRef = useRef<{ id: string; pointerId: number; startX: number } | null>(null);
  const expanded = open && items.length > 0;
  useMinuteTick(items.length > 0);

  useEffect(() => {
    document.title = titleWithCount(document.title, snapshot.items.length);
  }, [snapshot.items.length]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const reduced = prefersReducedMotion();
    const heights = items.map((item) => {
      const inner = cardsRef.current.get(item.id)?.querySelector<HTMLElement>(".app-notification-inner");
      // Content plus 12px padding on each side and the 1px hairline.
      return inner ? inner.offsetHeight + 26 : 0;
    });
    const frontHeight = heights[0] ?? 0;
    const arrivals: string[] = [];
    for (const item of items) {
      if (knownRef.current.has(item.id)) continue;
      knownRef.current.add(item.id);
      arrivals.push(item.id);
      const card = cardsRef.current.get(item.id);
      if (!card) continue;
      card.style.transition = "none";
      card.style.opacity = "0";
      card.style.transform = reduced ? "none" : "translateY(-56px)";
      card.style.filter = reduced ? "none" : "blur(4px)";
      void card.offsetHeight;
      card.style.transition = "";
    }
    for (const id of [...knownRef.current]) {
      if (!items.some((item) => item.id === id)) knownRef.current.delete(id);
    }
    if (arrivals.length) {
      const newest = items.find((item) => item.id === arrivals[0]);
      if (newest) setAnnouncement(`${newest.title}. ${newest.body}`);
    }

    let offset = expanded ? (clearRef.current?.offsetHeight ?? 28) + GAP : 0;
    items.forEach((item, index) => {
      const card = cardsRef.current.get(item.id);
      if (!card || leavingRef.current.has(item.id)) return;
      const arriving = arrivals.includes(item.id);
      card.style.transitionDuration = reduced ? "150ms" : arriving ? "560ms" : expanded ? "380ms" : "400ms";
      card.style.transitionProperty = reduced ? "opacity" : "";
      card.style.zIndex = String(100 - index);
      card.dataset.front = String(index === 0 && !expanded);
      card.dataset.covered = String(index > 0 && !expanded);
      card.inert = !expanded && index > 0;
      card.style.filter = "none";
      if (expanded) {
        card.style.transform = `translateY(${offset}px)`;
        card.style.height = `${heights[index]}px`;
        card.style.opacity = "1";
        offset += heights[index] + GAP;
      } else {
        const depth = Math.min(index, VISIBLE_IN_STACK - 1);
        card.style.transform = reduced ? `translateY(${depth * PEEK}px)` : `translateY(${depth * PEEK}px) scale(${1 - depth * 0.05})`;
        card.style.height = `${index === 0 ? heights[index] : frontHeight}px`;
        card.style.opacity = index < VISIBLE_IN_STACK ? "1" : "0";
      }
    });
    const stackHeight = expanded
      ? Math.max(0, offset - GAP)
      : items.length ? frontHeight + Math.min(items.length - 1, VISIBLE_IN_STACK - 1) * PEEK : 0;
    host.style.height = `${stackHeight}px`;
  });

  useEffect(() => {
    if (!items.length) setOpen(false);
  }, [items.length]);

  function leave(id: string, after: () => void) {
    const card = cardsRef.current.get(id);
    if (!card || leavingRef.current.has(id)) {
      after();
      return;
    }
    leavingRef.current.add(id);
    const reduced = prefersReducedMotion();
    const animation = typeof card.animate === "function"
      ? card.animate(reduced
        ? [{ opacity: 1 }, { opacity: 0 }]
        : [{ opacity: 1, translate: "0 0" }, { opacity: 0, translate: "48px 0" }],
      { duration: reduced ? 150 : 260, easing: "ease-in", fill: "forwards" })
      : null;
    const finish = () => { leavingRef.current.delete(id); after(); };
    if (animation) animation.finished.then(finish, finish);
    else finish();
  }

  function close(item: AppNotification) {
    leave(item.id, () => notificationStore.dismiss(item.id));
  }

  // Give only the front success a timeout. Reading or using its controls pauses it.
  const front = items[0];
  useEffect(() => {
    if (expanded || front?.tone !== "success") return;
    const timer = window.setTimeout(() => {
      const card = cardsRef.current.get(front.id);
      if (!card || card.matches(":focus-within") || leavingRef.current.has(front.id)) return;
      leave(front.id, () => {
        const current = notificationStore.getSnapshot().items.find(item => item.id === front.id);
        if (current === front) notificationStore.dismiss(front.id);
      });
    }, SUCCESS_DISPLAY_MS);
    return () => window.clearTimeout(timer);
  }, [expanded, front]);

  function act(item: AppNotification, index: number) {
    const action = item.actions[index];
    if (!action) return;
    leave(item.id, () => { void runNotificationAction(notificationStore, item.id, action); });
  }

  function clearAll() {
    const ids = items.map((item) => item.id);
    let pending = ids.length;
    ids.forEach((id, index) => window.setTimeout(() => leave(id, () => {
      pending -= 1;
      if (pending === 0) notificationStore.clearScreen();
    }), index * 40));
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>, item: AppNotification) {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    close(item);
  }

  function startSwipe(event: PointerEvent<HTMLDivElement>, item: AppNotification) {
    if (event.pointerType !== "touch") return;
    swipeRef.current = { id: item.id, pointerId: event.pointerId, startX: event.clientX };
  }

  function endSwipe(event: PointerEvent<HTMLDivElement>, item: AppNotification) {
    const swipe = swipeRef.current;
    swipeRef.current = null;
    if (!swipe || swipe.id !== item.id || swipe.pointerId !== event.pointerId) return;
    if (event.clientX - swipe.startX > 48) close(item);
    else if (!expanded && Math.abs(event.clientX - swipe.startX) < 8) setOpen(true);
  }

  return (
    <div
      ref={hostRef}
      className="app-notification-stack"
      data-slot="app-notification-stack"
      data-expanded={expanded ? "true" : undefined}
      data-occupied={items.length ? "true" : undefined}
      role="region"
      aria-label={labels.region}
      onPointerEnter={(event) => { if (event.pointerType !== "touch") setOpen(true); }}
      onPointerLeave={(event) => { if (event.pointerType !== "touch") setOpen(false); }}
      onFocus={() => setOpen(true)}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false); }}
    >
      <div className="sr-only" aria-live="polite" aria-atomic="true">{announcement}</div>
      <Button ref={clearRef} type="button" variant="outline" size="sm" className="app-notification-clear" disabled={!expanded} onClick={clearAll}>
        {labels.clearAll}
      </Button>
      {items.map((item) => (
        <div
          key={item.id}
          ref={(node) => {
            if (node) cardsRef.current.set(item.id, node);
            else cardsRef.current.delete(item.id);
          }}
          className="app-notification-card"
          data-tone={item.tone}
          role="group"
          aria-label={item.title}
          onKeyDown={(event) => handleKeyDown(event, item)}
          onPointerDown={(event) => startSwipe(event, item)}
          onPointerUp={(event) => endSwipe(event, item)}
          onPointerCancel={() => { swipeRef.current = null; }}
        >
          <Button type="button" variant="outline" size="icon-sm" className="app-notification-close" aria-label={labels.close} title={labels.close} onClick={() => close(item)}>
            <X aria-hidden="true" />
          </Button>
          <NotificationContent item={item} language={language} onAction={(index) => act(item, index)} />
        </div>
      ))}
    </div>
  );
}

/** The bell in the top bar: how many are waiting, and the list to find them again. */
export function NotificationBell({ labels, language }: { labels: NotificationLabels; language: string }) {
  const snapshot = useNotifications();
  const [open, setOpen] = useState(false);
  const count = snapshot.items.length;
  useMinuteTick(open && count > 0);
  const label = count ? `${labels.bell} (${count})` : labels.bell;
  const reduceBellMotion = useReducedMotion() ?? false;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="icon-sm" className="app-notification-bell" aria-label={label} title={label}>
          <RingingBell count={count} />
          <AnimatePresence initial={false}>
            {count ? (
              <motion.span
                key="count"
                className="app-notification-count"
                aria-hidden="true"
                initial={{ scale: 0, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0, opacity: 0 }}
                transition={reduceBellMotion ? { duration: 0.15 } : { type: "spring", stiffness: 600, damping: 20 }}
              >
                <RollingCount value={count} />
              </motion.span>
            ) : null}
          </AnimatePresence>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="app-notification-list">
        <div className="app-notification-list-head">
          <span>{labels.bell}</span>
          {count ? (
            <Button type="button" size="sm" variant="ghost" onClick={() => notificationStore.clearAll()}>{labels.clearAll}</Button>
          ) : null}
        </div>
        {count ? (
          <ul className="app-notification-list-items">
            {snapshot.items.map((item) => (
              <li key={item.id} className="app-notification-list-item" data-tone={item.tone}>
                <NotificationContent
                  item={item}
                  language={language}
                  onAction={(index) => {
                    const action = item.actions[index];
                    if (!action) return;
                    setOpen(false);
                    void runNotificationAction(notificationStore, item.id, action);
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon-xs"
                  className="app-notification-close app-notification-list-remove"
                  aria-label={`${labels.close}: ${item.title}`}
                  title={labels.close}
                  onClick={() => notificationStore.remove(item.id)}
                >
                  <X aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="app-notification-empty">{labels.empty}</p>
        )}
      </PopoverContent>
    </Popover>
  );
}
