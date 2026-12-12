import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";

import { AREA_PROBE_SCHEDULER_STATES } from "../area-probe-scheduler.js";
import { finalizeAreaJobScheduler, touchAreaJobSnapshot } from "./snapshot.js";
import { writeJsonFile, writeTextLines } from "../util/json-streams.js";
import { areaMetadataResultPreview } from "./geo.js";

export const AREA_JOB_OUTPUT_IO_ERROR_CODES = new Set([
  "EACCES", "EIO", "EISDIR", "EMFILE", "ENFILE", "ENOENT", "ENOSPC", "ENOTDIR", "EPERM", "EROFS",
]);

export function isAreaJobOutputIoError(error) {
  return AREA_JOB_OUTPUT_IO_ERROR_CODES.has(String(error?.code ?? ""))
    || /输出目录不可写/.test(String(error?.message ?? ""));
}

export function formatAreaJobOutputFailure(error) {
  const code = String(error?.code ?? "").trim();
  const reason = isAreaJobOutputIoError(error) ? "输出文件访问失败" : "元信息结果保存失败";
  return `${reason}${code ? `（${code}）` : ""}：${String(error?.message ?? error)}`;
}

export function safeAreaJobTimestamp(now) {
  try {
    const timestamp = now?.();
    return Number.isFinite(timestamp) ? timestamp : Date.now();
  } catch {
    return Date.now();
  }
}

export async function writeAreaJobOutputsSafely(job, onProgress) {
  try {
    return await writeAreaJobOutputs(job, onProgress);
  } catch (error) {
    const message = formatAreaJobOutputFailure(error);
    job.snapshot.recentErrors = [message, ...(job.snapshot.recentErrors ?? [])].slice(0, 6);
    return { outputPath: null, partialPath: job.journalPath || null, outputError: message };
  }
}

// Turns an exception that escaped the normal area-job error handling into a
// terminal failed snapshot. Best effort: a broken output directory must not
// prevent the failure bookkeeping itself from completing.
export function failAreaJobAfterUnexpectedError(job, error, options = {}) {
  if (!job?.snapshot) return null;
  const timestamp = safeAreaJobTimestamp(options.now);
  const label = String(options.label ?? "").trim();
  const message = label
    ? `${label}：${String(error?.message ?? error)}`
    : String(error?.message ?? error);
  if (["completed", "cancelled"].includes(job.snapshot.state)) return job.jobId;
  job.cancelRequested = true;
  job.snapshot.state = "failed";
  job.snapshot.stage = "failed";
  job.snapshot.finishedAtMillis = timestamp;
  job.snapshot.fatalError = true;
  job.snapshot.recentErrors = [message, ...(job.snapshot.recentErrors ?? [])].slice(0, 6);
  try {
    finalizeAreaJobScheduler(job, AREA_PROBE_SCHEDULER_STATES.FAILED, timestamp);
  } catch {
    // Scheduler snapshot shaping must never mask the original failure.
  }
  try {
    touchAreaJobSnapshot(job, timestamp);
  } catch {
    // A revision failure must not escape the failure guard.
  }
  try {
    options.persist?.();
  } catch {
    // Queue persistence already tolerates its own IO failures.
  }
  return job.jobId;
}

export async function writeAreaJobOutputs(job, onProgress) {
  const outputDir = String(job.request?.outputDir ?? "").trim();
  if (!outputDir || !job.result) return { outputPath: null, partialPath: job.journalPath || null };
  mkdirSync(outputDir, { recursive: true });
  const baseName = `area-metadata-${job.jobId}`;
  const outputPath = join(outputDir, `${baseName}.json`);
  const panoidsPath = join(outputDir, `${baseName}-panoids.txt`);
  const previewPath = join(outputDir, `${baseName}-preview.json`);
  const payload = {
    ...job.result,
    outputPath,
    partialPath: job.journalPath || null,
    files: { json: outputPath, panoidsTxt: panoidsPath },
  };
  const suffix = `.${job.snapshot.executionId ?? "result"}.tmp`;
  const jsonBytes = await writeJsonFile(`${outputPath}${suffix}`, payload, onProgress);
  await writeTextLines(`${panoidsPath}${suffix}`, payload.uniquePanoIds ?? [], (bytes) => onProgress?.(jsonBytes + bytes));
  await writeJsonFile(`${previewPath}${suffix}`, { ...areaMetadataResultPreview(payload), executionId: job.snapshot.executionId });
  renameSync(`${panoidsPath}${suffix}`, panoidsPath);
  renameSync(`${previewPath}${suffix}`, previewPath);
  renameSync(`${outputPath}${suffix}`, outputPath);
  job.result = payload;
  return { outputPath, previewPath, partialPath: job.journalPath || null };
}
