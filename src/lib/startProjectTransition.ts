import { flushSync } from "react-dom";

/** Commit the busy state before work starts; never wait for the visual effect. */
export async function startProjectBusyTransition(update: () => void): Promise<void> {
  if (!document.startViewTransition || document.visibilityState !== "visible"
    || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    flushSync(update);
    return;
  }
  const root = document.documentElement;
  root.setAttribute("data-start-project-transition", "");
  let transition: ViewTransition;
  try {
    transition = document.startViewTransition(() => { flushSync(update); });
  } catch {
    root.removeAttribute("data-start-project-transition");
    flushSync(update);
    return;
  }
  // A hidden window or a subsequent state change may skip the visual effect.
  void transition.ready.catch(() => undefined);
  const cleanup = () => root.removeAttribute("data-start-project-transition");
  void transition.finished.then(cleanup, cleanup);
  try {
    await transition.updateCallbackDone;
  } catch {
    flushSync(update);
  }
}
