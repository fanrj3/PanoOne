import { relocateSessionPath } from "../lib/sessionPaths";
import {
  createAreaRecentTask,
  dedupeTaskName,
  renameRecentTask,
  upsertRecentTask,
  type AreaActivitySnapshot,
  type CanonicalRecentTaskSummary,
  type RecentTaskSummary,
} from "./recentTasks";

export type RecentTasksStoreSnapshot = {
  recentTasks: RecentTaskSummary[];
  areaActivity: AreaActivitySnapshot | null;
};

export type RecentTasksStoreListener = () => void;
export type RecentTasksPersistenceListener = (recentTasks: RecentTaskSummary[]) => void;

export type RecentTasksStore = {
  getSnapshot(): RecentTasksStoreSnapshot;
  getRecentTasksSnapshot(): RecentTaskSummary[];
  getAreaActivitySnapshot(): AreaActivitySnapshot | null;
  getRecentTaskCountSnapshot(): number;
  subscribe(listener: RecentTasksStoreListener): () => void;
  publishTask(task: CanonicalRecentTaskSummary): boolean;
  publishAreaSnapshot(areaActivity: AreaActivitySnapshot): boolean;
  removeTask(taskId: string): boolean;
  /** Undo for removeTask: puts the record back at its former position. */
  restoreTask(task: RecentTaskSummary, index: number): boolean;
  renamePaths(previous: string, next: string): boolean;
  renameTask(taskId: string, name: string): boolean;
};

export function createRecentTasksStore(
  initialRecentTasks: RecentTaskSummary[],
  onRecentTasksChange: RecentTasksPersistenceListener,
): RecentTasksStore {
  let snapshot: RecentTasksStoreSnapshot = {
    recentTasks: initialRecentTasks,
    areaActivity: null,
  };
  const listeners = new Set<RecentTasksStoreListener>();

  const getSnapshot = () => snapshot;
  const getRecentTasksSnapshot = () => snapshot.recentTasks;
  const getAreaActivitySnapshot = () => snapshot.areaActivity;
  const getRecentTaskCountSnapshot = () => snapshot.recentTasks.length;

  function subscribe(listener: RecentTasksStoreListener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function publish(next: RecentTasksStoreSnapshot, recentTasksChanged: boolean) {
    snapshot = next;
    if (recentTasksChanged) onRecentTasksChange(next.recentTasks);
    for (const listener of [...listeners]) listener();
    return true;
  }

  function publishTask(task: CanonicalRecentTaskSummary) {
    const recentTasks = upsertRecentTask(snapshot.recentTasks, task);
    if (recentTasks === snapshot.recentTasks) return false;
    return publish({ ...snapshot, recentTasks }, true);
  }

  function publishAreaSnapshot(areaActivity: AreaActivitySnapshot) {
    if (!areaActivity?.jobId) return false;
    const recentTasks = upsertRecentTask(snapshot.recentTasks, createAreaRecentTask(areaActivity));
    if (recentTasks === snapshot.recentTasks && areaActivity === snapshot.areaActivity) return false;
    return publish(
      { recentTasks, areaActivity },
      recentTasks !== snapshot.recentTasks,
    );
  }

  function removeTask(taskId: string) {
    const recentTasks = snapshot.recentTasks.filter((task) => task.id !== taskId);
    if (recentTasks.length === snapshot.recentTasks.length) return false;
    return publish({ ...snapshot, recentTasks }, true);
  }

  function restoreTask(task: RecentTaskSummary, index: number) {
    if (snapshot.recentTasks.some((item) => item.id === task.id)) return false;
    const recentTasks = [...snapshot.recentTasks];
    recentTasks.splice(Math.max(0, Math.min(index, recentTasks.length)), 0, task);
    return publish({ ...snapshot, recentTasks }, true);
  }

  function renamePaths(previous: string, next: string) {
    const recentTasks = snapshot.recentTasks.map((task) => ({
      ...task,
      outputPath: relocateSessionPath(task.outputPath, previous, next),
      manifestPath: relocateSessionPath(task.manifestPath, previous, next),
    }));
    const areaActivity = snapshot.areaActivity ? { ...snapshot.areaActivity,
      outputPath: relocateSessionPath(snapshot.areaActivity.outputPath, previous, next) } : null;
    return publish({ recentTasks, areaActivity }, true);
  }

  function renameTask(taskId: string, name: string) {
    const others = snapshot.recentTasks.flatMap((task) => task.id !== taskId && task.name ? [task.name] : []);
    const recentTasks = renameRecentTask(snapshot.recentTasks, taskId, name.trim() ? dedupeTaskName(name, others) : "");
    if (recentTasks === snapshot.recentTasks) return false;
    return publish({ ...snapshot, recentTasks }, true);
  }

  return {
    getSnapshot,
    getRecentTasksSnapshot,
    getAreaActivitySnapshot,
    getRecentTaskCountSnapshot,
    subscribe,
    publishTask,
    publishAreaSnapshot,
    removeTask,
    restoreTask,
    renamePaths,
    renameTask,
  };
}
