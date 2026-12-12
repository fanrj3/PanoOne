import { z } from "zod";
import { allowedRoots } from "../config.mjs";
import { getMetadataJob, metadataRequest } from "../service.mjs";
import { fail, validateUserPath } from "../util.mjs";
import { runTool, textResult } from "./common.mjs";

const point = z.object({ lat: z.number(), lng: z.number() }).passthrough();

const input = z.object({
  polygon: z.array(point).optional().describe("多边形顶点；与 region、boundsCoordinates 三选一。"),
  region: z.record(z.string(), z.unknown()).optional().describe("GeoJSON geometry；与 polygon、boundsCoordinates 三选一。"),
  boundsCoordinates: z.array(point).optional().describe("边界点；与 polygon、region 三选一。"),
  outputDir: z.string().describe("绝对输出目录；结果 JSON 写入该目录，可复用同一目录继续（断点续跑）。"),
  accessToken: z.string().max(4096).optional().describe("Mapillary access token。省略时使用 MCP 环境变量或本机控制器保存的令牌。"),
  workers: z.number().int().min(1).max(32).optional().describe("并发抓取线程数，默认 8。"),
  timeoutSecs: z.number().int().min(5).max(300).optional().describe("单请求超时秒数，默认 30。"),
  retries: z.number().int().min(1).max(10).optional().describe("单请求重试次数，默认 3。"),
  proxyUrl: z.string().max(2048).nullable().optional().describe("HTTP(S) 出站代理；省略继承服务配置，null 显式直连。"),
  noProxy: z.string().max(8192).optional().describe("逗号分隔的直连主机列表。"),
  waitSeconds: z.number().min(0).max(600).optional().describe("等待任务完成的最长秒数；0 表示立即返回 jobId。默认 30。"),
}).strict();

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

function normalizeRegion(args) {
  const sources = [args.polygon, args.region, args.boundsCoordinates].filter((value) => value !== undefined);
  if (sources.length !== 1) fail("polygon、region、boundsCoordinates 必须且只能提供一个。", "INVALID_INPUT");
  if (args.polygon) {
    if (args.polygon.length < 3) fail("polygon 至少需要 3 个点。", "INVALID_INPUT");
    return { boundsCoordinates: args.polygon.map((item) => ({ lat: Number(item.lat), lng: Number(item.lng) })) };
  }
  if (args.boundsCoordinates) {
    if (args.boundsCoordinates.length < 3) fail("boundsCoordinates 至少需要 3 个点。", "INVALID_INPUT");
    return { boundsCoordinates: args.boundsCoordinates.map((item) => ({ lat: Number(item.lat), lng: Number(item.lng) })) };
  }
  return { regionGeometry: args.region };
}

async function waitForScan(jobId, seconds, signal) {
  const deadline = Date.now() + Math.max(0, seconds) * 1000;
  let snapshot = await metadataRequest(undefined, `jobs/${encodeURIComponent(jobId)}`, { signal });
  while (!TERMINAL.has(snapshot.state) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    snapshot = await metadataRequest(undefined, `jobs/${encodeURIComponent(jobId)}`, { signal });
  }
  return snapshot;
}

export const mapillaryStatusTool = {
  name: "panoon_scan_status",
  config: {
    title: "Mapillary 扫描状态",
    description: "查询 panoon_mapillary_scan 任务的状态、进度和最终结果；只读。",
    inputSchema: z.object({ jobId: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  handler: (args, ctx) => runTool("panoon_scan_status", args, ctx, async () => {
    const id = String(args.jobId || "").trim();
    if (!id) fail("jobId 不能为空。", "INVALID_INPUT");
    const job = await getMetadataJob(id, ctx.mcpReq.signal);
    return textResult({ jobId: job.jobId, state: job.state, action: job.action, progress: job.progress || {},
      ...(job.result ? { result: job.result } : {}), ...(job.error ? { error: job.error } : {}) });
  }),
};

export const mapillaryScanTool = {
  name: "panoon_mapillary_scan",
  config: {
    title: "采集 Mapillary 元信息",
    description: "按多边形、GeoJSON 或边界采集 Mapillary 元信息。返回 jobId、记录数、结果 JSON 路径和 ID 预览。使用同一 outputDir 和区域可续跑。令牌可通过本机控制器、accessToken 参数或 MAPILLARY_ACCESS_TOKEN 配置。",
    inputSchema: input,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  handler: (args, ctx) => runTool("panoon_mapillary_scan", args, ctx, async () => {
    const token = String(args.accessToken || process.env.MAPILLARY_ACCESS_TOKEN || "").trim();
    const outputDir = validateUserPath(args.outputDir, { roots: allowedRoots, mustBeAbsolute: true });
    const region = normalizeRegion(args);
    const body = {
      provider: "mapillary",
      ...(token && { accessToken: token }),
      outputDir,
      workers: args.workers ?? 8,
      timeoutSecs: args.timeoutSecs ?? 30,
      retries: args.retries ?? 3,
      ...region,
      ...(args.proxyUrl !== undefined ? { proxyUrl: args.proxyUrl } : {}),
      ...(args.noProxy !== undefined ? { noProxy: args.noProxy } : {}),
    };
    const task = await metadataRequest(undefined, "mapillary-scan", { method: "POST", body, signal: ctx.mcpReq.signal });
    const waitSeconds = args.waitSeconds ?? 30;
    const snapshot = waitSeconds > 0 ? await waitForScan(task.jobId, waitSeconds, ctx.mcpReq.signal) : task;
    if (snapshot.state === "failed") {
      fail(snapshot.error?.message || "Mapillary 采集失败。", "UPSTREAM_ERROR", 502, { data: { jobId: task.jobId } });
    }
    const result = snapshot.result && typeof snapshot.result === "object" ? snapshot.result : null;
    return textResult({
      jobId: task.jobId,
      state: snapshot.state,
      timedOut: !TERMINAL.has(snapshot.state),
      ...(result ? {
        count: Number(result.count || 0),
        path: String(result.path || ""),
        previewIds: Array.isArray(result.previewIds) ? result.previewIds : [],
        previewTruncated: Boolean(result.previewTruncated),
      } : {}),
      ...(snapshot.progress ? { progress: snapshot.progress } : {}),
    });
  }),
};
