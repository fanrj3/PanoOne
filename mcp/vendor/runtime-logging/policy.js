export const SUMMARY_MILLIS = 30000;
export const RECENT_BYTES = 512 * 1024;
export const RECENT_EVENTS = 256;

const routine = item => ["info", "debug"].includes(item.level) && item.data?.outcome !== "cancelled" && (
  item.event.startsWith("network.") || item.event.startsWith("file.") || item.event === "operation.progress"
  || item.message === "元信息处理进度"
  || ["sync_download_progress", "get_distributed_job", "check_service_status"].includes(item.data?.action));
const groupKey = item => JSON.stringify([item.context?.jobId, item.context?.taskId, item.component,
  item.data?.endpointName, item.data?.action, item.data?.stage, item.data?.childPid]);
const errorKey = item => JSON.stringify([groupKey(item), item.context?.executionId, item.error?.code,
  item.error?.name, item.data?.statusCode, item.level, item.event, item.error ? null : item.data?.summary?.text ?? item.message]);

export class LogPolicy {
  recent = [];
  recentBytes = 0;
  groups = new Map();
  errors = new Map();
  started = performance.now();

  confirmed(item) {
    const previous = this.errors.get(errorKey(item));
    if (previous?.last.error && item.error) previous.last.error.incidentId = item.error.incidentId;
  }

  receipt(item) {
    const previous = this.errors.get(errorKey(item));
    if (previous?.last.error && item.error) item.error.incidentId = previous.last.error.incidentId;
    return item;
  }

  remember(item) {
    const bytes = new TextEncoder().encode(JSON.stringify(item)).byteLength;
    if (bytes > RECENT_BYTES) return;
    while (this.recent.length >= RECENT_EVENTS || this.recentBytes + bytes > RECENT_BYTES) {
      this.recentBytes -= this.recent.shift().bytes;
    }
    this.recent.push({ item: structuredClone(item), bytes }); this.recentBytes += bytes;
  }

  summarize(item) {
    let key = groupKey(item);
    if (this.groups.size >= 63 && !this.groups.has(key)) key = "other";
    const group = this.groups.get(key) ?? { jobId: item.context?.jobId ?? null, taskId: item.context?.taskId ?? null,
      component: item.component, endpointName: item.data?.endpointName ?? null, action: item.data?.action ?? null,
      stage: item.data?.stage ?? null, combined: key === "other", count: 0, successCount: 0, failedCount: 0,
      retryCount: 0, bytesRead: 0, bytesWritten: 0, durationMs: 0, minimumDurationMs: null, maximumDurationMs: 0, lastProgress: null };
    group.count += 1;
    if (!item.event.endsWith(".started")) {
      const failed = item.error || item.data?.statusCode >= 400 || ["failed", "httpError", "retryableFailure"].includes(item.data?.outcome);
      if (failed || item.data?.outcome !== "cancelled" && item.event.endsWith(".finished")) group[failed ? "failedCount" : "successCount"] += 1;
      if (item.data?.attempt > 1) group.retryCount += 1;
      for (const field of ["bytesRead", "bytesWritten"]) if (Number.isFinite(item.data?.[field])) group[field] += item.data[field];
      if (Number.isFinite(item.data?.durationMs)) {
        const duration = item.data.durationMs;
        group.durationMs += duration;
        group.minimumDurationMs = Math.min(group.minimumDurationMs ?? duration, duration);
        group.maximumDurationMs = Math.max(group.maximumDurationMs, duration);
      }
    }
    if (Number.isFinite(item.data?.completed)) group.lastProgress = { completed: item.data.completed, total: item.data.total ?? null };
    this.groups.set(key, group);
  }

  observe(item, debug) {
    const output = this.drain(false);
    if (item.event.endsWith(".finished") && !item.error && ["info", "debug"].includes(item.level)
      && !["cancelled", "failed", "httpError", "retryableFailure"].includes(item.data?.outcome) && !(item.data?.statusCode >= 400)) {
      for (const [key, previous] of this.errors) if (groupKey(previous.last) === groupKey(item)) {
        if (previous.count) output.push({ ...previous.last, generated: true,
          data: { ...previous.last.data, summary: { ...previous.last.data.summary, occurrences: previous.count, repeated: true } } });
        this.errors.delete(key);
      }
    }
    if (routine(item)) {
      this.summarize(item);
      if (debug) output.push(item); else this.remember(item);
      return output;
    }
    if (["warn", "error"].includes(item.level)) {
      this.summarize(item);
      const key = errorKey(item), previous = this.errors.get(key);
      if (previous) {
        if (item.error && previous.last.error) item.error.incidentId = previous.last.error.incidentId;
        if (item.error) {
          previous.last = structuredClone(item); previous.updated = performance.now();
          output.push(item); return output;
        }
        previous.count += 1; previous.last = structuredClone(item);
        return output;
      }
      if (this.errors.size >= 64) { output.push(...this.drain(true)); this.errors.clear(); }
      this.errors.set(key, { last: structuredClone(item), count: 0, updated: performance.now() });
    }
    if (["error", "fatal"].includes(item.level)) {
      const { jobId, operationId } = item.context ?? {};
      const retained = [];
      for (const entry of this.recent) {
        const recent = entry.item;
        if (!jobId && !operationId || jobId && recent.context?.jobId === jobId || operationId && recent.context?.operationId === operationId) { output.push(recent); this.recentBytes -= entry.bytes; }
        else retained.push(entry);
      }
      this.recent = retained;
    }
    output.push(item);
    return output;
  }

  drain(force) {
    const output = [], elapsed = performance.now() - this.started;
    if (!force && elapsed < SUMMARY_MILLIS) return output;
    const retained = [];
    for (const entry of this.recent) {
      const related = [...this.errors.values()].some(({ last }) => {
        const { jobId, operationId } = last.context ?? {};
        return !jobId && !operationId || jobId && entry.item.context?.jobId === jobId || operationId && entry.item.context?.operationId === operationId;
      });
      if (related) { output.push(entry.item); this.recentBytes -= entry.bytes; } else retained.push(entry);
    }
    this.recent = retained;
    if (this.groups.size) {
      output.push({ generated: true, level: "info", event: "telemetry.summary", message: "任务运行统计",
        data: { windowMs: elapsed, summary: { groups: [...this.groups.values()] } }, context: {}, error: null });
      this.groups.clear();
    }
    for (const [key, repeated] of this.errors) {
      if (repeated.count) {
        const item = structuredClone(repeated.last);
        item.data.summary = { ...item.data.summary, occurrences: repeated.count, repeated: true }; item.generated = true;
        output.push(item); repeated.count = 0; repeated.updated = performance.now();
      } else if (performance.now() - repeated.updated >= 60000) this.errors.delete(key);
    }
    this.started = performance.now();
    return output;
  }
}
