import { existsSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { areaJobResultFromJournal, loadAreaJobJournal } from "./journal.js";
import { areaJobPlanIdentity } from "./request.js";
import { AREA_RESULT_PREVIEW_LIMIT, areaMetadataResultPreview } from "./geo.js";
import { jsonArrayValues, jsonReadable, readJsonFile, streamJsonObjectFile } from "../util/json-streams.js";

const { job, action } = workerData;
let lastProgressAt = 0;
const progress = () => {
  if (Date.now() - lastProgressAt < 250) return;
  lastProgressAt = Date.now();
  parentPort.postMessage({ type: "progress" });
};
let result;
let source;
let previewCount = null;
const path = job.snapshot.result?.outputPath;
const fields = { state: job.snapshot.state, executionId: job.snapshot.executionId,
  revision: job.snapshot.terminalRevision ?? job.snapshot.revision };
if (action === "result" && path && existsSync(path)) {
  source = streamJsonObjectFile(path, fields, job.snapshot.executionId);
} else if (action === "preview" && job.snapshot.result?.previewPath && existsSync(job.snapshot.result.previewPath)) {
  result = await readJsonFile(job.snapshot.result.previewPath, progress);
  if (result.executionId !== job.snapshot.executionId) throw new Error("结果文件与当前执行标识不一致。");
  source = jsonReadable({ ...result, ...fields });
} else if (action === "preview" && path && existsSync(path)) {
  result = await readJsonFile(path, progress, { ignore: /^(successResults|uniquePanoIds|sampleResults)$/ });
  if (result.executionId !== job.snapshot.executionId) throw new Error("结果文件与当前执行标识不一致。");
  result.successResults = [];
  previewCount = 0;
  for await (const item of jsonArrayValues(path, "successResults", progress)) {
    if (result.successResults.length < AREA_RESULT_PREVIEW_LIMIT) result.successResults.push(item);
    previewCount += 1;
  }
}
if (!source && !result) {
  const journal = await loadAreaJobJournal(job.journalPath, areaJobPlanIdentity(job.request), {
    required: Number(job.snapshot.progress.uniquePanoIds) > 0 || Number(job.snapshot.recovery?.completedProbeCount) > 0,
    committedBytes: job.snapshot.result?.journalBytes,
    onProgress: progress,
  });
  result = { ...areaJobResultFromJournal(job, journal, Date.now()), ...job.resultSummary };
}
if (!source) {
  result = { ...result, ...fields };
  const value = action === "records"
    ? { jobId: job.jobId, ...fields, successResults: result.successResults }
    : action === "preview" ? { ...areaMetadataResultPreview(result), ...fields,
      ...(previewCount === null ? {} : { successCount: previewCount, uniquePanoIdCount: previewCount,
        previewSampled: previewCount > result.successResults.length }) } : result;
  source = jsonReadable(value);
}
source.on("error", (error) => { throw error; });
const iterator = source[Symbol.asyncIterator]();
let reading = false;
parentPort.on("message", async (message) => {
  if (message.type !== "pull" || reading) throw new Error("结果读取请求顺序无效。");
  reading = true;
  const entry = await iterator.next();
  reading = false;
  if (entry.done) {
    parentPort.postMessage({ type: "end" });
    parentPort.close();
    return;
  }
  const bytes = Uint8Array.from(Buffer.from(entry.value));
  parentPort.postMessage({ type: "data", bytes }, [bytes.buffer]);
});
parentPort.postMessage({ type: "ready" });
