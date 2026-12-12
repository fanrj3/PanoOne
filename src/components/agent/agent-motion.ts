import { useEffect, useLayoutEffect, useRef } from "react";
import type { BubbleMaterial } from "./AgentThread";

export const materialSprings: Record<BubbleMaterial, { response: number; damping: number; restitution: number }> = {
  cirrus: { response: .5, damping: .88, restitution: .3 },
  pixel: { response: .42, damping: .8, restitution: .35 },
  aqua: { response: .46, damping: .74, restitution: .45 },
  gradient: { response: .52, damping: .92, restitution: .2 },
  skeuomorphic: { response: .34, damping: .84, restitution: .3 },
  solid: { response: .42, damping: .86, restitution: .3 },
};

let motionQuery: MediaQueryList | undefined;
export function reducedMotion() {
  if (typeof window === "undefined") return false;
  motionQuery ??= window.matchMedia("(prefers-reduced-motion: reduce)");
  return motionQuery.matches;
}

/** Sample a physical spring into WAAPI frames: no changing layout dimensions. */
export function springFrames(from: number, to: number, response: number, damping: number, duration: number, render: (n: number) => Keyframe) {
  let x = from, v = 0;
  const omega = 2 * Math.PI / response;
  const frames: Keyframe[] = [];
  const steps = Math.ceil(duration / (1000 / 60));
  for (let i = 0; i <= steps; i++) {
    frames.push({ ...render(i === steps ? to : x), offset: i / steps });
    for (let j = 0; j < 4; j++) {
      const dt = duration / steps / 4000;
      v += ((to - x) * omega * omega - 2 * damping * omega * v) * dt;
      x += v * dt;
    }
  }
  return frames;
}

const ease = "cubic-bezier(.22,1,.36,1)";
export function entranceFrames(material: BubbleMaterial, reply: boolean): { frames: Keyframe[]; options: KeyframeAnimationOptions } {
  if (reducedMotion()) return { frames: [{ opacity: 0 }, { opacity: 1 }], options: { duration: 160 } };
  let duration = reply ? 560 : 380;
  let frames: Keyframe[];
  if (material === "cirrus") {
    duration = reply ? 640 : 560;
    frames = springFrames(reply ? .08 : .94, 1, .5, .88, duration, n => ({ transform: `translateY(${40 * (1 - n)}px) scale(${n})`, backdropFilter: `blur(${Math.max(0, 26 * n)}px) saturate(130%)`, opacity: Math.min(1, n * 4) }));
  } else if (material === "aqua") {
    duration = reply ? 760 : 640;
    frames = springFrames(reply ? .08 : .5, 1, .5, .5, duration, n => {
      const clamped = Math.min(1.04, n);
      const wobble = .12 * Math.exp(-Math.max(0, n) * 9) * Math.sin(n * 20);
      return { transform: `translateY(${40 * Math.max(0, 1 - n)}px) scale(${Math.max(.04, n + wobble)},${Math.min(1.04, Math.max(.04, clamped - wobble))})`, opacity: Math.min(1, n * 3) };
    });
  } else if (material === "skeuomorphic") {
    duration = reply ? 520 : 420;
    frames = springFrames(reply ? .06 : 1.1, 1, .36, .55, duration, n => ({ transform: `translateY(${reply ? 40 * Math.max(0, 1 - n) : 0}px) scale(${n})`, opacity: Math.min(1, n * 3) }));
  } else if (material === "gradient") {
    duration = reply ? 580 : 440;
    frames = [{ opacity: 0, filter: "blur(16px)", transform: `translateY(40px) scale(${reply ? .08 : .96})` }, { opacity: 1, filter: "blur(0px)", transform: "translateY(0) scale(1)" }];
  } else if (material === "pixel") {
    duration = reply ? 560 : 380;
    frames = [{ opacity: 0, transform: `translateY(40px) scale(${reply ? .08 : .3})` }, { opacity: 1, transform: "translateY(0) scale(1)" }];
  } else {
    duration = reply ? 520 : 380;
    frames = [{ opacity: 0, transform: `translateY(40px) scale(${reply ? .08 : .9})` }, { opacity: 1, transform: "translateY(0) scale(1)" }];
  }
  return { frames, options: { duration, easing: material === "aqua" || material === "skeuomorphic" || material === "cirrus" ? "linear" : ease, fill: "both" } };
}

export function exitAnimation(element: HTMLElement, material: BubbleMaterial) {
  const durations: Record<BubbleMaterial, number> = { cirrus: 420, pixel: 360, aqua: 320, gradient: 380, skeuomorphic: 320, solid: 260 };
  let frames: Keyframe[];
  switch (material) {
    case "cirrus": frames = [{ opacity: 1, backdropFilter: "blur(26px)" }, { opacity: .8, backdropFilter: "blur(0px)", offset: .65 }, { opacity: 0, backdropFilter: "blur(0px)" }]; break;
    case "pixel": frames = [{ opacity: 1 }, { opacity: 0 }]; break; // The canvas dissolves its cells in scattered order.
    case "aqua": frames = [{ transform: "scale(1)", opacity: 1 }, { transform: "scale(1.14)", opacity: .8, offset: .65 }, { transform: "scale(1.14)", opacity: 0 }]; break;
    case "gradient": frames = [{ filter: "blur(0)", transform: "scale(1)", opacity: 1 }, { filter: "blur(24px)", transform: "scale(1.12)", opacity: 0 }]; break;
    case "skeuomorphic": frames = [{ transform: "translateY(0) scale(1)", opacity: 1 }, { transform: "translateY(0) scale(.94)", opacity: 1, offset: .3 }, { transform: "translateY(36px) scale(.94)", opacity: 0 }]; break;
    default: frames = [{ transform: "scale(1)", filter: "blur(0)", opacity: 1 }, { transform: "scale(.7)", filter: "blur(8px)", opacity: 0 }];
  }
  return element.animate(reducedMotion() ? [{ opacity: 1 }, { opacity: 0 }] : frames, { duration: reducedMotion() ? 160 : durations[material], easing: "ease-in", fill: "both" });
}

type MotionRow = { element: HTMLElement; y: number; target: number; height: number; velocity: number; delay: number; delta: number };
/** A bottom-anchored normal-flow list with interruptible spring FLIP offsets. */
export function useThreadMotion(content: React.RefObject<HTMLDivElement>, material: BubbleMaterial, layoutKey: string, departing: React.MutableRefObject<number | null>, onLayout: () => void) {
  const rows = useRef(new Map<string, MotionRow>());
  const frame = useRef(0);
  const materialRef = useRef(material); materialRef.current = material;
  const settings = useRef(materialSprings[material]);
  settings.current = materialSprings[material];
  const updateLayout = useRef<() => void>(() => {});
  const onLayoutRef = useRef(onLayout); onLayoutRef.current = onLayout;

  useLayoutEffect(() => {
    const host = content.current;
    if (!host) return;
    let previous = 0;
    let visible = true;
    const canAnimate = () => visible && !document.hidden && host.getClientRects().length > 0;
    const tick = (now: number) => {
      frame.current = 0;
      if (!canAnimate()) { previous = 0; return; }
      const dt = previous ? Math.min(.032, (now - previous) / 1000) : 1 / 60;
      previous = now;
      let moving = false, changed = false;
      const ordered = [...rows.current.values()];
      const { response, damping, restitution } = settings.current;
      const omega = 2 * Math.PI / response;
      for (let i = ordered.length - 1; i >= 0; i--) {
        const row = ordered[i];
        if (row.y === row.target && row.velocity === 0 && row.delta === 0) continue;
        if (now < row.delay) { moving = true; continue; }
        if (!reducedMotion()) {
          for (let j = 0; j < 4; j++) {
            const step = dt / 4;
            row.velocity += ((row.target - row.y) * omega * omega - 2 * damping * omega * row.velocity) * step;
            row.y += row.velocity * step;
          }
          // Each row lands above its neighbour, rather than travelling through it.
          const below = ordered[i + 1];
          const gap = below ? below.target - row.target - row.height : 0;
          const floor = below ? below.y - row.height - gap : row.target;
          if (row.y > floor && row.velocity > 0) {
            row.y = floor;
            row.velocity = -row.velocity * restitution;
          }
        } else { row.y = row.target; row.velocity = 0; }
        if (Math.abs(row.target - row.y) < .12 && Math.abs(row.velocity) < .12) { row.y = row.target; row.velocity = 0; }
        else moving = true;
        const delta = materialRef.current === "pixel" ? Math.round((row.y - row.target) / 4) * 4 : row.y - row.target;
        if (row.delta !== delta) {
          row.element.style.transform = `translateY(${delta}px)`;
          row.delta = delta;
          changed = true;
        }
      }
      if (changed) onLayoutRef.current();
      if (moving) frame.current = requestAnimationFrame(tick);
      else { frame.current = 0; previous = 0; }
    };
    const update = () => {
      if (!canAnimate()) return;
      const now = performance.now();
      // Read geometry together; settled rows never need a transform write or a frame.
      const all = [...host.querySelectorAll<HTMLElement>("[data-agent-row]:not([data-departing])")]
        .map(element => ({ element, target: element.offsetTop, height: element.offsetHeight }));
      const surviving = new Set<string>();
      const gapIndex = departing.current === null ? -1 : all.findIndex(row => row.target >= departing.current!);
      const last = all[all.length - 1];
      const lastOld = last ? rows.current.get(last.element.dataset.agentRow!) : undefined;
      const replyGrowing = Boolean(last && lastOld && last.height > lastOld.height);
      all.forEach(({ element, target, height }, index) => {
        const id = element.dataset.agentRow!;
        surviving.add(id);
        const old = rows.current.get(id);
        if (old) {
          old.element = element;
          old.height = height;
          if (old.target !== target && departing.current !== null && old.target < departing.current) old.delay = now + 60 + Math.max(0, (gapIndex < 0 ? all.length : gapIndex) - index - 1) * 65;
          old.target = target;
          if (replyGrowing && index < all.length - 1) { old.y = target; old.velocity = 0; }
        } else rows.current.set(id, { element, y: target, target, height, velocity: 0, delay: now, delta: 0 });
      });
      for (const id of rows.current.keys()) if (!surviving.has(id)) rows.current.delete(id);
      departing.current = null;
      if (!frame.current && [...rows.current.values()].some(row => row.y !== row.target || row.velocity !== 0 || row.delta !== 0)) frame.current = requestAnimationFrame(tick);
      onLayoutRef.current();
    };
    updateLayout.current = update;
    const observer = new ResizeObserver(update);
    observer.observe(host);
    const intersection = new IntersectionObserver(entries => {
      visible = entries[0].isIntersecting;
      if (visible) update();
      else { cancelAnimationFrame(frame.current); frame.current = 0; previous = 0; }
    });
    // Observe the stationary viewport. A shrinking process can leave transformed
    // rows below the content's normal-flow box while bottom pinning scrolls;
    // observing that box would pause the very spring needed to bring them back.
    intersection.observe(host.closest<HTMLElement>(".agent-thread-stage") ?? host);
    const visibilityChanged = () => {
      if (document.hidden) { cancelAnimationFrame(frame.current); frame.current = 0; previous = 0; }
      else update();
    };
    document.addEventListener("visibilitychange", visibilityChanged);
    update();
    return () => { observer.disconnect(); intersection.disconnect(); document.removeEventListener("visibilitychange", visibilityChanged); cancelAnimationFrame(frame.current); frame.current = 0; rows.current.clear(); };
    // A material change keeps the existing spring's current position.
  }, [content, departing]);
  useLayoutEffect(() => { updateLayout.current(); }, [layoutKey, material]);
}
