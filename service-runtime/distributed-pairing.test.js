import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { createServer } from "./server.js";
import { listenOnFetchablePort } from "./listen-support.mjs";

function fixtureRoot() {
  const root = join(tmpdir(), `panoon-distributed-pairing-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  return root;
}

async function closeServer(server) {
  await server.shutdownAreaJobs();
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test("pairing handshake reports actionable auth and compatibility details", async (context) => {
  const root = fixtureRoot();
  const pairingCode = "PAIR-TEST-42";
  const server = createServer({
    distributedPairingCode: pairingCode,
    areaJobStateFile: join(root, "area.json"),
    distributedStateFile: join(root, "distributed.json"),
  });
  context.after(() => closeServer(server));
  const port = await listenOnFetchablePort(server);
  const base = `http://127.0.0.1:${port}`;
  const post = async (path, body) => {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  const missing = await post("/v1/distributed/connect", {});
  assert.equal(missing.status, 403);
  assert.equal(missing.body.error, "invalid_pairing_code");
  assert.equal(missing.body.diagnostics?.stage, "pairing");
  assert.equal(missing.body.diagnostics?.retryable, false);

  const wrong = await post("/v1/distributed/connect", { pairingCode: "WRONG-CODE" });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error, "invalid_pairing_code");
  assert.equal(wrong.body.diagnostics?.code, "invalid_pairing_code");

  const connected = await post("/v1/distributed/connect", { pairingCode });
  assert.equal(connected.status, 200);
  assert.equal(connected.body.ok, true);
  assert.equal(connected.body.handshake?.status, "accepted");
  assert.equal(typeof connected.body.controller.instanceId, "string");
  assert.equal(connected.body.controller.capabilities.discovery, true);
  assert.equal(connected.body.controller.capabilities.workerLeave, true);
  assert.equal(connected.body.controller.capabilities.progressTelemetry, true);
});

test("worker heartbeat exposes metrics and transitions from online to offline with a diagnostic age", async (context) => {
  const root = fixtureRoot();
  let clock = 10_000;
  const pairingCode = "PAIR-STATUS-42";
  const server = createServer({
    now: () => clock,
    distributedPairingCode: pairingCode,
    areaJobStateFile: join(root, "area.json"),
    distributedStateFile: join(root, "distributed.json"),
  });
  context.after(() => closeServer(server));
  const port = await listenOnFetchablePort(server);
  const base = `http://127.0.0.1:${port}`;
  const post = async (path, body, token) => {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { "x-panoon-node-token": token } : {}) },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const version = "0.6.4";
  const registered = await post("/v1/distributed/workers/register", {
    pairingCode, version, protocolVersion: "p3.2", name: "Status fixture", capacity: { maxWorkers: 2 },
  });
  assert.equal(registered.status, 201);
  const worker = registered.body;

  const heartbeat = await post(`/v1/distributed/workers/${worker.nodeId}/heartbeat`, {
    version, protocolVersion: "p3.2", state: "running",
    current: { jobId: "job_status", taskId: "task_status", panoid: "pano_status" },
    metrics: { bytesPerSecond: 2048, activeBytesPerSecond: 1800, totalBytes: 8192, imagesPerMinute: 12, success: 4 },
  }, worker.nodeToken);
  assert.equal(heartbeat.status, 200);
  assert.equal(heartbeat.body.worker.metrics.bytesPerSecond, 2048);
  assert.equal(heartbeat.body.worker.metrics.activeBytesPerSecond, 1800);
  assert.equal(heartbeat.body.worker.metrics.totalBytes, 8192);
  assert.equal(heartbeat.body.worker.connection.status, "online");
  assert.equal(heartbeat.body.worker.connection.heartbeatAgeMillis, 0);

  const online = await (await fetch(`${base}/v1/distributed/workers`)).json();
  const onlineWorker = online.workers.find((item) => item.nodeId === worker.nodeId);
  assert.equal(onlineWorker.connection.status, "online");
  assert.equal(onlineWorker.metrics.activeBytesPerSecond, 1800);
  assert.equal(online.summary.online, 1);

  clock += 15_001;
  const offline = await (await fetch(`${base}/v1/distributed/workers`)).json();
  const offlineWorker = offline.workers.find((item) => item.nodeId === worker.nodeId);
  assert.equal(offlineWorker.connection.status, "offline");
  assert.equal(offlineWorker.connection.heartbeatAgeMillis, 15_001);
  assert.equal(offlineWorker.connection.staleAfterMillis, 15_000);
  assert.equal(offline.summary.online, 0);
});
