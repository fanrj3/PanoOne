import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import "./loading-states.css";

/**
 * A button icon that becomes a spinner only when the wait outlasts 300ms, and
 * then stays a spinner for at least 500ms. Use it for icons that do not already
 * mean the action; refresh/sync icons use TurningIcon instead.
 */
export function BusyIcon({ busy, children, className, dataIcon }: { busy: boolean; children?: ReactNode; className?: string; dataIcon?: "inline-start" | "inline-end" }) {
  const shown = useDelayedFlag(busy);
  return shown ? <Spinner aria-hidden="true" data-icon={dataIcon} className={cn("busy-icon-in", className)} /> : <>{children}</>;
}

/**
 * BusyIcon for a button that shares its `busy` flag with other buttons: the
 * spinner appears only in the button that was pressed, so it shows where the
 * person acted and nowhere else.
 */
export function PressBusyIcon({ busy, children, className }: { busy: boolean; children?: ReactNode; className?: string }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [pressed, setPressed] = useState(false);

  useEffect(() => {
    const button = anchor.current?.closest("button");
    if (!button) return;
    const press = () => setPressed(true);
    button.addEventListener("click", press);
    return () => button.removeEventListener("click", press);
  }, []);

  useEffect(() => {
    // A press that never starts a wait (validation stopped it) is forgotten shortly after.
    if (!pressed || busy) return;
    const timer = window.setTimeout(() => setPressed(false), 50);
    return () => window.clearTimeout(timer);
  }, [pressed, busy]);

  return <span ref={anchor} className="contents"><BusyIcon busy={pressed && busy} className={className}>{children}</BusyIcon></span>;
}

// One whole turn in 640ms, speeding up over the first 18% and slowing over the
// last 18%; longer waits keep turning at the same top speed (about 690°/s).
const TURN_MS = 640;
const RAMP = 0.18;
const MAX_SPEED = 360 / ((TURN_MS / 1000) * (1 - RAMP));
const ACCELERATION = MAX_SPEED / ((TURN_MS / 1000) * RAMP);

function prefersReducedMotion() {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Turns an icon that already means the action (refresh, sync) from the press:
 * at least one whole turn even when the answer is instant, on while `turning`
 * stays true, and always coming to rest on a whole turn. Reduced motion keeps
 * the icon still.
 */
export function TurningIcon({ turning, children, className }: { turning: boolean; children: ReactNode; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const turningRef = useRef(turning);
  const frame = useRef(0);
  turningRef.current = turning;

  useEffect(() => {
    const element = ref.current;
    if (!turning || !element || frame.current || prefersReducedMotion()) return;
    let angle = 0;
    let speed = 0;
    let target = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (turningRef.current) {
        target = 0;
        speed = Math.min(MAX_SPEED, speed + ACCELERATION * dt);
      } else {
        // Choose the first whole turn the icon can still stop on, then brake into it.
        if (!target) target = Math.max(360, Math.ceil((angle + (speed * speed) / (2 * ACCELERATION)) / 360) * 360);
        const remaining = target - angle;
        const braking = (speed * speed) / (2 * Math.max(remaining, 0.001));
        speed = braking >= ACCELERATION * 0.98
          ? Math.max(0, speed - braking * dt)
          : Math.min(MAX_SPEED, speed + ACCELERATION * dt);
      }
      angle += speed * dt;
      if (target && (angle >= target - 0.5 || (target - angle < 2 && speed < 20))) {
        element.style.transform = "";
        frame.current = 0;
        return;
      }
      element.style.transform = `rotate(${angle % 360}deg)`;
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  }, [turning]);

  useEffect(() => () => {
    if (frame.current) cancelAnimationFrame(frame.current);
    frame.current = 0;
  }, []);

  return <span ref={ref} className={cn("turning-icon", className)} aria-hidden="true">{children}</span>;
}

/** Skeleton shapes that share one light band crossing the whole region every 1.2s. */
export function BandSkeleton({ className, ...props }: ComponentProps<typeof Skeleton>) {
  return <Skeleton className={cn("skeleton-band", className)} {...props} />;
}

/**
 * Suspense fallback for a lazy view: nothing for the first 300ms (chunks are
 * usually preloaded and arrive sooner), then the outline of a view.
 */
export function ViewFallback({ label }: { label: string }) {
  const shown = useDelayedFlag(true, 300, 0);
  return (
    <div className="view-fallback" role="status" aria-busy="true" aria-label={label}>
      {shown ? <>
        <BandSkeleton className="view-fallback-title" />
        <BandSkeleton className="view-fallback-line" />
        <BandSkeleton className="view-fallback-card" />
        <BandSkeleton className="view-fallback-card view-fallback-card-short" />
      </> : null}
    </div>
  );
}
