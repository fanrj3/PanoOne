import { createObservedWorker } from "../observability/workers.js";

export function recoverAreaJobJournal(job, onProgress) {
  let finished = false;
  let timer;
  const worker = createObservedWorker(new URL("./journal-recovery-worker.js", import.meta.url), {
    workerData: { job: { request: job.request, journalPath: job.journalPath, snapshot: job.snapshot } }, execArgv: [],
  }, "area-journal-recovery", { ...job.diagnosticsContext, jobId: job.jobId, executionId: job.snapshot.executionId }, () => finished);
  let rejectRecovery;
  const promise = new Promise((resolve, reject) => {
    rejectRecovery = reject;
    const fail = (error) => { finished = true; clearTimeout(timer); reject(error); void worker.terminate(); };
    const renewTimeout = () => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error("检查 journal 连续三十秒没有进展。")), 30_000);
    };
    worker.on("message", (message) => {
      if (finished) return;
      if (message.type === "progress") { renewTimeout(); onProgress(message.progress); return; }
      if (message.type !== "ready") { fail(new Error("journal 检查程序返回了未知消息。")); return; }
      finished = true;
      clearTimeout(timer);
      resolve(message);
    });
    worker.once("error", fail);
    worker.once("exit", (code) => {
      if (!finished) fail(new Error(`journal 检查程序异常退出：${code}`));
    });
    renewTimeout();
  });
  return { promise, async stop() {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    rejectRecovery(new Error("控制器退出，journal 检查已经停止。"));
    await worker.terminate();
  } };
}
