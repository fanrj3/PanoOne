import { useEffect, useRef, useState } from "react";

/** Waits shorter than this show no separate loader; the result is the feedback. */
export const LOADING_DELAY_MS = 300;
/** A loader that did appear stays at least this long, so it never flashes. */
export const LOADING_MIN_VISIBLE_MS = 500;

/**
 * Turns a raw "loading" flag into a display flag: false until the wait has
 * lasted `delayMs`, then true for at least `minVisibleMs`, even if the wait
 * ends sooner. A wait that restarts while the loader is still shown keeps it.
 */
export function useDelayedFlag(active: boolean, delayMs = LOADING_DELAY_MS, minVisibleMs = LOADING_MIN_VISIBLE_MS): boolean {
  const [shown, setShown] = useState(false);
  const shownAt = useRef(0);

  useEffect(() => {
    if (active) {
      if (shown) return;
      const timer = window.setTimeout(() => {
        shownAt.current = performance.now();
        setShown(true);
      }, delayMs);
      return () => window.clearTimeout(timer);
    }
    if (!shown) return;
    const remaining = minVisibleMs - (performance.now() - shownAt.current);
    if (remaining <= 0) {
      setShown(false);
      return;
    }
    const timer = window.setTimeout(() => setShown(false), remaining);
    return () => window.clearTimeout(timer);
  }, [active, shown, delayMs, minVisibleMs]);

  return shown;
}
