import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { classifyAreaProbeFailure, createAreaProbeHttpError } from "./area-probe-feedback.js";
import * as requestDiagnostics from "../plugins/panoone.gsv/collector/request-diagnostics.mjs";
import { fetchStreetViewCandidates, fetchStreetViewCandidatesCoverageTile, fetchStreetViewCandidatesRpc, fetchStreetViewMetadata, requestTimeoutSignal } from "../plugins/panoone.gsv/collector/streetview.mjs";
import { createCollectionNetwork } from "./network-proxy.js";
import { collectionNetworkRoute } from "./network-proxy.js";
import { listenOnFetchablePort } from "./listen-support.mjs";
import { createServer } from "./server.js";
import { collectAreaMetadata, serviceCollectorHost as host } from "./area/gsv-collector.js";

// These requests run with the service's diagnostics and proxy routes, as in an area job.
const describeAreaNetworkRoute = (options) => requestDiagnostics.describeAreaNetworkRoute(options, host);
const diagnoseStreetViewRequest = (point, options, request, operation) =>
  requestDiagnostics.diagnoseStreetViewRequest(point, { ...options, host }, request, operation);

const point = { lat: -37.83, lng: 145.02 };

async function unusedPort() {
  const server = net.createServer();
  const port = await listenOnFetchablePort(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("真实代理连接失败保留 endpoint、cause、请求次数及分类", async () => {
  const proxyUrl = `http://127.0.0.1:${await unusedPort()}`;
  const network = createCollectionNetwork(proxyUrl);
  const options = { fetchImpl: network.fetch, timeoutMs: 2_000, radiusMeters: 50,
    apiKey: "diagnostic-redaction-check", proxyUrl, networkRoute: describeAreaNetworkRoute({ proxyUrl }), host };
  try {
    for (const collect of [fetchStreetViewMetadata, fetchStreetViewCandidatesCoverageTile, fetchStreetViewCandidatesRpc]) {
      await assert.rejects(collect(point, options), (error) => {
        assert.match(error.message, /ECONNREFUSED/);
        assert.match(error.message, /127\.0\.0\.1/);
        assert.match(error.message, /cause:/);
        assert.equal(error.requestDiagnostics.timeoutMs, 2_000);
        assert.equal(error.requestDiagnostics.network, `proxy ${proxyUrl}`);
        assert.deepEqual(error.requestDiagnostics.location, point);
        assert.equal(classifyAreaProbeFailure(error).category, "transport");
        assert.ok(!JSON.stringify(error.requestDiagnostics).includes(options.apiKey));
        assert.ok(!error.message.includes("?key="));
        if (collect === fetchStreetViewCandidatesRpc) {
          assert.equal(error.requestDiagnostics.previousAttempts.length, 2);
          assert.equal(error.requestDiagnostics.previousAttempts[1].attempt, "2/2");
          assert.match(error.requestDiagnostics.previousAttempts[0].endpoint, /SingleImageSearch$/);
        }
        return true;
      });
    }
    await assert.rejects(fetchStreetViewCandidates(point, { ...options, searchMode: "race" }), (error) => {
      assert.ok(error.cause instanceof AggregateError);
      assert.equal(error.requestDiagnostics.requests.length, 2);
      assert.doesNotThrow(() => JSON.stringify(error.requestDiagnostics));
      return true;
    });
  } finally {
    await network.close();
  }
});

test("真实连接等待超时保留 TimeoutError 和耗时", async () => {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const port = await listenOnFetchablePort(server);
  const proxyUrl = `http://127.0.0.1:${port}`;
  const network = createCollectionNetwork(proxyUrl);
  try {
    await assert.rejects(fetchStreetViewCandidatesCoverageTile(point, {
      fetchImpl: network.fetch, timeoutMs: 100, networkRoute: describeAreaNetworkRoute({ proxyUrl }), host,
    }), (error) => {
      assert.equal(error.name, "TimeoutError");
      assert.equal(classifyAreaProbeFailure(error).category, "timeout");
      assert.equal(error.requestDiagnostics.phase, "等待响应");
      assert.ok(error.requestDiagnostics.elapsedMs >= 80);
      assert.match(error.requestDiagnostics.tile, /^17\//);
      return true;
    });
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await network.close();
  }
});

test("采集结果保存真实网络错误的结构化诊断信息", async () => {
  const proxyUrl = `http://127.0.0.1:${await unusedPort()}`;
  const network = createCollectionNetwork(proxyUrl);
  try {
    const result = await collectAreaMetadata({
      strategy: "fast-geophoto", crawlingDistanceMeters: 463,
      boundsCoordinates: [{ lat: -37.83, lng: 145.02 }, { lat: -37.83, lng: 145.0201 },
        { lat: -37.8301, lng: 145.0201 }, { lat: -37.8301, lng: 145.02 }],
      options: { proxyUrl, searchMode: "geophoto", legacyCompatibility: false },
    }, { fetchImpl: network.fetch, concurrency: 1, initialConcurrency: 1 });
    assert.ok(result.errorCount > 0);
    assert.equal(result.successResults.length, 0);
    assert.equal(result.errorResults[0].diagnostics.network, `proxy ${proxyUrl}`);
    assert.match(result.errorResults[0].diagnostics.error, /ECONNREFUSED/);
    assert.equal(result.errorResults[0].diagnostics.timeoutMs, 6_000);
    assert.doesNotThrow(() => JSON.stringify(result));
  } finally {
    await network.close();
  }
});

test("真实 HTTP 响应保留读取阶段、HTTP 状态及 Retry-After", async () => {
  const server = http.createServer((request, response) => {
    if (request.url === "/limited") {
      response.writeHead(429, { "retry-after": "2" });
      response.end();
    } else {
      response.writeHead(200, { "content-type": "application/json" });
      response.flushHeaders();
    }
  });
  const port = await listenOnFetchablePort(server);
  try {
    for (const path of ["/limited", "/body"]) {
      const url = `http://127.0.0.1:${port}${path}`;
      await assert.rejects(diagnoseStreetViewRequest(point, { timeoutMs: 150 }, { url, label: "HTTP" }, async (diagnostics) => {
        const response = await fetch(url, { signal: requestTimeoutSignal(150) });
        diagnostics.status = response.status;
        if (!response.ok) throw createAreaProbeHttpError("HTTP", response);
        diagnostics.phase = "读取响应内容";
        return response.text();
      }), (error) => {
        if (path === "/limited") {
          assert.equal(error.status, 429);
          assert.equal(error.retryAfterMs, 2_000);
          assert.equal(classifyAreaProbeFailure(error).category, "rate-limit");
        } else {
          assert.equal(error.requestDiagnostics.status, 200);
          assert.equal(error.requestDiagnostics.phase, "读取响应内容");
          assert.equal(classifyAreaProbeFailure(error).category, "timeout");
        }
        return true;
      });
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(describeAreaNetworkRoute({ proxyUrl: "http://username:password@127.0.0.1:7890" }), "proxy http://127.0.0.1:7890");
  assert.equal(describeAreaNetworkRoute({ proxyUrl: null }), "direct");
  assert.equal(describeAreaNetworkRoute(), collectionNetworkRoute(undefined));
});

test("Python 通过真实控制服务保存失败结果及诊断文件", { skip: !process.env.PANOON_TEST_PYTHON, timeout: 40_000 }, async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  mkdirSync(join(root, ".integration"), { recursive: true });
  const directory = mkdtempSync(join(root, ".integration", "google-error-diagnostics-"));
  const server = createServer({ googleMapsKey: "", areaJobStateFile: join(directory, "queue.json"), distributedStateFile: join(directory, "distributed.json") });
  const port = await listenOnFetchablePort(server);
  try {
    const output = await new Promise((resolve, reject) => {
      const child = spawn(process.env.PANOON_TEST_PYTHON, [join(root, "scripts/tests/check_google_failure_diagnostics.py"),
        `http://127.0.0.1:${port}`, directory], { cwd: root, windowsHide: true, timeout: 30_000 });
      let text = "";
      child.stdout.on("data", (data) => { text += data; });
      child.stderr.on("data", (data) => { text += data; });
      child.on("error", reject);
      child.on("exit", (code) => code === 0 ? resolve(text) : reject(new Error(text)));
    });
    assert.match(output, /configuration-error/);
    const manifest = JSON.parse(readFileSync(join(directory, "session.json"), "utf8"));
    const source = join(directory, manifest.batches[0].directory);
    const diagnostics = JSON.parse(readFileSync(join(source, "google-error.json"), "utf8"));
    assert.equal(diagnostics.terminationReason, "configuration-error");
    assert.equal(JSON.parse(readFileSync(join(source, "google-result.json"), "utf8")).state, "failed");
    assert.match(diagnostics.errorResults[0].message, /GOOGLE_MAPS_API_KEY/);
  } finally {
    await server.shutdownAreaJobs();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
