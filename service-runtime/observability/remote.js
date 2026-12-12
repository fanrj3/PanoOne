import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile, open, opendir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getLogger } from "./logger.js";
import { sanitize } from "./redaction.js";
import { atomicJson, lockDirectory, captureSnapshot } from "./storage.js";
import { UUID } from "./context.js";
import { restoreWorkerError } from "./workers.js";

const pending = new Map();
let registry;

export function configureRemoteDiagnostics(workers, jobs, tasks) { registry = { workers, jobs, tasks }; }

export function diagnosticsCapability(value) {
  if (!value || value.schemaVersion !== 1 || !UUID.test(value.processInstanceId ?? "") || !UUID.test(value.runId ?? "") || !UUID.test(value.hostId ?? "")) return null;
  return { schemaVersion: 1, processInstanceId: value.processInstanceId, runId: value.runId, hostId: value.hostId };
}

export function workerDiagnosticsRequests(worker) {
  return [...pending.values()].filter((item) => item.workerId === worker.nodeId && item.deadline > Date.now() && item.status === "pending")
    .slice(0, 8).map(({ requestId, jobId, taskId, leaseId, afterSequence }) => ({ requestId, jobId, taskId, leaseId, afterSequence }));
}

export async function acceptDiagnosticsPage(worker, task, body) {
  const logger = getLogger();
  const capability = worker.diagnostics;
  if (!capability || !UUID.test(body.requestId ?? "") || body.processInstanceId !== capability.processInstanceId
    || !task || task.lease?.nodeId !== worker.nodeId || body.leaseId !== task.lease.leaseId) return { status: 403, body: { error: "diagnostics_task_forbidden" } };
  if (!Array.isArray(body.events) || body.events.length > 100 || Buffer.byteLength(JSON.stringify(body)) > 256 * 1024
    || !Number.isSafeInteger(body.afterSequence) || body.afterSequence < 0 || !Number.isSafeInteger(body.nextSequence)
    || body.nextSequence < body.afterSequence || !Number.isSafeInteger(body.throughSequence) || body.throughSequence < body.nextSequence
    || typeof body.complete !== "boolean" || !body.complete && body.nextSequence === body.afterSequence
    || body.complete && body.nextSequence !== body.throughSequence) return { status: 400, body: { error: "diagnostics_page_invalid" } };
  const requested = pending.get(body.requestId);
  let previousSequence = body.afterSequence;
  for (const event of body.events) {
    const sequence = event.writerSequence ?? event.sequence;
    if (!logger.validate(event) || event.processInstanceId !== capability.processInstanceId || event.runId !== capability.runId
      || event.hostId !== capability.hostId || event.context.taskId !== task.taskId || event.context.jobId !== task.jobId
      || sequence <= previousSequence || sequence > body.nextSequence) return { status: 403, body: { error: "diagnostics_event_forbidden" } };
    previousSequence = sequence;
  }
  const directory = join(logger.root, "remote", capability.processInstanceId, body.requestId);
  const release = await lockDirectory(join(logger.root, "retention.guard"));
  try {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const digest = createHash("sha256").update(JSON.stringify(sanitize(body))).digest("hex");
  const receiptPath = join(directory, `${body.afterSequence}.receipt`);
  let receipt;
  try { receipt = JSON.parse(await readFile(receiptPath, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (receipt) return receipt.digest === digest
    ? { status: 202, body: { accepted: true, duplicate: true, nextSequence: receipt.nextSequence } }
    : { status: 409, body: { error: "diagnostics_page_conflict" } };
  if (requested && (requested.taskId !== task.taskId || requested.workerId !== worker.nodeId || requested.afterSequence !== body.afterSequence)) {
    return { status: 409, body: { error: "diagnostics_cursor_invalid" } };
  }
  const filename = `${body.afterSequence}.jsonl`;
  const content = body.events.map((event) => JSON.stringify(sanitize(event))).join("\n") + (body.events.length ? "\n" : "");
  try { await writeFile(join(directory, filename), content, { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if (error.code !== "EEXIST" || await readFile(join(directory, filename), "utf8") !== content) throw error;
  }
  const file = await open(join(directory, filename), "r+");
  try { await file.sync(); } finally { await file.close(); }
  const state = { processInstanceId: capability.processInstanceId, hostId: capability.hostId, runId: capability.runId,
    controllerRunId: logger.identity.runId, workerId: worker.nodeId, taskId: task.taskId, jobId: task.jobId, requestId: body.requestId, status: body.complete ? "available" : "pending",
    throughSequence: body.throughSequence, lastPersistedSequence: body.nextSequence, receivedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), omissions: sanitize(body.omissions ?? []) };
  await atomicJson(join(directory, "source.json"), state);
  for (const event of body.events) if (["error", "fatal"].includes(event.level)) {
    await logger.recordCritical("diagnostics.remote.error", "Worker 报告任务错误", restoreWorkerError(event.error), event.error.code,
      { source: "worker", summary: { originalError: event.error, processInstanceId: event.processInstanceId } },
      { jobId: task.jobId, taskId: task.taskId, workerId: worker.nodeId, originRunId: capability.runId });
  }
  if (requested) { requested.afterSequence = body.nextSequence; requested.status = state.status; }
  await atomicJson(receiptPath, { digest, nextSequence: body.nextSequence });
  return { status: 202, body: { accepted: true, nextSequence: body.nextSequence } };
  } finally { await release(); }
}

export async function collectRemoteDiagnostics(scope = {}) {
  if (!registry) return [];
  const { workers, jobs, tasks } = registry;
  const requested = [];
  const allTasks = [...tasks, ...[...jobs.values()].flatMap((job) => job.tasks ?? [])];
  for (const worker of workers.values()) {
    const owned = allTasks.filter((task) => task.lease?.nodeId === worker.nodeId && (task.state === "leased" || !worker.diagnostics));
    for (const task of owned.slice(-128)) {
      const item = { requestId: randomUUID(), workerId: worker.nodeId, taskId: task.taskId, jobId: task.jobId,
        leaseId: task.lease.leaseId, afterSequence: 0, deadline: Date.now() + 3000,
        status: worker.diagnostics ? "pending" : "unsupportedVersion" };
      if (scope.operationId && task.diagnosticsContext?.operationId !== scope.operationId) continue;
      pending.set(item.requestId, item); requested.push(item);
    }
  }
  const deadline = Date.now() + 10000;
  while (requested.some((item) => item.status === "pending" && Date.now() < item.deadline) && Date.now() < deadline) await delay(20);
  for (const item of requested) { if (item.status === "pending") item.status = "unreachable"; pending.delete(item.requestId); }
  const result = requested.map(({ requestId, workerId, taskId, jobId, status }) => ({ requestId, workerId, taskId, jobId, status }));
  const logger = getLogger();
  await mkdir(join(logger.root, "remote"), { recursive: true, mode: 0o700 });
  return result;
}

export async function remoteSnapshots(root, scope, staging, sourceOffset, runId, reserveSource, pendingSnapshots) {
  const result = { sources: [], snapshots: [], omissions: [] };
  let processes;
  try { processes = await opendir(join(root, "remote")); }
  catch (error) { if (error.code === "ENOENT") return result; throw error; }
  for await (const process of processes) {
    const id = process.name;
    if (!process.isDirectory() || !UUID.test(id)) continue;
    for await (const request of await opendir(join(root, "remote", id))) {
      const requestId = request.name;
      if (!UUID.test(requestId)) continue;
      const directory = join(root, "remote", id, requestId);
      let state;
      try { state = JSON.parse(await readFile(join(directory, "source.json"), "utf8")); }
      catch (error) { if (error.code === "ENOENT") { result.omissions.push({ reason: "pending", processInstanceId: id }); continue; } throw error; }
      if (state.controllerRunId !== runId) continue;
      if (!reserveSource(state)) {
        result.omissions.push({ reason: "sizeLimit", field: "sources", message: "远程来源信息达到容量限制，后续来源数量和事件范围未知" });
        return result;
      }
      const source = sourceOffset + result.sources.length;
      result.sources.push({ ...state, readEventCount: 0, availableFirstSequence: null, availableLastSequence: null });
      if (state.status !== "available" || state.omissions.length) result.omissions.push({ reason: state.status === "available" ? "unknownRange" : "pending", source, details: state.omissions });
      for (const name of await readdir(directory)) if (/^\d+\.jsonl$/.test(name)) {
        const path = join(staging, `remote-${source}-${name}`);
        pendingSnapshots.push(await captureSnapshot(join(directory, name), path));
        result.snapshots.push({ path, source });
      }
    }
  }
  return result;
}
