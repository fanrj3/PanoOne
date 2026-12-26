import { useLayoutEffect } from "react";
import { ScrollIndicator, visibleBox } from "./scroll-indicator";
import "./scroll-indicators.css";

// One registration point for existing native scroll hosts, including portalled
// dialogs and lists. Leave browser editing, map gestures and crash recovery alone.
const selector = [
  ".workspace[data-slot=workspace]", ".start-screen", "[data-slot=sidebar-content]", "[data-slot=scroll-area-viewport]",
  ".project-tree-body", ".project-tree-preview > [data-slot=dialog-header]", ".project-tree-preview-body",
  ".project-tree-preview-text", ".project-tree-save-details", ".session-error-notice-details pre",
  ".session-plan-result", ".source-parse-lines", ".session-table", ".metadata-table", ".dataset-table-wrap",
  "[data-slot=table-container]", "[data-scroll-region]", ".activity-download-errors", ".recent-run-dialog",
  ".plugins-warning", ".plugins-warning-body", ".app-notification-list", ".about-update-details",
  ".desktop-close-dialog", "[data-radix-select-viewport]", "[role=listbox].overflow-y-auto",
  "[data-slot=popover-content].overflow-y-auto", "[data-slot=dialog-content].overflow-y-auto",
  ".agent-page-scroll", ".agent-conversation-home", ".agent-chat-detail", ".agent-session-list",
  ".agent-chat-notices", ".agent-draft-attachments", ".agent-overview-calendar-scroll",
  ".agent-markdown pre", ".agent-trace-ledger-scroll", ".agent-trace-inspector",
  ".agent-trace-preview", ".agent-trace-raw", ".agent-permission-error", "[data-pano-scroll]",
].join(",");

function classicBars() {
  const probe = document.createElement("div");
  probe.dataset.scrollMirror = "";
  probe.style.cssText = "position:fixed;visibility:hidden;overflow:scroll;width:100px;height:100px;inset:0;pointer-events:none";
  document.body.append(probe);
  const classic = probe.offsetWidth > probe.clientWidth;
  probe.remove();
  return classic;
}

type Area = {
  host: HTMLElement;
  x?: ScrollIndicator;
  y?: ScrollIndicator;
  focus: boolean;
};

function mountIndicators() {
  const layer = document.createElement("div");
  layer.className = "pano-scroll-layer";
  layer.setAttribute("aria-hidden", "true");
  document.body.append(layer);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const native = matchMedia("(forced-colors: active), (pointer: coarse), (hover: none)");
  const areas = new Map<HTMLElement, Area>();
  const listeners = new AbortController();
  const { signal } = listeners;
  let frame = 0, last = 0, dirty = true;
  let hover: ScrollIndicator | undefined, pressed: ScrollIndicator | undefined;
  let captureId = -1, suppressClick = false;

  function schedule() {
    if (!frame) frame = requestAnimationFrame(update);
  }
  function invalidate() {
    dirty = true;
    schedule();
  }
  const observer = new ResizeObserver(invalidate);
  const watch = (host: HTMLElement) => {
    if (areas.has(host) || host.closest(".runtime-failure-screen")) return;
    areas.set(host, { host, focus: false });
    host.dataset.panoViewport = "";
    observer.observe(host);
  };
  function register(root: Element) {
    if (native.matches || root === layer || layer.contains(root) || root.hasAttribute("data-scroll-mirror")) return;
    if (root instanceof HTMLElement && root.matches(selector)) watch(root);
    root.querySelectorAll<HTMLElement>(selector).forEach(watch);
  }

  function discard(area: Area) {
    const { host } = area;
    if (pressed?.host === host) release();
    if (hover?.host === host) hover = undefined;
    area.x?.dispose();
    area.y?.dispose();
    observer.unobserve(host);
    delete host.dataset.panoViewport;
    host.removeAttribute("data-pano-x");
    host.removeAttribute("data-pano-y");
    if (area.focus) host.removeAttribute("tabindex");
    areas.delete(host);
  }

  function update(now: number) {
    frame = 0;
    const dt = Math.min(.1, (now - last) / 1000 || .016);
    last = now;
    const paints: Array<() => void> = [];
    for (const area of areas.values()) {
      const { host } = area;
      if (!host.isConnected) { discard(area); continue; }
      const css = getComputedStyle(host);
      const active = host.clientHeight && host.clientWidth && css.visibility !== "hidden" && !host.closest("[inert],[hidden],[aria-hidden=true]");
      const x = !!active && /auto|scroll/.test(css.overflowX) && host.scrollWidth > host.clientWidth + 1;
      const y = !!active && /auto|scroll/.test(css.overflowY) && host.scrollHeight > host.clientHeight + 1;
      const box = x || y ? visibleBox(host) : undefined;
      if (x && !area.x) area.x = new ScrollIndicator(host, true, layer);
      if (y && !area.y) area.y = new ScrollIndicator(host, false, layer);
      const horizontal = box && x ? area.x?.read(box, y, dirty) : undefined;
      const vertical = box && y ? area.y?.read(box, x, dirty) : undefined;
      paints.push(() => {
        host.toggleAttribute("data-pano-x", x);
        host.toggleAttribute("data-pano-y", y);
        if (area.x?.paint(horizontal, now, dt, reduced.matches)) schedule();
        if (area.y?.paint(vertical, now, dt, reduced.matches)) schedule();
        if (x || y) {
          if (!host.hasAttribute("tabindex") && !host.matches("textarea,[role=listbox],[data-radix-select-viewport],[data-slot=sidebar-content],.agent-session-list")) {
            host.tabIndex = 0;
            area.focus = true;
          }
        } else if (area.focus) {
          host.removeAttribute("tabindex");
          area.focus = false;
        }
      });
    }
    dirty = false;
    for (const paint of paints) paint();
  }

  function refresh() {
    if (native.matches) {
      for (const area of areas.values()) discard(area);
      return;
    }
    layer.toggleAttribute("data-auto", !classicBars());
    register(document.body);
    invalidate();
  }
  const changes = new MutationObserver(records => {
    for (const record of records) {
      if (native.matches || layer.contains(record.target)) continue;
      if (record.type === "childList") {
        let changed = false;
        for (const node of [...record.addedNodes, ...record.removedNodes]) {
          if (node instanceof Element && node.hasAttribute("data-scroll-mirror")) continue;
          if (node instanceof Element && node.isConnected) register(node);
          changed = true;
        }
        if (!changed) continue;
      }
      invalidate();
    }
  });
  changes.observe(document.body, {
    childList: true, characterData: true, subtree: true, attributes: true,
    attributeFilter: ["class", "hidden", "open", "aria-hidden", "data-state", "inert", "wrap"],
  });

  // The painted rails are transparent to native wheel, touch, click and selection.
  // Only claim primary mouse presses in the exposed edge of the innermost host.
  function locate(event: PointerEvent) {
    if (event.pointerType === "touch") return;
    for (const node of event.composedPath()) {
      if (!(node instanceof HTMLElement)) continue;
      const area = areas.get(node);
      if (area?.y?.hit(event)) return area.y;
      if (area?.x?.hit(event)) return area.x;
    }
  }
  function point(event: PointerEvent) {
    if (pressed && captureId !== event.pointerId) return;
    const hit = pressed ?? (event.buttons === 0 ? locate(event) : undefined);
    if (hit !== hover) hover?.point();
    hover = hit;
    hover?.point(event);
  }
  function release() {
    if (pressed?.host.hasPointerCapture(captureId)) pressed.host.releasePointerCapture(captureId);
    pressed?.release();
    hover?.point();
    hover = pressed = undefined;
    captureId = -1;
  }
  const capture = { capture: true, signal };
  document.addEventListener("pointermove", point, capture);
  document.addEventListener("pointerdown", event => {
    suppressClick = false;
    if (pressed || event.button !== 0 || !event.isPrimary) return;
    const hit = locate(event);
    if (!hit) return;
    event.preventDefault();
    event.stopPropagation();
    suppressClick = true;
    pressed = hit;
    captureId = event.pointerId;
    hit.host.setPointerCapture(captureId);
    point(event);
    hit.start(event, reduced.matches);
    schedule();
  }, capture);
  document.addEventListener("click", event => {
    if (suppressClick && event.detail) {
      event.preventDefault();
      event.stopPropagation();
      suppressClick = false;
    }
  }, capture);
  document.addEventListener("pointerup", event => {
    if (event.pointerId !== captureId) return;
    event.stopPropagation();
    release();
    point(event);
  }, capture);
  document.addEventListener("pointercancel", release, capture);
  document.addEventListener("lostpointercapture", e => { if (e.pointerId === captureId) release(); }, capture);
  document.addEventListener("pointerout", e => { if (!e.relatedTarget && !pressed) release(); }, capture);
  document.addEventListener("wheel", () => {
    for (const area of areas.values()) { area.x?.stopPaging(); area.y?.stopPaging(); }
  }, { ...capture, passive: true });
  document.addEventListener("scroll", schedule, { ...capture, passive: true });
  for (const type of ["pano-search", "transitionend", "animationend", "load", "input", "toggle"]) {
    document.addEventListener(type, e => { if (!layer.contains(e.target as Node)) invalidate(); }, capture);
  }
  window.addEventListener("blur", release, { signal });
  window.addEventListener("focus", refresh, { signal });
  window.addEventListener("resize", refresh, { signal });
  native.addEventListener("change", refresh, { signal });
  reduced.addEventListener("change", invalidate, { signal });
  refresh();
  return () => {
    listeners.abort();
    changes.disconnect();
    observer.disconnect();
    for (const area of areas.values()) discard(area);
    layer.remove();
    cancelAnimationFrame(frame);
  };
}

export function ScrollIndicators() {
  useLayoutEffect(mountIndicators, []);
  return null;
}
