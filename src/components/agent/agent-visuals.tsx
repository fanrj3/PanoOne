import { useEffect, useRef } from "react";
import type { BubbleMaterial } from "./AgentThread";
import { reducedMotion } from "./agent-motion";

const clamp = (v: number, low = 0, high = 1) => Math.max(low, Math.min(high, v));
const gaussian = (x: number, y: number, cx: number, cy: number, width: number) => Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / width);
type Rgb = [number, number, number];

/** Resolve the app's CSS colours to sRGB, including OKLCH and color-mix tokens. */
function themeColors(element: HTMLElement, properties: string[]): Rgb[] {
  const probe = document.createElement("span");
  probe.hidden = true;
  probe.setAttribute("aria-hidden", "true");
  element.append(probe);
  const sample = document.createElement("canvas");
  sample.width = sample.height = 1;
  const context = sample.getContext("2d", { willReadFrequently: true })!;
  try {
    return properties.map(property => {
      probe.style.color = `var(${property})`;
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = getComputedStyle(probe).color;
      context.fillRect(0, 0, 1, 1);
      const pixel = context.getImageData(0, 0, 1, 1).data;
      return [pixel[0], pixel[1], pixel[2]];
    });
  } finally { probe.remove(); }
}

function observeTheme(refresh: () => void) {
  const observer = new MutationObserver(refresh);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme", "data-palette", "data-flavor", "data-contrast"] });
  return () => observer.disconnect();
}

/** Each material runs its own continuous physical field, sampled over a 1/24s shutter. */
export function typingBrightness(material: BubbleMaterial, x: number, y: number, t: number) {
  switch (material) {
    case "cirrus": {
      let heat = 0;
      for (let age = 0; age <= 1; age += .1) {
        const angle = (t - age) * 2 * Math.PI / 2.2;
        heat += gaussian(x, y, .62 * Math.cos(angle), .62 * Math.sin(angle), .055 + age * .45) * Math.exp(-age * 2.5) * .32;
      }
      return clamp(heat);
    }
    case "pixel": {
      const angle = .9 * Math.cos(t * 2 * Math.PI / 1.1);
      const bx = .85 * Math.sin(angle), by = -.9 + 1.45 * Math.cos(angle);
      const dx = bx, dy = by + .9;
      const along = clamp((x * dx + (y + .9) * dy) / (dx * dx + dy * dy));
      const rod = gaussian(x, y, along * dx, -.9 + along * dy, .035) * .24;
      return Math.round(clamp(rod + gaussian(x, y, bx, by, .11)) * 3) / 3;
    }
    case "aqua": {
      const radius = Math.hypot(x, y);
      let water = 0;
      for (let i = 0; i < 4; i++) {
        const age = ((t % .9) + i * .9);
        const ring = radius - age * 1.9;
        water += (.5 + .5 * Math.cos(ring * 9)) * Math.exp(-ring * ring * 3 - age * 1.4);
      }
      return clamp(water);
    }
    case "gradient": {
      const a = t * 2 * Math.PI / 1.3;
      return clamp(gaussian(x, y, .62 * Math.cos(a), .62 * Math.sin(a), .19) + gaussian(x, y, -.62 * Math.cos(a), -.62 * Math.sin(a), .19));
    }
    case "skeuomorphic": {
      const phase = (t % .62) / .62;
      const dx = (t * .85) % 4;
      const bx = dx < 2 ? dx - 1 : 3 - dx;
      const by = .8 - 1.6 * (4 * phase * (1 - phase));
      return gaussian(x, y, bx * .8, by, .22);
    }
    default: {
      const displacement = Math.sin((x + 1) * Math.PI / 2) * Math.sin(t * Math.PI * 3.2) * .52 + .18 * Math.sin((x + 1) * Math.PI) * Math.sin(t * Math.PI * 6.4);
      return gaussian(0, y, 0, displacement, .07);
    }
  }
}

export function AgentTypingMatrix({ material, label }: { material: BubbleMaterial; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = canvas.height = 48 * dpr;
    ctx.scale(dpr, dpr);
    let frame = 0, visible = true;
    let [color] = themeColors(canvas.parentElement!, ["--primary"]);
    const draw = (now: number) => {
      ctx.clearRect(0, 0, 48, 48);
      const n = material === "skeuomorphic" ? 4 : material === "aqua" || material === "solid" ? 5 : 6;
      const time = reducedMotion() ? .42 : now / 1000;
      const gap = 40 / (n - 1);
      for (let row = 0; row < n; row++) for (let col = 0; col < n; col++) {
        const x = col / (n - 1) * 2 - 1, y = row / (n - 1) * 2 - 1;
        let brightness = 0;
        for (let shutter = 0; shutter < 4; shutter++) brightness += typingBrightness(material, x, y, time - shutter / (24 * 4)) / 4;
        ctx.fillStyle = `rgba(${color.join(",")},${.14 + .86 * brightness})`;
        if (material === "pixel") ctx.fillRect(Math.round((4 + col * gap - 2) / 4) * 4, Math.round((4 + row * gap - 2) / 4) * 4, 4, 4);
        else { ctx.beginPath(); ctx.arc(4 + col * gap, 4 + row * gap, 2, 0, Math.PI * 2); ctx.fill(); }
      }
      if (visible && !reducedMotion()) frame = requestAnimationFrame(draw);
    };
    const observer = new IntersectionObserver(entries => {
      visible = entries[0].isIntersecting;
      cancelAnimationFrame(frame);
      if (visible) frame = requestAnimationFrame(draw);
    });
    observer.observe(canvas);
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const change = () => { cancelAnimationFrame(frame); if (visible) frame = requestAnimationFrame(draw); };
    const stopTheme = observeTheme(() => { [color] = themeColors(canvas.parentElement!, ["--primary"]); change(); });
    media.addEventListener("change", change);
    draw(performance.now());
    return () => { cancelAnimationFrame(frame); observer.disconnect(); stopTheme(); media.removeEventListener("change", change); };
  }, [material]);
  return <div className="agent-typing-matrix" role="status" aria-label={label}><canvas ref={ref} aria-hidden="true" /></div>;
}

const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
type PixelShape = { left: number; top: number; width: number; height: number; scaleX: number; scaleY: number; mine: boolean; group: string; opacity: number; dimmed: boolean; deleting: number; seed: number };
type PixelMask = { cols: number; rows: number; cells: Uint8Array };
function inPixelShape(x: number, y: number, shape: PixelShape) {
  const px = (x - shape.left) / shape.scaleX, py = (y - shape.top) / shape.scaleY;
  const width = shape.width / shape.scaleX, height = shape.height / shape.scaleY;
  const last = shape.group === "last" || shape.group === "single";
  if (last) {
    const tx = shape.mine ? px - width : -px;
    const ty = py - height;
    if (tx >= -10 && tx <= 14 && ty >= -16 && ty <= 0 && ty >= -16 + (tx + 10) * 16 / 24) return true;
  }
  if (px < 0 || px > width || py < 0 || py > height) return false;
  const senderTop = shape.group === "middle" || shape.group === "last" ? 4 : 12;
  const senderBottom = shape.group === "first" || shape.group === "middle" ? 4 : 12;
  const topLeft = shape.mine ? 12 : senderTop, topRight = shape.mine ? senderTop : 12;
  const bottomLeft = shape.mine ? 12 : senderBottom, bottomRight = shape.mine ? senderBottom : 12;
  const cx = px < width / 2 ? (py < height / 2 ? topLeft : bottomLeft) : width - (py < height / 2 ? topRight : bottomRight);
  const cy = py < height / 2 ? (px < width / 2 ? topLeft : topRight) : height - (px < width / 2 ? bottomLeft : bottomRight);
  const r = px < width / 2 ? (py < height / 2 ? topLeft : bottomLeft) : (py < height / 2 ? topRight : bottomRight);
  return (px >= r && px <= width - r) || (py >= r && py <= height - r) || (px - cx) ** 2 + (py - cy) ** 2 <= r * r;
}

/** Pixel faces exist only on this viewport canvas; DOM holds selectable text. */
export function AgentPixelPlane({ viewport, active }: { viewport: React.RefObject<HTMLDivElement>; active: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current, host = viewport.current;
    const ctx = canvas?.getContext("2d", { alpha: true });
    if (!active || !canvas || !host || !ctx) return;
    let cols = 0, rows = 0, trace = new Float32Array(0), red = new Float32Array(0), green = new Float32Array(0), blue = new Float32Array(0);
    let frame = 0, previous = 0, visible = true, reduce = reducedMotion();
    let pixels: ImageData;
    let covered = new Uint8Array(0);
    let dirty = true;
    let cachedShapes: PixelShape[] = [];
    // Geometry is independent of theme/opacity. Cache the 4px silhouette and
    // outline, including the grid phase, so scrolling only translates samples.
    // Exact phases retain subpixel positioning and scale animation semantics.
    const masks = new Map<string, PixelMask>();
    const maxMaskCells = 1024 * 1024;
    let maskCells = 0;
    const maskFor = (shape: PixelShape, originX: number, originY: number) => {
      const left = shape.left - originX * 4, top = shape.top - originY * 4;
      const key = [shape.width, shape.height, shape.scaleX, shape.scaleY, shape.mine, shape.group, left, top].join("|");
      const cached = masks.get(key);
      if (cached) { masks.delete(key); masks.set(key, cached); return cached; }
      const cols = Math.ceil((left + shape.width + 16) / 4), rows = Math.ceil((top + shape.height + 4) / 4);
      // A very long reply should not allocate an unbounded offscreen raster.
      if (cols * rows > maxMaskCells / 4) return;
      const cells = new Uint8Array(cols * rows);
      const local = { ...shape, left, top };
      for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
        const cx = x * 4 + 2, cy = y * 4 + 2;
        if (inPixelShape(cx, cy, local)) cells[y * cols + x] = 1;
      }
      // Neighbour occupancy is the same edge test as four more geometry calls.
      for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
        const i = y * cols + x;
        if (cells[i] && (!x || x === cols - 1 || !y || y === rows - 1 || !cells[i - 1] || !cells[i + 1] || !cells[i - cols] || !cells[i + cols])) cells[i] = 2;
      }
      const mask = { cols, rows, cells };
      while (masks.size >= 128 || maskCells + cells.length > maxMaskCells) {
        const oldest = masks.keys().next().value;
        if (oldest === undefined) break;
        maskCells -= masks.get(oldest)!.cells.length;
        masks.delete(oldest);
      }
      masks.set(key, mask); maskCells += cells.length;
      return mask;
    };
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const schedule = () => { if (!frame && visible && !document.hidden) frame = requestAnimationFrame(render); };
    const paletteProperties = ["--agent-page-bg", "--agent-me-bg", "--agent-them-bg", "--agent-pixel-outline"];
    let [background, mine, theirs, outline] = themeColors(host, paletteProperties);
    const stopTheme = observeTheme(() => {
      [background, mine, theirs, outline] = themeColors(host, paletteProperties);
      trace.fill(0);
      dirty = true;
      schedule();
    });
    const render = (now: number) => {
      frame = 0;
      if (!visible || document.hidden) return;
      const rect = host.getBoundingClientRect();
      const nc = Math.ceil(rect.width / 4), nr = Math.ceil(rect.height / 4);
      if (!nc || !nr) return;
      if (nc !== cols || nr !== rows) {
        cols = nc; rows = nr;
        canvas.width = cols; canvas.height = rows;
        canvas.style.width = `${cols * 4}px`; canvas.style.height = `${rows * 4}px`;
        trace = new Float32Array(cols * rows); red = new Float32Array(cols * rows); green = new Float32Array(cols * rows); blue = new Float32Array(cols * rows);
        pixels = ctx.createImageData(cols, rows);
        covered = new Uint8Array(cols * rows);
      }
      if (!cols || !rows) return;
      const dt = previous ? Math.min(.1, (now - previous) / 1000) : 1 / 60; previous = now;
      const decay = Math.exp(-dt / .06);
      for (let i = 0; i < trace.length; i++) trace[i] *= reduce ? 0 : decay;
      covered.fill(0);
      let moving = false;
      if (dirty) cachedShapes = [...host.querySelectorAll<HTMLElement>("[data-pixel-bubble]")].flatMap(element => {
        const box = element.getBoundingClientRect();
        if (box.bottom < rect.top || box.top > rect.bottom || box.right < rect.left || box.left > rect.right) return [];
        const row = element.closest<HTMLElement>("[data-agent-row]")!;
        if (!reduce && [...element.getAnimations(), ...(element.parentElement?.getAnimations() ?? [])].some(animation => animation.playState === "running")) moving = true;
        return [{ left: box.left - rect.left, top: box.top - rect.top, width: box.width, height: box.height, scaleX: box.width / element.offsetWidth || 1, scaleY: box.height / element.offsetHeight || 1, mine: element.dataset.role === "user", group: element.dataset.group || "single", opacity: Number(getComputedStyle(element).opacity), dimmed: row.dataset.dimmed === "true", deleting: Number(row.dataset.deleteAt) || 0, seed: (row.dataset.agentRow || "").split("").reduce((v, c) => v + c.charCodeAt(0), 0) }];
      });
      const shapes = cachedShapes;
      dirty = false;
      for (const shape of shapes) {
        if (shape.left + shape.width < 0 || shape.top + shape.height < 0 || shape.top > rect.height || shape.left > rect.width) continue;
        const originX = Math.floor((shape.left - 16) / 4), originY = Math.floor(shape.top / 4);
        const x0 = Math.max(0, originX), x1 = Math.min(cols, Math.ceil((shape.left + shape.width + 16) / 4));
        const y0 = Math.max(0, originY), y1 = Math.min(rows, Math.ceil((shape.top + shape.height + 4) / 4));
        const mask = maskFor(shape, originX, originY);
        const fill = shape.mine ? mine : theirs;
        const dim = shape.dimmed ? .42 : 1;
        const fillRed = background[0] + (fill[0] - background[0]) * dim, fillGreen = background[1] + (fill[1] - background[1]) * dim, fillBlue = background[2] + (fill[2] - background[2]) * dim;
        const edgeRed = background[0] + (outline[0] - background[0]) * dim, edgeGreen = background[1] + (outline[1] - background[1]) * dim, edgeBlue = background[2] + (outline[2] - background[2]) * dim;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
          const cx = x * 4 + 2, cy = y * 4 + 2;
          const cell = mask ? mask.cells[(y - originY) * mask.cols + x - originX] : !inPixelShape(cx, cy, shape) ? 0 : !inPixelShape(cx - 4, cy, shape) || !inPixelShape(cx + 4, cy, shape) || !inPixelShape(cx, cy - 4, shape) || !inPixelShape(cx, cy + 4, shape) ? 2 : 1;
          if (!cell) continue;
          const i = y * cols + x;
          if (shape.deleting) {
            const order = ((Math.imul(x + shape.seed, 374761393) ^ Math.imul(y, 668265263)) >>> 0) / 4294967295;
            if (order < clamp((now - shape.deleting) / (reduce ? 160 : 360))) { trace[i] = 0; continue; }
          }
          red[i] = cell === 2 ? edgeRed : fillRed;
          green[i] = cell === 2 ? edgeGreen : fillGreen;
          blue[i] = cell === 2 ? edgeBlue : fillBlue;
          trace[i] = Math.max(trace[i], shape.opacity);
          covered[i] = 1;
        }
      }
      const data = pixels.data;
      data.fill(0);
      let fading = false;
      for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
        const i = y * cols + x, value = trace[i];
        if (!covered[i] && value > .03125 && value < .999) fading = true;
        if (value <= (bayer[(y % 4) * 4 + x % 4] + .5) / 16) continue;
        const weight = value >= .999 ? 1 : .25 + .75 * value;
        const pixel = i * 4;
        data[pixel] = Math.round(background[0] + (red[i] - background[0]) * weight);
        data[pixel + 1] = Math.round(background[1] + (green[i] - background[1]) * weight);
        data[pixel + 2] = Math.round(background[2] + (blue[i] - background[2]) * weight);
        data[pixel + 3] = 255;
      }
      ctx.putImageData(pixels, 0, 0);
      dirty = moving;
      if (moving || !reduce && fading) schedule();
      else previous = 0;
    };
    const observer = new IntersectionObserver(entries => { visible = entries[0].isIntersecting; cancelAnimationFrame(frame); frame = 0; if (visible) schedule(); });
    observer.observe(host);
    const resize = new ResizeObserver(() => { dirty = true; schedule(); });
    resize.observe(host);
    const content = host.querySelector<HTMLElement>(".agent-thread-content");
    if (content) resize.observe(content);
    const changes = new MutationObserver(() => { dirty = true; schedule(); });
    if (content) changes.observe(content, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "style", "data-pixel-bubble", "data-dimmed", "data-delete-at", "data-group"] });
    const onScroll = () => { dirty = true; schedule(); };
    const onVisibility = () => { if (document.hidden) { cancelAnimationFrame(frame); frame = 0; previous = 0; } else { dirty = true; schedule(); } };
    const onMotion = () => { reduce = media.matches; trace.fill(0); dirty = true; schedule(); };
    host.addEventListener("scroll", onScroll, { passive: true, capture: true });
    document.addEventListener("visibilitychange", onVisibility);
    media.addEventListener("change", onMotion);
    schedule();
    return () => { cancelAnimationFrame(frame); observer.disconnect(); resize.disconnect(); changes.disconnect(); stopTheme(); host.removeEventListener("scroll", onScroll, true); document.removeEventListener("visibilitychange", onVisibility); media.removeEventListener("change", onMotion); };
  }, [active, viewport]);
  return active ? <canvas ref={ref} className="agent-pixel-plane" aria-hidden="true" /> : null;
}
