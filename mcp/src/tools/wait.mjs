import { z } from "zod";
import { controllerBase, getAreaResult, getAreaSnapshot, getDistributedJob, getMetadataJob } from "../service.mjs";
import { fail } from "../util.mjs";
import { areaSummary, isTerminal, jobSummary, progressReporter, requireJobId, runTool, textResult } from "./common.mjs";
import { retryAreaRequest } from "./area.mjs";

export const waitTool = {
  name: "panoon_wait",
  config: {
    title: "等待任务",
    description: "等待 area-scan 或 image-download 任务，最多 30 秒；超时返回 timedOut 与最新快照，可重复调用。下载已暂停时立即返回 paused=true，需用 panoon_resume_job 继续原任务。",
    inputSchema: z.object({
      jobId: z.string(),
      kind: z.enum(["area", "download", "scan"]),
      serverUrl: z.string().optional(),
      pairingCode: z.string().optional(),
      timeoutSeconds: z.number().min(1).max(30).optional(),
    }).passthrough(),
    outputSchema: z.object({
      kind: z.enum(["area", "download", "scan"]),
      jobId: z.string(),
      state: z.string(),
      timedOut: z.boolean(),
      elapsedMillis: z.number(),
      snapshot: z.record(z.string(), z.unknown()),
      serviceUrl: z.string().optional(),
    }).passthrough(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  handler: (args, ctx) => runTool("panoon_wait", args, ctx, async () => {
    const id = requireJobId(args.jobId);
    if (args.kind === "scan") {
      const startedAt = Date.now();
      const timeoutMs = Math.min(30, Math.max(1, Number(args.timeoutSeconds || 30))) * 1000;
      let snapshot = null;
      while (Date.now() - startedAt < timeoutMs) {
        if (ctx.mcpReq.signal.aborted) fail("请求已取消。", "CANCELLED");
        const job = await getMetadataJob(id, ctx.mcpReq.signal);
        snapshot = { jobId: job.jobId, state: job.state, action: job.action, progress: job.progress || {},
          ...(job.result ? { result: job.result } : {}), ...(job.error ? { error: job.error } : {}) };
        if (isTerminal(job.state)) return textResult({ kind: "scan", jobId: id, state: job.state,
          timedOut: false, elapsedMillis: Date.now() - startedAt, snapshot });
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      return textResult({ kind: "scan", jobId: id, state: snapshot?.state || "running", timedOut: true,
        elapsedMillis: Date.now() - startedAt, snapshot: snapshot || {} });
    }
    if (args.kind === "area" && args.serverUrl) fail("kind=area 不支持 serverUrl（区域服务仅回环）。", "INVALID_INPUT");
    const timeoutMs = Math.min(30, Math.max(1, Number(args.timeoutSeconds || 30))) * 1000;
    const started = Date.now();
    const progress = progressReporter(ctx);
    let attempt = 0;
    let snapshot = {};
    while (Date.now() - started < timeoutMs) {
      if (ctx.mcpReq.signal.aborted) fail("请求已取消。", "CANCELLED");
      const raw = args.kind === "area"
        ? await getAreaSnapshot(id, ctx.mcpReq.signal)
        : await getDistributedJob(id, args.serverUrl, ctx.mcpReq.signal);
      snapshot = args.kind === "area" ? areaSummary(raw) : jobSummary(raw?.job || raw);
      attempt += 1;
      await progress(attempt, args.kind === "area" ? "polling-area" : "polling-download");
      if (isTerminal(snapshot.state) || args.kind === "download" && ["pausing", "paused"].includes(snapshot.state)) {
        if (args.kind === "area" && (snapshot.state === "failed" || snapshot.state === "cancelled") && Number(snapshot.errorCount || 0) > 0) {
          const preview = await getAreaResult(id, { view: "preview", signal: ctx.mcpReq.signal }).catch(() => null);
          const errors = Array.isArray(preview?.errorResults) ? preview.errorResults : [];
          const transient = errors.length > 0 && errors.every((item) => /fetch failed|timeout|ECONN|socket|TLS/i.test(String(item?.message || "")));
          if (transient) {
            const retried = await retryAreaRequest(id, ctx.mcpReq.signal).catch(() => null);
            if (retried) {
              return textResult({
                kind: "area",
                jobId: retried.jobId,
                state: retried.state,
                timedOut: false,
                elapsedMillis: Date.now() - started,
                snapshot: areaSummary(retried),
                retriedFrom: id,
              });
            }
          }
        }
        return textResult({
          kind: args.kind,
          jobId: id,
          state: snapshot.state,
          ...(args.kind === "download" ? { serviceUrl: controllerBase(args.serverUrl) } : {}),
          timedOut: false,
          ...(["pausing", "paused"].includes(snapshot.state) ? { paused: true } : {}),
          elapsedMillis: Date.now() - started,
          snapshot,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return textResult({
      kind: args.kind,
      jobId: id,
      state: snapshot.state || "unknown",
      ...(args.kind === "download" ? { serviceUrl: controllerBase(args.serverUrl) } : {}),
      timedOut: true,
      elapsedMillis: Date.now() - started,
      snapshot,
    });
  }),
};
