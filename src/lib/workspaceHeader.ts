/**
 * The page header stays over the page while the page scrolls (src/styles.css, the
 * workspace's sticky `.topbar`). Page controls scroll beneath it, so anything that
 * should stay readable while the page scrolls has to stop at its lower edge.
 */

const headerSelector = ':scope > [data-slot="topbar"]';

/** The page header above `element`, when `element` is a page control beneath it; null elsewhere, such as in the sidebar. */
export function pageHeaderOf(element: Element | null): HTMLElement | null {
  const header = element?.closest('[data-slot="workspace"]')?.querySelector<HTMLElement>(headerSelector) ?? null;
  return header && !header.contains(element) ? header : null;
}

/**
 * Keeps `--workspace-header-offset` on the workspace: the sticky `top` at which a
 * page card meets the header's lower edge, so cards that stick while the page
 * scrolls, such as the collection progress, stick below the header instead of
 * under it. Sticky offsets count from inside the workspace's padding, and so does
 * the header's own `top`, so the offset is the header's height plus its `top`.
 * The variable is removed while the header does not stick (the Agent page).
 */
export function watchWorkspaceHeader(header: HTMLElement): () => void {
  const workspace = header.closest<HTMLElement>('[data-slot="workspace"]');
  if (!workspace) return () => undefined;
  const update = () => {
    const style = getComputedStyle(header);
    if (style.position !== "sticky") { workspace.style.removeProperty("--workspace-header-offset"); return; }
    const top = Number.parseFloat(style.top) || 0;
    workspace.style.setProperty("--workspace-header-offset", `${header.getBoundingClientRect().height + top}px`);
  };
  update();
  // The header's height follows its text and the window width; its padding and top change with the width too.
  const observer = new ResizeObserver(update);
  observer.observe(header);
  return () => {
    observer.disconnect();
    workspace.style.removeProperty("--workspace-header-offset");
  };
}
