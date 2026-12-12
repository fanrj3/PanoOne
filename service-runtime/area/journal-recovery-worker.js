import { closeSync, existsSync, fsyncSync, openSync, statSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { loadAreaJobJournal } from "./journal.js";
import { areaJobPlanIdentity } from "./request.js";

const { job } = workerData;
const size = job.journalPath && existsSync(job.journalPath) ? statSync(job.journalPath).size : 0;
const minimumBytes = job.snapshot.result?.journalBytes ?? 0;
if (!Number.isSafeInteger(minimumBytes) || minimumBytes < 0 || size < minimumBytes) {
  throw new Error(`journal 文件小于已确认长度：journalBytes=${size}，committedBytes=${minimumBytes}`);
}
let lastReportedAt = 0;
const journal = await loadAreaJobJournal(job.journalPath, areaJobPlanIdentity(job.request), {
  required: minimumBytes > 0 || Number(job.snapshot.progress.uniquePanoIds) > 0
    || Number(job.snapshot.recovery?.completedProbeCount) > 0,
  onProgress(progress) {
    if (Date.now() - lastReportedAt < 250) return;
    lastReportedAt = Date.now();
    parentPort.postMessage({ type: "progress", progress: { ...progress, totalBytes: size } });
  },
});
if (journal.successResults.length < Number(job.snapshot.progress.uniquePanoIds ?? 0)
  || journal.completedProbeKeys.size < Number(job.snapshot.recovery?.completedProbeCount ?? 0)) {
  throw new Error("journal 中的记录数量少于任务已经确认的数量，恢复已经停止。");
}
if (size > 0) {
  const descriptor = openSync(job.journalPath, "r+");
  try {
    if (statSync(job.journalPath).size !== size) throw new Error("检查期间 journal 文件发生变化。");
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}
parentPort.postMessage({ type: "ready", journalBytes: journal.journalBytes,
  uniquePanoIds: journal.successResults.length, completedProbeCount: journal.completedProbeKeys.size,
  requestAttempts: journal.requestAttempts });
parentPort.close();
