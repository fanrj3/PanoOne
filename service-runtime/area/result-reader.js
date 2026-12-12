import { Readable } from "node:stream";
import { createObservedWorker } from "../observability/workers.js";

export function readAreaJobResponse(job, action) {
  let ended = false;
  let stream;
  const worker = createObservedWorker(new URL("./result-reader-worker.js", import.meta.url), { workerData: {
    action, job: { jobId: job.jobId, request: job.request, journalPath: job.journalPath, snapshot: job.snapshot, resultSummary: job.resultSummary },
  }, execArgv: [] }, `area-result-${action}`, { ...job.diagnosticsContext, jobId: job.jobId,
    ...(job.snapshot?.executionId ? { executionId: job.snapshot.executionId } : {}) }, () => ended || stream?.destroyed);
  return new Promise((resolve, reject) => {
    let ready = false;
    let timer;
    const renewTimeout = () => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error("读取区域结果连续三十秒没有进展。")), 30_000);
    };
    stream = new Readable({
      read() { renewTimeout(); worker.postMessage({ type: "pull" }); },
      destroy(error, callback) {
        clearTimeout(timer);
        void worker.terminate().then(() => callback(error), callback);
      },
    });
    const fail = (error) => {
      clearTimeout(timer);
      if (ready) stream.destroy(error);
      else { reject(error); void worker.terminate(); }
    };
    worker.on("message", (message) => {
      if (message.type === "progress") { renewTimeout(); return; }
      clearTimeout(timer);
      if (message.type === "ready") { ready = true; resolve(stream); }
      else if (message.type === "data") stream.push(Buffer.from(message.bytes));
      else if (message.type === "end") { ended = true; stream.push(null); }
      else fail(new Error("结果读取程序返回了未知消息。"));
    });
    worker.once("error", fail);
    worker.once("exit", (code) => {
      if (!ended && !stream.destroyed) fail(new Error(`结果读取程序异常退出：${code}`));
    });
    renewTimeout();
  });
}
