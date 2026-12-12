import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { describe, it } from "node:test";
import { createServer } from "./server.js";
import { processExists } from "./area/queue.js";

const root = fileURLToPath(new URL(`../.integration/area-lifecycle/${randomUUID()}/`, import.meta.url));
mkdirSync(root, { recursive: true });
const bounds = [{ lat: 31, lng: 121 }, { lat: 31, lng: 121.001 }, { lat: 31.001, lng: 121.001 }, { lat: 31.001, lng: 121 }];

async function refusedProxy() {
  const listener = createTcpServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return `http://127.0.0.1:${port}`;
}

async function start(name, options = {}) {
  const directory = join(root, name);
  mkdirSync(directory, { recursive: true });
  const stateFile = join(directory, "queue.json");
  const server = createServer({ areaJobStateFile: stateFile, areaMetadataConcurrency: 4,
    areaMetadataInitialConcurrency: 4, areaMetadataFetchTimeoutMs: 250,
    areaCollectionRetryBaseMillis: 30, areaCollectionStallMillis: 20_000,
    areaPlanningStallMillis: 20_000, ...options });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const api = async (path, body, expected = 200) => {
    const response = await fetch(url + path, { method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
    const value = await response.json();
    assert.equal(response.status, expected, JSON.stringify(value));
    return value;
  };
  return { server, api, stateFile, directory, async close() {
    await server.shutdownAreaJobs();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  } };
}

async function until(api, jobId, predicate, timeout = 20_000, inspect) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const snapshot = await api(`/v1/area/jobs/${jobId}`);
    inspect?.(snapshot);
    if (predicate(snapshot)) return snapshot;
    await wait(20);
  }
  assert.fail(`区域任务 ${jobId} 未在 ${timeout} 毫秒内达到预期状态。`);
}

const terminal = (snapshot) => ["completed", "cancelled", "failed", "interrupted"].includes(snapshot.state);
const request = (proxyUrl, extra = {}) => ({ boundsCoordinates: bounds, crawlingDistanceMeters: 100,
  options: { proxyUrl }, collectionRequestId: randomUUID(), collectionRequestCreatedAtMillis: Date.now(), ...extra });

describe("区域任务真实进程生命周期", { timeout: 180_000 }, () => {
  it("实际连接拒绝达到五次恢复失败，终态稳定且结果具有执行版本", async () => {
    const service = await start("recovery");
    try {
      const job = await service.api("/v1/area/jobs", request(await refusedProxy()), 202);
      const failures = new Set();
      const pids = new Set();
      const result = await until(service.api, job.jobId, terminal, 20_000, (snapshot) => {
        if (snapshot.execution?.pid) pids.add(snapshot.execution.pid);
        if (snapshot.recovery) failures.add(snapshot.recovery.consecutiveFailures);
        if (snapshot.attemptFailure && !terminal(snapshot)) assert.equal(snapshot.state, "running");
      });
      assert.equal(result.state, "failed");
      assert.equal(result.recovery.consecutiveFailures, 5);
      assert.ok(failures.has(1) && failures.has(4));
      assert.ok(pids.size > 0);
      for (const pid of pids) assert.equal(processExists(pid), false);
      assert.match(result.recentErrors.join("\n"), /ECONNREFUSED|fetch failed|连接/);
      const data = await service.api(`/v1/area/jobs/${job.jobId}/result?executionId=${result.executionId}&revision=${result.terminalRevision}`);
      assert.equal(data.state, "failed");
      assert.equal(data.executionId, result.executionId);
      await service.api(`/v1/area/jobs/${job.jobId}/result?executionId=${randomUUID()}`, undefined, 409);
      const invalid = await service.api("/v1/area/jobs", request(await refusedProxy(), { boundsCoordinates: [bounds[0], bounds[2], bounds[1], bounds[3]] }), 202);
      await until(service.api, invalid.jobId, terminal);
      assert.equal((await service.api(`/v1/area/jobs/${job.jobId}`)).revision, result.revision);
      assert.equal(JSON.parse(readFileSync(data.outputPath, "utf8")).state, "failed");
    } finally { await service.close(); }
  });

  it("取消活动任务和排队任务，确认进程退出后队列继续", async () => {
    const service = await start("cancel", { areaCollectionRetryBaseMillis: 5_000 });
    try {
      const proxy = await refusedProxy();
      const first = await service.api("/v1/area/jobs", request(proxy), 202);
      const active = await until(service.api, first.jobId, (snapshot) => snapshot.stage === "recovering");
      const queued = await service.api("/v1/area/jobs", request(proxy), 202);
      assert.equal(queued.state, "queued");
      await service.api(`/v1/area/jobs/${queued.jobId}/cancel`, { executionId: queued.executionId }, 202);
      const persisted = JSON.parse(readFileSync(service.stateFile, "utf8"));
      assert.ok(persisted.jobs.find((job) => job.jobId === queued.jobId).snapshot.cancelRequestedAtMillis);
      await service.api(`/v1/area/jobs/${first.jobId}/cancel`, { executionId: first.executionId }, 202);
      const cancelled = await until(service.api, first.jobId, terminal);
      assert.equal(cancelled.state, "cancelled");
      assert.equal(processExists(active.execution.pid), false);
      const next = await service.api("/v1/area/jobs", request(proxy, { boundsCoordinates: [bounds[0], bounds[2], bounds[1], bounds[3]] }), 202);
      assert.equal((await until(service.api, next.jobId, terminal)).state, "failed");
      assert.equal((await service.api(`/v1/area/jobs/${queued.jobId}`)).state, "cancelled");
    } finally { await service.close(); }
    const restarted = await start("cancel");
    try {
      const jobs = (await restarted.api("/v1/area/jobs")).jobs;
      assert.ok(jobs.filter((job) => job.state === "cancelled").length >= 2);
      assert.ok(jobs.every((job) => !job.execution?.pid));
    } finally { await restarted.close(); }
  });

  it("按请求标识保存取消意图，并取消尚未到达的恢复请求", async () => {
    let service = await start("intent");
    const payload = request(await refusedProxy());
    try { await service.api(`/v1/area/jobs/by-request/${payload.collectionRequestId}/cancel`, {}, 202); }
    finally { await service.close(); }
    service = await start("intent");
    try {
      const job = await service.api("/v1/area/jobs", payload, 202);
      assert.equal(job.state, "cancelled");
      assert.equal((await service.api(`/v1/area/jobs/by-request/${payload.collectionRequestId}`)).jobId, job.jobId);
      const executionId = randomUUID();
      await service.api(`/v1/area/jobs/${job.jobId}/cancel`, { executionId, expectedExecutionId: job.executionId }, 202);
      const resumed = await service.api(`/v1/area/jobs/${job.jobId}/resume`, { executionId, expectedExecutionId: job.executionId }, 202);
      assert.equal(resumed.executionId, executionId);
      assert.equal(resumed.state, "cancelled");
      assert.equal((await service.api(`/v1/area/jobs/${job.jobId}/resume`, { executionId, expectedExecutionId: job.executionId }, 202)).executionId, executionId);
      await service.api(`/v1/area/jobs/${job.jobId}/cancel`, { executionId: job.executionId }, 409);
    } finally { await service.close(); }
  });

  it("独立采集期限终止恢复等待，控制器关闭保留待恢复任务", async () => {
    const service = await start("deadline", { areaCollectionStallMillis: 500, areaCollectionRetryBaseMillis: 5_000 });
    try {
      const job = await service.api("/v1/area/jobs", request(await refusedProxy()), 202);
      const result = await until(service.api, job.jobId, terminal);
      assert.equal(result.state, "failed");
      assert.ok(result.recovery.consecutiveFailures < 5);
    } finally { await service.close(); }
    const interrupted = await start("interrupted", { areaCollectionRetryBaseMillis: 5_000 });
    const job = await interrupted.api("/v1/area/jobs", request(await refusedProxy()), 202);
    await until(interrupted.api, job.jobId, (snapshot) => snapshot.stage === "recovering");
    await interrupted.close();
    const restarted = await start("interrupted");
    try {
      assert.equal((await restarted.api(`/v1/area/jobs/${job.jobId}`)).state, "interrupted");
      await wait(300);
      assert.equal((await restarted.api(`/v1/area/jobs/${job.jobId}`)).state, "interrupted");
    } finally { await restarted.close(); }
  });

  it("任务子进程异常退出后释放队列并保留错误", async () => {
    const service = await start("unexpected-exit", { areaCollectionRetryBaseMillis: 5_000 });
    try {
      const proxy = await refusedProxy();
      const job = await service.api("/v1/area/jobs", request(proxy), 202);
      const active = await until(service.api, job.jobId, (snapshot) => snapshot.stage === "recovering");
      const next = await service.api("/v1/area/jobs", request(proxy, { boundsCoordinates: [bounds[0], bounds[2], bounds[1], bounds[3]] }), 202);
      process.kill(active.execution.pid, "SIGKILL");
      const failed = await until(service.api, job.jobId, terminal);
      assert.equal(failed.state, "failed");
      assert.match(failed.recentErrors.join("\n"), /执行进程异常结束/);
      assert.equal(processExists(active.execution.pid), false);
      assert.equal((await until(service.api, next.jobId, terminal)).state, "failed");
    } finally { await service.close(); }
  });

  it("真实状态目录写入错误明确拒绝启动且释放写入程序", async () => {
    const directory = join(root, "state-error");
    const stateFile = join(directory, "queue.json");
    // Let the controller write its own credentials before exercising the queue writer.
    mkdirSync(`${stateFile}.tmp`, { recursive: true });
    const areaJobs = new Map();
    const service = await start("state-error", { areaJobStateFile: stateFile, areaJobs,
      distributedPairingCode: "PANOON-LIFECYCLE-STATE-ERROR" });
    try {
      await service.api("/v1/area/jobs", request(await refusedProxy()), 503);
      const health = await service.api("/health", undefined, 503);
      assert.equal(health.ok, false);
      const unavailable = await service.api("/v1/area/jobs", undefined, 503);
      assert.equal(unavailable.error, "area_state_unavailable");
      assert.ok([...areaJobs.values()].every((job) => !job.snapshot.execution?.pid));
      await assert.rejects(service.server.shutdownAreaJobs(), /EISDIR|EPERM|EACCES/);
    } finally {
      service.server.closeAllConnections();
      await new Promise((resolve, reject) => service.server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("实际密集区域规划期间取消，HTTP保持响应且后续任务继续", async () => {
    const service = await start("planning-deadline", { areaPlanningStallMillis: 15_000,
      areaCancelGraceMillis: 100, areaExitConfirmMillis: 2_000 });
    try {
      const corners = [{ lat: 20, lng: 110 }, { lat: 20, lng: 120 }, { lat: 30, lng: 120 }, { lat: 30, lng: 110 }];
      const polygon = corners.flatMap((point, index) => {
        const next = corners[(index + 1) % corners.length];
        return Array.from({ length: 10_000 }, (_, sample) => ({
          lat: point.lat + (next.lat - point.lat) * sample / 10_000,
          lng: point.lng + (next.lng - point.lng) * sample / 10_000,
        }));
      });
      const job = await service.api("/v1/area/jobs", request(await refusedProxy(), {
        boundsCoordinates: polygon, crawlingDistanceMeters: 10, strategy: "dense-rpc-grid",
      }), 202);
      const pids = new Set();
      let sawPlanning = false;
      let cancellationSent = false;
      let status;
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const healthStarted = performance.now();
        assert.equal((await service.api("/health")).ok, true);
        assert.ok(performance.now() - healthStarted < 2_000);
        status = await service.api(`/v1/area/jobs/${job.jobId}`);
        if (status.execution?.pid) pids.add(status.execution.pid);
        sawPlanning ||= Boolean(status.planning?.stage);
        if (sawPlanning && !cancellationSent) {
          cancellationSent = true;
          await service.api(`/v1/area/jobs/${job.jobId}/cancel`, { executionId: job.executionId }, 202);
        }
        if (terminal(status)) break;
        await wait(20);
      }
      assert.equal(sawPlanning, true);
      assert.equal(status.state, "cancelled");
      assert.equal(status.stopReason, "cancelled");
      for (const pid of pids) assert.equal(processExists(pid), false);
      const next = await service.api("/v1/area/jobs", request(await refusedProxy(), {
        boundsCoordinates: [bounds[0], bounds[2], bounds[1], bounds[3]],
      }), 202);
      assert.equal((await until(service.api, next.jobId, terminal)).state, "failed");
    } finally { await service.close(); }
  });
});
