import { scrollMarks, type ScrollMark } from "./scroll-marks";

const clamp = (n: number, limit: number) => Math.min(limit, Math.max(0, n));
const px = (n: number) => Math.round(n * 100) / 100 + "px";
const menuSelector = "[data-radix-select-viewport], [role=listbox]";
type Layout = {
  start: number; edge: number; track: number; view: number; max: number; offset: number;
  sticky: boolean; raised: boolean; menu: boolean; marks?: ScrollMark[];
};
type Tick = { mark: ScrollMark; y: number; node: HTMLElement };

export function visibleBox(host: HTMLElement) {
  const rect = host.getBoundingClientRect();
  const left = rect.left + host.clientLeft, top = rect.top + host.clientTop;
  const right = left + host.clientWidth, bottom = top + host.clientHeight;
  let x1 = Math.max(left, 0), y1 = Math.max(top, 0);
  let x2 = Math.min(right, innerWidth), y2 = Math.min(bottom, innerHeight);
  for (let p = host.parentElement; p && p !== document.body; p = p.parentElement) {
    const css = getComputedStyle(p);
    if (css.overflowY === "visible" && css.overflowX === "visible") continue;
    const r = p.getBoundingClientRect();
    if (css.overflowY !== "visible") {
      y1 = Math.max(y1, r.top + p.clientTop);
      y2 = Math.min(y2, r.top + p.clientTop + p.clientHeight);
    }
    if (css.overflowX !== "visible") {
      x1 = Math.max(x1, r.left + p.clientLeft);
      x2 = Math.min(x2, r.left + p.clientLeft + p.clientWidth);
    }
  }
  return { x1, y1, x2, y2, bottom, right };
}

export class ScrollIndicator {
  private rail = document.createElement("div");
  private thumb = document.createElement("i");
  private popup = document.createElement("div");
  private layout?: Layout;
  private length = 0;
  private pos = 0;
  private ticks: Tick[] = [];
  private hovered?: Tick;
  private hover = false;
  private hideTimer = 0;
  private moving = false;
  private drag?: { at: number; offset: number };
  private page?: { at: number; offset: number; distance: number };

  constructor(readonly host: HTMLElement, readonly horizontal: boolean, layer: HTMLElement) {
    this.rail.className = "pano-rail";
    this.rail.dataset.axis = horizontal ? "x" : "y";
    this.thumb.className = "pano-thumb";
    this.popup.className = "pano-scroll-preview";
    this.rail.append(this.thumb);
    layer.append(this.rail, this.popup);
  }

  read(box: ReturnType<typeof visibleBox>, both: boolean, dirty: boolean): Layout | undefined {
    const { x1, x2, y1, y2, bottom, right } = box;
    const x = this.horizontal;
    if (x2 - x1 < 18 || y2 - y1 < 18 || (!x && x2 < right - 1)) return;
    const host = this.host;
    const view = x ? host.clientWidth : host.clientHeight;
    const max = (x ? host.scrollWidth : host.scrollHeight) - view;
    if (max <= 1) return;
    const sticky = x && bottom > y2 + 1;
    const start = (x ? x1 : y1) + 3;
    const track = (x ? x2 - x1 : y2 - y1) - 6 - (both ? 12 : 0);
    if (track < 10) return;
    return {
      track, start, sticky, view, max, edge: x ? y2 - 2 : x2,
      offset: clamp(x ? host.scrollLeft : host.scrollTop, max),
      raised: !!host.closest("[role=dialog],[role=alertdialog],[data-radix-popper-content-wrapper],[role=listbox],.app-notification-list,.runtime-diagnostics-scroll"),
      menu: !x && host.matches(menuSelector),
      marks: !x && (dirty || this.layout?.track !== track || this.layout?.max !== max) ? scrollMarks(host) : undefined,
    };
  }

  paint(next: Layout | undefined, now: number, dt: number, reduced: boolean) {
    const previous = this.layout;
    this.layout = next;
    if (!next) {
      if (previous) this.reset();
      this.rail.hidden = true;
      return false;
    }
    const { track, offset, max, start, edge, view, sticky, raised, menu } = next;
    const x = this.horizontal, style = this.rail.style;
    this.rail.hidden = false;
    this.rail.toggleAttribute("data-stuck", sticky);
    this.rail.toggleAttribute("data-menu", menu);
    this.rail.toggleAttribute("data-raised", raised);
    style.transform = "translate3d(" + px(x ? start : edge - 16) + "," + px(x ? edge - 16 : start) + ",0)";
    style[x ? "width" : "height"] = px(track);
    const target = Math.min(track - 1, Math.max(32, track * Math.min(.4, view / (max + view))));
    const easing = !reduced && previous && !this.drag && Math.abs(this.length - target) > .3;
    this.length = easing ? Math.min(track - 1, this.length + (target - this.length) * (1 - Math.exp(-14 * dt))) : target;
    this.pos = offset / max * (track - this.length);
    this.thumb.style[x ? "width" : "height"] = px(this.length);
    this.thumb.style.transform = (x ? "translateX(" : "translateY(") + px(this.pos) + ")";
    if (previous && previous.offset !== offset) this.wake();
    if (next.marks) this.syncTicks(next.marks, next);
    if (this.ticks.length) {
      let current: Tick | undefined;
      for (const t of this.ticks) {
        if (t.mark.activate ? t.mark.current : t.mark.top <= offset + view * .3) current = t;
      }
      for (const t of this.ticks) t.node.toggleAttribute("data-current", t === current);
    }
    if (this.page) {
      const t = reduced ? 1 : clamp((now - this.page.at) / 260, 1);
      this.move(this.page.offset + this.page.distance * (1 - (1 - t) ** 3));
      if (t >= 1) this.page = undefined;
    }
    return !!easing || !!this.page;
  }

  private syncTicks(marks: ScrollMark[], layout: Layout) {
    if (!marks.length && !this.ticks.length) return;
    const { track, max, view } = layout;
    // Results on one visual line share a mark. Keyboard navigation still visits every match.
    const rows = new Map<number, ScrollMark>();
    for (const mark of marks) {
      const y = Math.round(clamp(mark.top / (max + view) * track, track));
      if (!rows.has(y) || mark.current) rows.set(y, mark);
    }
    // Keep targets under a stationary pointer across unrelated UI mutations.
    // Replacing them on every status refresh also dismisses open previews.
    const old = this.ticks;
    this.ticks = Array.from(rows, ([y, mark], i) => {
      const node = old[i]?.node ?? document.createElement("span");
      if (!old[i]) {
        node.className = mark.activate ? "pano-match" : "pano-turn";
        node.style.setProperty("--delay", Math.min(i, 10) * 30 + "ms");
        this.rail.append(node);
      }
      node.style.top = px(y);
      return { node, y, mark };
    });
    for (let i = this.ticks.length; i < old.length; i++) old[i].node.remove();
    if (this.hovered) {
      const y = this.hovered.y;
      this.preview(this.ticks.find(t => t.y === y));
    }
  }

  private preview(tick?: Tick) {
    if (this.hovered === tick) return;
    this.hovered = tick;
    this.popup.replaceChildren();
    if (!tick || !this.layout) return;
    const [a, b, c] = tick.mark.label();
    if (tick.mark.activate) {
      const mark = document.createElement("mark");
      mark.textContent = b;
      this.popup.append(a, mark, c);
    } else {
      for (const [index, text] of [a, b, c].entries()) {
        if (!text) continue;
        const part = document.createElement(["strong", "p", "small"][index]);
        part.textContent = text;
        this.popup.append(part);
      }
    }
    const style = this.popup.style;
    style.left = px(Math.max(8, clamp(this.layout.edge - 374, innerWidth - 338)));
    style.top = px(Math.max(8, clamp(this.layout.start + tick.y - this.popup.offsetHeight / 2, innerHeight - this.popup.offsetHeight - 8)));
  }

  private wake() {
    this.rail.setAttribute("data-awake", "");
    clearTimeout(this.hideTimer);
    this.hideTimer = window.setTimeout(() => this.rail.removeAttribute("data-awake"), 800);
  }

  hit(event: PointerEvent) {
    const m = this.layout;
    if (!m || !(event.target instanceof Element) || !this.host.contains(event.target)) return false;
    const distance = m.edge - (this.horizontal ? event.clientY : event.clientX);
    const along = this.along(event);
    const limit = this.hover && this.ticks.length && !this.ticks[0].mark.activate ? 40 : 16;
    if (distance < 0 || distance > limit || along < -3 || along > m.track + 3) return false;
    // A control touching the lane always wins over a track click.
    const control = event.target.closest("button,a,input,select,[role=button],[role=option],label");
    if (control && this.host.contains(control) && control !== this.host) return false;
    return true;
  }

  private along(event: PointerEvent) {
    return (this.horizontal ? event.clientX : event.clientY) - (this.layout?.start ?? 0);
  }

  point(event?: PointerEvent) {
    if (this.drag && event && this.layout) {
      this.move(this.drag.offset + (this.along(event) - this.drag.at) * this.layout.max / (this.layout.track - this.length));
      return;
    }
    if (this.hover !== !!event) {
      this.hover = !!event;
      this.rail.toggleAttribute("data-near", this.hover);
      this.wake();
    }
    if (!this.ticks.length) return;
    let closest: Tick | undefined, min = 8;
    for (const t of this.ticks) {
      const d = event ? Math.abs(this.along(event) - t.y) : Infinity;
      if (!t.mark.activate) t.node.style.width = px(6 + 20 * Math.max(0, 1 - d / 100) ** 1.6);
      const across = (this.layout?.edge ?? 0) - (event?.clientX ?? 0);
      if (d < min && (t.mark.activate ? across > 2 : across >= 10)) { closest = t; min = d; }
      t.node.toggleAttribute("data-over", d < 7);
    }
    this.preview(closest);
  }

  start(event: PointerEvent, reduced: boolean) {
    const m = this.layout;
    if (!m) return;
    this.page = undefined;
    const at = this.along(event);
    if (this.hovered) {
      const mark = this.hovered.mark;
      mark.activate?.();
      this.host.scrollTo({ top: mark.top - (mark.activate ? m.view * .35 : 24), behavior: reduced ? "instant" : "smooth" });
    } else if (at >= this.pos && at <= this.pos + this.length) {
      this.drag = { at, offset: m.offset };
      this.rail.setAttribute("data-drag", "");
    } else {
      const distance = Math.sign(at - this.pos) * m.view * .9;
      if (reduced) this.move(m.offset + distance);
      else this.page = { at: performance.now(), offset: m.offset, distance };
    }
    this.wake();
  }

  private move(offset: number) {
    if (this.horizontal) this.host.scrollLeft = offset;
    else this.host.scrollTop = offset;
  }

  stopPaging() { this.page = undefined; }

  release() {
    this.drag = undefined;
    this.rail.removeAttribute("data-drag");
    this.point();
  }

  private reset() {
    this.stopPaging();
    this.release();
    clearTimeout(this.hideTimer);
    this.rail.removeAttribute("data-awake");
    this.ticks = [];
    this.rail.replaceChildren(this.thumb);
  }

  dispose() {
    this.reset();
    this.rail.remove();
    this.popup.remove();
  }
}
