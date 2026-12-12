import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

import { outputVolumeFull } from "./distributed/artifacts.js";
import Parser from "stream-json/Parser.js";
import Assembler from "stream-json/Assembler.js";

function readCheckpoint(path) {
  if (statSync(path).size < 32 * 1024 * 1024) return JSON.parse(readFileSync(path, "utf8"));
  // Startup restores the queue before issuing leases. A single JS string cannot
  // hold a large checkpoint, so feed UTF-8 chunks to the synchronous tokenizer.
  const parser = new Parser({ streamValues: false });
  const document = new Assembler();
  parser.on("data", token => {
    // Packed token strings may retain the decoder's entire input chunk.
    // Detach one completed jobs[].tasks[] record before retaining it.
    if (token.name === "endObject" && document.depth === 5 && document.path[2] === "tasks") {
      document.current = JSON.parse(JSON.stringify(document.current));
    }
    document.consume(token);
  });
  // Transform records parsing failures in .errored before emitting 'error'.
  parser.on("error", () => {});
  const fd = openSync(path, "r");
  const buffer = Buffer.allocUnsafe(256 * 1024);
  try {
    let count;
    while ((count = readSync(fd, buffer)) > 0) {
      parser.write(buffer.subarray(0, count));
      if (parser.errored) throw parser.errored;
    }
    parser.end();
    if (parser.errored) throw parser.errored;
    if (!document.done) throw new SyntaxError("Incomplete distributed checkpoint");
    return document.current;
  } finally {
    parser.destroy();
    closeSync(fd);
  }
}

function* checkpointChunks(records, savedWorkers) {
  yield '{"version":1,"jobs":[';
  for (const [index, { tasks, ...job }] of records.entries()) {
    yield (index ? "," : "") + JSON.stringify(job).slice(0, -1) + ',"tasks":[';
    for (let start = 0; start < tasks.length; start += 128) {
      yield (start ? "," : "") + tasks.slice(start, start + 128).map(task => JSON.stringify(task)).join(",");
    }
    yield "]}";
  }
  yield '],"workers":' + JSON.stringify(savedWorkers) + "}";
}

export function createDistributedSessionStore(path, jobs, workers = new Map(), onError = console.error) {
  if (path && existsSync(path)) {
    try {
      const saved = readCheckpoint(path);
      if (saved.version !== 1 || !Array.isArray(saved.jobs)) throw new Error("分布式任务保存格式无效");
      const restored = [];
      for (const job of saved.jobs) {
        if (!job.jobId || !Array.isArray(job.tasks)) throw new Error("分布式任务记录无效");
        delete job._distributedRuntime;
        for (const task of job.tasks) {
          if (task.state === "leased") {
            task.state = job.cancelRequested ? "cancelled" : "queued";
            task.lease = null;
            task.groupId = null;
            task.startedAtMillis = null;
            task.uploads = [];
          }
        }
        if (!job.cancelRequested && ["queued", "running", "pausing"].includes(job.state)
          && outputVolumeFull(job.options?.autoRemote?.cache ?? job.options?.outputDir)) {
          job.pauseRequested = true;
          job.pauseReason = "output_disk_full";
        }
        if (job.pauseRequested && !job.cancelRequested && !["completed", "completed_with_errors", "cancelled", "failed"].includes(job.state)) job.state = "paused";
        restored.push(job);
      }
      for (const job of restored) jobs.set(job.jobId, job);
      if (Array.isArray(saved.workers)) {
        for (const savedWorker of saved.workers) {
          if (!savedWorker?.nodeId) continue;
          workers.set(savedWorker.nodeId, {
            ...savedWorker,
            nodeToken: "",
            lastHeartbeatMillis: 0,
            state: "offline",
            // A controller restart ends each old session and invalidates its token.
            leftAtMillis: savedWorker.leftAtMillis ?? Date.now(),
          });
        }
      }
    } catch {
      // 状态文件损坏时隔离该文件并从空状态开始，避免服务启动失败。
      renameSync(path, `${path}.corrupt-${Date.now()}`);
    }
  }
  let lastPersistAt = 0;
  let asyncWrite = null;
  let generation = 0;
  const workerRecords = () => [...workers.values()].map(({ nodeToken, ...worker }) => ({ ...worker, nodeToken: "" }));

  async function writeCheckpoint(records, savedWorkers, revision) {
    const temporary = `${path}.async.part`;
    let file;
    try {
      file = await open(temporary, "w");
      for (const chunk of checkpointChunks(records, savedWorkers)) {
        if (revision !== generation) return;
        await file.writeFile(chunk);
      }
      await file.close();
      file = null;
      // A forced checkpoint takes precedence over any in-flight periodic checkpoint.
      if (revision === generation) renameSync(temporary, path);
    } finally {
      await file?.close();
      await rm(temporary, { force: true });
    }
  }

  return {
    persist(force = false) {
      if (!path) return;
      const now = Date.now();
      // 节流：大任务的每个结果都全量序列化代价过高，最多每 2 秒落盘一次；
      // 租约超时会重新入队，崩溃最多损失数秒的任务状态。
      if (!force && (asyncWrite || now - lastPersistAt < 2_000)) return asyncWrite;
      lastPersistAt = now;
      mkdirSync(dirname(path), { recursive: true });
      const records = [...jobs.values()].map(({ _distributedRuntime, ...job }) => job);
      const savedWorkers = workerRecords();
      const revision = ++generation;
      if (!force) {
        // Serialize each batch in one event-loop turn. Completed results are final,
        // and recovery requeues leases. Pause, cancellation and completion take
        // a forced checkpoint and invalidate this in-flight progress snapshot.
        asyncWrite = writeCheckpoint(records, savedWorkers, revision)
          .catch((error) => onError(error))
          .finally(() => { asyncWrite = null; });
        return asyncWrite;
      }
      const temporary = `${path}.part`;
      const fd = openSync(temporary, "w");
      try {
        for (const chunk of checkpointChunks(records, savedWorkers)) writeFileSync(fd, chunk, "utf8");
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, path);
    },
  };
}

export function distributedResultDocument(job) {
  return {
    jobId: job.jobId,
    state: job.state,
    outputDir: job.options.outputDir,
    records: job.tasks.map((task) => {
      const row = task.result?.row ?? {};
      const artifact = task.uploads?.find((item) => /\.jpe?g$/i.test(item.name));
      const status = task.result?.skippedExisting ? "exists"
        : task.state === "completed" ? "success" : task.state === "cancelled" ? "cancelled"
          : task.state === "failed" ? "failed" : "pending";
      return {
        ...row,
        provider: task.payload.provider,
        source_id: task.payload.panoid,
        panoid: task.payload.panoid,
        status,
        filename: artifact?.name ?? row.filename ?? (task.result?.skippedExisting
          ? relative(job.options.outputDir, task.result.outputPath).replaceAll("\\", "/") : ""),
        error: task.result?.error ?? "",
      };
    }),
  };
}

export function writeDistributedResultDocument(job) {
  if (!["completed", "completed_with_errors", "cancelled"].includes(job.state)) return;
  const output = join(job.options.outputDir, "distributed_download_results.json");
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(`${output}.part`, JSON.stringify(distributedResultDocument(job), null, 2), "utf8");
  renameSync(`${output}.part`, output);
}
