import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rm, open, rename, stat, realpath, opendir } from "node:fs/promises";
import { join, basename, dirname } from "node:path";
import { Readable, compose } from "node:stream";
import { pipeline } from "node:stream/promises";
import { JsonStreamStringify } from "json-stream-stringify";
import { jsonlRecords } from "./jsonl.js";
import { lockDirectory, tryLockDirectory, atomicJson, captureSnapshot, copySnapshot, exportSlot } from "./storage.js";
import { setTimeout as delay } from "node:timers/promises";
import { sanitize, POLICY_VERSION, redactText } from "./redaction.js";
import { UUID } from "./context.js";
import { remoteSnapshots } from "./remote.js";
import { validateReportScope } from "./scope.js";
import { prepareReport } from "./capacity.js";

export const REPORT_BYTES = 8 * 1024 * 1024;
const OBSERVED_EVENT_LIMIT = 16384;
const PRODUCER_RANGE_LIMIT = 1024;
const SOURCE_METADATA_BYTES = 256 * 1024;
const readState = async (path) => {
  const file = await open(path, "r");
  try {
    const size = (await file.stat()).size;
    if (size > 1024 * 1024) throw new Error("诊断状态文件超过 1 MiB");
    return JSON.parse(await file.readFile("utf8"));
  } finally { await file.close(); }
};

function rank(event) {
  if (["error", "fatal"].includes(event.level)) return 0;
  if (["operation.finished", "operation.failed", "application.closed"].includes(event.event)) return 1;
  if (event.event.startsWith("process.") || event.event.includes("stage")) return 2;
  return event.event.startsWith("network.") ? 3 : 4;
}

export function baseBundle(identity, trigger, incident = null) {
  const now = new Date().toISOString();
  const publicIncident = incident ? { ...incident } : null;
  if (publicIncident) { delete publicIncident.triggerEvent; delete publicIncident.lastEvent; }
  return { schemaVersion: 2, generatedAt: now,
    app: { name: "PanoOn", version: identity.version, buildId: identity.buildId },
    environment: { os: process.platform, arch: process.arch, runtimeVersion: process.version }, service: null, jobs: [], recentErrors: [],
    files: { logs: [], manifests: [], checkpoints: [], runSummaries: [], failedLists: [] },
    report: { reportId: incident?.reportId ?? randomUUID(), revision: (incident?.revision ?? 0) + 1,
      createdAt: incident?.firstSeenAt ?? now, generatedAt: now, trigger, incidentId: incident?.incidentId ?? null, durationMs: 0 },
    incident: publicIncident, runs: [], processes: [], effectiveConfig: {}, operations: [],
    redaction: { applied: true, policyVersion: POLICY_VERSION, rules: ["credentials", "url", "userHome", "workspace"],
      replacementCount: null, locationPolicy: "单个错误可包含位置记录，常规事件保留数量摘要", userHomePlaceholder: "<USER_HOME>" } };
}

async function reportLock(path, signal) {
  if (!signal) return lockDirectory(path);
  const deadline = performance.now() + 5000;
  while (true) {
    signal.throwIfAborted();
    const release = await tryLockDirectory(path);
    if (release) return release;
    if (performance.now() >= deadline) throw Object.assign(new Error(`诊断文件锁等待超过允许时间：${path}`), { code: "LOG_LOCK_TIMEOUT" });
    await delay(10, undefined, { signal });
  }
}

export async function createReport(logger, scope = { scope: "run" }, uiContext = {}, remoteSources = [], { signal } = {}) {
  signal?.throwIfAborted();
  const started = performance.now();
  validateReportScope(scope);
  if (!["run", "operation", "incident", "timeRange"].includes(scope.scope)) throw new Error("诊断导出范围无效");
  for (const id of [scope.runId, scope.incidentId].filter(Boolean)) if (!UUID.test(id)) throw new Error("诊断标识必须为 UUID");
  const staging = join(logger.root, "staging", randomUUID());
  let releaseSlot, releaseIncident;
  const pendingSnapshots = [];
  try {
    releaseSlot = await exportSlot(logger.root, signal);
    releaseIncident = scope.incidentId ? await reportLock(join(logger.root, `incident-${scope.incidentId}.guard`), signal) : null;
    await mkdir(staging, { mode: 0o700 });
    await logger.flushPolicy(true);
    await logger.flushLogs();
    const incident = scope.incidentId ? await readState(join(logger.root, "incidents", `${scope.incidentId}.json`)) : null;
    const bundle = baseBundle(logger.identity, incident ? "error" : "manual", incident);
    if (incident) Object.assign(bundle.incident, { revision: bundle.report.revision, state: "ready", exportError: null });
    const runId = scope.runId ?? incident?.runId ?? logger.identity.runId;
    const runDirectory = join(logger.root, "runs", runId);
    bundle.runs.push(sanitize(await readState(join(runDirectory, "run.json"))));
    const collection = { requestedRange: scope, includedRange: { runId, through: new Date().toISOString() }, scope: scope.scope,
      sources: [], omittedEventCount: 0, omittedBytes: 0,
      omissions: remoteSources.filter((source) => source.status !== "available").map((source) => ({ reason: source.status, ...sanitize(source) })),
      completeForRequestedScope: remoteSources.every((source) => source.status === "available") };
    if (bundle.runs[0].unconfirmedRange) {
      collection.omissions.push({ reason: "unknownRange", runId, unconfirmedRange: bundle.runs[0].unconfirmedRange });
      collection.completeForRequestedScope = false;
    }
    const snapshots = [];
    for (const name of ["capacity-omission.json"]) {
      try { collection.omissions.push(await readState(join(logger.root, name))); collection.completeForRequestedScope = false; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    let sourceMetadataBytes = 0;
    const reserveSource = (state) => {
      sourceMetadataBytes += Buffer.byteLength(JSON.stringify(state)) + 4096;
      return sourceMetadataBytes <= SOURCE_METADATA_BYTES;
    };
    const releaseSnapshot = await reportLock(join(logger.root, "retention.guard"), signal);
    try {
    for await (const entry of await opendir(join(runDirectory, "processes"))) {
      signal?.throwIfAborted();
      const id = entry.name;
      if (!UUID.test(id)) throw new Error("进程登记标识无效");
      const directory = join(runDirectory, "processes", id);
      const release = await reportLock(join(directory, "snapshot.guard"), signal);
      try {
        let state;
        try { state = await readState(join(directory, "process.json")); }
        catch (error) {
          if (error.code !== "ENOENT") throw error;
          if (!reserveSource({ processInstanceId: id })) {
            collection.omissions.push({ reason: "sizeLimit", field: "sources", message: "来源信息达到容量限制，后续来源数量和事件范围未知" });
            collection.completeForRequestedScope = false; break;
          }
          collection.sources.push({ processInstanceId: id, status: "pending", readEventCount: null, lastPersistedSequence: null });
          collection.omissions.push({ reason: "pending", processInstanceId: id, message: "没有取得进程登记，进程身份和序号范围未知" });
          collection.completeForRequestedScope = false; continue;
        }
        let rotation;
        try { rotation = await readState(join(directory, "rotation.json")); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        if (!reserveSource({ state, rotation })) {
          collection.omissions.push({ reason: "sizeLimit", field: "sources", message: "来源信息达到容量限制，后续来源数量和事件范围未知" });
          collection.completeForRequestedScope = false; break;
        }
        const source = collection.sources.length;
        collection.sources.push({ processInstanceId: id, status: "available", version: state.identity.version,
          availableFirstSequence: null, availableLastSequence: null, lastPersistedSequence: state.lastPersistedSequence, readEventCount: 0 });
        bundle.processes.push(sanitize(state));
        if (rotation) {
          collection.omissions.push({ reason: "retention", processInstanceId: id, ranges: rotation.ranges, omittedRangeCount: rotation.omittedRangeCount });
          collection.completeForRequestedScope = false;
        }
        if (state.state === "abnormal" || state.unconfirmedRange) {
          collection.omissions.push({ reason: "unknownRange", processInstanceId: id, unconfirmedRange: state.unconfirmedRange });
          collection.completeForRequestedScope = false;
        }
        if (state.state === "running" && id !== logger.identity.processInstanceId) {
          collection.omissions.push({ reason: "unacknowledgedProcess", processInstanceId: id, lastPersistedSequence: state.lastPersistedSequence });
          collection.completeForRequestedScope = false;
        }
        for (const name of await readdir(directory)) {
          if (!/^(events\.jsonl(?:\.[1-7])?|emergency\.jsonl|fatal\.jsonl|panic\.jsonl)$/.test(name)) continue;
          const path = join(staging, `${source}-${name}`);
          pendingSnapshots.push(await captureSnapshot(join(directory, name), path));
          snapshots.push({ path, source });
        }
      } finally { await release(); }
    }
    const remote = await remoteSnapshots(logger.root, scope, staging, collection.sources.length, runId, reserveSource, pendingSnapshots);
    collection.sources.push(...remote.sources); collection.omissions.push(...remote.omissions); snapshots.push(...remote.snapshots);
    if (remote.omissions.length) collection.completeForRequestedScope = false;
    } finally { await releaseSnapshot(); }
    // 文件句柄保留已确认的长度，报告直接读取这些内容。
    const snapshotFiles = new Map(pendingSnapshots.map(snapshot => [snapshot.target, snapshot]));
    const reportBytes = incident ? 2 * 1024 * 1024 : REPORT_BYTES;
    if (collection.omissions.length) { collection.omittedEventCount = null; collection.omittedBytes = null; }
    const addOmission = (item) => {
      collection.completeForRequestedScope = false;
      collection.omittedEventCount = null; collection.omittedBytes = null;
      if (collection.omissions.length < 512) collection.omissions.push(item);
      else collection.omittedDetailCount = (collection.omittedDetailCount ?? 0) + 1;
    };
    const seen = new Set();
    const observed = new Set();
    let producerRangeCount = 0;
    let includedBytes = 0;
    async function* events() {
      for (const value of [incident?.triggerEvent, incident?.lastEvent]) {
        if (!value || seen.has(value.eventId)) continue;
        const trigger = sanitize(value);
        seen.add(trigger.eventId); includedBytes += Buffer.byteLength(JSON.stringify(trigger)) + 1;
        yield trigger;
      }
      for (let priority = 0; priority < 5; priority += 1) {
        for (const snapshot of snapshots) {
          signal?.throwIfAborted();
          for await (const record of jsonlRecords(snapshotFiles.get(snapshot.path))) {
            signal?.throwIfAborted();
            const { value } = record;
            if (record.error) {
              if (priority === 0) {
                addOmission({ ...record.error, source: snapshot.source });
              }
              continue;
            }
            if (!logger.validate(value)) {
              if (priority === 0) addOmission({ reason: "corruptLog", source: snapshot.source, offsetBytes: record.offsetBytes, lineNumber: record.lineNumber, validation: logger.validate.errors.slice(0, 8) });
              continue;
            }
            if (scope.operationId && value.context.operationId !== scope.operationId) continue;
            if (scope.from && Date.parse(value.timestamp) < Date.parse(scope.from) || scope.to && Date.parse(value.timestamp) > Date.parse(scope.to)) continue;
            const related = incident && (value.error?.incidentId === incident.incidentId
              || incident.context.operationId && value.context.operationId === incident.context.operationId
              || incident.context.jobId && value.context.jobId === incident.context.jobId);
            if (incident) {
              const instant = Date.parse(value.timestamp), first = Date.parse(incident.firstSeenAt), last = Date.parse(incident.lastSeenAt);
              const contextEvent = ["operation.started", "operation.finished", "operation.failed", "telemetry.summary"].includes(value.event)
                || value.error?.incidentId === incident.incidentId;
              const inWindow = instant >= first - 120000 && instant <= first + 30000
                || instant >= last - 120000 && instant <= last + 30000;
              if (!related && value.event !== "telemetry.summary" || !inWindow && !(related && contextEvent)) continue;
            }
            const key = `${snapshot.source}:${value.eventId}`;
            if (priority === 0) {
              const source = collection.sources[snapshot.source], number = value.writerSequence ?? value.sequence;
              source.readRecordCount = (source.readRecordCount ?? 0) + 1;
              if (!observed.has(key)) {
                if (observed.size < OBSERVED_EVENT_LIMIT) {
                  observed.add(key); if (source.readEventCount !== null) source.readEventCount += 1;
                } else if (source.readEventCount !== null) {
                  source.readEventCount = null;
                  addOmission({ reason: "sizeLimit", source: snapshot.source, field: "readEventCount", message: "去重统计达到容量限制，事件数量未知；readRecordCount 保留实际读取记录数量" });
                }
              }
              if (value.writerSequence !== undefined && source.sequenceKind !== "writerSequence") {
                source.sequenceKind = "writerSequence"; source.availableFirstSequence = null; source.availableLastSequence = null;
              }
              if (value.writerSequence !== undefined || source.sequenceKind !== "writerSequence") {
                source.sequenceKind ??= "producerSequence";
                source.availableFirstSequence = Math.min(source.availableFirstSequence ?? number, number);
                source.availableLastSequence = Math.max(source.availableLastSequence ?? 0, number);
              }
              const ranges = source.producerRanges ??= [];
              let range = ranges.find((range) => range.producerId === value.producerId);
              if (!range && producerRangeCount < PRODUCER_RANGE_LIMIT) {
                range = { producerId: value.producerId, fromSequence: value.sequence, toSequence: value.sequence }; ranges.push(range); producerRangeCount += 1;
              }
              if (range) {
                range.fromSequence = Math.min(range.fromSequence, value.sequence);
                range.toSequence = Math.max(range.toSequence, value.sequence);
              } else if (!source.producerRangesTruncated) {
                source.producerRangesTruncated = true;
                addOmission({ reason: "sizeLimit", source: snapshot.source, field: "producerRanges", message: "来源序号范围达到容量限制" });
              }
            }
            if (rank(value) !== priority || seen.has(value.eventId)) continue;
            const event = sanitize(value);
            const bytes = Buffer.byteLength(JSON.stringify(event)) + 1;
            if (includedBytes + bytes > reportBytes - 1024 * 1024) {
              collection.omittedEventCount = null; collection.omittedBytes = null;
              collection.omittedRecordCount = (collection.omittedRecordCount ?? 0) + 1;
              collection.omittedRecordBytes = (collection.omittedRecordBytes ?? 0) + bytes;
              collection.completeForRequestedScope = false; continue;
            }
            seen.add(value.eventId);
            includedBytes += bytes;
            yield event;
          }
        }
      }
      if (collection.omittedRecordCount) collection.omissions.push({ reason: "sizeLimit", unknownCountReason: "重复记录可能位于保留内容之外，省略事件数量与逻辑字节数未知" });
    }
    bundle.report.durationMs = Math.max(0, performance.now() - started);
    const filename = incident?.reportFile ?? `panoon-diagnostics-${Date.now()}-${bundle.report.reportId}.json`;
    if (basename(filename) !== filename) throw new Error("报告文件标识无效");
    const path = join(logger.root, "reports", filename);
    const temporary = join(staging, "report.json");
    const output = { ...bundle, events: Readable.from(events(), { objectMode: true }), collection };
    if (Buffer.byteLength(JSON.stringify({ bundle, uiContext: sanitize(uiContext), collection })) > 512 * 1024) throw new Error("报告固定信息超过 512 KiB");
    await pipeline(new JsonStreamStringify({ bundle: output, uiContext: sanitize(uiContext) }), createWriteStream(temporary, { mode: 0o600 }), ...(signal ? [{ signal }] : []));
    const file = await open(temporary, "r+");
    try { await file.sync(); } finally { await file.close(); }
    if ((await stat(temporary)).size > reportBytes) throw new Error("报告超过容量限制");
    const result = { reportId: bundle.report.reportId, filename, revision: bundle.report.revision, generatedAt: bundle.generatedAt,
      incidentId: incident?.incidentId ?? null, completeForRequestedScope: collection.completeForRequestedScope };
    const releaseReport = await reportLock(join(logger.root, "retention.guard"), signal);
    try {
    await prepareReport(logger.root, path, (await stat(temporary)).size);
    await rename(temporary, path);
    await atomicJson(join(logger.root, "reports", `${result.reportId}.index`), result);
    } finally { await releaseReport(); }
    if (incident) {
      const release = await reportLock(join(logger.root, "incidents.guard"), signal);
      try {
        const updated = await readState(join(logger.root, "incidents", `${incident.incidentId}.json`));
        await atomicJson(join(logger.root, "incidents", `${incident.incidentId}.json`), { ...updated,
          revision: result.revision, state: "ready", reportFile: filename, exportError: null,
          archivedEventId: incident.lastEventId, lastGeneratedAtMillis: Date.now() });
      } finally { await release(); }
    }
    return { ...result, path };
  } finally {
    for (const snapshot of pendingSnapshots) await snapshot.file.close();
    await rm(staging, { recursive: true, force: true }); if (releaseIncident) await releaseIncident(); if (releaseSlot) await releaseSlot();
  }
}

export async function listReports(root, offset = 0, limit = 25) {
  const records = [];
  for (const name of await readdir(join(root, "reports"))) if (name.endsWith(".index")) {
    const record = await readState(join(root, "reports", name));
    try { const file = await open(await reportPath(root, record.reportId), "r"); await file.close(); records.push({ ...record, hasReport: true, state: "ready" }); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  for (const name of await readdir(join(root, "incidents"))) if (name.endsWith(".json")) {
    const incident = await readState(join(root, "incidents", name));
    const record = records.find((item) => item.reportId === incident.reportId);
    if (record) Object.assign(record, { state: incident.state, exportError: incident.exportError });
    else if (["pending", "collecting", "failed"].includes(incident.state)) records.push({ reportId: incident.reportId, incidentId: incident.incidentId,
      revision: incident.revision, generatedAt: incident.lastSeenAt, state: incident.state, exportError: incident.exportError,
      hasReport: false, completeForRequestedScope: false });
  }
  records.sort((a, b) => b.generatedAt.localeCompare(a.generatedAt));
  return { total: records.length, reports: records.slice(offset, offset + Math.min(limit, 100)) };
}

export async function reportPath(root, id) {
  if (!UUID.test(id)) throw new Error("reportId 必须为 UUID");
  const record = await readState(join(root, "reports", `${id}.index`));
  if (basename(record.filename) !== record.filename) throw new Error("报告文件标识无效");
  if (record.legacyRoot) {
    const registry = await readState(join(root, "legacy-sources.json"));
    const directory = await realpath(record.legacyRoot);
    if (!Array.isArray(registry) || !registry.includes(directory)) throw new Error("历史诊断目录尚未登记");
    const path = await realpath(join(directory, record.filename));
    if (dirname(path) !== directory) throw new Error("历史诊断读取范围无效");
    return path;
  }
  return join(root, "reports", record.filename);
}
