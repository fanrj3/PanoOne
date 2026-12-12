import { parentPort, workerData } from "node:worker_threads";
import { persistAreaJobQueueState } from "./queue.js";
import { normalizeError, sanitize } from "../observability/redaction.js";
import { statSync } from "node:fs";

parentPort.on("message", ({ id, jobs, queue, activeJobId, cancelledRequests }) => {
  try {
    const started = performance.now();
    persistAreaJobQueueState(workerData.path, new Map(jobs), queue, activeJobId, new Map(cancelledRequests));
    parentPort.postMessage({ id, bytesWritten: statSync(workerData.path).size, durationMs: performance.now() - started, recordCount: jobs.length });
  } catch (error) {
    parentPort.postMessage({ id, error: sanitize(normalizeError(error, "AREA_STATE_WRITE_FAILED", "area-state-writer")) });
  }
});
import "../observability/logger.js";
