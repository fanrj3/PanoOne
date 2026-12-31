import { getI18nResource, readStoredLocale, type I18nResource } from "../i18n";
import { notificationStore, type AppNotificationInput, type NotificationStore } from "../controllers/notificationController";
import { isTauri } from "./invoke";
import { formatTemplate } from "./uiFormatters";

/**
 * Turns long-running work that finishes into a notification. A job is reported once, and only
 * when it was seen running here first, so restored or already-finished records stay quiet.
 * When the window is in the background, a system notification is sent as well.
 */

export type ObservedTask = {
  /** Stable across stores, e.g. "download:<jobId>", so one job seen twice is reported once. */
  key: string;
  kind: "download" | "remote" | "area";
  name: string;
  state: string;
  total: number;
  saved: number;
  failed: number;
  outputDir?: string;
};

export type TaskNotificationHandlers = {
  resource: I18nResource;
  openActivity: () => void;
  openArea: () => void;
  openWorkers: () => void;
  openFolder: (path: string) => void;
};

const ACTIVE_STATES = new Set(["queued", "running", "pausing", "paused", "cancelling"]);
const TERMINAL_STATES = new Set(["completed", "completed_with_errors", "cancelled", "failed", "interrupted"]);

let handlers: TaskNotificationHandlers | null = null;
const lastStates = new Map<string, string>();
const reported = new Set<string>();

/** The app shell keeps the current language and navigation here. */
export function configureTaskNotifications(next: TaskNotificationHandlers) {
  handlers = next;
}

function currentResource() {
  return handlers?.resource ?? getI18nResource(readStoredLocale());
}

export function folderName(path: string | undefined) {
  if (!path) return "";
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export function describeFinishedTask(task: ObservedTask, resource: I18nResource): AppNotificationInput | null {
  const text = resource.notifications;
  const values = {
    name: task.name || folderName(task.outputDir) || text.untitled,
    count: task.saved.toLocaleString(),
    saved: task.saved.toLocaleString(),
    total: task.total.toLocaleString(),
    failed: task.failed.toLocaleString(),
  };
  const openFolder = task.outputDir && handlers
    ? [{ label: text.showInFolder, run: () => handlers?.openFolder(task.outputDir as string) }]
    : [];
  const openActivity = { label: text.openActivity, run: () => handlers?.openActivity() };
  const id = `task:${task.key}`;

  if (task.kind === "area") {
    const openArea = { label: text.openArea, run: () => handlers?.openArea() };
    if (task.state === "completed") {
      return { id, kind: "area", tone: "success", keep: true, title: text.areaFinished, body: formatTemplate(text.areaFinishedBody, values), actions: [openArea] };
    }
    if (task.state === "failed") {
      return { id, kind: "area", tone: "error", keep: true, title: text.areaStopped, body: formatTemplate(text.areaStoppedBody, values), actions: [openArea] };
    }
    return null;
  }

  if (task.state === "completed" && task.failed === 0) {
    return { id, kind: task.kind, tone: "success", keep: true, title: text.downloadFinished, body: formatTemplate(text.downloadFinishedBody, values), actions: [...openFolder, openActivity] };
  }
  if (task.state === "completed" || task.state === "completed_with_errors") {
    return {
      id, kind: task.kind, tone: "warning", keep: true, title: text.downloadFailures,
      body: formatTemplate(text.downloadFailuresBody, values),
      actions: [...openFolder, { label: text.reviewFailures, run: () => handlers?.openActivity() }],
    };
  }
  if (task.state === "cancelled") {
    return { id, kind: task.kind, tone: "info", title: text.downloadCancelled, body: formatTemplate(text.downloadCancelledBody, values), actions: [openActivity] };
  }
  return { id, kind: task.kind, tone: "error", keep: true, title: text.downloadStopped, body: formatTemplate(text.downloadStoppedBody, values), actions: [openActivity] };
}

/** Feed every snapshot of a job here; it reports the moment the job finishes. */
export function observeTask(task: ObservedTask, store: NotificationStore = notificationStore) {
  const previous = lastStates.get(task.key);
  lastStates.set(task.key, task.state);
  if (!previous || !ACTIVE_STATES.has(previous) || !TERMINAL_STATES.has(task.state) || reported.has(task.key)) return false;
  reported.add(task.key);
  const notification = describeFinishedTask(task, currentResource());
  if (!notification) return false;
  store.publish(notification);
  void sendSystemNotification(notification.title, notification.body);
  return true;
}

export function observeWorkerOffline(nodeId: string, name: string, store: NotificationStore = notificationStore) {
  const text = currentResource().notifications;
  store.publish({
    id: `worker:${nodeId}`,
    kind: "worker",
    tone: "warning",
    title: text.workerOffline,
    body: formatTemplate(text.workerOfflineBody, { name }),
    actions: [{ label: text.openWorkers, run: () => handlers?.openWorkers() }],
  });
}

/** A new heartbeat resolves the warning, including when the user is on another page. */
export function clearWorkerOffline(nodeId: string, store: NotificationStore = notificationStore) {
  store.remove(`worker:${nodeId}`);
}

export function windowIsInBackground() {
  if (typeof document === "undefined") return false;
  return document.visibilityState === "hidden" || !document.hasFocus();
}

/** System notifications reach the person only when PanoOne is not in front; inside the app the card is enough. */
export async function sendSystemNotification(title: string, body: string) {
  if (!windowIsInBackground()) return false;
  try {
    if (!isTauri()) return false;
    const notification = await import("@tauri-apps/plugin-notification");
    let granted = await notification.isPermissionGranted();
    if (!granted) granted = (await notification.requestPermission()) === "granted";
    if (!granted) return false;
    notification.sendNotification({ title, body });
    return true;
  } catch {
    return false;
  }
}

/** Test seam: forget what was seen. */
export function resetTaskObservations() {
  lastStates.clear();
  reported.clear();
}
