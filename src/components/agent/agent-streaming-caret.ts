/*
 * Streaming caret adapted from "Streaming Response" in Rare UI (https://rareui.com), by Swami Malode.
 * Source: https://github.com/swamimalode07/rare-ui (registry item "streaming-response"), retrieved 2026-11-25.
 * Copyright (c) 2026 Swami Malode. MIT + Commons Clause License Condition v1.0 + Attribution;
 * see public/licenses/rare-ui.txt. Keep this notice.
 *
 * PanoOne changes: the quiet caret is placed by a rehype step after the last
 * word of the rendered Markdown (react-markdown stays the renderer), and the
 * glide runs on that element. The word "develop" timing lives in
 * agent-message-reveal.ts.
 */
import type { Element, ElementContent, Root } from "hast";
import { useLayoutEffect, useRef, type RefObject } from "react";
import { reducedMotion } from "./agent-motion";

const GLIDE_MS = 180;
// Blocks whose last child can host the caret; inline elements (strong, a, code) end the walk.
const HOSTS = new Set(["p", "li", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "ul", "ol", "table", "thead", "tbody", "tr", "td", "th"]);

const lastContent = (node: Root | Element) =>
  [...node.children].reverse().find((child) => child.type === "element" || (child.type === "text" && child.value.trim())) as ElementContent | undefined;

/** Appends the caret after the last word while a reply is still streaming. */
export function streamingCaret({ on }: { on: boolean }) {
  return (tree: Root) => {
    if (!on) return;
    let host: Root | Element = tree;
    for (let last = lastContent(host); last?.type === "element" && HOSTS.has(last.tagName); last = lastContent(host)) host = last;
    host.children.push({ type: "element", tagName: "span", properties: { "data-agent-caret": "true", "aria-hidden": "true" }, children: [] });
  };
}

type Track = { x: number; y: number; glide?: Animation } | null;

/** Slides the caret to each new word on the same line, from wherever it visibly is. */
export function useCaretGlide(ref: RefObject<HTMLElement>, text: string, on: boolean) {
  const track = useRef<Track>(null);
  useLayoutEffect(() => {
    const el = on ? ref.current?.querySelector<HTMLElement>("[data-agent-caret]") : null;
    if (!el) {
      track.current = null;
      return;
    }
    const last = track.current;
    const offset = (last?.glide?.effect as KeyframeEffect | null | undefined)?.target === el ? Number.parseFloat(getComputedStyle(el).translate) || 0 : 0;
    const rect = el.getBoundingClientRect();
    const x = rect.left - offset;
    if (last && last.x === x && last.y === rect.top) return;
    last?.glide?.cancel();
    const from = last ? last.x + offset - x : 0;
    const sameLine = last && Math.abs(last.y - rect.top) <= 2;
    track.current = {
      x,
      y: rect.top,
      glide: sameLine && from < 0 && !reducedMotion()
        ? el.animate([{ translate: `${from}px 0` }, { translate: "0 0" }], { duration: GLIDE_MS, easing: "cubic-bezier(0.25, 0.8, 0.3, 1)" })
        : undefined,
    };
  }, [ref, text, on]);
}
