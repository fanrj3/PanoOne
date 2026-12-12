import type { DistributedJobSnapshot } from "../controllers/workersController";
import type { JobSnapshot } from "../models/downloadSnapshot";
import type { SessionDownload } from "../models/metadataSession";
import type { AcquisitionTask } from "../lib/kernelApi";

export const terminalStates = ["completed", "completed_with_errors", "cancelled", "failed", "interrupted"];

export function isQueuedSessionDownload(download: SessionDownload) {
  return download.state === "queued" && !download.jobId;
}

export type DownloadProgress = { state: string; pauseReason?: string; total: number; completed: number; success: number; failed: number; exists: number; restoredCompleted?: number; runCompleted?: number; runSuccess?: number; recentErrors?: string[]; stage?: string; inFlightWorkers?: number; bytesPerSecond?: number; imagesPerMinute?: number; queued?: number; nodes?: DistributedJobSnapshot["nodes"] };

export function savedSessionDownloadProgress(download: SessionDownload | null | undefined): DownloadProgress | null {
  const saved = download?.snapshot;
  if (!download || !saved) return null;
  const fields = ["total", "completed", "success", "failed", "exists"] as const;
  if (fields.some((field) => typeof saved[field] !== "number" || !Number.isFinite(saved[field]) || Number(saved[field]) < 0)) return null;
  return {
    state: download.state || String(saved.state || "interrupted"),
    pauseReason: typeof saved.pauseReason === "string" ? saved.pauseReason : undefined,
    total: Number(saved.total), completed: Number(saved.completed), success: Number(saved.success),
    failed: Number(saved.failed), exists: Number(saved.exists),
    restoredCompleted: Number(saved.success) + Number(saved.exists), runCompleted: 0, runSuccess: 0,
  };
}

// Distributed job snapshots use a different progress shape; the session view keeps one
// DownloadProgress contract and one published JobSnapshot contract for both backends.
export function adaptSessionDownloadSnapshot(
  snapshot: JobSnapshot | DistributedJobSnapshot | AcquisitionTask,
  download: SessionDownload,
): { progress: DownloadProgress; publishedSnapshot: JobSnapshot } {
  if ("id" in snapshot && "progress" in snapshot) {
    const { completed, success = 0, exists = 0, failed = 0,
      bytesPerSecond = 0, bytesWritten = 0, previewImagePath } = snapshot.progress;
    const total = snapshot.progress.total ?? 0;
    const stage = terminalStates.includes(snapshot.state) ? "done" : "download";
    const publishedSnapshot: JobSnapshot = {
      id: snapshot.id, state: snapshot.state === "completed_with_errors" ? "completed" : snapshot.state,
      stage, stageProgress: [], total, completed, success, exists, failed, queued: Math.max(0, total - completed),
      restoredCompleted: 0, runCompleted: completed, runSuccess: success,
      noStreetview: 0, noMetadata: 0, imagesPerMinute: 0, bytesPerSecond, bytesWritten, previewImagePath, inFlightWorkers: 0,
      startedAtMillis: download.createdAt ? Date.parse(download.createdAt) : 0,
      outputDir: download.outputDir, manifestPath: snapshot.result?.manifestPath ?? null,
      recentErrors: snapshot.error ? [snapshot.error.message] : [],
    };
    return { progress: { ...publishedSnapshot, state: snapshot.state }, publishedSnapshot };
  }
  if ("progress" in snapshot) {
    const existing = snapshot.progress.skippedExisting ?? 0;
    const bytesPerSecond = snapshot.progress.rateBytesPerSecond ?? 0;
    const completed = terminalStates.includes(snapshot.state);
    const stage = completed ? "done" : "distributed";
    const progress: DownloadProgress = {
      state: snapshot.state, stage, pauseReason: snapshot.pauseReason, total: snapshot.progress.total,
      completed: snapshot.progress.completed + snapshot.progress.failed + snapshot.progress.cancelled,
      success: snapshot.progress.completed - existing, failed: snapshot.progress.failed, exists: existing,
      bytesPerSecond, imagesPerMinute: snapshot.progress.imagesPerMinute ?? 0, inFlightWorkers: snapshot.progress.leased, nodes: snapshot.nodes,
    };
    const publishedSnapshot: JobSnapshot = {
      id: snapshot.jobId, state: snapshot.state === "completed_with_errors" ? "completed" : snapshot.state,
      stage, stageProgress: [{ key: "distributed", label: "Workers", total: progress.total, completed: progress.completed, failed: progress.failed, state: snapshot.state }],
      total: progress.total, queued: snapshot.progress.queued, completed: progress.completed, success: progress.success,
      restoredCompleted: 0, runCompleted: progress.completed, runSuccess: progress.success,
      exists: progress.exists, failed: progress.failed, noStreetview: 0, noMetadata: 0,
      imagesPerMinute: snapshot.progress.imagesPerMinute ?? 0,
      bytesPerSecond, bytesWritten: snapshot.progress.bytesCompleted ?? 0,
      previewImagePath: snapshot.previewImagePath, inFlightWorkers: snapshot.progress.leased,
      startedAtMillis: download.createdAt ? Date.parse(download.createdAt) : 0,
      outputDir: download.outputDir, recentErrors: [],
    };
    return { progress, publishedSnapshot };
  }
  return { progress: snapshot, publishedSnapshot: snapshot };
}
