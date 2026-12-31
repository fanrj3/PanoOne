/**
 * In-app notifications: news the person did not cause just now (a finished download, a worker going
 * offline, an available update). Successes leave the screen automatically and stay in
 * the list behind the bell. Entries marked `keep` stay in that list after being cleared from the screen.
 */

export type AppNotificationKind = "download" | "area" | "remote" | "worker" | "update";
export type AppNotificationTone = "success" | "warning" | "error" | "info";

export type AppNotificationAction = {
  label: string;
  run: () => void | Promise<void>;
};

export type AppNotification = {
  id: string;
  kind: AppNotificationKind;
  tone: AppNotificationTone;
  title: string;
  body: string;
  createdAtMillis: number;
  /** At most two; the last one is the main action. Using any of them handles the notification. */
  actions: AppNotificationAction[];
  /** Stays in the bell list after it is cleared from the screen (such as completed tasks and updates). */
  keep: boolean;
  onScreen: boolean;
};

export type AppNotificationInput = Omit<AppNotification, "createdAtMillis" | "onScreen" | "keep" | "actions"> & {
  actions?: AppNotificationAction[];
  keep?: boolean;
  /** Replace an existing entry with the same id without bringing it back on screen. */
  quiet?: boolean;
};

export type NotificationSnapshot = {
  revision: number;
  items: AppNotification[];
};

type Listener = () => void;

export function createNotificationStore(now: () => number = Date.now) {
  let snapshot: NotificationSnapshot = { revision: 0, items: [] };
  const listeners = new Set<Listener>();

  function commit(items: AppNotification[]) {
    snapshot = { revision: snapshot.revision + 1, items };
    for (const listener of [...listeners]) listener();
  }

  return {
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot() {
      return snapshot;
    },
    /** Adds a notification in front of the stack, or replaces the one with the same id. */
    publish(input: AppNotificationInput) {
      const existing = snapshot.items.find((item) => item.id === input.id);
      const { quiet, ...rest } = input;
      const next: AppNotification = {
        ...rest,
        actions: (input.actions ?? []).slice(-2),
        keep: input.keep ?? false,
        createdAtMillis: quiet && existing ? existing.createdAtMillis : now(),
        onScreen: quiet && existing ? existing.onScreen : true,
      };
      const others = snapshot.items.filter((item) => item.id !== input.id);
      commit(quiet && existing
        ? snapshot.items.map((item) => (item.id === input.id ? next : item))
        : [next, ...others]);
    },
    /** Removes it from the screen; it stays behind the bell only when it is kept. */
    dismiss(id: string) {
      const target = snapshot.items.find((item) => item.id === id);
      if (!target) return;
      commit(target.keep
        ? snapshot.items.map((item) => (item.id === id ? { ...item, onScreen: false } : item))
        : snapshot.items.filter((item) => item.id !== id));
    },
    /** Handled: gone from the screen and from the list. */
    remove(id: string) {
      if (!snapshot.items.some((item) => item.id === id)) return;
      commit(snapshot.items.filter((item) => item.id !== id));
    },
    /** "Clear all" on the screen: kept entries move behind the bell, the rest are removed. */
    clearScreen() {
      if (!snapshot.items.some((item) => item.onScreen)) return;
      commit(snapshot.items.filter((item) => item.keep).map((item) => ({ ...item, onScreen: false })));
    },
    /** "Clear all" in the bell list. */
    clearAll() {
      if (!snapshot.items.length) return;
      commit([]);
    },
  };
}

export type NotificationStore = ReturnType<typeof createNotificationStore>;

export const notificationStore = createNotificationStore();

/** Runs a notification's action and treats the notification as handled. */
export async function runNotificationAction(store: NotificationStore, id: string, action: AppNotificationAction) {
  store.remove(id);
  await action.run();
}

/** "(3) PanoOne": lets a background tab or a minimised window show how many are waiting. */
export function titleWithCount(title: string, count: number) {
  const base = title.replace(/^\(\d+\)\s+/, "");
  return count > 0 ? `(${count}) ${base}` : base;
}

/** Formats a timestamp relative to now, in the person's language. */
export function formatNotificationTime(createdAtMillis: number, locale: string, nowMillis: number = Date.now()) {
  const seconds = Math.round((createdAtMillis - nowMillis) / 1_000);
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" });
  if (Math.abs(seconds) < 45) return format.format(0, "second");
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return format.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return format.format(hours, "hour");
  return format.format(Math.round(hours / 24), "day");
}
