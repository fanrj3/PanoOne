import { useCallback, useEffect, useRef } from "react";
import { calculateDownloadProgress, type JobSnapshot } from "./downloadController";
import {
  createImageRecentTask,
  type AreaActivitySnapshot,
  type RecentTaskProfileSummary,
  type RecentTaskSummary,
} from "../stores/recentTasks";
import {
  createRecentTasksStore,
  type RecentTasksPersistenceListener,
  type RecentTasksStore,
} from "../stores/recentTasksStore";

export type RecentTasksControllerOptions = {
  initialRecentTasks: RecentTaskSummary[];
  onRecentTasksChange: RecentTasksPersistenceListener;
};

export function useRecentTasksController({
  initialRecentTasks,
  onRecentTasksChange,
}: RecentTasksControllerOptions) {
  const storeRef = useRef<RecentTasksStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = createRecentTasksStore(initialRecentTasks, onRecentTasksChange);
  }
  const store = storeRef.current;

  const publishImageSnapshot = useCallback((
    snapshot: JobSnapshot,
    profile?: RecentTaskProfileSummary,
    name?: string,
  ) => {
    store.publishTask(
      createImageRecentTask(snapshot, calculateDownloadProgress(snapshot), profile, undefined, name),
    );
  }, [store]);

  useEffect(() => {
    const handleAreaJob = (event: Event) => {
      const detail = (event as CustomEvent<AreaActivitySnapshot>).detail;
      if (!detail?.jobId) return;
      store.publishAreaSnapshot(detail);
    };
    window.addEventListener("panoon-area-job", handleAreaJob);
    return () => window.removeEventListener("panoon-area-job", handleAreaJob);
  }, [store]);

  return { store, publishImageSnapshot };
}

export type RecentTasksController = ReturnType<typeof useRecentTasksController>;
