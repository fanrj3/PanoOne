import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { sanitizeAreaJobInput } from "./snapshot.js";
import { AREA_REGION_PLANNER_VERSION } from "./request.js";
import { jsonLineValues } from "../util/json-streams.js";
import { getLogger } from "../observability/logger.js";
import { getContext } from "../observability/context.js";
import { sampleResultsFromObservations } from "./gsv-collector.js";

// A probe's journal key comes from the GSV collector.
export { areaProbeKey } from "./gsv-collector.js";

export const AREA_JOB_JOURNAL_VERSION = 1;
export const AREA_JOB_GEOMETRY_JOURNAL_VERSION = 2;
export const AREA_JOB_COLLECTION_JOURNAL_VERSION = 3;

export function areaJobJournalPath(outputDir, jobId) {
  const directory = String(outputDir ?? "").trim();
  return directory ? join(directory, ".panoon-area", `${jobId}.ndjson`) : "";
}

// 保存第一次写入错误，由采集程序终止当前任务并报告原因。
export async function createAreaJobJournalWriter(path, planIdentity = null, loadedJournal = null) {
  const logger = getLogger();
  const context = getContext();
  if (planIdentity && path && existsSync(path) && !loadedJournal) await loadAreaJobJournal(path, planIdentity);
  const pending = [];
  let initialized = !path || existsSync(path) && statSync(path).size > 0;
  let committedBytes = path && existsSync(path) ? statSync(path).size : 0;
  let failure = null;
  const recordFailure = (error) => {
    if (failure) return;
    failure = Object.freeze(Object.defineProperty({
      message: String(error?.message ?? error),
      code: String(error?.code ?? ""),
    }, "cause", { value: error }));
    void logger.recordEvent("warn", "file.write.failed", "区域 journal 写入失败", { fileKind: "area-journal", pathHint: path }, context, error, "AREA_JOURNAL_WRITE_FAILED");
    pending.length = 0;
  };
  const writer = {
    append(entry) {
      if (!path || failure) return false;
      pending.push(JSON.stringify(entry));
      if (pending.length >= 100) writer.flush();
      return failure === null;
    },
    flush() {
      if (!path || failure || !pending.length) return failure === null;
      const started = performance.now();
      try {
        const records = [];
        if (!initialized) {
          records.push(JSON.stringify({ type: "header",
            version: planIdentity?.collectionPlanFingerprint ? AREA_JOB_COLLECTION_JOURNAL_VERSION
              : planIdentity?.plannerVersion === AREA_REGION_PLANNER_VERSION ? AREA_JOB_GEOMETRY_JOURNAL_VERSION : AREA_JOB_JOURNAL_VERSION,
            ...(planIdentity ? { plannerVersion: planIdentity.plannerVersion, geometryFingerprint: planIdentity.geometryFingerprint } : {}),
            ...(planIdentity?.collectionPlanFingerprint ? { collectionPlannerVersion: planIdentity.collectionPlannerVersion,
              collectionPlanFingerprint: planIdentity.collectionPlanFingerprint } : {}),
          }));
        }
        records.push(...pending);
        mkdirSync(dirname(path), { recursive: true });
        const content = `${records.join("\n")}\n`;
        appendFileSync(path, content, { encoding: "utf8", flush: true });
        void logger.recordEvent("info", "file.write.finished", "区域 journal 写入完成", { fileKind: "area-journal", pathHint: path,
          bytesWritten: Buffer.byteLength(content), recordCount: pending.length, durationMs: performance.now() - started }, context);
        committedBytes = statSync(path).size;
        initialized = true;
        pending.length = 0;
        return true;
      } catch (error) {
        recordFailure(error);
        return false;
      }
    },
    error() {
      return failure;
    },
    get failed() {
      return failure !== null;
    },
    get committedBytes() {
      return committedBytes;
    },
  };
  return writer;
}

export async function loadAreaJobJournal(path, expectedIdentity = null, options = {}) {
  return getLogger().operation("journal.read", {}, async () => {
    const started = performance.now();
    const result = await readAreaJobJournal(path, expectedIdentity, options);
    await getLogger().recordEvent("info", "file.read.finished", "区域 journal 读取完成", { fileKind: "area-journal", pathHint: path,
      bytesRead: result.journalBytes, recordCount: result.successResults.length, durationMs: performance.now() - started });
    return result;
  });
}

async function readAreaJobJournal(path, expectedIdentity = null, options = {}) {
  const successByPanoId = new Map();
  const completedProbeKeys = new Set();
  const completedProbeObservations = new Map();
  let requestAttempts = 0;
  if (!path || !existsSync(path)) {
    if (options.required) throw new Error(`已有采集进度的 journal 文件缺失：${path}`);
    return { successResults: [], completedProbeKeys, completedProbeObservations, requestAttempts, journalBytes: 0 };
  }
  const size = statSync(path).size;
  const journalBytes = options.committedBytes ?? size;
  if (!Number.isSafeInteger(journalBytes) || journalBytes < 0 || journalBytes > size) {
    throw new Error(`journal 已确认长度与文件大小不一致：${path}`);
  }
  if (journalBytes > 0) {
    const descriptor = openSync(path, "r");
    try {
      const delimiter = Buffer.alloc(1);
      if (readSync(descriptor, delimiter, 0, 1, journalBytes - 1) !== 1 || delimiter[0] !== 10) {
        throw new Error(`journal 已确认范围末尾缺少换行符：${path}`);
      }
    } finally {
      closeSync(descriptor);
    }
  }
  let header = null;
  let lastReportedAt = 0;
  let checkedBytes = 0;
  if (journalBytes > 0) {
    for await (const { value: record } of jsonLineValues(path, { end: journalBytes - 1,
      onBytes: (bytes) => { checkedBytes = bytes; } })) {
      if (record?.type === "header") {
        if (header || ![AREA_JOB_JOURNAL_VERSION, AREA_JOB_GEOMETRY_JOURNAL_VERSION, AREA_JOB_COLLECTION_JOURNAL_VERSION].includes(record.version)) {
          throw new Error(`区域 journal 的规划版本记录无效：${path}`);
        }
        header = record;
        validateJournalIdentity(header, expectedIdentity);
      } else if (!header) {
        throw new Error(`区域 journal 缺少版本记录：${path}`);
      } else if (record?.type === "result" && typeof record.item?.panoId === "string") {
        successByPanoId.set(record.item.panoId, record.item);
      } else if (["probe", "probe-failed"].includes(record?.type) && typeof record.key === "string") {
        requestAttempts += record.observation?.requestAttempts ?? 0;
        if (record.type === "probe") {
          completedProbeKeys.add(record.key);
          if (record.observation) completedProbeObservations.set(record.key, record.observation);
        }
      } else {
        throw new Error(`区域 journal 包含无效记录：${path}`);
      }
      if (Date.now() - lastReportedAt >= 250) {
        lastReportedAt = Date.now();
        options.onProgress?.({ records: successByPanoId.size, probes: completedProbeKeys.size, checkedBytes });
      }
    }
  }
  if (journalBytes > 0 && !header) throw new Error(`区域 journal 缺少版本记录：${path}`);
  return { successResults: [...successByPanoId.values()], completedProbeKeys, completedProbeObservations, requestAttempts, journalBytes,
    ...(header?.plannerVersion ? { plannerVersion: header.plannerVersion, geometryFingerprint: header.geometryFingerprint } : {}),
    ...(header?.collectionPlanFingerprint ? { collectionPlannerVersion: header.collectionPlannerVersion,
      collectionPlanFingerprint: header.collectionPlanFingerprint } : {}),
  };
}

function validateJournalIdentity(header, expectedIdentity) {
  if (expectedIdentity) {
    const requiresIdentity = expectedIdentity.plannerVersion === AREA_REGION_PLANNER_VERSION;
    if (requiresIdentity && (!header?.plannerVersion || ![AREA_JOB_GEOMETRY_JOURNAL_VERSION, AREA_JOB_COLLECTION_JOURNAL_VERSION].includes(header.version))
      || header?.plannerVersion && (header.plannerVersion !== expectedIdentity.plannerVersion
        || header.geometryFingerprint !== expectedIdentity.geometryFingerprint)) {
      throw new Error("区域 journal 与当前几何或规划版本不一致，无法恢复。");
    }
    if ((expectedIdentity.collectionPlanFingerprint || header.version === AREA_JOB_COLLECTION_JOURNAL_VERSION)
      && (header.version !== AREA_JOB_COLLECTION_JOURNAL_VERSION
        || header.collectionPlannerVersion !== expectedIdentity.collectionPlannerVersion
        || header.collectionPlanFingerprint !== expectedIdentity.collectionPlanFingerprint)) {
      throw new Error("journal 与当前采集参数或几何范围不一致，无法恢复。");
    }
  }
}

export function areaJobResultFromJournal(job, journal, timestamp) {
  return {
    successResults: journal.successResults,
    errorResults: [],
    checkedLocations: journal.completedProbeKeys.size,
    downloadTime: timestamp,
    durationMillis: Math.max(0, timestamp - (job.snapshot.startedAtMillis ?? timestamp)),
    input: { ...sanitizeAreaJobInput(job.request), ...(job.request.regionGeometry ? { regionGeometry: job.request.regionGeometry } : {}) },
    uniquePanoIds: journal.successResults.map((item) => item.panoId),
    coverage: job.snapshot.coverage,
    filters: job.request.filters ?? {},
    jobId: job.jobId,
    state: job.snapshot.state,
    ...(job.request.collectionMode ? { sampleResults: sampleResultsFromObservations(journal.completedProbeObservations), requestAttempts: journal.requestAttempts ?? 0 } : {}),
  };
}

export async function loadAreaJobJournalForRequest(path, identity, options = {}) {
  return loadAreaJobJournal(path, identity, typeof options === "function" ? { onProgress: options } : options);
}

export const AREA_JOURNAL_PAGE_BYTES = 4 * 1024 * 1024;

// One page of the committed journal for a collector that reads it back through the
// task checkpoint (kernel.checkpoint.list, M5): whole lines from byte offset `after`
// up to `end`, without the header line. `next` is the offset to continue from, or
// null once the page reaches `end`.
export function readAreaJobJournalPage(path, { after = null, end, maxBytes = AREA_JOURNAL_PAGE_BYTES } = {}) {
  const start = after === null || after === undefined ? 0 : Number(after);
  if (!Number.isSafeInteger(end) || end < 0 || !Number.isSafeInteger(start) || start < 0 || start > end
    || after !== null && after !== undefined && String(start) !== String(after)) {
    throw new Error("journal 读取位置无效。");
  }
  if (!path || start === end) return { entries: [], next: null };
  const descriptor = openSync(path, "r");
  try {
    let length = Math.min(maxBytes, end - start);
    for (;;) {
      const buffer = Buffer.alloc(length);
      const read = readSync(descriptor, buffer, 0, length, start);
      const newline = buffer.lastIndexOf(10, read - 1);
      if (newline < 0) {
        if (start + length >= end) throw new Error(`journal 已确认范围末尾缺少换行符：${path}`);
        length = Math.min(length * 2, end - start);
        continue;
      }
      const entries = [];
      for (const line of buffer.toString("utf8", 0, newline).split("\n")) {
        if (!line) continue;
        const entry = JSON.parse(line);
        if (entry?.type !== "header") entries.push(entry);
      }
      const next = start + newline + 1;
      return { entries, next: next < end ? String(next) : null };
    }
  } finally {
    closeSync(descriptor);
  }
}
