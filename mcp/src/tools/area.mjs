import { writeFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { MAX_PREVIEW_IDS, allowedRoots, proxyRequestOptions } from "../config.mjs";
import { cancelAreaJob, createAreaJob, getAreaResult, getAreaSnapshot, getMetadataJob } from "../service.mjs";
import { AppError, clampInt, fail, isPlainObject, requireString, validateUserPath } from "../util.mjs";
import { areaSummary, progressReporter, requireJobId, runTool, textResult } from "./common.mjs";

const point = z.object({ lat: z.number(), lng: z.number() }).passthrough();
const region = z.record(z.string(), z.unknown());
const input = z.object({
  polygon: z.array(point).optional(),
  region: region.optional(),
  boundsCoordinates: z.array(point).optional(),
  collectionMode: z.enum(["tile", "sample"]).optional(),
  collectionPlannerVersion: z.enum(["gsv-collection-units-v1", "gsv-collection-units-v2"]).optional()
    .describe("与 collectionMode 一起使用时必须显式提供；默认按 v2（query-unit 边界）发送。"),
  samplingIntervalMeters: z.number().int().min(10).max(5000).optional(),
  radiusMultiplier: z.number().min(0.5).max(2).optional(),
  includeHistory: z.boolean().optional(),
  includeAdjacent: z.boolean().optional(),
  seedPoints: z.array(point).optional(),
  strategy: z.string().optional(),
  crawlingDistanceMeters: z.number().positive().optional(),
  legacyRequestIntervalMs: z.number().int().positive().optional(),
  proxyUrl: z.string().max(2048).nullable().optional().describe("HTTP(S) 出站代理；省略继承 MCP/服务代理，null 或空串显式直连。"),
  noProxy: z.string().max(8192).optional().describe("逗号分隔的直连主机列表；省略继承 NO_PROXY。控制服务回环请求始终直连。"),
  filters: z.record(z.string(), z.unknown()).optional(),
  outputDir: z.string().optional(),
  collectionRequestId: z.string().optional(),
  collectionRequestCreatedAtMillis: z.number().int().optional(),
  waitSeconds: z.number().min(0).max(600).optional(),
}).passthrough();

const summaryOut = z.object({
  jobId: z.string(), state: z.string(), stage: z.string().optional(),
  checkedLocations: z.number(), totalLocations: z.number(), uniquePanoIds: z.number(),
  errorCount: z.number(), elapsedMillis: z.number(), executionId: z.string().optional(),
  revision: z.number().optional(), progress: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

const resultOut = z.object({
  jobId: z.string(), checkedLocations: z.number(), successResults: z.number(), errorResults: z.number(),
  uniquePanoIds: z.number(), previewPanoIds: z.array(z.string()), previewPanoIdsAvailable: z.boolean(),
  countsExact: z.boolean(), truncated: z.boolean(), panoIds: z.array(z.string()),
  savedPath: z.string(), cursor: z.string().optional(), nextCursor: z.string().optional(),
}).passthrough();

function uuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

const areaRequests = new Map();

export function rememberAreaRequest(jobId, body, retried = false) {
  if (areaRequests.size >= 50) areaRequests.delete(areaRequests.keys().next().value);
  areaRequests.set(jobId, { body, retried });
}

export async function retryAreaRequest(jobId, signal) {
  const entry = areaRequests.get(jobId);
  if (!entry || entry.retried) return null;
  entry.retried = true;
  const created = await createAreaJob(entry.body, signal);
  const snapshot = created?.snapshot || created;
  if (snapshot?.jobId) rememberAreaRequest(snapshot.jobId, entry.body, true);
  return snapshot;
}

function normalizeArgs(args) {
  const sources = [args.polygon, args.region, args.boundsCoordinates].filter((v) => v !== undefined);
  if (sources.length !== 1) fail("polygon、region、boundsCoordinates 必须且只能提供一个。", "INVALID_INPUT");
  const body = {};
  if (args.polygon) {
    if (args.polygon.length < 3) fail("polygon 至少需要 3 个点。", "INVALID_INPUT");
    body.boundsCoordinates = args.polygon.map((p) => ({ lat: Number(p.lat), lng: Number(p.lng) }));
  } else if (args.boundsCoordinates) {
    body.boundsCoordinates = args.boundsCoordinates.map((p) => ({ lat: Number(p.lat), lng: Number(p.lng) }));
  } else {
    body.regionGeometry = args.region;
  }
  if (args.collectionMode) {
    body.collectionMode = args.collectionMode;
    body.collectionPlannerVersion = args.collectionPlannerVersion ?? "gsv-collection-units-v2";
  } else if (args.collectionPlannerVersion) {
    fail("collectionPlannerVersion 需要同时提供 collectionMode。", "INVALID_INPUT");
  }
  const collectionDependent = [args.samplingIntervalMeters, args.radiusMultiplier, args.seedPoints, args.includeHistory, args.includeAdjacent].some((v) => v !== undefined);
  if (collectionDependent && !args.collectionMode) fail("samplingIntervalMeters/radiusMultiplier/seedPoints/includeHistory/includeAdjacent 需要同时提供 collectionMode。", "INVALID_INPUT");
  if (args.collectionMode === "tile") {
    if (args.seedPoints) fail("collectionMode=tile 不支持 seedPoints。", "INVALID_INPUT");
    if (args.includeHistory === true || args.includeAdjacent === true) fail("collectionMode=tile 不支持 includeHistory/includeAdjacent。", "INVALID_INPUT");
  }
  if (args.filters && isPlainObject(args.filters) && args.filters.includeOutOfBounds === true && args.collectionMode) {
    fail("filters.includeOutOfBounds 仅适用于 legacy metadata 路径。", "INVALID_INPUT");
  }
  if (args.samplingIntervalMeters !== undefined) body.samplingIntervalMeters = args.samplingIntervalMeters;
  if (args.radiusMultiplier !== undefined) body.radiusMultiplier = args.radiusMultiplier;
  if (args.includeHistory !== undefined) body.includeHistory = args.includeHistory;
  if (args.includeAdjacent !== undefined) body.includeAdjacent = args.includeAdjacent;
  if (args.seedPoints) body.seedPoints = args.seedPoints;
  if (args.strategy) body.strategy = args.strategy;
  if (args.crawlingDistanceMeters !== undefined) body.crawlingDistanceMeters = args.crawlingDistanceMeters;
  if (args.filters) body.filters = args.filters;
  if (args.outputDir) body.outputDir = validateUserPath(args.outputDir, { roots: allowedRoots, mustBeAbsolute: allowedRoots.length > 0 });
  if (args.collectionRequestId) {
    if (!uuid(args.collectionRequestId)) fail("collectionRequestId 必须为 UUID。", "INVALID_INPUT");
    body.collectionRequestId = args.collectionRequestId;
    body.collectionRequestCreatedAtMillis = Number.isSafeInteger(args.collectionRequestCreatedAtMillis) ? args.collectionRequestCreatedAtMillis : Date.now();
  }
  if (args.legacyRequestIntervalMs !== undefined) body.options = { ...(body.options || {}), legacyRequestIntervalMs: args.legacyRequestIntervalMs };
  const network = proxyRequestOptions(args);
  if (Object.keys(network.options).length) body.options = { ...body.options, ...network.options };
  return body;
}

export const areaScanTool = {
  name: "panoon_area_scan",
  config: {
    title: "扫描街景区域",
    description: "创建区域采集任务（area-scan），返回 jobId；用 panoon_wait/panoon_area_result 获取结果。支持 polygon、GeoJSON region/bbox、collectionMode、filters 和 proxyUrl。代理省略时继承配置，null 为直连；可先调用 panoon_network_status 检查出站网络。",
    inputSchema: input,
    outputSchema: summaryOut,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  handler: (args, ctx) => runTool("panoon_area_scan", args, ctx, async () => {
    const body = normalizeArgs(args);
    const created = await createAreaJob(body, ctx.mcpReq.signal);
    const snapshot = created?.snapshot || created;
    if (snapshot?.jobId) rememberAreaRequest(snapshot.jobId, body);
    return textResult({ ...areaSummary(snapshot), waitSeconds: args.waitSeconds ?? 0 });
  }),
};

export const areaStatusTool = {
  name: "panoon_area_status",
  config: {
    title: "区域任务状态",
    description: "查询 area-scan 任务快照；只读。",
    inputSchema: z.object({ jobId: z.string(), waitSeconds: z.number().min(0).max(600).optional() }),
    outputSchema: summaryOut,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  handler: (args, ctx) => runTool("panoon_area_status", args, ctx, async () => {
    const id = requireJobId(args.jobId);
    try {
      const snapshot = await getAreaSnapshot(id, ctx.mcpReq.signal);
      return textResult(areaSummary(snapshot));
    } catch (error) {
      if (error?.status !== 404) throw error;
      const job = await getMetadataJob(id, ctx.mcpReq.signal);
      return textResult({ kind: "scan", jobId: job.jobId, state: job.state, progress: job.progress || {},
        ...(job.result ? { result: job.result } : {}), ...(job.error ? { error: job.error } : {}) });
    }
  }),
};

export const areaResultTool = {
  name: "panoon_area_result",
  config: {
    title: "区域任务结果",
    description: "读取 area-scan 结果。preview 返回计数与 PanoID 前缀；ids 分页返回 ID；savePath 保存完整 /result JSON。",
    inputSchema: z.object({
      jobId: z.string(),
      view: z.enum(["preview", "ids"]).optional(),
      cursor: z.string().optional(),
      limit: z.number().int().min(0).max(5000).optional(),
      maxIds: z.number().int().min(0).max(100000).optional(),
      savePath: z.string().optional(),
    }).passthrough(),
    outputSchema: resultOut,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  handler: (args, ctx) => runTool("panoon_area_result", args, ctx, async () => {
    const id = requireJobId(args.jobId);
    const view = args.view || "preview";
    if (args.limit !== undefined && args.maxIds !== undefined && args.limit !== args.maxIds) fail("limit 与 maxIds 只能提供相同值（maxIds 为旧别名）。", "INVALID_INPUT");
    const requested = args.limit ?? args.maxIds ?? 2000;
    const page = clampInt(requested, 2000, 0, MAX_PREVIEW_IDS);
    const truncatedRequest = Number(requested) > MAX_PREVIEW_IDS;
    let preview = null;
    try {
      preview = await getAreaResult(id, { view: "preview", signal: ctx.mcpReq.signal });
    } catch {
      preview = null;
    }
    const full = await getAreaResult(id, { view: "full", signal: ctx.mcpReq.signal });
    const ids = Array.isArray(full?.uniquePanoIds) ? full.uniquePanoIds.map(String) : [];
    let savedPath = "";
    if (args.savePath) {
      const target = validateUserPath(args.savePath, { roots: allowedRoots, mustBeAbsolute: allowedRoots.length > 0 });
      const temp = join(dirname(target), `.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
      await writeFile(temp, JSON.stringify(full, null, 1), "utf8");
      await rename(temp, target);
      savedPath = target;
    }
    const offset = args.cursor ? Number(Buffer.from(args.cursor, "base64url").toString("utf8")) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0) fail("cursor 无效。", "INVALID_INPUT");
    const panoIds = view === "ids" ? ids.slice(offset, offset + page) : [];
    const nextOffset = view === "ids" && offset + page < ids.length ? offset + page : null;
    const uniquePanoIds = ids.length || Number(preview?.uniquePanoIdCount || 0);
    const previewPanoIds = ids.slice(0, Math.min(page, ids.length));
    const result = {
      jobId: id,
      executionId: full?.executionId || "",
      revision: Number(full?.revision || 0),
      checkedLocations: Number(full?.checkedLocations || preview?.checkedLocations || 0),
      successResults: Number(preview?.successCount ?? full?.successResults?.length ?? 0),
      errorResults: Number(preview?.errorCount ?? full?.errorResults?.length ?? 0),
      uniquePanoIds,
      previewPanoIds,
      previewPanoIdsAvailable: ids.length > 0 || page === 0,
      countsExact: true,
      truncated: truncatedRequest || (view === "preview" && page < ids.length),
      panoIds,
      ...(args.cursor ? { cursor: args.cursor } : {}),
      ...(nextOffset !== null ? { nextCursor: Buffer.from(String(nextOffset)).toString("base64url") } : {}),
      previewResults: Array.isArray(preview?.successResults) ? preview.successResults.slice(0, 50) : [],
      errorPreview: Array.isArray(preview?.errorResults) ? preview.errorResults.slice(0, 20) : [],
      savedPath,
    };
    return textResult(result);
  }),
};

export const areaCancelTool = {
  name: "panoon_area_cancel",
  config: {
    title: "取消区域任务",
    description: "取消 area-scan 任务；不可逆，但不会删除已保存结果。",
    inputSchema: z.object({ jobId: z.string() }),
    outputSchema: z.object({ jobId: z.string(), state: z.string().optional(), accepted: z.boolean() }).passthrough(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  handler: (args, ctx) => runTool("panoon_area_cancel", args, ctx, async () => {
    const id = requireJobId(args.jobId);
    const snapshot = await cancelAreaJob(id, ctx.mcpReq.signal);
    return textResult({ ...(snapshot || {}), jobId: snapshot?.jobId || id, accepted: true });
  }),
};
