import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { findAreaBaselineSpec } from "../scripts/benchmarks/area-baseline-areas.mjs";
import { createAreaMetadataJob, cancelAreaMetadataJob } from "./area/job.js";
import { runAreaMetadataJob } from "./area/runner.js";
import { createServer } from "./server.js";

const outputRoot = fileURLToPath(new URL("../.integration/area-planning-tests/", import.meta.url));
mkdirSync(outputRoot, { recursive: true });

function startJob(boundsCoordinates) {
  let execution;
  const outputDir = mkdtempSync(`${outputRoot}job-`);
  const job = createAreaMetadataJob({ boundsCoordinates, crawlingDistanceMeters: 100, outputDir }, {
    now: Date.now,
    nextId: randomUUID,
    areaJobs: new Map(),
    enqueue: (queued) => { execution = runAreaMetadataJob(queued, { now: Date.now }); },
  });
  return { job, execution };
}

describe("区域任务规划集成", () => {
  it("HTTP 服务入口接入 Worker 规划并保持健康检查可用", { timeout: 10_000 }, async () => {
    const directory = mkdtempSync(`${outputRoot}http-state-`);
    const service = createServer({ areaJobStateFile: join(directory, "queue.json"), distributedStateFile: join(directory, "distributed.json") });
    await new Promise((resolve, reject) => {
      service.once("error", reject);
      service.listen(0, "127.0.0.1", resolve);
    });
    const baseUrl = `http://127.0.0.1:${service.address().port}`;
    try {
      const corners = findAreaBaselineSpec("melbourne-small").boundsCoordinates;
      const response = await fetch(`${baseUrl}/v1/area/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          boundsCoordinates: [corners[0], corners[2], corners[1], corners[3]],
          outputDir: mkdtempSync(`${outputRoot}http-`),
        }),
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(response.status, 202);
      const created = await response.json();
      let snapshot = created;
      const deadline = Date.now() + 5_000;
      while (snapshot.state !== "failed" && Date.now() < deadline) {
        await wait(5);
        const progress = await fetch(`${baseUrl}/v1/area/jobs/${created.jobId}`, { signal: AbortSignal.timeout(5_000) });
        assert.equal(progress.status, 200);
        snapshot = await progress.json();
      }
      assert.equal(snapshot.state, "failed");
      assert.equal(snapshot.fatalError, true);
      assert.match(snapshot.recentErrors.join("\n"), /无效/);
      const health = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(5_000) });
      assert.equal(health.status, 200);
      const healthStatus = await health.json();
      assert.equal(healthStatus.ok, true);
      assert.equal(healthStatus.runtime.protocolVersion, 2);
      assert.equal(healthStatus.runtime.pid, process.pid);
    } finally {
      await service.shutdownAreaJobs();
      service.closeAllConnections();
      await new Promise((resolve, reject) => service.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("无效多边形立即结束任务并保存失败结果", { timeout: 10_000 }, async () => {
    const corners = findAreaBaselineSpec("melbourne-small").boundsCoordinates;
    const { job, execution } = startJob([corners[0], corners[2], corners[1], corners[3]]);
    await execution;
    assert.equal(job.snapshot.state, "failed");
    assert.equal(job.snapshot.fatalError, true);
    assert.equal(job.snapshot.recovery.status, "failed");
    assert.equal(job.snapshot.recovery.consecutiveFailures, 0);
    assert.match(job.snapshot.recentErrors.join("\n"), /无效/);
    const result = JSON.parse(readFileSync(job.snapshot.result.outputPath, "utf8"));
    assert.equal(result.state, "failed");
    assert.equal(result.checkedLocations, 0);
  });

  it("Worker 规划期间发布进度并响应任务取消", { timeout: 10_000 }, async () => {
    const corners = findAreaBaselineSpec("new-york-medium").boundsCoordinates;
    const bounds = corners.flatMap((start, index) => {
      const end = corners[(index + 1) % corners.length];
      return Array.from({ length: 1_000 }, (_, step) => ({
        lat: start.lat + (end.lat - start.lat) * step / 1_000,
        lng: start.lng + (end.lng - start.lng) * step / 1_000,
      }));
    });
    const { job, execution } = startJob(bounds);
    try {
      while (!job.snapshot.planning && !["failed", "cancelled", "completed"].includes(job.snapshot.state)) await wait(1);
      assert.ok(job.snapshot.planning);
      assert.equal(job.snapshot.stage, "planning");
      cancelAreaMetadataJob(job, Date.now, [], job.jobId);
      await execution;
      assert.equal(job.snapshot.state, "cancelled");
      assert.equal(job.snapshot.recovery.status, "cancelled");
      assert.equal(job.snapshot.scheduler.dispatchedProbes, 0);
      assert.equal(job.snapshot.scheduler.activeConcurrency, 0);
      const result = JSON.parse(readFileSync(job.snapshot.result.outputPath, "utf8"));
      assert.equal(result.state, "cancelled");
      assert.equal(result.terminationReason, "cancelled");
      assert.deepEqual(result.input.boundsCoordinates, bounds);
    } finally {
      cancelAreaMetadataJob(job, Date.now, [], job.jobId);
      await execution;
    }
  });
});
