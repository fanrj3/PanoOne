/**
 * The part of the window that overlays leave clear (docs/UI_DESIGN.md): only the
 * window controls (minimize, maximize, close) at the right end of the custom title
 * bar. The rest of the title bar and the sidebar column, its header included, are
 * covered like the rest of the app. Without the custom title bar nothing is clear.
 */
export type ClearChrome = {
  /** Bottom of the title bar, which sits over the page; 0 without it. */
  top: number;
  /** Right edge of the sidebar column, which runs over the title bar; 0 without a sidebar. */
  sideRight: number;
  /** The window controls' box at the title bar's right end; null without them. */
  controls: { left: number; right: number; bottom: number } | null;
};

const noChrome: ClearChrome = { top: 0, sideRight: 0, controls: null };

function visibleRect(selector: string) {
  const element = document.querySelector<HTMLElement>(selector);
  return element && element.getClientRects().length ? element.getBoundingClientRect() : null;
}

export function measureClearChrome(): ClearChrome {
  if (document.documentElement.dataset.windowChrome !== "custom") return noChrome;
  const bar = visibleRect(".desktop-titlebar");
  // On narrow windows the sidebar is a sheet without this container; collapsed off canvas it ends at 0.
  const side = visibleRect('[data-slot="sidebar-container"]');
  const controls = visibleRect(".desktop-window-controls");
  return {
    top: bar ? Math.round(bar.bottom) : 0,
    sideRight: side ? Math.max(0, Math.round(side.right)) : 0,
    controls: controls && controls.width > 0
      ? { left: Math.round(controls.left), right: Math.round(controls.right), bottom: Math.round(controls.bottom) }
      : null,
  };
}

/**
 * Publishes the window controls' size as CSS variables for the Dialog and
 * AlertDialog overlays (src/styles.css), which leave that corner clear. Radix
 * mounts their portals directly in body, so a body child change measures again
 * just before an overlay first paints.
 */
export function watchClearChrome(): () => void {
  const root = document.documentElement;
  const sync = () => {
    const { controls } = measureClearChrome();
    root.style.setProperty("--clear-chrome-controls-width", `${controls ? controls.right - controls.left : 0}px`);
    root.style.setProperty("--clear-chrome-controls-height", `${controls ? controls.bottom : 0}px`);
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(document.body, { childList: true });
  window.addEventListener("resize", sync);
  return () => {
    observer.disconnect();
    window.removeEventListener("resize", sync);
    root.style.removeProperty("--clear-chrome-controls-width");
    root.style.removeProperty("--clear-chrome-controls-height");
  };
}
