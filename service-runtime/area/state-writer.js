import { createObservedWorker, restoreWorkerError } from "../observability/workers.js";
import { getLogger } from "../observability/logger.js";
import { getContext } from "../observability/context.js";

export function createAreaStateWriter(path) {
  let closed = false;
  const worker = createObservedWorker(new URL("./state-writer-worker.js", import.meta.url), { workerData: { path }, execArgv: [] }, "area-state-writer", undefined, () => closed);
  const pending = new Map();
  let sequence = 0;
  let failure = null;
  let summary = null;
  const publish = () => {
    if (!summary) return;
    const value = summary; summary = null;
    void getLogger().recordEvent("info", "file.write.summary", "区域状态文件写入统计", { ...value, fileKind: "area-queue", pathHint: path, windowMs: 1000 });
  };
  const timer = setInterval(publish, 1000); timer.unref();
  const fail = (error) => {
    failure ??= error;
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    pending.clear();
  };
  worker.on("message", ({ id, error, bytesWritten, durationMs, recordCount }) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (error) {
      const reason = restoreWorkerError(error);
      void getLogger().recordCritical("file.write.failed", "区域状态文件写入失败", reason, "AREA_STATE_WRITE_FAILED", { fileKind: "area-queue", pathHint: path }, entry.context);
      entry.reject(reason); return;
    }
    summary ??= { count: 0, bytesWritten: 0, recordCount: 0, minimumDurationMs: durationMs, maximumDurationMs: durationMs, from: new Date().toISOString() };
    summary.count += 1; summary.bytesWritten += bytesWritten; summary.recordCount = recordCount;
    summary.minimumDurationMs = Math.min(summary.minimumDurationMs, durationMs); summary.maximumDurationMs = Math.max(summary.maximumDurationMs, durationMs); summary.to = new Date().toISOString();
    entry.resolve();
  });
  worker.on("error", fail);
  worker.on("exit", (code) => { if (!closed) fail(new Error(`任务状态写入程序退出：${code}`)); });
  return {
    save(payload) {
      if (failure || closed) return Promise.reject(failure ?? new Error("任务状态写入程序已经关闭。"));
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
          fail(new Error(`保存区域任务状态文件 ${path} 超过五秒，服务已停止接收区域任务。请检查存储状态后重新启动服务。`));
          void worker.terminate();
        }, 5_000);
        pending.set(id, { resolve, reject, timer, context: getContext() });
        worker.postMessage({ ...payload, id });
      });
    },
    async close() { closed = true; clearInterval(timer); publish(); await worker.terminate(); },
  };
}
