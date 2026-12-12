import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, it } from "node:test";
import { prepareAreaProbePlan } from "../plugins/panoone.gsv/collector/probe-plan.mjs";
import { AREA_EXECUTION_OPTION_NAMES, areaExecutionOptions } from "./area/execution-options.js";
import { collectAreaMetadata } from "./area/gsv-collector.js";
import { areaProbeKey, createAreaJobJournalWriter, loadAreaJobJournal } from "./area/journal.js";
import { persistAreaJobQueueState, restoreAreaJobQueueState } from "./area/queue.js";
import { createAreaMetadataJob } from "./area/job.js";
import { runAreaMetadataJob } from "./area/runner.js";
import { AREA_REQUEST_CLOCK_TOLERANCE_MILLIS, AREA_REQUEST_VALIDITY_MILLIS, pruneAreaCancellationRequests, validateCollectionRequest } from "./area/request-lifetime.js";
import { createServer } from "./server.js";
import { listenOnFetchablePort } from "./listen-support.mjs";

const root = fileURLToPath(new URL(`../.integration/area-review/${randomUUID()}/`, import.meta.url));
mkdirSync(root, { recursive: true });
const bounds = [{ lat: 31, lng: 121 }, { lat: 31, lng: 121.01 }, { lat: 31.01, lng: 121.01 }, { lat: 31.01, lng: 121 }];
const seeds = [{ lat: 31.002, lng: 121.002 }, { lat: 31.008, lng: 121.008 }];
const request = { boundsCoordinates: bounds, seedPoints: seeds, crawlingDistanceMeters: 100,
  strategy: "dense-rpc-grid", options: { legacyCompatibility: false }, outputDir: root };

describe("区域采集运行与恢复", () => {
  it("真实规划在生成坐标前报告预计点数并拒绝超过内存预算的任务", async () => {
    const progress = [];
    await assert.rejects(prepareAreaProbePlan({ bounds, crawlingDistanceMeters: 10, usesOfficialMetadata: true },
      { memoryBudgetBytes: 1024, onProgress: (value) => progress.push(value) }), (error) => {
      assert.equal(error.code, "AREA_PLANNING_MEMORY_LIMIT");
      assert.match(error.message, /采样点.*内存.*增大采样间隔或缩小区域面积/);
      assert.ok(error.resourceEstimate.estimatedPoints > 1000);
      return true;
    });
    assert.equal(progress[0].stage, "estimating");
    assert.equal(progress[0].processedCandidates, 0);
    assert.equal(progress.some((value) => value.stage === "sampling"), false);
  });

  it("已经完成全部探测点的任务继续执行后保留完成数量，并注明旧记录缺少统计", async () => {
    const result = await collectAreaMetadata(request, { completedProbeKeys: new Set(seeds.map(areaProbeKey)) });
    assert.equal(result.checkedLocations, seeds.length);
    assert.equal(result.coverageQa.probeSummary.unprocessedProbes, 0);
    assert.equal(result.coverageQa.probeSummary.complete, true);
    assert.equal(result.coverageQa.historicalObservationStatisticsComplete, false);
    assert.equal(result.coverageQa.resumedProbesWithoutObservations, seeds.length);
  });

  it("journal 保存探测统计并在继续采集时恢复累计数量", async () => {
    const path = join(root, "observations.ndjson");
    const journal = await createAreaJobJournalWriter(path);
    for (const point of seeds) journal.append({ type: "probe", key: areaProbeKey(point), observation: {
      candidateObservations: 3, acceptedObservations: 0, filteredObservations: 3, dateFilteredObservations: 3,
    } });
    assert.equal(journal.flush(), true);
    const resumed = await loadAreaJobJournal(path);
    const result = await collectAreaMetadata(request, resumed);
    assert.equal(result.coverageQa.probeSummary.complete, true);
    assert.equal(result.coverageQa.probeSummary.candidateObservations, 6);
    assert.equal(result.coverageQa.probeSummary.dateFilteredObservations, 6);
    assert.equal(result.observationMetrics.candidateObservations, 6);
    assert.equal(result.observationMetrics.filteredObservations, 6);
    assert.equal(result.coverageQa.historicalObservationStatisticsComplete, true);
  });

  it("进入探测阶段后实际取消网络连接，正常生成取消结果文件", async () => {
    const queue = [];
    const job = createAreaMetadataJob(request, { now: Date.now, areaJobs: new Map(), nextId: randomUUID,
      enqueue: (value) => queue.push(value) });
    await job.enqueuePromise;
    assert.equal(queue.shift(), job);
    const cancellation = new AbortController();
    let probing = false;
    await runAreaMetadataJob(job, { now: Date.now, signal: cancellation.signal, fetchTimeoutMs: 100,
      persist: () => {
        if (job.snapshot.stage !== "probing" || probing) return;
        probing = true;
        setImmediate(() => { job.cancelRequested = true; cancellation.abort(new Error("用户取消区域采集")); });
      } });
    assert.equal(probing, true);
    assert.equal(job.snapshot.state, "cancelled");
    assert.equal(job.snapshot.cleanupError, undefined);
    assert.ok(existsSync(job.snapshot.result.outputPath));
    const result = JSON.parse(readFileSync(job.snapshot.result.outputPath, "utf8"));
    assert.equal(result.state, "cancelled");
    assert.ok(existsSync(result.files.panoidsTxt));
  });

  it("兼容版本 1 和版本 2 的队列，损坏文件明确报告路径并保持原文件", () => {
    for (const version of [1, 2]) {
      const path = join(root, `queue-v${version}.json`);
      writeFileSync(path, JSON.stringify({ version, jobs: [], queue: [] }));
      restoreAreaJobQueueState(path, new Map(), [], Date.now);
    }
    const path = join(root, "queue-corrupt.json");
    writeFileSync(path, "{");
    assert.throws(() => restoreAreaJobQueueState(path, new Map(), [], Date.now), (error) => {
      assert.equal(error.code, "AREA_QUEUE_STATE_INVALID");
      assert.ok(error.message.includes(path));
      assert.match(error.message, /recover-area-queue\.ps1/);
      return true;
    });
    assert.equal(readFileSync(path, "utf8"), "{");
  });

  it("执行参数完整包含请求间隔和内存预算，并拒绝不可传递的数据", () => {
    const options = { googleMapsKey: "", concurrency: 8, initialConcurrency: 4, schedulerMode: "fixed-concurrency",
      fetchTimeoutMs: 200, searchMode: "rpc", stallMillis: 1000, retryBaseMillis: 50,
      legacyRequestIntervalMs: 120, planningMemoryBudgetBytes: 1024 ** 2 };
    assert.deepEqual(Object.keys(options).sort(), [...AREA_EXECUTION_OPTION_NAMES].sort());
    assert.deepEqual(areaExecutionOptions(options), options);
    assert.throws(() => areaExecutionOptions({ concurrency: () => 8 }), /无法通过进程通信传递/);
  });

  it("取消记录的保留期限覆盖请求有效期，过期请求无法重新建立任务", () => {
    const timestamp = Date.now();
    const id = randomUUID();
    const created = timestamp - AREA_REQUEST_VALIDITY_MILLIS - AREA_REQUEST_CLOCK_TOLERANCE_MILLIS - 1;
    const records = new Map([[id, { cancelRequestedAtMillis: created }], ["recent", { cancelRequestedAtMillis: timestamp }]]);
    pruneAreaCancellationRequests(records, timestamp);
    assert.equal(records.has(id), false);
    assert.equal(records.has("recent"), true);
    assert.throws(() => validateCollectionRequest({ collectionRequestId: id, collectionRequestCreatedAtMillis: created }, timestamp),
      { status: 410 });
    validateCollectionRequest({ collectionRequestId: randomUUID(), collectionRequestCreatedAtMillis: timestamp }, timestamp);
    assert.throws(() => validateCollectionRequest({ collectionRequestId: randomUUID() }, timestamp), { status: 400 });
  });

  it("真实遗留进程超过确认期限后停止自动检查，继续操作重新检查进程身份", { timeout: 35_000 }, async () => {
    const jobs = new Map();
    const queue = [];
    const job = createAreaMetadataJob({ ...request, strategy: "official-metadata" },
      { now: Date.now, areaJobs: jobs, nextId: randomUUID, enqueue: (value) => queue.push(value) });
    const child = fork(new URL("./area/execution-child.js", import.meta.url), [job.jobId, job.snapshot.executionId],
      { windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"], execArgv: [] });
    const stopped = new Promise((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
    job.snapshot.state = "running";
    job.snapshot.execution = { pid: child.pid, executionId: job.snapshot.executionId, startedAtMillis: Date.now() };
    const stateFile = join(root, "exit-confirmation.json");
    persistAreaJobQueueState(stateFile, jobs, [], job.jobId);
    const server = createServer({ googleMapsKey: "", areaJobStateFile: stateFile });
    const port = await listenOnFetchablePort(server);
    const status = async () => (await fetch(`http://127.0.0.1:${port}/v1/area/jobs/${job.jobId}`)).json();
    const until = async (predicate) => {
      const deadline = Date.now() + 25_000;
      while (Date.now() < deadline) {
        const value = await status();
        if (predicate(value)) return value;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.fail("等待真实进程退出确认超时。");
    };
    try {
      const failed = await until((value) => value.state === "stop_failed");
      assert.equal(failed.pendingExitConfirmation, true);
      assert.ok(failed.execution.exitConfirmationChecks > 0);
      await new Promise((resolve) => setTimeout(resolve, 2200));
      assert.equal((await status()).execution.exitConfirmationChecks, failed.execution.exitConfirmationChecks);
      child.kill();
      await stopped;
      const checked = await fetch(`http://127.0.0.1:${port}/v1/area/jobs/${job.jobId}/check-exit`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ executionId: job.snapshot.executionId }),
      });
      assert.equal(checked.status, 200);
      assert.equal((await checked.json()).state, "interrupted");
      const response = await fetch(`http://127.0.0.1:${port}/v1/area/jobs/${job.jobId}/resume`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ executionId: randomUUID(), expectedExecutionId: job.snapshot.executionId }),
      });
      assert.equal(response.status, 202);
      const final = await until((value) => value.state === "failed");
      assert.equal(final.execution.exitCode, 0);
      assert.equal(final.pendingExitConfirmation, false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await stopped;
      await server.shutdownAreaJobs();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
