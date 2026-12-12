import { z } from "zod";
import { allowedRoots, isLoopbackUrl, proxyRequestOptions } from "../config.mjs";
import { cancelDistributedJob, setDistributedJobPaused, controllerBase, getDistributedJob, getMetadataJob, listDistributedJobs, listMetadataJobs, listWorkers, startControllerWorker, stopControllerWorker } from "../service.mjs";
import { clampInt, fail, validateUserPath } from "../util.mjs";
import { jobSummary, requireJobId, runTool, textResult } from "./common.mjs";

const jobOut = z.object({
  jobId: z.string(), state: z.string(), kind: z.string().optional(), action: z.string().optional(), name: z.string().optional(),
  total: z.number().optional(), completed: z.number().optional(), failed: z.number().optional(),
  cancelled: z.number().optional(), skippedExisting: z.number().optional(), percent: z.number().optional(),
  outputDir: z.string().optional(), serviceUrl: z.string().optional(), progress: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(), error: z.record(z.string(), z.unknown()).optional(), resolution: z.string().optional(),
  stalled: z.boolean().optional(), stalledSinceMillis: z.number().nullable().optional(), onlineWorkers: z.number().optional(), outputFiles: z.number().optional(),
}).passthrough();

export const jobStatusTool = {
  name: "panoon_job_status",
  config: {
    title: "下载任务状态",
    description: "查询 image-download 任务快照；只读。",
    inputSchema: z.object({ jobId: z.string(), serverUrl: z.string().optional(), waitSeconds: z.number().min(0).max(600).optional() }),
    outputSchema: jobOut,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  handler: (args, ctx) => runTool("panoon_job_status", args, ctx, async () => {
    const id = requireJobId(args.jobId);
    try {
      const job = await getDistributedJob(id, args.serverUrl, ctx.mcpReq.signal);
      return textResult({ ...jobSummary(job?.job || job), serviceUrl: controllerBase(args.serverUrl) });
    } catch (error) {
      if (error?.status !== 404) throw error;
      const job = await getMetadataJob(id, ctx.mcpReq.signal);
      return textResult({ kind: "scan", jobId: job.jobId, state: job.state, progress: job.progress || {},
        ...(job.result ? { result: job.result } : {}), ...(job.error ? { error: job.error } : {}) });
    }
  }),
};

export const jobsTool = {
  name: "panoon_jobs",
  config: {
    title: "下载任务列表",
    description: "列出 image-download 任务；limit 默认 10，最大 50。",
    inputSchema: z.object({ serverUrl: z.string().optional(), limit: z.number().int().min(1).max(50).optional() }),
    outputSchema: z.object({ jobs: z.array(z.record(z.string(), z.unknown())) }).passthrough(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  handler: (args, ctx) => runTool("panoon_jobs", args, ctx, async () => {
    const data = await listDistributedJobs(args.serverUrl, clampInt(args.limit, 10, 1, 50), ctx.mcpReq.signal);
    const jobs = Array.isArray(data?.jobs) ? data.jobs.map(jobSummary) : [];
    const metadataJobs = await listMetadataJobs(ctx.mcpReq.signal).then((value) => Array.isArray(value?.jobs) ? value.jobs : [])
      .catch(() => []);
    return textResult({ jobs, metadataJobs });
  }),
};

export const stopWorkerTool = {
  name: "panoon_stop_worker",
  config: {
    title: "停止本机 Worker",
    description: "停止本机内置 Worker；停止后可用 panoon_start_worker 以新的 workers/nodeName/proxy 参数重新启动。",
    inputSchema: z.object({ serverUrl: z.string().optional() }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  handler: (args, ctx) => runTool("panoon_stop_worker", args, ctx, async () => {
    const base = controllerBase(args.serverUrl);
    if (!isLoopbackUrl(base)) fail("只能停止本机 Worker；远端 Worker 请在其所在设备停止。", "INVALID_INPUT");
    const result = await stopControllerWorker(args.serverUrl, ctx.mcpReq.signal);
    return textResult({ ...result, serviceUrl: base });
  }),
};

export const workersTool = {
  name: "panoon_workers",
  config: {
    title: "在线 Worker",
    description: "列出在线下载 Worker；只读。",
    inputSchema: z.object({ serverUrl: z.string().optional() }),
    outputSchema: z.object({ summary: z.record(z.string(), z.unknown()).optional(), workers: z.array(z.record(z.string(), z.unknown())) }).passthrough(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  handler: (args, ctx) => runTool("panoon_workers", args, ctx, async () => {
    const data = await listWorkers(args.serverUrl, ctx.mcpReq.signal);
    return textResult({ summary: data?.summary || {}, workers: Array.isArray(data?.workers) ? data.workers : [] });
  }),
};

export const startWorkerTool = {
  name: "panoon_start_worker",
  config: {
    title: "启动本机 Worker",
    description: "显式启动本机内置 Worker，并继续该 controller 的全部已有排队下载任务；不会创建或重复提交任务。jobId 可选，用于确认要继续的已有非终态任务，不限制 Worker 只执行该任务。仅允许本机 controller。",
    inputSchema: z.object({ serverUrl: z.string().optional(), jobId: z.string().optional(), workers: z.number().int().min(1).max(128).optional(), nodeName: z.string().max(80).optional(), tempDir: z.string().max(4096).optional(), proxyUrl: z.string().max(2048).nullable().optional(), noProxy: z.string().max(8192).optional() }),
    outputSchema: z.object({ started: z.boolean(), registered: z.boolean(), alreadyRunning: z.boolean().optional(), pid: z.number().nullable().optional(), summary: z.record(z.string(), z.unknown()).optional(), workers: z.array(z.record(z.string(), z.unknown())), job: z.record(z.string(), z.unknown()).optional(), serviceUrl: z.string() }).passthrough(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  handler: (args, ctx) => runTool("panoon_start_worker", args, ctx, async () => {
    const base = controllerBase(args.serverUrl);
    if (!isLoopbackUrl(base)) fail("只能通过本工具启动本机 Worker；远端 Worker 请在其所在设备启动。", "INVALID_INPUT");
    let job;
    if (args.jobId) {
      const snapshot = await getDistributedJob(requireJobId(args.jobId), args.serverUrl, ctx.mcpReq.signal);
      const existing = snapshot?.job || snapshot;
      if (["pausing", "paused"].includes(existing.state)) fail("该任务已暂停。请先调用 panoon_resume_job 继续原任务，再按需启动 Worker。", "CONFLICT", 409);
      if (!["queued", "running"].includes(existing.state)) fail("该任务已结束或取消；启动 Worker 不会重建该任务。", "CONFLICT", 409);
      job = jobSummary(existing);
    }
    const policy = proxyRequestOptions(args);
    const network = Object.hasOwn(policy.options, "proxyUrl")
      ? { mode: policy.options.proxyUrl ? "manual" : "direct", url: policy.options.proxyUrl || "", ...(policy.options.noProxy !== undefined ? { noProxy: policy.options.noProxy } : {}) } : undefined;
    const tempDir = args.tempDir ? validateUserPath(args.tempDir, { roots: allowedRoots, mustBeAbsolute: true }) : undefined;
    const previousNodeIds = new Set((await listWorkers(args.serverUrl, ctx.mcpReq.signal).catch(() => null))?.workers?.map(worker => worker.nodeId) ?? []);
    let started;
    try { started = await startControllerWorker(args.serverUrl, ctx.mcpReq.signal, { network, workers: args.workers, nodeName: args.nodeName, tempDir }); }
    catch (error) {
      if (ctx.mcpReq.signal?.aborted) throw error;
      fail(`内置 Worker 无法启动；已有下载任务保留，无需重新提交。原因：${error?.message || String(error)}`, "LOCAL_WORKER_UNAVAILABLE", 503,
        { retryable: !/runtime is unavailable/i.test(error?.message || ""), data: { serviceUrl: base, ...(args.jobId ? { jobId: args.jobId } : {}) } });
    }
    const deadline = Date.now() + 8000;
    let listed = null;
    let capacityMatched = false;
    while (Date.now() < deadline) {
      listed = await listWorkers(args.serverUrl, ctx.mcpReq.signal).catch(() => null);
      const workers = Array.isArray(listed?.workers) ? listed.workers : [];
      capacityMatched = workers.some(worker => !previousNodeIds.has(worker.nodeId)
        && (!args.workers || !Number.isFinite(Number(worker.capacity?.maxWorkers))
          || Number(worker.capacity.maxWorkers) === args.workers));
      if (capacityMatched) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    const workers = Array.isArray(listed?.workers) ? listed.workers : [];
    const online = Number(listed?.summary?.online ?? workers.filter(worker => ["online", "idle", "busy"].includes(worker.state)).length);
    if (online < 1) fail("本机 Worker 已启动请求，但尚未完成注册。请稍后重试；不会创建新的下载任务。", "LOCAL_WORKER_UNAVAILABLE", 503, { retryable: true });
    if (args.workers && !capacityMatched) {
      fail(`本机 Worker 已在线，但没有以 workers=${args.workers} 重新注册（现有节点可能仍使用旧容量）。请先 panoon_stop_worker，再重试。`, "CONFLICT", 409, {
        data: { workers, requestedWorkers: args.workers },
      });
    }
    if (args.jobId) {
      const snapshot = await getDistributedJob(requireJobId(args.jobId), args.serverUrl, ctx.mcpReq.signal);
      job = jobSummary(snapshot?.job || snapshot);
    }
    return textResult({ started: true, registered: true, alreadyRunning: Boolean(started?.alreadyRunning), pid: started?.pid ?? null, summary: listed?.summary || {}, workers, ...(job ? { job: { kind: "download", ...job } } : {}), serviceUrl: base });
  }),
};

export const cancelJobTool = {
  name: "panoon_cancel_job",
  config: {
    title: "取消下载任务",
    description: "取消 image-download 任务；已完成任务返回 CONFLICT。",
    inputSchema: z.object({ jobId: z.string(), serverUrl: z.string().optional(), pairingCode: z.string().optional() }),
    outputSchema: z.object({ jobId: z.string(), accepted: z.boolean() }).passthrough(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  handler: (args, ctx) => runTool("panoon_cancel_job", args, ctx, async () => {
    const snapshot = await cancelDistributedJob(requireJobId(args.jobId), args.serverUrl, ctx.mcpReq.signal);
    const summary = jobSummary(snapshot?.job || snapshot || {});
    return textResult({ jobId: summary.jobId || args.jobId, accepted: true, state: summary.state,
      progress: { total: summary.total, completed: summary.completed, failed: summary.failed,
        cancelled: summary.cancelled, skippedExisting: summary.skippedExisting, percent: summary.percent } });
  }),
};

function pauseResumeTool(paused) {
  const name = paused ? "panoon_pause_job" : "panoon_resume_job";
  return {
    name,
    config: {
      title: paused ? "暂停下载任务" : "继续下载任务",
      description: paused ? "暂停指定 image-download 任务；不再分发新图片，正在下载的图片完成后进入 paused。保留同一任务、已下载图片与进度，不影响其他任务。" : "继续已暂停的 image-download 原任务；不创建新任务，不重置进度。若没有在线 Worker，可另外显式调用 panoon_start_worker。已取消或完成的任务不能继续。",
      inputSchema: z.object({ jobId: z.string(), serverUrl: z.string().optional() }),
      outputSchema: jobOut,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    handler: (args, ctx) => runTool(name, args, ctx, async () => {
      const raw = await setDistributedJobPaused(requireJobId(args.jobId), paused, args.serverUrl, ctx.mcpReq.signal);
      return textResult({ ...jobSummary(raw?.job || raw), serviceUrl: controllerBase(args.serverUrl), changed: raw?.changed === true });
    }),
  };
}
export const pauseJobTool = pauseResumeTool(true);
export const resumeJobTool = pauseResumeTool(false);
