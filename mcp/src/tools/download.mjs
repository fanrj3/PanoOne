import { existsSync } from "node:fs";
import { readdir, statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { join } from "node:path";
import { z } from "zod";
import { MAX_MAPILLARY_IMAGES, MAX_PANOIDS, allowedRoots, isLoopbackUrl, proxyRequestOptions } from "../config.mjs";
import { controllerBase, createDistributedJob, fetchLocalMapillaryMetadata, fetchMapillaryMetadata, getAreaResult, getVersion, listWorkers, startLocalWorker } from "../service.mjs";
import { fail, requireString, validateUserPath } from "../util.mjs";
import { readDownloadInput } from "../download-input.mjs";
import { jobSummary, runTool, textResult } from "./common.mjs";
import { downloadToolMetadata } from "../tool-metadata.mjs";

const input = z.object({
  panoids: z.array(z.string()).optional(),
  sourceJobId: z.string().optional(),
  inputPath: z.string().optional().describe("project_prepare_download 返回的本机 inputPath；Google 每行一个 ID，Mapillary 原生 JSON 元信息数组。与 panoids/sourceJobId 三选一。"),
  outputDir: z.string(),
  name: z.string().optional(),
  provider: z.enum(["google", "mapillary"]).optional(),
  imageSize: z.string().optional(),
  zoom: z.number().int().min(1).max(5).optional(),
  jpegQuality: z.number().int().min(1).max(100).optional(),
  namingTemplate: z.string().optional().describe("Mapillary：支持 {provider}/{source_id}/{panoid}/{lat}/{lon}/{year}/{month}/{heading}/{zoom}；含 / 时表示相对 outputDir 的路径，不含 / 时自动放在 images/mapillary/<size>-<w>x<h>-q<q>/ 下。不要重复写该前缀。"),
  accessToken: z.string().max(4096).optional().describe("Mapillary access token；省略时读取 MAPILLARY_ACCESS_TOKEN。"),
  skipExisting: z.boolean().optional().describe("Mapillary：无路径模板时按文件名中的影像 ID 预检并跳过已存在项；含路径的模板不做 ID 预检，交给任务输出路径判断，避免误跳。取消后重跑可只补未完成项。"),
  allowInsufficientSpace: z.boolean().optional().describe("磁盘剩余空间不足时仍提交；默认拒绝并返回估算体积。"),
  serverUrl: z.string().optional(),
  pairingCode: z.string().optional(),
  proxyUrl: z.string().max(2048).nullable().optional().describe("HTTP(S) 影像出站代理；null/空串直连。本机 controller 省略时继承 MCP 环境；远端 Worker 不继承本机代理。"),
  noProxy: z.string().max(8192).optional().describe("影像请求的直连主机列表，省略继承 NO_PROXY；控制服务请求始终直连。"),
  waitSeconds: z.number().min(0).max(600).optional(),
}).passthrough();

const output = z.object({
  jobId: z.string(), kind: z.literal("download").optional(), name: z.string().optional(), state: z.string(),
  total: z.number(), completed: z.number(), failed: z.number(), skippedExisting: z.number(),
  percent: z.number(), outputDir: z.string(), serviceUrl: z.string().optional(),
}).passthrough();

export { downloadToolMetadata };

export async function resolvePanoids(args, ctx, token) {
  const sourceCount = [args.panoids, args.sourceJobId, args.inputPath].filter((v) => v !== undefined).length;
  if (sourceCount !== 1) fail("panoids、sourceJobId、inputPath 必须且只能提供一个。", "INVALID_INPUT");
  if (args.inputPath) return (await readDownloadInput(args.inputPath, args.provider || "google", ctx.mcpReq.signal)).panoids;
  if (args.sourceJobId) {
    const result = await getAreaResult(requireString(args.sourceJobId, "sourceJobId"), { view: "full", signal: ctx.mcpReq.signal });
    const ids = Array.isArray(result?.uniquePanoIds) ? result.uniquePanoIds.map(String) : [];
    if (!ids.length) fail("sourceJobId 对应区域结果没有 PanoID。", "OUTPUT_NOT_AVAILABLE");
    return ids;
  }
  return (args.panoids || []).map(String);
}

async function existingMapillaryIds(outputDir, ids) {
  const wanted = new Set(ids.map(String));
  const found = new Map();
  async function walk(directory, depth) {
    if (found.size >= wanted.size || depth > 8) return;
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (found.size >= wanted.size) return;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) { await walk(full, depth + 1); continue; }
      if (!/\.(jpe?g|png)$/i.test(entry.name)) continue;
      for (const token of entry.name.match(/\d{8,}/g) || []) if (wanted.has(token) && !found.has(token)) found.set(token, full);
    }
  }
  await walk(outputDir, 0);
  return found;
}

async function availableBytes(directory) {
  let current = directory;
  for (let depth = 0; depth < 16; depth += 1) {
    if (existsSync(current)) {
      try {
        const stats = await statfs(current);
        return Number(stats.bavail) * Number(stats.bsize);
      } catch { return null; }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export const downloadTool = {
  name: "panoon_download",
  config: {
    title: "下载街景图像",
    description: "创建图像下载任务（image-download），传 panoids、区域 sourceJobId 或项目 inputPath（三选一）。支持 proxyUrl；远端 Worker 使用自身网络。Mapillary 的 namingTemplate 支持 {provider}/{source_id}/{panoid}/{lat}/{lon}/{year}/{month}/{heading}/{zoom}；含 / 时是相对 outputDir 的路径（不再自动加 images/mapillary/<size>-... 前缀），不含 / 时自动放在该前缀下。返回 jobId，可用 panoon_wait/panoon_job_status 跟踪。",
    inputSchema: input,
    outputSchema: output,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  handler: (args, ctx) => runTool("panoon_download", args, ctx, async () => {
    const provider = args.provider || "google";
    const outputDir = validateUserPath(args.outputDir, { roots: allowedRoots, mustBeAbsolute: false });
    const name = args.name === undefined ? undefined : requireString(args.name, "name", { max: 120 });
    const mapillaryImageSize = args.imageSize || "2048";
    if (provider === "mapillary" && !["256", "1024", "2048", "original"].includes(mapillaryImageSize)) fail("Mapillary imageSize 需要为 256、1024、2048 或 original。", "INVALID_INPUT");
    const image = { ...(args.zoom !== undefined ? { zoom: args.zoom } : {}), ...(args.jpegQuality !== undefined ? { jpegQuality: args.jpegQuality } : {}) };
    if (provider === "google" && args.imageSize) {
      const match = /^(\d{1,5})[x×](\d{1,5})$/.exec(args.imageSize);
      if (!match || Number(match[1]) < 1 || Number(match[2]) < 1 || Number(match[1]) > 32768 || Number(match[2]) > 16384) fail("Google imageSize 需要为宽x高（例如 2048x1024），最大 32768x16384。", "INVALID_INPUT");
      image.width = Number(match[1]); image.height = Number(match[2]);
    }
    const localController = !args.serverUrl || isLoopbackUrl(args.serverUrl);
    const network = proxyRequestOptions(args, { inherit: localController });
    if (!localController && network.options.proxyUrl && isLoopbackUrl(network.options.proxyUrl)) fail("远端 Worker 无法使用本机回环代理。请配置 Worker 机器上的代理，或提供该 Worker 可访问的代理地址。", "INVALID_INPUT");
    if (Object.keys(network.options).length) {
      const version = await getVersion(controllerBase(args.serverUrl), ctx.mcpReq.signal);
      if (!version?.features?.includes("task-network-v1")) fail("当前 controller 不支持逐任务代理（task-network-v1）。请更新/重启 PanoOne 服务后重试；不会提交可能忽略代理的下载任务。", "CONFIG_INVALID");
    }
    const input = args.inputPath ? await readDownloadInput(args.inputPath, provider, ctx.mcpReq.signal) : null;
    if (input && [args.panoids, args.sourceJobId].some(value => value !== undefined)) fail("panoids、sourceJobId、inputPath 必须且只能提供一个。", "INVALID_INPUT");
    const mapillaryToken = String(args.accessToken || process.env.MAPILLARY_ACCESS_TOKEN || "").trim();
    const ids = input?.panoids ?? await resolvePanoids(args, ctx, mapillaryToken);
    if (provider === "mapillary" && args.sourceJobId) fail("Mapillary 下载不支持 sourceJobId，请传 panoids。", "INVALID_INPUT");
    const limit = provider === "mapillary" ? MAX_MAPILLARY_IMAGES : MAX_PANOIDS;
    if (ids.length > limit) fail(`${provider} 单任务最多 ${limit} 个 PanoID。`, "PAYLOAD_TOO_LARGE");
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length || unique.some(id => !id || id.length > 256 || /\s|\0/.test(id) || provider === "mapillary" && !/^\d+$/.test(id))) fail("请提供有效的影像 ID；Mapillary ID 必须为数字字符串。", "INVALID_INPUT");
    const mapillarySubdir = "images/mapillary";
    const mapillaryTemplate = String(args.namingTemplate || "{lat},{lon}_{year}-{month}_{source_id}_d{heading}_z0.jpg").trim();
    const templateHasPath = provider === "mapillary" && /[\\/]/.test(mapillaryTemplate);
    if (provider === "mapillary") {
      const supported = new Set(["provider", "source_id", "lat", "lon", "year", "month", "panoid", "heading", "zoom"]);
      const unknown = [...mapillaryTemplate.matchAll(/\{([^{}]+)\}/g)]
        .map(match => match[1]).filter(name => !supported.has(name));
      if (unknown.length) fail(`namingTemplate 含不支持的占位符：${[...new Set(unknown)].join("、")}。支持：${[...supported].join("、")}。`, "INVALID_INPUT");
      if (templateHasPath && (mapillaryTemplate.startsWith("/") || mapillaryTemplate.split(/[\\/]/).includes(".."))) {
        fail("namingTemplate 必须是 outputDir 下的相对路径，不能以 / 开头或包含 ..。", "INVALID_INPUT");
      }
    }
    const previewName = (mapillaryTemplate
      .replace(/\{(source_id|panoid)\}/g, "<image-id>")
      .replace(/\{provider\}/g, "mapillary")
      .replace(/\{(lat|lon|year|month|heading|zoom)\}/g, "<$1>"))
      + (/\.(jpe?g)$/i.test(mapillaryTemplate) ? "" : ".jpg");
    const outputPreview = provider === "mapillary"
      ? (templateHasPath
        ? join(outputDir, previewName)
        : join(outputDir, mapillarySubdir, mapillaryImageSize + "-0x0-q" + (args.jpegQuality ?? 95), previewName))
      : undefined;
    let selected = unique;
    let preSkipped = 0;
    let skippedExistingSample = [];
    // A path template is relative to outputDir; scanning an arbitrary old tree
    // for a numeric ID would report a file the new target path will not use.
    if (args.skipExisting && provider === "mapillary" && !templateHasPath) {
      const existing = await existingMapillaryIds(outputDir, unique);
      selected = unique.filter(id => !existing.has(id));
      preSkipped = unique.length - selected.length;
      skippedExistingSample = [...existing.entries()].slice(0, 10).map(([id, path]) => ({ id, path }));
    }
    const estimatedBytes = provider === "mapillary" ? selected.length * 768 * 1024 : undefined;
    const freeBytes = provider === "mapillary" ? await availableBytes(outputDir) : undefined;
    if (estimatedBytes !== undefined && freeBytes !== null && freeBytes !== undefined && freeBytes < estimatedBytes && !args.allowInsufficientSpace) {
      fail("磁盘剩余空间不足：预计需要 " + Math.ceil(estimatedBytes / 1024 ** 3) + " GB，可用 " + Math.floor(freeBytes / 1024 ** 3)
        + " GB。请减少影像数量或更换输出目录；确实要继续时传 allowInsufficientSpace=true。", "INSUFFICIENT_STORAGE");
    }
    if (!selected.length) {
      return textResult({ jobId: "", kind: "download", state: "completed", total: unique.length, completed: 0, failed: 0,
        skippedExisting: preSkipped, skippedExistingSample, submitted: 0, percent: 100, outputDir, alreadyComplete: true, outputPreview,
        serviceUrl: controllerBase(args.serverUrl) });
    }
    const options = {
      provider,
      outputDir,
      storageMode: "upload-back",
      overwrite: false,
      skipExisting: Boolean(args.skipExisting),
      ...(name ? { name } : {}),
      ...(args.imageSize ? { imageSize: args.imageSize } : {}),
      ...(args.zoom !== undefined ? { zoom: args.zoom } : {}),
      ...(args.jpegQuality !== undefined ? { jpegQuality: args.jpegQuality } : {}),
      ...(args.namingTemplate ? { namingTemplate: args.namingTemplate } : {}),
      ...network.options,
    };
    if (provider === "mapillary") {
      const records = input?.metadata;
      const selectedSet = new Set(selected);
      const selectedRecords = Array.isArray(records) ? records.filter(record => selectedSet.has(String(record.id))) : records;
      const ready = selectedRecords?.length === selected.length && selectedRecords.every(record => typeof record[`thumb_${mapillaryImageSize}_url`] === "string" && record[`thumb_${mapillaryImageSize}_url`]);
      if (ready) options.metadata = selectedRecords;
      else {
        const token = mapillaryToken;
        if (!token) fail("缺少 Mapillary access token：请传 accessToken 或设置 MAPILLARY_ACCESS_TOKEN，且项目清单没有完整可用的影像 URL。", "CONFIG_INVALID");
        options.metadata = ctx.deps?.fetchImpl || ctx.deps?.graphUrl
          ? await fetchMapillaryMetadata(selected, token, { fetchImpl: ctx.deps?.fetchImpl, graphUrl: ctx.deps?.graphUrl, signal: ctx.mcpReq.signal })
          : await fetchLocalMapillaryMetadata(selected, token, proxyRequestOptions(args).options, ctx.mcpReq.signal);
      }
    }
    const metadataById = new Map((options.metadata || []).map(record => [String(record.id), record]));
    if (provider === "mapillary" && selected.some(id => !metadataById.has(id))) fail("Mapillary 元信息缺少部分待下载影像，请确认权限与影像 ID 后重试。", "OUTPUT_NOT_AVAILABLE");
    const tasks = selected.map(panoid => ({ panoid, payload: {
      provider, panoid, image, ...(args.namingTemplate ? { namingTemplate: args.namingTemplate } : {}),
      ...(provider === "mapillary" ? { mapillary: { imageSize: mapillaryImageSize, imageSubdir: mapillarySubdir, metadata: metadataById.get(panoid) } } : {}),
    } }));
    const { metadata: _metadata, provider: _provider, imageSize: _imageSize, zoom: _zoom, jpegQuality: _quality, namingTemplate: _template, ...controllerOptions } = options;
    const body = { tasks, options: controllerOptions };
    let workerAutoStart = null;
    if (localController) {
      try {
        const data = await listWorkers(args.serverUrl, ctx.mcpReq.signal);
        const workers = Array.isArray(data?.workers) ? data.workers : [];
        const online = Number(data?.summary?.online ?? workers.filter((worker) => ["online", "idle", "busy"].includes(worker.state)).length);
        if (online === 0) {
          const startupNetwork = Object.hasOwn(network.options, "proxyUrl") ? { mode: network.options.proxyUrl ? "manual" : "direct", url: network.options.proxyUrl || "", ...(network.options.noProxy !== undefined ? { noProxy: network.options.noProxy } : {}) } : undefined;
          const started = await startLocalWorker(args.serverUrl, ctx.mcpReq.signal, startupNetwork);
          const deadline = Date.now() + 8000;
          let registered = false;
          while (Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 250));
            const next = await listWorkers(args.serverUrl, ctx.mcpReq.signal).catch(() => null);
            const nextWorkers = Array.isArray(next?.workers) ? next.workers : [];
            const nextOnline = Number(next?.summary?.online ?? nextWorkers.filter((worker) => ["online", "idle", "busy"].includes(worker.state)).length);
            if (nextOnline > 0) { registered = true; break; }
          }
          if (!registered) fail("内置 Worker 已启动，但尚未完成注册。", "LOCAL_WORKER_UNAVAILABLE", 503);
          workerAutoStart = { ok: true, registered, pid: started?.pid ?? null, alreadyRunning: Boolean(started?.alreadyRunning) };
        }
      } catch (error) {
        if (ctx.mcpReq.signal?.aborted) throw error;
        // Do not report a successful download submission with no executor. A
        // retry after repairing the local runtime must not duplicate a job.
        fail(`本机下载尚未开始：内置 Worker 未能启动或注册。请重新启动 PanoOne 后重试；已有元数据和任务会保留，无需重新采集。原因：${error?.message || String(error)}`,
          "LOCAL_WORKER_UNAVAILABLE", 503, { retryable: !/runtime is unavailable/i.test(error?.message || ""), data: { stage: "local-worker-start", serviceUrl: controllerBase(args.serverUrl) } });
      }
    }
    const created = await createDistributedJob(body, args.serverUrl, ctx.mcpReq.signal);
    const job = created?.job || created;
    return textResult({ ...jobSummary(job), kind: "download", submitted: selected.length, outputPreview, estimatedBytes, freeBytes, skippedExisting: preSkipped + Number(job?.progress?.skippedExisting || 0), skippedExistingSample, serviceUrl: controllerBase(args.serverUrl), network: { source: network.source, route: network.route, ...network.options, workerCapability: Object.keys(network.options).length ? "task-network-v1" : "worker-default" }, ...(workerAutoStart ? { workerAutoStart } : {}) });
  }),
};
