import { useEffect, useSyncExternalStore } from "react";
import type { ToastState } from "../controllers/toastController";
import { notificationStore } from "../controllers/notificationController";
import { dismissUpdateNotice, updateRuntimeStore } from "../controllers/updateController";
import type { I18nResource } from "../i18n";
import { invoke } from "../lib/invoke";
import { configureTaskNotifications, observeTask } from "../lib/taskNotifications";
import { formatTemplate } from "../lib/uiFormatters";
import { areaJobStore } from "../models/areaJobSnapshot";
import type { DownloadRuntimeStore } from "../models/downloadSnapshot";
import { AppToast } from "../components/feedback/AppToast";
import { NotificationStack } from "../components/feedback/NotificationStack";
import { ManualCopyDialog } from "../components/feedback/ManualCopyDialog";
import type { ActiveView } from "./AppChrome";

const UPDATE_NOTIFICATION_ID = "update";

/**
 * The app's feedback layer, mounted once: the toast for what the person just did, and the
 * notification stack for news they did not cause (finished jobs, an available update).
 */
export function AppFeedback({
  toast,
  onDismiss,
  onHold,
  text,
  runtimeStore,
  onNavigate,
}: {
  toast: ToastState | null;
  onDismiss: () => void;
  onHold: (held: boolean) => void;
  text: I18nResource;
  runtimeStore: DownloadRuntimeStore;
  onNavigate: (view: ActiveView) => void;
}) {
  const update = useSyncExternalStore(updateRuntimeStore.subscribe, updateRuntimeStore.getSnapshot);

  configureTaskNotifications({
    resource: text,
    openActivity: () => onNavigate("activity"),
    openArea: () => onNavigate("area"),
    openWorkers: () => onNavigate("workers"),
    openFolder: (path) => { void invoke("open_path", { path }).catch(() => undefined); },
  });

  useEffect(() => {
    const observeDownload = () => {
      const snapshot = runtimeStore.getSnapshot();
      if (!snapshot) return;
      observeTask({
        key: `download:${snapshot.id}`,
        kind: "download",
        name: "",
        state: snapshot.state,
        total: snapshot.total,
        saved: snapshot.success + snapshot.exists,
        failed: snapshot.failed,
        outputDir: snapshot.outputDir,
      });
    };
    const observeArea = () => {
      const snapshot = areaJobStore.getSnapshot();
      if (!snapshot) return;
      observeTask({
        key: `area:${snapshot.jobId}`,
        kind: "area",
        name: "",
        state: snapshot.state,
        total: snapshot.progress.totalLocations,
        saved: snapshot.progress.uniquePanoIds,
        failed: snapshot.progress.errorCount,
      });
    };
    observeDownload();
    observeArea();
    const stopDownload = runtimeStore.subscribe(observeDownload);
    const stopArea = areaJobStore.subscribe(observeArea);
    return () => { stopDownload(); stopArea(); };
  }, [runtimeStore]);

  useEffect(() => {
    const labels = text.notifications;
    const title = formatTemplate(text.updates.availableTitle, { version: update.version });
    if (update.state === "installing") {
      notificationStore.publish({
        id: UPDATE_NOTIFICATION_ID, kind: "update", tone: "info", keep: true, quiet: true, title,
        body: update.phase === "installing"
          ? text.about.installingUpdate
          : formatTemplate(text.about.downloadingUpdate, { percent: String(update.percent) }),
      });
      return;
    }
    if (update.state !== "available" || update.noticeDismissed || !update.version) {
      notificationStore.remove(UPDATE_NOTIFICATION_ID);
      return;
    }
    notificationStore.publish({
      id: UPDATE_NOTIFICATION_ID,
      kind: "update",
      tone: "info",
      keep: true,
      quiet: notificationStore.getSnapshot().items.some((item) => item.id === UPDATE_NOTIFICATION_ID),
      title,
      body: labels.updateBody,
      actions: [
        { label: labels.later, run: dismissUpdateNotice },
        { label: text.updates.openUpdate, run: () => onNavigate("about") },
      ],
    });
  }, [update, text, onNavigate]);

  return (
    <>
      <AppToast toast={toast} closeLabel={text.common.close} onDismiss={onDismiss} onHold={onHold} />
      <NotificationStack labels={text.notifications} language={text.notifications.locale} />
      <ManualCopyDialog description={text.feedback.copyManually} closeLabel={text.common.close} />
    </>
  );
}
