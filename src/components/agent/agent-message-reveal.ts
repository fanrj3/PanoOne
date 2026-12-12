import { useLayoutEffect, useRef, type RefObject } from "react";
import type { BubbleMaterial } from "./AgentThread";
import { reducedMotion } from "./agent-motion";

// The same bounded reveal is used by plain messages and rendered Markdown.
// Keep punctuation attached to its preceding CJK character when possible.
export function messageParts(text: string): string[] {
  const raw = text.match(/\s+|[\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af]|[^\s\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af]+/gu) || [];
  const parts: string[] = []; let opening = "";
  for (let part of raw) {
    const closed = part.match(/^[，。、；：？！）》」』】〕〉”’…,.!?;:%]+/u)?.[0];
    if (closed && parts.length && !/\s$/u.test(parts[parts.length - 1])) {
      parts[parts.length - 1] += closed; part = part.slice(closed.length);
    }
    if (!part) continue;
    if (/^[（《「『【〔〈“‘]+$/u.test(part)) { opening += part; continue; }
    parts.push(opening + part); opening = "";
  }
  if (opening) parts.push(opening);
  return parts;
}

export function useMessageReveal(ref: RefObject<HTMLElement>, text: string, material: BubbleMaterial, animate: boolean) {
  const shown = useRef(animate ? 0 : Number.MAX_SAFE_INTEGER);
  const initial = useRef(true);
  useLayoutEffect(() => {
    const words = ref.current?.querySelectorAll<HTMLElement>("[data-agent-word]");
    if (!words || !animate || reducedMotion()) return;
    const delayStep: Record<BubbleMaterial, number> = { cirrus: 18, pixel: 26, aqua: 16, gradient: 14, skeuomorphic: 22, solid: 16 };
    let newIndex = 0, latest = shown.current;
    for (const word of words) {
      const index = Number(word.dataset.agentWord); latest = Math.max(latest, index + 1);
      if (index < shown.current) continue;
      const delay = (initial.current ? 160 : 0) + Math.min(400, newIndex++ * delayStep[material]);
      if (material === "solid") {
        // Rare UI Streaming Response: a word sharpens out of a blur while its ink develops.
        word.animate([{ filter: "blur(5px)" }, { filter: "blur(0px)" }], { duration: 260, delay, easing: "cubic-bezier(0.2, 0.7, 0.3, 1)", fill: "backwards" });
        word.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 520, delay, easing: "cubic-bezier(0.25, 0.6, 0.35, 1)", fill: "backwards" });
        continue;
      }
      let frames: Keyframe[] = [{ opacity: 0 }, { opacity: 1 }], duration = 240, easing = "ease-out";
      if (material === "cirrus") { frames = [{ opacity: 0, transform: "translateY(10px)" }, { opacity: 1, transform: "translateY(0)" }]; duration = 360; }
      else if (material === "pixel") { duration = 1; easing = "steps(1,end)"; }
      else if (material === "aqua") { frames = [{ opacity: 0, transform: "translateY(8px) scale(.4)" }, { opacity: 1, transform: "translateY(0) scale(1)" }]; duration = 300; easing = "cubic-bezier(.34,1.56,.64,1)"; }
      else if (material === "gradient") { frames = [{ opacity: 0, filter: "blur(8px)", transform: "translateY(6px)" }, { opacity: 1, filter: "blur(0)", transform: "translateY(0)" }]; duration = 320; }
      else if (material === "skeuomorphic") { frames = [{ opacity: 0, transform: "scale(1.14)" }, { opacity: 1, transform: "scale(1)" }]; duration = 160; }
      word.animate(frames, { duration, delay, easing, fill: "backwards" });
    }
    shown.current = latest; initial.current = false;
  }, [text, material, animate, ref]);
}
