import { getI18nResource, type Locale } from "../i18n";
import { formatTemplate } from "./uiFormatters";
import { ensureWorkerConnectionPolling } from "./workersSetup";

/** The program that held the requested controller port, as the desktop saw it. */
export type ControllerPortOwner = { pid: number; name?: string | null; listening?: boolean };

/** Sent by `ensure_local_service` when another program held the requested port. */
export type ControllerPortFallback = { requestedPort: number; port: number; owner?: ControllerPortOwner | null };

type ControllerStartResult = { controllerPort?: unknown; portFallback?: Partial<ControllerPortFallback> | null };
type ToastSink = (tone: "warning", title: string, description?: string) => void;

const NOTICE_REPEAT_MS = 10_000;
let lastNotice = { key: "", atMillis: 0 };

function validPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1024 && value <= 65535;
}

/** The move `ensure_local_service` reports, when it put the controller on another port. */
export function controllerPortFallback(result: unknown, requested: number): ControllerPortFallback | null {
  const started = result && typeof result === "object" ? result as ControllerStartResult : null;
  const fallback = started?.portFallback;
  if (!fallback || !validPort(fallback.port) || fallback.port === requested) return null;
  return { requestedPort: requested, port: fallback.port, owner: fallback.owner ?? null };
}

/**
 * Returns the port the local controller listens on after `ensure_local_service`.
 * Calls `onMoved` first when the desktop moved it off `requested`, so the
 * caller can save the port before its next request.
 */
export function acceptControllerPort(result: unknown, requested: number, onMoved: (fallback: ControllerPortFallback) => void): number {
  const fallback = controllerPortFallback(result, requested);
  if (fallback) {
    onMoved(fallback);
    return fallback.port;
  }
  const port = result && typeof result === "object" ? (result as ControllerStartResult).controllerPort : undefined;
  return validPort(port) ? port : requested;
}

export function controllerPortMovedNotice(fallback: ControllerPortFallback, language: Locale) {
  const labels = getI18nResource(language).service;
  const owner = fallback.owner?.name
    ? formatTemplate(labels.portOwner, { name: fallback.owner.name, pid: fallback.owner.pid })
    : labels.portOwnerUnknown;
  const values = { requestedPort: fallback.requestedPort, port: fallback.port, owner };
  return {
    title: formatTemplate(labels.portMoved, values),
    description: formatTemplate(labels.portMovedDescription, values),
  };
}

/**
 * Saves a moved port to the node settings and tells the user once. Settings
 * that already moved elsewhere are left alone.
 */
export function savingControllerPortMove<T extends { controllerPort: number }>(
  setSetup: (update: (current: T) => T) => void,
  showToast: ToastSink,
  language: Locale,
) {
  return (fallback: ControllerPortFallback) => {
    setSetup((current) => current.controllerPort === fallback.requestedPort ? { ...current, controllerPort: fallback.port } : current);
    ensureWorkerConnectionPolling(fallback.port);
    const key = `${fallback.requestedPort}->${fallback.port}`;
    const now = Date.now();
    if (lastNotice.key === key && now - lastNotice.atMillis < NOTICE_REPEAT_MS) return;
    lastNotice = { key, atMillis: now };
    const notice = controllerPortMovedNotice(fallback, language);
    showToast("warning", notice.title, notice.description);
  };
}

/** `acceptControllerPort` for callers that own the node settings. */
export function followControllerPort<T extends { controllerPort: number }>(
  result: unknown,
  requested: number,
  setSetup: (update: (current: T) => T) => void,
  showToast: ToastSink,
  language: Locale,
): number {
  return acceptControllerPort(result, requested, savingControllerPortMove(setSetup, showToast, language));
}
