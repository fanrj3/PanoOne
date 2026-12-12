import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { areaJobJournalPath } from "./journal.js";
import { normalizeAreaJobRequest } from "./request.js";
import { touchAreaJobSnapshot } from "./snapshot.js";

export const AREA_JOB_QUEUE_STATE_VERSION = 2;
export const AREA_JOB_TERMINAL_STATES = ["completed", "cancelled", "failed", "interrupted"];
const executeFile = promisify(execFile);

export function moveAreaJobInQueue(areaQueue, jobId, rawIndex) {
  const current = areaQueue.indexOf(jobId);
  if (current < 0) return;
  const requested = Number(rawIndex);
  const target = Number.isFinite(requested)
    ? Math.max(0, Math.min(areaQueue.length - 1, Math.trunc(requested)))
    : current;
  areaQueue.splice(current, 1);
  areaQueue.splice(target, 0, jobId);
}

export function refreshAreaJobQueueSnapshots(areaJobs, areaQueue, activeAreaJobId, now) {
  const length = areaQueue.length + (activeAreaJobId ? 1 : 0);
  for (const job of areaJobs.values()) {
    if (AREA_JOB_TERMINAL_STATES.includes(job.snapshot.state)) continue;
    let position = null;
    if (job.jobId === activeAreaJobId) position = 0;
    else {
      const queuedIndex = areaQueue.indexOf(job.jobId);
      if (queuedIndex >= 0) position = queuedIndex + (activeAreaJobId ? 1 : 0);
    }
    const next = { position, length, editable: job.snapshot.state === "queued" };
    if (JSON.stringify(job.snapshot.queue ?? {}) !== JSON.stringify(next)) {
      job.snapshot.queue = next;
      const touchSnapshot = touchAreaJobSnapshot;
      touchSnapshot(job, now());
    }
  }
}

export function orderedAreaJobSnapshots(areaJobs, areaQueue, activeAreaJobId) {
  const orderedIds = [activeAreaJobId, ...areaQueue].filter(Boolean);
  const queued = orderedIds.map((jobId) => areaJobs.get(jobId)?.snapshot).filter(Boolean);
  const queuedIds = new Set(orderedIds);
  const history = [...areaJobs.values()]
    .filter((job) => !queuedIds.has(job.jobId))
    .sort((a, b) => b.snapshot.updatedAtMillis - a.snapshot.updatedAtMillis)
    .map((job) => job.snapshot);
  return [...queued, ...history];
}

export function persistAreaJobQueueState(path, areaJobs, areaQueue, activeAreaJobId, cancelledRequests = new Map()) {
  if (!path) return;
    mkdirSync(dirname(path), { recursive: true });
    const payload = {
      version: AREA_JOB_QUEUE_STATE_VERSION,
      activeAreaJobId,
      queue: [...areaQueue],
      cancelledRequests: [...cancelledRequests],
      jobs: [...areaJobs.values()].map((job) => ({
        jobId: job.jobId,
        request: job.request,
        journalPath: job.journalPath,
        snapshot: job.snapshot,
      })),
    };
    const tempPath = `${path}.tmp`;
    writeFileSync(tempPath, JSON.stringify(payload), { encoding: "utf8", flush: true });
    renameSync(tempPath, path);
}

export function restoreAreaJobQueueState(path, areaJobs, areaQueue, now, cancelledRequests = new Map()) {
  if (!path || !existsSync(path)) return;
  try {
    const payload = JSON.parse(readFileSync(path, "utf8"));
    if (![1, AREA_JOB_QUEUE_STATE_VERSION].includes(payload?.version) || !Array.isArray(payload.jobs)) throw new Error("区域任务状态文件格式无效。");
    for (const [requestId, entry] of payload.cancelledRequests ?? []) {
      if (!requestId || !entry || !Number.isSafeInteger(entry.cancelRequestedAtMillis)) throw new Error("区域任务取消记录格式无效。");
      cancelledRequests.set(requestId, entry);
    }
    for (const saved of payload.jobs) {
      if (!saved?.jobId || !saved?.snapshot) continue;
      const request = normalizeAreaJobRequest(saved.request);
      const journalPath = String(saved.journalPath ?? areaJobJournalPath(request.outputDir, saved.jobId));
      const snapshot = saved.snapshot;
      snapshot.executionId ??= randomUUID();
      snapshot.hasExecuted ||= snapshot.startedAtMillis != null || Number(snapshot.result?.journalBytes) > 0
        || Number(snapshot.progress?.uniquePanoIds) > 0 || Number(snapshot.recovery?.completedProbeCount) > 0;
      snapshot.result = { ...snapshot.result, journalState: "checking", journalError: null,
        journalCheckProgress: { checkedBytes: 0, totalBytes: null } };
      const cancelled = Boolean(snapshot.cancelRequestedAtMillis || snapshot.state === "cancelling");
      if (!AREA_JOB_TERMINAL_STATES.includes(snapshot.state)) {
        const priorPid = snapshot.execution?.pid;
        const needsConfirmation = Boolean(priorPid && processExists(priorPid));
        snapshot.pendingExitConfirmation = needsConfirmation;
        snapshot.state = needsConfirmation ? cancelled ? "cancelling" : "running" : cancelled ? "cancelled" : "interrupted";
        snapshot.stage = needsConfirmation ? "confirming_exit" : snapshot.state;
        snapshot.finishedAtMillis = needsConfirmation ? null : now();
        snapshot.recentErrors = [needsConfirmation ? "正在确认上一执行的进程身份和退出状态。" : cancelled ? "取消操作已保存，控制器重启后保持取消。" : "控制器已重启，任务等待明确恢复。"];
        if (!needsConfirmation) snapshot.execution = { ...snapshot.execution, exitedAtMillis: now(), pid: null };
      }
      snapshot.terminalRevision = snapshot.revision;
      const job = { jobId: saved.jobId, request, journalPath, snapshot, cancelRequested: cancelled, result: null };
      areaJobs.set(job.jobId, job);
    }
    const savedQueue = Array.isArray(payload.queue) ? payload.queue : [];
    const activeFirst = payload.activeAreaJobId ? [payload.activeAreaJobId] : [];
    for (const jobId of [...activeFirst, ...savedQueue]) {
      const job = areaJobs.get(jobId);
      if (job?.snapshot.state === "queued" && !areaQueue.includes(jobId)) areaQueue.push(jobId);
    }
    for (const job of areaJobs.values()) {
      if (job.snapshot.state === "queued" && !areaQueue.includes(job.jobId)) areaQueue.push(job.jobId);
    }
  } catch (error) {
    throw Object.assign(new Error(`无法恢复区域任务状态文件 ${path}：${error.message}。请关闭应用，使用 scripts/maintenance/recover-area-queue.ps1 备份该文件并重新建立队列。`, { cause: error }),
      { code: "AREA_QUEUE_STATE_INVALID", stateFile: path });
  }
}

export function processExists(pid) {
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

export async function isAreaExecutionRunning(pid, executionId) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !executionId || !processExists(pid)) return false;
  let commandLine;
  if (process.platform === "win32") {
    const { stdout: output } = await executeFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' | Select-Object CommandLine | ConvertTo-Json -Compress`],
    { encoding: "utf8", windowsHide: true, timeout: 5_000 });
    if (!output.trim()) return false;
    commandLine = JSON.parse(output).CommandLine ?? "";
  } else {
    try { commandLine = (await executeFile("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8", timeout: 5_000 })).stdout; }
    catch (error) { if (!processExists(pid)) return false; throw error; }
  }
  const scriptPath = fileURLToPath(new URL("./execution-child.js", import.meta.url));
  return commandLine.includes(executionId) && commandLine.includes(scriptPath);
}

export function cleanupAreaJobs(areaJobs, now) {
  const cutoff = now() - 24 * 60 * 60 * 1000;
  for (const [jobId, job] of areaJobs) {
    if (areaJobs.size <= 50) break;
    const terminal = AREA_JOB_TERMINAL_STATES.includes(job.snapshot.state);
    if (terminal && job.snapshot.updatedAtMillis < cutoff) areaJobs.delete(jobId);
  }
  if (areaJobs.size <= 50) return;
  const terminalJobs = [...areaJobs.values()]
    .filter((job) => AREA_JOB_TERMINAL_STATES.includes(job.snapshot.state))
    .sort((a, b) => a.snapshot.updatedAtMillis - b.snapshot.updatedAtMillis);
  for (const job of terminalJobs) {
    if (areaJobs.size <= 50) break;
    areaJobs.delete(job.jobId);
  }
}
