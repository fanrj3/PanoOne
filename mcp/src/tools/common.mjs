import { AppError, asAppError } from "../util.mjs";
import { recordToolError, recordToolStart } from "../logging.mjs";

export function textResult(structured, text = JSON.stringify(structured, null, 2)) {
  return {
    content: [{ type: "text", text }],
    structuredContent: structured,
  };
}

export async function toolError(tool, error) {
  const app = asAppError(error);
  const ids = await recordToolError(tool, app);
  const payload = {
    code: app.code || "INTERNAL",
    retryable: Boolean(app.retryable),
    ...(app.retryAfterMs ? { retryAfterMs: app.retryAfterMs } : {}),
    ...(app.data !== undefined ? { data: app.data } : {}),
    incidentId: ids.incidentId,
    reportId: ids.errorId,
    completeForRequestedScope: null,
  };
  return {
    content: [{ type: "text", text: `${app.code || "INTERNAL"}: ${app.message}` }],
    isError: true,
    _meta: {
      ...(ids.incidentId ? { incidentId: ids.incidentId } : {}),
      ...(ids.errorId ? { reportId: ids.errorId } : {}),
      completeForRequestedScope: null,
      panoonError: payload,
    },
  };
}

export async function runTool(tool, args, ctx, fn) {
  await recordToolStart(tool, args);
  try {
    return await fn(args, ctx);
  } catch (error) {
    if (ctx?.mcpReq?.signal?.aborted || error?.code === "CANCELLED") {
      // The SDK discards the response for a cancelled request. Keep the process alive
      // and avoid turning cancellation into a tool error frame.
      return new Promise(() => {});
    }
    return toolError(tool, error);
  }
}

export function progressReporter(ctx) {
  const token = ctx?.mcpReq?._meta?.progressToken ?? ctx?.mcpReq?._meta?.progress_token;
  let last = -1;
  let lastAt = 0;
  return async (value, message, total) => {
    if (token === undefined || token === null) return;
    const next = Math.max(0, Math.trunc(Number(value) || 0));
    if (next <= last) return;
    const now = Date.now();
    if (now - lastAt < 1000) return;
    last = next;
    lastAt = now;
    try {
      await ctx.mcpReq.notify({
        method: "notifications/progress",
        params: { progressToken: token, progress: next, ...(total ? { total } : {}), ...(message ? { message } : {}) },
      });
    } catch {
      // progress is advisory
    }
  };
}

export function areaSummary(snapshot) {
  const progress = snapshot?.progress || {};
  return {
    jobId: snapshot?.jobId || "",
    state: snapshot?.state || "",
    stage: snapshot?.stage || "",
    checkedLocations: Number(progress.checkedLocations || 0),
    totalLocations: Number(progress.totalLocations || 0),
    uniquePanoIds: Number(progress.uniquePanoIds || 0),
    errorCount: Number(progress.errorCount || 0),
    elapsedMillis: Number(progress.elapsedMillis || 0),
    executionId: snapshot?.executionId || "",
    revision: Number(snapshot?.revision || 0),
    progress: {
      checkedLocations: Number(progress.checkedLocations || 0),
      totalLocations: Number(progress.totalLocations || 0),
      uniquePanoIds: Number(progress.uniquePanoIds || 0),
      errorCount: Number(progress.errorCount || 0),
      elapsedMillis: Number(progress.elapsedMillis || 0),
    },
    ...(snapshot?.queue ? { queue: snapshot.queue } : {}),
    ...(snapshot?.probeDensity ? { probeDensity: snapshot.probeDensity } : {}),
  };
}

export function jobSummary(job) {
  const progress = job?.progress || {};
  return {
    jobId: job?.jobId || "",
    state: job?.state || "",
    pauseRequested: Boolean(job?.pauseRequested),
    ...(job?.options?.name ? { name: job.options.name } : {}),
    total: Number(progress.total || 0),
    completed: Number(progress.completed || 0),
    failed: Number(progress.failed || 0),
    cancelled: Number(progress.cancelled || 0),
    skippedExisting: Number(progress.skippedExisting || 0),
    percent: Number(progress.percent || 0),
    resolution: progress.resolution || job?.state || "",
    outputDir: job?.options?.outputDir || "",
    ...(job?.stalled ? { stalled: true, stalledSinceMillis: job.stalledSinceMillis ?? null } : {}),
    ...(job?.onlineWorkers !== undefined && job?.onlineWorkers !== null ? { onlineWorkers: Number(job.onlineWorkers) } : {}),
    ...(job?.outputFiles !== undefined ? { outputFiles: Number(job.outputFiles) } : {}),
  };
}

export function isTerminal(state) {
  return ["completed", "completed_with_errors", "failed", "cancelled", "interrupted"].includes(state);
}

export function requireJobId(value) {
  const id = String(value || "").trim();
  if (!id) throw new AppError("jobId 不能为空。", "INVALID_INPUT");
  return id;
}
