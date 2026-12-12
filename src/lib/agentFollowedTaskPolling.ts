import { isFollowedTaskActive, type FollowedTaskProgress, type FollowedTaskStore } from "./followedTasks";
import { startVisiblePolling, type PollingClock, type PollingVisibilitySource } from "./visiblePolling";

const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const states = new Set(['queued', 'running', 'pausing', 'paused', 'cancelling', 'completed', 'completed_with_errors', 'failed', 'cancelled', 'interrupted']);

/** A controller snapshot is distinct from the flattened MCP result snapshot. */
export function agentFollowedTaskProgress(value: unknown, jobId: string): FollowedTaskProgress | undefined {
  const snapshot = object(value);
  const progress = object(snapshot?.progress);
  if (snapshot?.jobId !== jobId || typeof snapshot.state !== "string" || !states.has(snapshot.state) || !progress) return undefined;
  const { total, completed, failed, cancelled } = progress;
  const skipped = progress.skippedExisting ?? 0;
  if (!count(total) || !count(completed) || !count(failed) || !count(cancelled) || !count(skipped) || skipped > completed) return undefined;
  const processed = completed + failed + cancelled;
  if (!Number.isSafeInteger(processed) || processed > total) return undefined;
  return {
    state: snapshot.state, total, completed: processed, success: completed - skipped,
    failed, percent: total ? Math.round(processed / total * 100) : 0, refreshFailed: false,
  };
}

/** Read the exact service attached to an Agent task; never switches controllers. */
export function startAgentFollowedTaskPolling({ store, read, clock, visibility }: {
  store: FollowedTaskStore;
  read: (serverUrl: string, jobId: string) => Promise<unknown>;
  clock?: PollingClock;
  visibility?: PollingVisibilitySource;
}): () => void {
  let disposed = false;
  const visibilitySource = visibility ?? document;
  const stop = startVisiblePolling({
    intervalMs: 2500, clock, visibility: visibilitySource,
    task: async () => {
      const tasks = store.getSnapshot().filter(task => task.source === "agent" && isFollowedTaskActive(task));
      if (!tasks.length) return false;
      await Promise.all(tasks.map(async task => {
        // Retain snapshots on transient failures; a failed status read is not a failed download.
        let progress: FollowedTaskProgress;
        try {
          const jobId = task.jobId ?? task.id;
          const snapshot = await read(task.serverUrl, jobId);
          const parsed = agentFollowedTaskProgress(snapshot, jobId);
          if (!parsed) throw new Error("Invalid Agent task snapshot");
          progress = parsed;
        } catch { progress = { refreshFailed: true }; }
        if (disposed || visibilitySource.visibilityState !== "visible") return;
        const current = store.getSnapshot().find(item => item.id === task.id && item.serverUrl === task.serverUrl && item.source === "agent");
        if (current && isFollowedTaskActive(current)) {
          // A pause/resume command or a fresh Agent result may finish during this
          // read. Do not replace that newer snapshot with an older HTTP response.
          if (current !== task && (current.state !== task.state
            || current.progressUpdatedAtMillis !== task.progressUpdatedAtMillis)) return;
          // A read started before the user's cancel request may still return "running".
          // Keep cancellation pending until the controller confirms a terminal state.
          if (current.state === "cancelling" && progress.state && isFollowedTaskActive({ ...current, state: progress.state })) progress.state = "cancelling";
          store.updateProgress(task.id, progress);
        }
      }));
      return store.getSnapshot().some(task => task.source === "agent" && isFollowedTaskActive(task));
    },
  });
  return () => { disposed = true; stop(); };
}
