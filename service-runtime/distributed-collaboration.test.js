import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import dgram from "node:dgram";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "./server.js";
import { listenOnFetchablePort } from "./listen-support.mjs";
import { createDistributedJob } from "./distributed/jobs.js";
import { distributedJobSnapshot, leaseDistributedGroup, leaseDistributedTask, requeueExpiredDistributedLeases, transitionDistributedTask } from "./distributed/tasks.js";
import { discoveryRequestProof, discoveryResponseProof } from "./distributed/discovery.js";
import { createDistributedSessionStore } from "./distributed-session-store.js";

const pairingCode = "ABCD-2345";

function createServerWithOrigins(options, origins) {
  const previous = process.env.PANOON_ALLOWED_ORIGINS;
  try {
    process.env.PANOON_ALLOWED_ORIGINS = origins;
    return createServer(options);
  } finally {
    if (previous === undefined) delete process.env.PANOON_ALLOWED_ORIGINS;
    else process.env.PANOON_ALLOWED_ORIGINS = previous;
  }
}

async function withServer(options, run) {
  const directory = mkdtempSync(join(tmpdir(), "panoon-collaboration-"));
  const service = createServer({ areaJobStateFile: join(directory, "area.json"), distributedStateFile: join(directory, "distributed.json"), distributedPairingCode: pairingCode, ...options });
  const port = await listenOnFetchablePort(service);
  const post = async (path, body = {}, token = null, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { "x-panoon-node-token": token } : {}), ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const get = async (path, headers = {}) => (await fetch(`http://127.0.0.1:${port}${path}`, { headers })).json();
  const register = (overrides = {}) => post("/v1/distributed/workers/register", { pairingCode, version: "0.6.4", protocolVersion: "p3.2", name: "Study laptop", providers: ["google", "mapillary"], capacity: { maxWorkers: 1 }, ...overrides });
  try { await run({ post, get, register, directory }); } finally {
    await service.shutdownAreaJobs();
    await new Promise((resolve) => service.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
}

test("handshake authenticates the stable controller identity and explains rejection stages", async () => {
  await withServer({ controllerId: "stable-controller", lanSharingEnabled: true, isLoopbackRequest: () => false }, async ({ post }) => {
    const accepted = await post("/v1/distributed/connect", { pairingCode, expectedControllerId: "stable-controller", clientNonce: "worker-nonce", clientProtocolVersion: "p3.2" });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.controller.id, "stable-controller");
    assert.equal(accepted.body.controller.capabilities.workerLeave, true);
    assert.equal(accepted.body.handshake.clientNonce, "worker-nonce");
    const wrongCode = await post("/v1/distributed/connect", { pairingCode: "WRONG-CODE" });
    assert.equal(wrongCode.status, 403);
    assert.equal(wrongCode.body.diagnostics.stage, "pairing");
    const changed = await post("/v1/distributed/connect", { pairingCode, expectedControllerId: "another-controller" });
    assert.equal(changed.status, 409);
    assert.equal(changed.body.error, "controller_identity_changed");
    const incompatible = await post("/v1/distributed/connect", { pairingCode, clientProtocolVersion: "p1.0" });
    assert.equal(incompatible.status, 426);
    assert.equal(incompatible.body.diagnostics.stage, "compatibility");
  });
});

test("local pairing endpoint reveals the active code only to loopback callers", async () => {
  await withServer({ controllerId: "local-pairing-controller" }, async ({ directory }) => {
    const service = createServerWithOrigins({
      areaJobStateFile: join(directory, "second-area.json"),
      distributedStateFile: join(directory, "second-distributed.json"),
      distributedPairingCode: "004271",
      controllerId: "local-pairing-controller",
    }, "http://192.168.1.20:1420");
    const port = await listenOnFetchablePort(service);
    try {
      const local = await fetch(`http://127.0.0.1:${port}/v1/distributed/local-pairing`);
      assert.equal(local.status, 200);
      assert.deepEqual(await local.json(), {
        ok: true,
        pairingCode: "004271",
        controllerId: "local-pairing-controller",
        controllerName: "PanoOne Controller",
      });
      const remoteOrigin = await fetch(`http://127.0.0.1:${port}/v1/distributed/local-pairing`, {
        headers: { origin: "http://192.168.1.20:1420" },
      });
      assert.equal(remoteOrigin.status, 403);
      const rejected = await remoteOrigin.json();
      assert.equal(rejected.error, "local_pairing_origin_forbidden", "a globally allowed remote Origin must still not read the local secret");
      assert.equal(rejected.pairingCode, undefined);
      const localOrigin = await fetch(`http://127.0.0.1:${port}/v1/distributed/local-pairing`, {
        headers: { origin: "http://127.0.0.1:1420" },
      });
      assert.equal(localOrigin.status, 200);
      assert.equal((await localOrigin.json()).pairingCode, "004271");
      for (const path of ["/health", "/version", "/v1/distributed/workers"]) {
        const ordinary = await (await fetch(`http://127.0.0.1:${port}${path}`)).json();
        assert.equal(JSON.stringify(ordinary).includes("004271"), false, `${path} must not reveal the pairing code`);
        assert.equal(ordinary.pairingCode, undefined);
      }
    } finally {
      await service.shutdownAreaJobs();
      await new Promise((resolve) => service.close(resolve));
    }
  });

  await withServer({ isLoopbackRequest: () => false }, async ({ directory }) => {
    const service = createServer({
      areaJobStateFile: join(directory, "remote-area.json"),
      distributedStateFile: join(directory, "remote-distributed.json"),
      distributedPairingCode: "004271",
      isLoopbackRequest: () => false,
    });
    const port = await listenOnFetchablePort(service);
    try {
      const remote = await fetch(`http://127.0.0.1:${port}/v1/distributed/local-pairing`, {
        headers: { origin: "http://127.0.0.1:1420" },
      });
      assert.equal(remote.status, 403);
      const rejected = await remote.json();
      assert.equal(rejected.error, "local_pairing_requires_loopback");
      assert.equal(rejected.pairingCode, undefined);
    } finally {
      await service.shutdownAreaJobs();
      await new Promise((resolve) => service.close(resolve));
    }
  });
});

test("controller identity survives restart and HTTP lifecycle serves authenticated LAN discovery", { timeout: 5000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "panoon-discovery-lifecycle-"));
  const settings = { areaJobStateFile: join(directory, "area.json"), distributedStateFile: join(directory, "distributed.json"), lanSharingEnabled: true, lanDiscovery: true, discoveryPort: 0, discoveryAddress: "127.0.0.1" };
  const client = dgram.createSocket("udp4");
  let service;
  let identity;
  try {
    await new Promise((resolve) => client.bind(0, "127.0.0.1", resolve));
    for (let run = 0; run < 2; run += 1) {
      service = createServer(settings);
      const port = await listenOnFetchablePort(service);
      const credentials = JSON.parse(readFileSync(join(directory, "controller-credentials.json"), "utf8"));
      assert.match(credentials.pairingCode, /^\d{6}$/);
      const response = await fetch(`http://127.0.0.1:${port}/v1/distributed/connect`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pairingCode: credentials.pairingCode }) });
      const handshake = await response.json();
      assert.equal(response.status, 200);
      if (identity) assert.equal(handshake.controller.id, identity);
      identity = handshake.controller.id;
      assert.equal(handshake.controller.discovery.status, "ready");
      const nonce = "fedcba9876543210fedcba9876543210";
      const message = once(client, "message");
      client.send(Buffer.from(JSON.stringify({ type: "panoon-discover", version: 1, nonce, proof: discoveryRequestProof(credentials.pairingCode, nonce) })), handshake.controller.discovery.port, "127.0.0.1");
      const [packet] = await message;
      const discovered = JSON.parse(packet.toString("utf8"));
      assert.equal(discovered.controllerId, identity);
      assert.equal(discovered.port, port);
      assert.equal(discovered.proof, discoveryResponseProof(credentials.pairingCode, nonce, identity, port));
      await service.shutdownAreaJobs();
      await new Promise((resolve) => service.close(resolve));
      service = null;
    }
  } finally {
    if (service) { await service.shutdownAreaJobs(); await new Promise((resolve) => service.close(resolve)); }
    client.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("six-digit credentials preserve leading zeroes and old defaults migrate only on restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "panoon-pairing-code-migration-"));
  const credentialsFile = join(directory, "controller-credentials.json");
  const settings = { areaJobStateFile: join(directory, "area.json"), distributedStateFile: join(directory, "distributed.json") };
  const close = async (service) => {
    await service.shutdownAreaJobs();
    await new Promise((resolve) => service.close(resolve));
  };
  let service;
  try {
    writeFileSync(credentialsFile, JSON.stringify({ controllerId: "migration-controller", pairingCode: "LEGACY-CODE" }));
    service = createServer({ ...settings, distributedPairingCode: "LEGACY-CODE" });
    let port = await listenOnFetchablePort(service);
    const connect = async (code) => (await fetch(`http://127.0.0.1:${port}/v1/distributed/connect`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pairingCode: code }),
    })).status;
    assert.equal(await connect("LEGACY-CODE"), 200, "an explicitly running legacy controller must keep its active code");
    assert.equal(JSON.parse(readFileSync(credentialsFile, "utf8")).pairingCode, "LEGACY-CODE");
    await close(service);
    service = null;

    service = createServer(settings);
    port = await listenOnFetchablePort(service);
    const migrated = JSON.parse(readFileSync(credentialsFile, "utf8"));
    assert.equal(migrated.controllerId, "migration-controller");
    assert.match(migrated.pairingCode, /^\d{6}$/);
    assert.equal(await connect(migrated.pairingCode), 200);
    assert.equal(await connect("LEGACY-CODE"), 403);
    await close(service);
    service = null;

    service = createServer({ ...settings, distributedPairingCode: "004271" });
    port = await listenOnFetchablePort(service);
    assert.equal(JSON.parse(readFileSync(credentialsFile, "utf8")).pairingCode, "004271", "a code explicitly selected before start becomes the persisted code");
    assert.equal(await connect("004271"), 200);
    await close(service);
    service = null;

    service = createServer(settings);
    port = await listenOnFetchablePort(service);
    assert.equal(JSON.parse(readFileSync(credentialsFile, "utf8")).pairingCode, "004271");
    assert.equal(await connect("004271"), 200);
  } finally {
    if (service) await close(service);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a disappearing worker immediately loses its displayed speed and explicit leave releases leases", async () => {
  let clock = 1_800_000_000_000;
  const tasks = [{ taskId: "task_abcd", jobId: "job_abcd", payload: { panoid: "image_1" } }];
  await withServer({ now: () => clock, distributedTasks: tasks, lanSharingEnabled: true, isLoopbackRequest: () => false }, async ({ register, post, get }) => {
    const { body: worker } = await register({ nodeId: "node_stable", metrics: { bytesPerSecond: 4096, imagesPerMinute: 30 } });
    const lease = await post(worker.endpoints.lease, {}, worker.nodeToken);
    assert.equal(lease.body.task.taskId, "task_abcd");
    clock += 16_000;
    const disconnected = await get("/v1/distributed/workers", { "x-panoon-pairing-code": pairingCode });
    assert.equal(disconnected.workers[0].connection.status, "offline");
    assert.equal(disconnected.workers[0].metrics.bytesPerSecond, 0);
    assert.equal(disconnected.summary.running, 0);
    assert.equal(disconnected.summary.bytesPerSecond, 0);
    const unauthorized = await post(`/v1/distributed/workers/${worker.nodeId}/leave`);
    assert.equal(unauthorized.status, 401);
    assert.equal(tasks[0].state, "leased");
    const left = await post(`/v1/distributed/workers/${worker.nodeId}/leave`, {}, worker.nodeToken);
    assert.equal(left.body.releasedTasks, 1);
    assert.equal(left.body.worker.connection.status, "left");
    assert.equal(tasks[0].state, "queued");
    assert.equal(tasks[0].lease, null);
    const repeated = await post(`/v1/distributed/workers/${worker.nodeId}/leave`, {}, worker.nodeToken);
    assert.equal(repeated.body.releasedTasks, 0);
    const staleHeartbeat = await post(worker.endpoints.heartbeat, { state: "running" }, worker.nodeToken);
    assert.equal(staleHeartbeat.status, 409);
    assert.equal(staleHeartbeat.body.error, "worker_left");
    const rejoined = await register({ nodeId: "node_stable" });
    assert.equal(rejoined.body.worker.connection.status, "online");
    assert.notEqual(rejoined.body.nodeToken, worker.nodeToken);
  });
});

// Legacy distributed jobs carry Mapillary images only since M5 (F-065).
const mapillary = { provider: "mapillary" };

test("job telemetry attributes bytes and ETA to fresh contributors, and pauses stop ETA", () => {
  const timestamp = 1_800_000_000_000;
  let sequence = 0;
  const job = createDistributedJob({ panoids: ["1", "2", "3"], payload: mapillary, options: { outputDir: "unused-test-output" } }, () => "dist_test", () => `task_${++sequence}`, timestamp);
  job.state = "running";
  job.tasks[0].lease = { nodeId: "node_fast" };
  job.tasks[0].result = { bytesWritten: 1000 };
  transitionDistributedTask(job, job.tasks[0], "completed");
  job.tasks[1].lease = { nodeId: "node_fast" };
  job.tasks[1].startedAtMillis = timestamp;
  transitionDistributedTask(job, job.tasks[1], "leased");
  const worker = { nodeId: "node_fast", name: "Fast laptop", state: "running", lastHeartbeatMillis: timestamp,
    currents: [{ jobId: job.jobId, taskId: job.tasks[1].taskId }], metrics: { bytesPerSecond: 2000, imagesPerMinute: 20 } };
  const workers = new Map([[worker.nodeId, worker]]);
  const active = distributedJobSnapshot(job, timestamp, workers);
  assert.equal(active.progress.bytesCompleted, 1000);
  assert.equal(active.progress.bytesTotal, 3000);
  assert.equal(active.progress.rateBytesPerSecond, 2000);
  assert.equal(active.progress.etaMillis, 6000);
  assert.equal(active.nodes[0].contributionPercent, 100);
  worker.pauseRequested = true;
  worker.state = "pausing";
  assert.equal(distributedJobSnapshot(job, timestamp, workers).progress.rateBytesPerSecond, 2000, "finishing the current image still contributes while pausing");
  const offline = distributedJobSnapshot(job, timestamp + 16_000, workers);
  assert.equal(offline.progress.rateBytesPerSecond, 0);
  assert.equal(offline.progress.etaMillis, null);
  assert.equal(offline.nodes[0].online, false);
  job.pauseRequested = true;
  assert.equal(distributedJobSnapshot(job, timestamp, workers).progress.etaMillis, null);
});

test("multiple jobs share one worker rate and prefetched slots alone do not duplicate throughput", () => {
  const timestamp = 1_800_000_000_000;
  let sequence = 0;
  const makeJob = (id) => createDistributedJob({ panoids: ["1"], payload: mapillary, options: { outputDir: "unused-test-output" } }, () => id, () => `task_share_${++sequence}`, timestamp);
  const first = makeJob("dist_first"), second = makeJob("dist_second");
  for (const job of [first, second]) {
    job.state = "running";
    job.tasks[0].lease = { nodeId: "node_shared" };
    job.tasks[0].startedAtMillis = timestamp;
    transitionDistributedTask(job, job.tasks[0], "leased");
  }
  const node = { nodeId: "node_shared", state: "running", lastHeartbeatMillis: timestamp,
    currents: [first, second].map((job) => ({ jobId: job.jobId, taskId: job.tasks[0].taskId })), metrics: { bytesPerSecond: 6000, imagesPerMinute: 20 } };
  const workers = new Map([[node.nodeId, node]]);
  assert.equal(distributedJobSnapshot(first, timestamp, workers).progress.rateBytesPerSecond, 3000);
  assert.equal(distributedJobSnapshot(second, timestamp, workers).progress.rateBytesPerSecond, 3000);
  node.currents = [];
  assert.equal(distributedJobSnapshot(first, timestamp, workers).progress.rateBytesPerSecond, 0);
  assert.equal(distributedJobSnapshot(second, timestamp, workers).progress.rateBytesPerSecond, 0);
});

test("expired and restored grouped leases can be handed back to a single-task worker", () => {
  const directory = mkdtempSync(join(tmpdir(), "panoon-group-recovery-"));
  let sequence = 0;
  const makeJob = (id) => createDistributedJob({ panoids: ["1"], payload: mapillary, options: { outputDir: directory, leaseMillis: 5000 } }, () => id, () => `task_recovery_${++sequence}`, 1000);
  const first = makeJob("dist_expired"), second = makeJob("dist_restored");
  const node = { nodeId: "node_group", providers: ["mapillary"], features: [], capacity: { maxWorkers: 1 } };
  try {
    const firstJobs = new Map([[first.jobId, first]]);
    leaseDistributedGroup(firstJobs, node, 1000);
    assert.ok(first.tasks[0].groupId);
    requeueExpiredDistributedLeases(firstJobs, [], 6001);
    assert.equal(first.tasks[0].groupId, null);
    const lease = leaseDistributedTask(firstJobs, [], { ...node, nodeId: "node_single" }, 6002, {});
    assert.ok(lease.task);
    assert.equal(first.tasks[0].groupId, null);

    const secondJobs = new Map([[second.jobId, second]]);
    leaseDistributedGroup(secondJobs, node, 1000);
    const stateFile = join(directory, "jobs.json");
    createDistributedSessionStore(stateFile, secondJobs).persist(true);
    const restoredJobs = new Map();
    createDistributedSessionStore(stateFile, restoredJobs);
    const restored = restoredJobs.get(second.jobId);
    assert.equal(restored.tasks[0].groupId, null);
    assert.ok(leaseDistributedTask(restoredJobs, [], { ...node, nodeId: "node_single" }, 7000, {}).task);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("accepted completed bytes survive task persistence and stable worker re-registration", async () => {
  const directory = mkdtempSync(join(tmpdir(), "panoon-contribution-recovery-"));
  const job = createDistributedJob({ panoids: ["1"], payload: mapillary, options: { outputDir: directory } }, () => "dist_contribution", () => "task_contribution", 1000);
  job.tasks[0].lease = { nodeId: "node_persisted" };
  job.tasks[0].result = { bytesWritten: 12345 };
  transitionDistributedTask(job, job.tasks[0], "completed");
  job.state = "completed";
  try {
    const stateFile = join(directory, "jobs.json");
    createDistributedSessionStore(stateFile, new Map([[job.jobId, job]])).persist(true);
    const restoredJobs = new Map();
    createDistributedSessionStore(stateFile, restoredJobs);
    await withServer({ distributedJobs: restoredJobs }, async ({ register }) => {
      const worker = await register({ nodeId: "node_persisted" });
      assert.equal(worker.body.worker.metrics.totalBytes, 12345);
    });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("worker pause frees prefetched tasks and leave frees the running task for another worker", async () => {
  let sequence = 0;
  const job = createDistributedJob({ panoids: ["1", "2", "3"], payload: mapillary, options: { outputDir: "unused-test-output", nodeCount: 1 } }, () => "dist_handover", () => `task_handover_${++sequence}`, Date.now());
  await withServer({ distributedJobs: new Map([[job.jobId, job]]) }, async ({ register, post, get }) => {
    const { body: first } = await register();
    const group = await post(`/v1/distributed/workers/${first.nodeId}/groups/lease`, {}, first.nodeToken);
    assert.equal(group.body.group.count, 3);
    const task = job.tasks[0];
    const oldLeaseId = task.lease.leaseId;
    const started = await post(`/v1/distributed/workers/${first.nodeId}/tasks/${task.taskId}/start`, { leaseId: oldLeaseId }, first.nodeToken);
    assert.equal(started.status, 200);
    const paused = await post(`/v1/distributed/workers/${first.nodeId}/pause`);
    assert.equal(paused.body.controller.action, "finish-current-then-pause");
    const snapshot = await get(`/v1/distributed/jobs/${job.jobId}`);
    assert.equal(snapshot.progress.leased, 1);
    assert.equal(snapshot.progress.queued, 2);
    const left = await post(`/v1/distributed/workers/${first.nodeId}/leave`, {}, first.nodeToken);
    assert.equal(left.body.releasedTasks, 1);
    const { body: second } = await register({ nodeId: "node_replacement" });
    const lease = await post(second.endpoints.lease, {}, second.nodeToken);
    assert.equal(lease.status, 200);
    assert.ok(lease.body.task);
    const lateResult = await post(`/v1/distributed/workers/${first.nodeId}/tasks/${task.taskId}/result`, { leaseId: oldLeaseId, status: "failed" }, first.nodeToken);
    assert.equal(lateResult.status, 409);
  });
});

