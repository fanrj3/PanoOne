import { workersRuntimeStore, workersThatWentOffline } from "../controllers/workersController";
import { observeWorkerOffline } from "./taskNotifications";

/**
 * Raises a notification when a worker that was online stops responding. Imported for its side
 * effect by the views that poll workers, so the controller itself stays free of imports.
 */
let previous = workersRuntimeStore.getSnapshot().distributedWorkers;

workersRuntimeStore.subscribe(() => {
  const next = workersRuntimeStore.getSnapshot().distributedWorkers;
  if (next === previous) return;
  const wentOffline = workersThatWentOffline(previous, next);
  previous = next;
  for (const worker of wentOffline) observeWorkerOffline(worker.nodeId, worker.name);
});
