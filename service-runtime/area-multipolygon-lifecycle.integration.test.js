import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import { createAreaRegion } from "../plugins/panoone.gsv/collector/region.mjs";
import { createServer } from "./server.js";
import { listenOnFetchablePort } from "./listen-support.mjs";
import { normalizeAreaJobRequest } from "./area/request.js";

it("完整区域几何通过真实任务进程取消、控制器重启和恢复，并保留几何身份", { timeout: 35_000 }, async () => {
  const directory = fileURLToPath(new URL(`../.integration/multipolygon-lifecycle/${randomUUID()}/`, import.meta.url));
  mkdirSync(directory, { recursive: true });
  const regionGeometry = { type: "MultiPolygon", coordinates: [
    [[[145.019, -37.828], [145.022, -37.828], [145.022, -37.825], [145.019, -37.825], [145.019, -37.828]],
      [[145.0192, -37.8278], [145.0194, -37.8278], [145.0194, -37.8276], [145.0192, -37.8276], [145.0192, -37.8278]]],
    [[[-73.932, 40.736], [-73.928, 40.736], [-73.928, 40.739], [-73.932, 40.739], [-73.932, 40.736]]],
  ] };
  const components = createAreaRegion(regionGeometry, { simplify: false }).components;
  const seedPoints = components.flatMap((component) => [component.interiorPoint,
    { lat: component.interiorPoint.lat + 0.00001, lng: component.interiorPoint.lng + 0.00001 }]);
  const listener = createTcpServer();
  const refusedPort = await listenOnFetchablePort(listener);
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  const request = { regionGeometry, seedPoints, crawlingDistanceMeters: 463,
    options: { proxyUrl: `http://127.0.0.1:${refusedPort}` }, outputDir: join(directory, "records") };
  const identity = normalizeAreaJobRequest(request);
  let server;
  let baseUrl;
  const start = async () => {
    server = createServer({ areaJobStateFile: join(directory, "queue.json"), areaMetadataConcurrency: 4,
      areaMetadataInitialConcurrency: 4, areaMetadataFetchTimeoutMs: 200, areaCollectionRetryBaseMillis: 20,
      areaCollectionStallMillis: 15_000, areaPlanningStallMillis: 15_000 });
    baseUrl = `http://127.0.0.1:${await listenOnFetchablePort(server)}`;
  };
  const close = async () => {
    if (!server) return;
    await server.shutdownAreaJobs();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server = null;
  };
  const api = async (path, body, expected = 200) => {
    const response = await fetch(baseUrl + path, { method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5_000) });
    const value = await response.json();
    assert.equal(response.status, expected, JSON.stringify(value));
    return value;
  };
  const until = async (jobId, predicate) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const snapshot = await api(`/v1/area/jobs/${jobId}`);
      if (predicate(snapshot)) return snapshot;
      await delay(10);
    }
    throw new Error("区域任务没有在期限内达到验证状态。");
  };
  try {
    await start();
    assert.equal((await api("/health")).regionGeometrySchemaVersion, 2);
    assert.equal((await api("/version")).areaMetadata.regionGeometrySchemaVersion, 2);
    const created = await api("/v1/area/jobs", request, 202);
    await until(created.jobId, (snapshot) => snapshot.progress.totalLocations > 0 && snapshot.state === "running");
    await api(`/v1/area/jobs/${created.jobId}/cancel`, { executionId: created.executionId }, 202);
    const cancelled = await until(created.jobId, (snapshot) => snapshot.state === "cancelled");
    assert.equal(cancelled.execution.pid, null);
    assert.equal(cancelled.execution.exitCode, 0);
    assert.equal(cancelled.input.polygonCount, 2);
    assert.equal(cancelled.input.holeCount, 1);
    assert.equal(cancelled.input.geometryFingerprint, identity.geometryFingerprint);
    await close();
    await start();
    const restored = await api(`/v1/area/jobs/${created.jobId}`);
    assert.equal(restored.state, "cancelled");
    assert.equal(restored.input.geometryFingerprint, identity.geometryFingerprint);
    const resumed = await api(`/v1/area/jobs/${created.jobId}/resume`, { executionId: randomUUID(), expectedExecutionId: created.executionId }, 202);
    const terminal = await until(created.jobId, (snapshot) => ["completed", "failed", "cancelled"].includes(snapshot.state));
    assert.equal(terminal.state, "failed");
    assert.equal(terminal.executionId, resumed.executionId);
    assert.equal(terminal.execution.pid, null);
    assert.equal(terminal.recovery.consecutiveFailures, 5);
    assert.equal(terminal.input.geometryFingerprint, identity.geometryFingerprint);
    assert.match(terminal.recentErrors.join("\n"), /ECONNREFUSED|连接|fetch failed/);
    const result = await api(`/v1/area/jobs/${created.jobId}/result?executionId=${terminal.executionId}&revision=${terminal.terminalRevision}`);
    assert.deepEqual(result.input.regionGeometry, identity.regionGeometry);
    assert.equal(result.input.geometryFingerprint, identity.geometryFingerprint);
    const output = JSON.parse(readFileSync(result.outputPath, "utf8"));
    assert.equal(output.input.plannerVersion, identity.plannerVersion);
    assert.deepEqual(output.input.regionGeometry, identity.regionGeometry);
  } finally {
    await close();
  }
});
