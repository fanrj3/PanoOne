import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { createServer as createTcpServer } from "node:net";
import { collectAreaMetadata, createServer, sampleSpatialResults } from "./server.js";
import { listenOnFetchablePort } from "./listen-support.mjs";
import { WRITE_ACK_TIMEOUT_MS } from "./observability/budget.js";

const now = () => 1_800_000_000_000;
const fixtureDir = dirname(fileURLToPath(import.meta.url));
const serverPackage = JSON.parse(readArtifact("package.json"));
const distributedOutputDir = join(tmpdir(), "panoon-distributed-controller-output");
const jpegFixture = () => readFileSync(join(fixtureDir, "..", "docs", "qa", "p4-panorama-viewer", "normal-render.jpg"));
// Legacy distributed jobs carry Mapillary images only since M5: GSV runs as
// Kernel acquisition and the controller refuses GSV jobs (F-065).
const withMapillary = (body) => ({
  ...body,
  ...(body.panoids ? { payload: { provider: "mapillary", ...body.payload } } : {}),
  ...(body.tasks ? { tasks: body.tasks.map((task) => ({ ...task, payload: { provider: "mapillary", ...task.payload } })) } : {}),
});
const mapillaryJob = (body) => JSON.stringify(withMapillary(body));

function readArtifact(name) {
  return readFileSync(join(fixtureDir, name), "utf8");
}

describe("local service HTTP API", () => {
  async function withServer(options, run) {
    const directory = join(fixtureDir, "..", ".integration", "service-http", randomUUID());
    mkdirSync(directory, { recursive: true });
    const server = createServer({ areaJobStateFile: join(directory, "queue.json"), ...options });
    const port = await listenOnFetchablePort(server);
    try {
      await run(`http://127.0.0.1:${port}`);
    } finally {
      await server.shutdownAreaJobs();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it("serves health checks", async () => {
    await withServer({}, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/health`);
      assert.equal(response.status, 200);
      const health = await response.json();
      assert.equal(health.ok, true);
      assert.equal(health.runtime.pid, process.pid);
      assert.equal(health.runtime.protocolVersion, 2);
    });
  });

  it("serves version metadata without secrets", async () => {
    const checkpointDir = mkdtempSync(join(tmpdir(), "panoon-version-checkpoints-"));
    try {
      await withServer({
        areaMetadataConcurrency: 7,
        areaMetadataFetchTimeoutMs: 1234,
        areaTileCheckpointDir: checkpointDir,
        buildId: "test-build",
        startedAtMillis: 42,
      }, async (baseUrl) => {
        const response = await fetch(`${baseUrl}/version`);
        assert.equal(response.status, 200);
        const body = await response.json();
        const serialized = JSON.stringify(body);
        assert.equal(body.name, "panoon-service");
        assert.equal(body.version, serverPackage.version);
        assert.equal(body.buildId, "test-build");
        assert.equal(body.startedAtMillis, 42);
        assert.ok(!body.features.includes("license-validation"));
        assert.ok(body.features.includes("area-metadata"));
        assert.ok(body.features.includes("area-jobs"));
        assert.ok(body.features.includes("area-progress"));
        assert.ok(body.features.includes("area-search-mode"));
        assert.ok(body.features.includes("area-strategy-contract"));
        assert.ok(body.features.includes("area-deterministic-tiling"));
        assert.ok(body.features.includes("area-tile-checkpoints"));
        assert.ok(body.features.includes("area-tile-resume"));
        assert.ok(body.features.includes("area-tile-retry"));
        assert.ok(body.features.includes("area-tile-result-merge"));
        assert.ok(body.features.includes("distributed-worker-protocol"));
        assert.equal(body.areaMetadata.concurrency, 7);
        assert.equal(body.areaMetadata.initialConcurrency, 7);
        assert.equal(body.areaMetadata.schedulerMode, "adaptive-concurrency");
        assert.equal(body.areaMetadata.fetchTimeoutMs, 1234);
        assert.equal(body.areaMetadata.searchMode, "geophoto");
        assert.equal(body.areaMetadata.strategyVersion, "p2.2");
        assert.ok(body.areaMetadata.strategies.includes("fast-geophoto"));
        assert.ok(body.areaMetadata.strategies.includes("dense-rpc-grid"));
        assert.ok(body.areaMetadata.strategies.includes("official-metadata"));
        assert.equal(body.areaMetadata.tiling.schemaVersion, 1);
        assert.equal(body.areaMetadata.tiling.generatorVersion, "p6.4-deterministic-grid-v1");
        assert.equal(body.areaMetadata.tiling.defaultTargetTileSizeMeters, 2000);
        assert.equal(body.areaMetadata.tiling.defaultMaxGridCells, 10000);
        assert.equal(body.areaMetadata.tileCheckpoints.enabled, true);
        assert.equal(body.areaMetadata.tileCheckpoints.schemaVersion, 1);
        assert.equal(body.areaMetadata.tileCheckpoints.storeVersion, "p6.4-tile-checkpoint-store-v1");
        assert.equal(body.areaMetadata.tileCheckpoints.tileStateSchemaVersion, 1);
        assert.equal(body.areaMetadata.tileCheckpoints.tileStateVersion, "p6.4-tile-state-v1");
        assert.equal(body.areaMetadata.tileCheckpoints.partialResultSchemaVersion, 1);
        assert.equal(body.areaMetadata.tileCheckpoints.partialResultVersion, "p6.4-tile-partial-result-v1");
        assert.equal(body.areaMetadata.tileCheckpoints.resumeSchemaVersion, 1);
        assert.equal(body.areaMetadata.tileCheckpoints.resumeVersion, "p6.4-unfinished-tile-resume-v1");
        assert.equal(body.areaMetadata.tileCheckpoints.resumeSelection, "all-unfinished-plus-explicit-completed");
        assert.equal(body.areaMetadata.tileCheckpoints.retrySchemaVersion, 1);
        assert.equal(
          body.areaMetadata.tileCheckpoints.retryVersion,
          "p6.4-failed-low-confidence-tile-retry-v1",
        );
        assert.equal(
          body.areaMetadata.tileCheckpoints.retrySelection,
          "all-unfinished-plus-failed-or-low-confidence-completed",
        );
        assert.equal(body.areaMetadata.tileCheckpoints.maxPartialResultBytes, 268435456);
        assert.equal(body.areaMetadata.tileCheckpoints.storageMode, "server-owned-files");
        assert.equal(body.areaMetadata.tileMerge.enabled, true);
        assert.equal(body.areaMetadata.tileMerge.schemaVersion, 1);
        assert.equal(body.areaMetadata.tileMerge.mergeVersion, "p6.4-global-tile-merge-v1");
        assert.equal(body.areaMetadata.tileMerge.manifestSchemaVersion, 1);
        assert.equal(body.areaMetadata.tileMerge.manifestVersion, "p6.4-global-tile-merge-manifest-v1");
        assert.deepEqual(body.areaMetadata.tileMerge.outputFormats, ["json", "txt", "csv"]);
        assert.equal(body.areaMetadata.tileMerge.publicationMode, "immutable-atomic-bundle");
        assert.equal(body.distributed.protocolVersion, "p3.2");
        assert.equal(body.distributed.minWorkerVersion, "0.4.4");
        assert.equal(body.distributed.maxWorkerVersion, serverPackage.version);
        assert.equal(body.distributed.workerControl.pauseResume, true);
        assert.equal(body.distributed.workerControl.pauseMode, "graceful-current-task");
        assert.equal(serialized.includes(checkpointDir), false);
        assert.equal(serialized.includes("LICENSE_SIGNING_SECRET"), false);
        assert.equal(serialized.includes("GOOGLE_MAPS_API_KEY"), false);
        assert.equal(existsSync(checkpointDir), true);
      });
    } finally {
      rmSync(checkpointDir, { recursive: true, force: true });
    }
  });

  it("does not advertise durable tile checkpoints without a configured storage root", async () => {
    await withServer({}, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/version`);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.areaMetadata.tileCheckpoints.enabled, false);
      assert.equal(body.features.includes("area-tile-checkpoints"), false);
      assert.equal(body.features.includes("area-tile-resume"), false);
      assert.equal(body.features.includes("area-tile-retry"), false);
      assert.equal(body.areaMetadata.tileMerge.enabled, false);
      assert.equal(body.features.includes("area-tile-result-merge"), false);
      assert.equal(JSON.stringify(body).includes("AREA_TILE_CHECKPOINT_DIR"), false);
    });
  });

  it("plans equivalent area polygons into the same deterministic tiles", async () => {
    const boundsCoordinates = [
      { lat: -37.8136, lng: 145.0406 },
      { lat: -37.8136, lng: 145 },
      { lat: -37.84, lng: 145 },
      { lat: -37.84, lng: 145.0406 },
    ];
    await withServer({}, async (baseUrl) => {
      const requestPlan = async (polygon) => {
        const response = await fetch(`${baseUrl}/v1/area/tiles/plan`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ boundsCoordinates: polygon, targetTileSizeMeters: 1500 }),
        });
        assert.equal(response.status, 200);
        return response.json();
      };

      const first = await requestPlan(boundsCoordinates);
      const equivalent = await requestPlan([
        boundsCoordinates[2],
        boundsCoordinates[1],
        boundsCoordinates[0],
        boundsCoordinates[3],
        boundsCoordinates[2],
      ]);
      assert.deepEqual(equivalent, first);
      assert.equal(first.planId, "tiles-dd9ba5e750df9be1");
      assert.equal(first.tiles.length, 6);
      assert.equal(new Set(first.tiles.map((tile) => tile.tileId)).size, 6);

      const invalid = await fetch(`${baseUrl}/v1/area/tiles/plan`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          boundsCoordinates: [
            { lat: 0, lng: 0 },
            { lat: 1, lng: 1 },
            { lat: 0, lng: 1 },
            { lat: 1, lng: 0 },
          ],
        }),
      });
      assert.equal(invalid.status, 400);
      const invalidBody = await invalid.json();
      assert.equal(invalidBody.error, "AREA_TILE_POLYGON_SELF_INTERSECTION");
      assert.match(invalidBody.message, /^AREA_TILE_POLYGON_SELF_INTERSECTION:/);
    });
  });

  it("does not expose the removed license endpoint", async () => {
    await withServer({ now }, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/v1/licenses/validate`, { method: "POST" });
      assert.equal(response.status, 404);
    });
  });
});

describe("distributed worker protocol", () => {
  async function withDistributedServer(options, run) {
    const directory = join(fixtureDir, "..", ".integration", "service-distributed", randomUUID());
    mkdirSync(directory, { recursive: true });
    const server = createServer({ areaJobStateFile: join(directory, "queue.json"), distributedStateFile: join(directory, "distributed.json"), ...options });
    const port = await listenOnFetchablePort(server);
    try {
      await run(`http://127.0.0.1:${port}`);
    } finally {
      await server.shutdownAreaJobs();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  async function registerWorker(baseUrl, overrides = {}) {
    const response = await fetch(`${baseUrl}/v1/distributed/workers/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pairingCode: "PAIR-123",
        name: "Laptop 01",
        version: serverPackage.version,
        protocolVersion: "p3.2",
        providers: ["google", "mapillary"],
        capacity: { maxWorkers: 12, maxBytesPerSecond: null },
        ...overrides,
      }),
    });
    return { response, body: await response.json() };
  }

  it("keeps the p3.2 controller-cancellation contract wired through worker and plan", () => {
    const workerSource = readFileSync(join(fixtureDir, "..", "src-tauri", "src", "bin", "panoon-worker.rs"), "utf8");
    const plan = readFileSync(join(fixtureDir, "..", "docs", "plans", "p3-distributed-download-plan.md"), "utf8");
    for (const marker of [
      'const WORKER_PROTOCOL_VERSION: &str = "p3.2"',
      "monitor_controller_cancellation",
      'self.action == "cancel-current-task"',
      "task_cancel.store(true",
    ]) {
      assert.ok(workerSource.includes(marker), `Worker cancellation source must include ${marker}`);
    }
    for (const marker of [
      "Protocol `p3.2`",
      "POST /v1/distributed/jobs/{jobId}/cancel",
      "distributed_job_cancelled",
      "rejects duplicate PanoIDs",
    ]) {
      assert.ok(plan.includes(marker), `P3 cancellation contract must include ${marker}`);
    }
  });

  it("validates an application connection and serves a bounded channel probe", async () => {
    await withDistributedServer({ distributedPairingCode: "PAIR-123" }, async (baseUrl) => {
      const rejected = await fetch(`${baseUrl}/v1/distributed/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pairingCode: "BAD" }),
      });
      assert.equal(rejected.status, 403);

      const connected = await fetch(`${baseUrl}/v1/distributed/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pairingCode: "PAIR-123" }),
      });
      assert.equal(connected.status, 200);
      assert.equal((await connected.json()).ok, true);

      const probe = await fetch(`${baseUrl}/v1/distributed/channel-probe?bytes=131072`);
      assert.equal(probe.status, 200);
      assert.equal(Number(probe.headers.get("content-length")), 131072);
      assert.equal((await probe.arrayBuffer()).byteLength, 131072);

      const cappedProbe = await fetch(`${baseUrl}/v1/distributed/channel-probe?bytes=999999999`);
      assert.equal(Number(cappedProbe.headers.get("content-length")), 16 * 1024 * 1024);
    });
  });

  it("keeps loopback job creation code-free and always validates a provided pairing code", async () => {
    await withDistributedServer({ distributedPairingCode: "PAIR-123", now }, async (baseUrl) => {
      const create = (headers) => fetch(`${baseUrl}/v1/distributed/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: mapillaryJob({
          options: { storageMode: "upload-back", outputDir: distributedOutputDir },
          panoids: ["1000000000000001"],
        }),
      });

      const compatible = await create({});
      assert.equal(compatible.status, 201, "loopback callers without a pairing code must stay compatible");

      const wrong = await create({ "x-panoon-pairing-code": "WRONG" });
      assert.equal(wrong.status, 201, "loopback is trusted even when a client holds a stale pairing code");
      assert.equal((await wrong.json()).type, "distributed-image-download");

      const accepted = await create({ "x-panoon-pairing-code": "PAIR-123" });
      assert.equal(accepted.status, 201, "the controller pairing code must authorize loopback calls");
    });
  });

  it("keeps job management local and requires a worker token for remote worker control", async () => {
    await withDistributedServer({
      distributedPairingCode: "PAIR-123",
      lanSharingEnabled: true,
      isLoopbackRequest: () => false,
      now,
    }, async (baseUrl) => {
      const create = (headers = {}) => fetch(`${baseUrl}/v1/distributed/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: mapillaryJob({
          options: { storageMode: "upload-back", outputDir: distributedOutputDir },
          panoids: ["1000000000000002"],
        }),
      });

      const missing = await create();
      assert.equal(missing.status, 403);
      assert.equal((await missing.json()).error, "controller_local_only");

      const wrong = await create({ "x-panoon-pairing-code": "WRONG" });
      assert.equal(wrong.status, 403);
      assert.equal((await wrong.json()).error, "controller_local_only");

      const created = await create({ "x-panoon-pairing-code": "PAIR-123" });
      assert.equal(created.status, 403, "a pairing code never authorizes remote task creation");

      const cancelWithoutCode = await fetch(`${baseUrl}/v1/distributed/jobs/job_fixture/cancel`, { method: "POST" });
      assert.equal(cancelWithoutCode.status, 403, "remote cancellation is a controller-only action");
      const cancelWithCode = await fetch(`${baseUrl}/v1/distributed/jobs/job_fixture/cancel`, {
        method: "POST",
        headers: { "x-panoon-pairing-code": "PAIR-123" },
      });
      assert.equal(cancelWithCode.status, 403, "a pairing code never authorizes cancellation");

      // Only paired contributors can read the limited progress summary.
      const listed = await fetch(`${baseUrl}/v1/distributed/jobs`);
      assert.equal(listed.status, 403);
      const summary = await fetch(`${baseUrl}/v1/distributed/jobs`, { headers: { "x-panoon-pairing-code": "PAIR-123" } });
      assert.equal(summary.status, 200);
      assert.equal((await summary.json()).jobs.length, 0);

      const registered = await registerWorker(baseUrl, { nodeId: "node_remote-auth" });
      assert.equal(registered.response.status, 201);
      const pauseWithoutCode = await fetch(`${baseUrl}/v1/distributed/workers/node_remote-auth/pause`, { method: "POST" });
      assert.equal(pauseWithoutCode.status, 401, "remote worker control requires its own token");
      const pauseWithCode = await fetch(`${baseUrl}/v1/distributed/workers/node_remote-auth/pause`, {
        method: "POST",
        headers: { "x-panoon-pairing-code": "PAIR-123" },
      });
      assert.equal(pauseWithCode.status, 401, "a pairing code does not authorize control of a worker");
      const pauseWithToken = await fetch(`${baseUrl}/v1/distributed/workers/node_remote-auth/pause`, {
        method: "POST", headers: { "x-panoon-node-token": registered.body.nodeToken },
      });
      assert.equal(pauseWithToken.status, 202);
    });
  });

  it("本机 Worker 通过实际进程启动并完成注册，重复请求返回同一进程", { timeout: WRITE_ACK_TIMEOUT_MS * 3 }, async (context) => {
    const workerBinaryPath = join(fixtureDir, "..", "src-tauri", "target", "debug", process.platform === "win32" ? "panoon-worker.exe" : "panoon-worker");
    if (!existsSync(workerBinaryPath)) { context.skip("需要构建 panoon-worker 后验证实际进程"); return; }
    const workerCache = mkdtempSync(join(tmpdir(), "panoon-local-worker-"));
    let pid;
    await withDistributedServer({
      distributedPairingCode: "PAIR-123",
      workerBinaryPath,
    }, async (baseUrl) => {
      try {
        const start = await fetch(`${baseUrl}/v1/distributed/local-worker/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ nodeName: "Local QA", workers: 6, tempDir: workerCache, network: { mode: "direct" } }),
        });
        assert.equal(start.status, 202);
        pid = (await start.json()).pid;
        assert.ok(Number.isSafeInteger(pid) && pid > 0);
        process.kill(pid, 0);

        const repeated = await fetch(`${baseUrl}/v1/distributed/local-worker/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        assert.equal(repeated.status, 200);
        const running = await repeated.json();
        assert.equal(running.alreadyRunning, true);
        assert.equal(running.pid, pid);
        const deadline = Date.now() + WRITE_ACK_TIMEOUT_MS + 15_000;
        let worker;
        while (Date.now() < deadline) {
          const response = await fetch(`${baseUrl}/v1/distributed/workers`);
          worker = (await response.json()).workers.find((value) => value.name === "Local QA");
          if (worker) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.ok(worker, "实际 Worker 没有完成注册");
        assert.equal(worker.capacity.maxWorkers, 6);
      } finally {
        if (pid) {
          try { process.kill(pid, "SIGTERM"); }
          catch (error) { if (error.code !== "ESRCH") throw error; }
        }
      }
    });
  });

  it("keeps the graceful worker-pause contract wired through worker and plan", () => {
    const workerSource = readFileSync(join(fixtureDir, "..", "src-tauri", "src", "bin", "panoon-worker.rs"), "utf8");
    const tauriSource = ["commands/worker.rs", "commands/service.rs"].map((relative) => readFileSync(join(fixtureDir, "..", "src-tauri", "src", relative), "utf8")).join("\n");
    const appSource = readFileSync(join(fixtureDir, "..", "src", "App.tsx"), "utf8");
    const workersViewSource = readFileSync(join(fixtureDir, "..", "src", "views", "WorkersView.tsx"), "utf8");
    const workersControllerSource = readFileSync(join(fixtureDir, "..", "src", "controllers", "workersController.ts"), "utf8");
    const plan = readFileSync(join(fixtureDir, "..", "docs", "plans", "p3-distributed-download-plan.md"), "utf8");
    for (const marker of [
      "fn pauses(&self)",
      '"pause-worker" | "finish-current-then-pause"',
      "if heartbeat.controller.pauses()",
    ]) {
      assert.ok(workerSource.includes(marker), `Worker pause source must include ${marker}`);
    }
    for (const marker of [
      "set_distributed_worker_paused",
      "distributed_worker_control_endpoint",
      ".no_proxy()",
    ]) {
      assert.ok(tauriSource.includes(marker), `Tauri worker control source must include ${marker}`);
    }
    for (const marker of [
      "function controlWorker",
      '"set_distributed_worker_paused"',
      "startVisiblePolling",
      "intervalMs: WORKERS_POLL_INTERVAL_MS",
    ]) {
      assert.ok(workersViewSource.includes(marker), `Worker control lazy source must include ${marker}`);
    }
    for (const marker of [
      "WORKERS_POLL_INTERVAL_MS = 2_000",
      "applyDistributedWorkerControlResponse",
      'worker.state === "running"',
      "worker.pauseRequested",
    ]) {
      assert.ok(workersControllerSource.includes(marker), `Worker controller source must include ${marker}`);
    }
    assert.equal(appSource.includes('"set_distributed_worker_paused"'), false, "App must not retain the lazy worker control command");
    for (const marker of [
      "worker.pauseRequested ? <Play",
      ": <Pause",
      "workerStateLabels[worker.state]",
    ]) {
      assert.ok(workersViewSource.includes(marker), `Worker control UI source must include ${marker}`);
    }
    for (const marker of [
      "Graceful Worker Pause Contract",
      "All current leases are preserved",
      "lease endpoint remains the authoritative gate",
      "Pausing one worker leaves the controller job queued or running",
    ]) {
      assert.ok(plan.includes(marker), `P3 pause contract must include ${marker}`);
    }
  });

  it("rejects bad pairing codes and incompatible worker versions", async () => {
    await withDistributedServer({ distributedPairingCode: "PAIR-123", now }, async (baseUrl) => {
      const badPair = await registerWorker(baseUrl, { pairingCode: "BAD" });
      assert.equal(badPair.response.status, 403);
      assert.equal(badPair.body.error, "invalid_pairing_code");
      assert.equal(badPair.body.compatibility.protocolVersion, "p3.2");

      const incompatible = await registerWorker(baseUrl, { version: "2.0.0" });
      assert.equal(incompatible.response.status, 426);
      assert.equal(incompatible.body.error, "incompatible_worker_version");
      assert.equal(incompatible.body.compatibility.compatible, false);
      assert.equal(incompatible.body.compatibility.minWorkerVersion, "0.4.4");
      assert.equal(incompatible.body.compatibility.maxWorkerVersion, serverPackage.version);

      const legacy = await registerWorker(baseUrl, { version: "0.1.0", name: "Legacy Worker" });
      assert.equal(legacy.response.status, 426);
      assert.equal(legacy.body.compatibility.compatible, false);

      const current = await registerWorker(baseUrl, { version: serverPackage.version, name: "Current Worker" });
      assert.equal(current.response.status, 201);
      assert.equal(current.body.compatibility.compatible, true);

      const nextMinor = await registerWorker(baseUrl, { version: "0.4.5" });
      assert.equal(nextMinor.response.status, 201);
      assert.equal(nextMinor.body.compatibility.compatible, true);

      const oldProtocol = await registerWorker(baseUrl, { protocolVersion: "p3.1" });
      assert.equal(oldProtocol.response.status, 426);
      assert.equal(oldProtocol.body.error, "incompatible_worker_version");
      assert.equal(oldProtocol.body.compatibility.workerProtocolVersion, "p3.1");
    });
  });

  it("registers workers, accepts heartbeat updates, and returns an empty lease contract", async () => {
    await withDistributedServer({ distributedPairingCode: "PAIR-123", now }, async (baseUrl) => {
      const registered = await registerWorker(baseUrl);
      assert.equal(registered.response.status, 201);
      assert.match(registered.body.nodeId, /^node_/);
      assert.match(registered.body.nodeToken, /^[a-f0-9]{48}$/);
      assert.equal(registered.body.worker.name, "Laptop 01");
      assert.equal(registered.body.worker.capacity.maxWorkers, 12);
      assert.equal(registered.body.compatibility.compatible, true);
      assert.equal(JSON.stringify(registered.body).includes("PANOON-DEMO-PRO"), false);

      const heartbeat = await fetch(`${baseUrl}${registered.body.endpoints.heartbeat}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-panoon-node-token": registered.body.nodeToken,
        },
        body: JSON.stringify({
          version: serverPackage.version,
          protocolVersion: "p3.2",
          state: "running",
          current: { jobId: "job_1", taskId: "task_1", panoid: "pano_1" },
          metrics: { bytesPerSecond: 2048, imagesPerMinute: 6.5, success: 3, failed: 1 },
        }),
      });
      assert.equal(heartbeat.status, 200);
      const heartbeatBody = await heartbeat.json();
      assert.equal(heartbeatBody.worker.state, "running");
      assert.equal(heartbeatBody.worker.current.taskId, "task_1");
      assert.equal(heartbeatBody.worker.metrics.bytesPerSecond, 2048);
      assert.equal(heartbeatBody.controller.action, "continue");

      const lease = await fetch(`${baseUrl}${registered.body.endpoints.lease}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-panoon-node-token": registered.body.nodeToken,
        },
        body: JSON.stringify({}),
      });
      assert.equal(lease.status, 200);
      const leaseBody = await lease.json();
      assert.equal(leaseBody.lease, null);
      assert.equal(leaseBody.task, null);
      assert.equal(leaseBody.compatibility.protocolVersion, "p3.2");

      const workers = await fetch(`${baseUrl}/v1/distributed/workers`);
      assert.equal(workers.status, 200);
      const workerList = await workers.json();
      assert.equal(workerList.summary.total, 1);
      assert.equal(workerList.summary.online, 1);
      assert.equal(workerList.workers[0].nodeId, registered.body.nodeId);
      assert.equal(workerList.workers[0].online, true);
      assert.equal(JSON.stringify(workerList).includes(registered.body.nodeToken), false);
    });
  });

  it("leases a queued task and accepts the matching result", async () => {
    const distributedTasks = [
      {
        taskId: "task_1",
        jobId: "job_1",
        type: "panoid-image",
        payload: {
          panoid: "panoid_1",
          outputMode: "upload-result",
          namingTemplate: "{panoid}.jpg",
          image: { width: 2048, height: 1024, jpegQuality: 95 },
        },
      },
    ];

    await withDistributedServer({ distributedPairingCode: "PAIR-123", distributedTasks, now }, async (baseUrl) => {
      const registered = await registerWorker(baseUrl);

      const lease = await fetch(`${baseUrl}${registered.body.endpoints.lease}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-panoon-node-token": registered.body.nodeToken,
        },
        body: JSON.stringify({ leaseMillis: 30_000 }),
      });
      assert.equal(lease.status, 200);
      const leased = await lease.json();
      assert.equal(leased.task.taskId, "task_1");
      assert.equal(leased.task.payload.panoid, "panoid_1");
      assert.equal(leased.lease.nodeId, registered.body.nodeId);
      assert.equal(distributedTasks[0].state, "leased");

      const result = await fetch(`${baseUrl}/v1/distributed/workers/${registered.body.nodeId}/tasks/task_1/result`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-panoon-node-token": registered.body.nodeToken,
        },
        body: JSON.stringify({
          status: "success",
          bytesWritten: 123456,
          outputPath: "\\\\server\\pano\\panoid_1.jpg",
          artifacts: ["panoid_1.jpg"],
        }),
      });
      assert.equal(result.status, 202);
      const accepted = await result.json();
      assert.equal(accepted.accepted, true);
      assert.equal(accepted.taskId, "task_1");
      assert.equal(distributedTasks[0].state, "completed");
      assert.equal(distributedTasks[0].result.bytesWritten, 123456);
    });
  });

  it("lists the newest distributed jobs for the CLI and TUI dashboards", async () => {
    await withDistributedServer({ distributedPairingCode: "PAIR-123", now }, async (baseUrl) => {
      const panoid = (index) => `2${String(index).padStart(15, "0")}`;
      const createJob = async (count, offset) => {
        const response = await fetch(`${baseUrl}/v1/distributed/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: mapillaryJob({
            options: { storageMode: "upload-back", outputDir: distributedOutputDir },
            panoids: Array.from({ length: count }, (_, index) => panoid(offset + index)),
          }),
        });
        assert.equal(response.status, 201);
        return response.json();
      };

      const empty = await (await fetch(`${baseUrl}/v1/distributed/jobs`)).json();
      assert.deepEqual(empty.jobs, [], "an idle controller must report no jobs");

      const first = await createJob(25, 0);
      const second = await createJob(1, 100);
      const listed = await (await fetch(`${baseUrl}/v1/distributed/jobs?limit=1`)).json();
      assert.equal(listed.jobs.length, 1, "the limit must bound the response");
      assert.equal(listed.jobs[0].jobId, second.jobId, "the newest job must come first");
      assert.equal(listed.jobs[0].state, "queued");
      assert.equal(listed.jobs[0].progress.total, 1);
      assert.equal(listed.jobs[0].sampleTasks.length, 1, "list entries must stay bounded");

      const both = await (await fetch(`${baseUrl}/v1/distributed/jobs`)).json();
      assert.deepEqual(both.jobs.map((job) => job.jobId), [second.jobId, first.jobId]);

      const clamped = await (await fetch(`${baseUrl}/v1/distributed/jobs?limit=500`)).json();
      assert.equal(clamped.jobs.length, 2, "an oversized limit must clamp to the available jobs");
      const invalid = await (await fetch(`${baseUrl}/v1/distributed/jobs?limit=abc`)).json();
      assert.equal(invalid.jobs.length, 2, "an invalid limit must fall back to the default");
    });
  });

  it("auto-generates globally unique task ids across separate jobs", async () => {
    await withDistributedServer({ distributedPairingCode: "PAIR-123", now }, async (baseUrl) => {
      const createJob = async () => {
        const response = await fetch(`${baseUrl}/v1/distributed/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: mapillaryJob({
            options: { storageMode: "upload-back", outputDir: distributedOutputDir },
            tasks: [
              { panoid: "3000000000000001", outputMode: "upload-result" },
              { panoid: "3000000000000002", outputMode: "upload-result" },
            ],
          }),
        });
        assert.equal(response.status, 201);
        return response.json();
      };
      const first = await createJob();
      const second = await createJob();
      const firstTaskIds = first.sampleTasks.map((task) => task.taskId);
      const secondTaskIds = second.sampleTasks.map((task) => task.taskId);
      assert.equal(
        new Set([...firstTaskIds, ...secondTaskIds]).size,
        4,
        "auto-generated task ids must be globally unique across jobs",
      );
      assert.notEqual(firstTaskIds[0], secondTaskIds[0]);
    });
  });

  it("accepts compact panoid jobs with one shared download payload", async () => {
    await withDistributedServer({ distributedPairingCode: "PAIR-123", now }, async (baseUrl) => {
      const panoids = Array.from({ length: 6_059 }, (_, index) => `4${String(index).padStart(15, "0")}`);
      const response = await fetch(`${baseUrl}/v1/distributed/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: mapillaryJob({
          options: { storageMode: "upload-back", outputDir: distributedOutputDir },
          panoids,
          payload: {
            namingTemplate: "{panoid}.jpg",
            image: { zoom: 3, jpegQuality: 95 },
          },
        }),
      });

      assert.equal(response.status, 201);
      const job = await response.json();
      assert.equal(job.progress.total, panoids.length);
      assert.equal(job.progress.queued, panoids.length);
      assert.equal(job.sampleTasks[0].panoid, panoids[0]);
    });
  });

  it("carries an optional sanitized job name through job snapshots", async () => {
    await withDistributedServer({ distributedPairingCode: "PAIR-123", now }, async (baseUrl) => {
      let suffix = 0;
      const createJob = async (options) => {
        suffix += 1;
        const response = await fetch(`${baseUrl}/v1/distributed/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: mapillaryJob({
            options: { storageMode: "upload-back", outputDir: distributedOutputDir, ...options },
            tasks: [{ taskId: `task_job_name_${suffix}`, payload: { panoid: `${5000 + suffix}` } }],
          }),
        });
        assert.equal(response.status, 201);
        return response.json();
      };

      const named = await createJob({ name: "  夜间广场  采集\n批次A  " });
      assert.equal(named.options.name, "夜间广场 采集 批次A", "the name must be trimmed and stripped of control characters");
      const stored = await (await fetch(`${baseUrl}/v1/distributed/jobs/${named.jobId}`)).json();
      assert.equal(stored.options.name, "夜间广场 采集 批次A", "job snapshots must carry the name from options");

      const truncated = await createJob({ name: "长".repeat(130) });
      assert.equal(truncated.options.name.length, 120, "the name must be capped at 120 characters");

      const unnamed = await createJob({});
      assert.equal(Object.hasOwn(unnamed.options, "name"), false, "an omitted name must stay omitted for older clients");
    });
  });

  it("does not rescan a large job while leasing and accepting results", async () => {
    class FullScanAuditedTasks extends Array {
      static get [Symbol.species]() {
        return Array;
      }

      fullScanCalls = 0;

      [Symbol.iterator]() {
        this.fullScanCalls += 1;
        return super[Symbol.iterator]();
      }

      find(...args) {
        this.fullScanCalls += 1;
        return super.find(...args);
      }

      every(...args) {
        this.fullScanCalls += 1;
        return super.every(...args);
      }

      some(...args) {
        this.fullScanCalls += 1;
        return super.some(...args);
      }

      filter(...args) {
        this.fullScanCalls += 1;
        return super.filter(...args);
      }

      map(...args) {
        this.fullScanCalls += 1;
        return super.map(...args);
      }
    }

    const tasks = new FullScanAuditedTasks();
    for (let index = 0; index < 20_000; index += 1) {
      tasks.push({
        taskId: `task_load_${index}`,
        jobId: "dist_load_regression",
        type: "panoid-image",
        state: "queued",
        attempt: 1,
        payload: { provider: "mapillary", panoid: String(8_000_000_000_000_000 + index) },
      });
    }
    const job = {
      jobId: "dist_load_regression",
      type: "distributed-image-download",
      state: "queued",
      cancelRequested: false,
      createdAtMillis: now(),
      updatedAtMillis: now(),
      finishedAtMillis: null,
      options: { leaseMillis: 60_000, storageMode: "upload-back", outputDir: distributedOutputDir },
      tasks,
    };

    await withDistributedServer({
      distributedPairingCode: "PAIR-123",
      distributedJobs: new Map([[job.jobId, job]]),
      now,
    }, async (baseUrl) => {
      const initialized = await fetch(`${baseUrl}/v1/distributed/jobs/${job.jobId}`);
      assert.equal(initialized.status, 200);
      tasks.fullScanCalls = 0;

      const registered = await registerWorker(baseUrl, { capacity: { maxWorkers: 1 } });
      const lease = await (await fetch(`${baseUrl}${registered.body.endpoints.lease}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-panoon-node-token": registered.body.nodeToken,
        },
        body: JSON.stringify({}),
      })).json();
      assert.equal(lease.task.taskId, "task_load_0");

      await fetch(`${baseUrl}/v1/distributed/workers/${registered.body.nodeId}/tasks/${lease.task.taskId}/artifacts/load.jpg`, {
        method: "PUT",
        headers: { "x-panoon-node-token": registered.body.nodeToken },
        body: Buffer.from([0xFF, 0xD8, 0xFF, 0xD9]),
      });

      const result = await fetch(`${baseUrl}/v1/distributed/workers/${registered.body.nodeId}/tasks/${lease.task.taskId}/result`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-panoon-node-token": registered.body.nodeToken,
        },
        body: JSON.stringify({ status: "success", bytesWritten: 1024 }),
      });
      assert.equal(result.status, 202);
      const accepted = await result.json();
      assert.equal(accepted.job.progress.completed, 1);
      assert.equal(accepted.job.progress.queued, tasks.length - 1);
      assert.equal(tasks.fullScanCalls, 0, "hot-path requests must use the runtime task index");
    });
  });

  it("rejects Worker-owned output modes and missing controller paths", async () => {
    await withDistributedServer({ distributedPairingCode: "PAIR-123", now }, async (baseUrl) => {
      const create = (options) => fetch(`${baseUrl}/v1/distributed/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: mapillaryJob({
          options,
          tasks: [{ taskId: "task_storage_contract", payload: { panoid: "6000000000000001" } }],
        }),
      });
      const shared = await create({ storageMode: "shared-folder", outputDir: distributedOutputDir });
      assert.equal(shared.status, 400);
      assert.match((await shared.json()).message, /must be upload-back/);

      const missingOutput = await create({ storageMode: "upload-back" });
      assert.equal(missingOutput.status, 400);
      assert.match((await missingOutput.json()).message, /outputDir is required/);
    });
  });

  it("rejects a job before dispatch when the controller cannot write its output directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "panoon-unwritable-output-"));
    const blockingFile = join(root, "not-a-directory");
    writeFileSync(blockingFile, "file");
    try {
      await withDistributedServer({ distributedPairingCode: "PAIR-123", now }, async (baseUrl) => {
        const response = await fetch(`${baseUrl}/v1/distributed/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: mapillaryJob({
            options: { storageMode: "upload-back", outputDir: join(blockingFile, "images") },
            tasks: [{ payload: { panoid: "6000000000000002" } }],
          }),
        });
        assert.equal(response.status, 400);
        const body = await response.json();
        assert.equal(body.error, "invalid_distributed_job");
        assert.match(body.message, /controller cannot write options\.outputDir/);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses GSV jobs, which run as Kernel acquisition tasks since M5", async () => {
    await withDistributedServer({ distributedPairingCode: "PAIR-123", now }, async (baseUrl) => {
      const post = (path, body) => fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const options = { storageMode: "upload-back", outputDir: distributedOutputDir };
      const input = await (await post("/v1/distributed/inputs", { panoids: ["GSVPANO000000000000003"], payload: { provider: "google" } })).json();
      for (const body of [
        // Older clients sent GSV tasks without a provider.
        { options, panoids: ["GSVPANO000000000000001"] },
        { options, panoids: ["GSVPANO000000000000001"], payload: { provider: "google" } },
        { options, tasks: [
          { payload: { provider: "mapillary", panoid: "1000000000000001" } },
          { payload: { provider: "google", panoid: "GSVPANO000000000000002" } },
        ] },
        { options, inputFileId: input.inputFileId },
      ]) {
        const response = await post("/v1/distributed/jobs", body);
        assert.equal(response.status, 400);
        const refused = await response.json();
        assert.equal(refused.error, "invalid_distributed_job");
        assert.equal(refused.message, "GSV 下载改由采集任务执行，这个下载入口不再支持 GSV");
      }
      const listed = await (await fetch(`${baseUrl}/v1/distributed/jobs`)).json();
      assert.deepEqual(listed.jobs, [], "a refused job leaves no job behind");
    });
  });

  it("creates controller-owned jobs, requeues expired leases, and updates snapshots", async () => {
    let timestamp = now();
    const clock = () => timestamp;

    await withDistributedServer({ distributedPairingCode: "PAIR-123", now: clock }, async (baseUrl) => {
      const registered = await registerWorker(baseUrl);

      const createJob = await fetch(`${baseUrl}/v1/distributed/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: mapillaryJob({
          options: { leaseMillis: 5_000, storageMode: "upload-back", outputDir: distributedOutputDir },
          tasks: [
            { taskId: "task_a", payload: { panoid: "7000000000000001", outputMode: "upload-result" } },
            { taskId: "task_b", payload: { panoid: "7000000000000002", outputMode: "upload-result" } },
          ],
        }),
      });
      assert.equal(createJob.status, 201);
      const job = await createJob.json();
      assert.match(job.jobId, /^dist_/);
      assert.equal(job.progress.total, 2);
      assert.equal(job.progress.queued, 2);
      assert.equal(job.progress.leased, 0);
      assert.equal(job.options.storageMode, "upload-back");
      assert.equal(job.options.outputDir, distributedOutputDir);

      const firstLease = await fetch(`${baseUrl}${registered.body.endpoints.lease}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-panoon-node-token": registered.body.nodeToken,
        },
        body: JSON.stringify({}),
      });
      assert.equal(firstLease.status, 200);
      const leased = await firstLease.json();
      assert.equal(leased.task.taskId, "task_a");
      assert.equal(leased.task.payload.outputMode, "upload-back");
      assert.equal(leased.task.payload.outputDir, "");
      assert.equal(leased.job.progress.leased, 1);

      timestamp += 5_001;
      const afterExpiry = await fetch(`${baseUrl}/v1/distributed/jobs/${job.jobId}`);
      assert.equal(afterExpiry.status, 200);
      const expiredSnapshot = await afterExpiry.json();
      assert.equal(expiredSnapshot.progress.queued, 2);
      assert.equal(expiredSnapshot.progress.leased, 0);
      assert.equal(expiredSnapshot.sampleTasks[0].attempt, 2);

      const secondLease = await fetch(`${baseUrl}${registered.body.endpoints.lease}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-panoon-node-token": registered.body.nodeToken,
        },
        body: JSON.stringify({}),
      });
      const leasedAgain = await secondLease.json();
      assert.equal(leasedAgain.task.taskId, "task_a");

      await fetch(`${baseUrl}/v1/distributed/workers/${registered.body.nodeId}/tasks/task_a/artifacts/7000000000000001.jpg`, {
        method: "PUT",
        headers: { "x-panoon-node-token": registered.body.nodeToken },
        body: Buffer.from([0xFF, 0xD8, 0xFF, 0xD9]),
      });

      const result = await fetch(`${baseUrl}/v1/distributed/workers/${registered.body.nodeId}/tasks/task_a/result`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-panoon-node-token": registered.body.nodeToken,
        },
        body: JSON.stringify({ status: "success", bytesWritten: 4096, artifacts: ["7000000000000001.jpg"] }),
      });
      assert.equal(result.status, 202);
      const accepted = await result.json();
      assert.equal(accepted.job.progress.completed, 1);
      assert.equal(accepted.job.progress.queued, 1);

      const finalSnapshot = await fetch(`${baseUrl}/v1/distributed/jobs/${job.jobId}`);
      assert.equal(finalSnapshot.status, 200);
      const finalBody = await finalSnapshot.json();
      assert.equal(finalBody.progress.completed, 1);
      assert.equal(finalBody.progress.percent, 50);
    });
  });

  it("renews an active task lease from worker heartbeats", async () => {
    let timestamp = now();
    const clock = () => timestamp;

    await withDistributedServer({ distributedPairingCode: "PAIR-123", now: clock }, async (baseUrl) => {
      const registered = await registerWorker(baseUrl);
      const created = await (await fetch(`${baseUrl}/v1/distributed/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: mapillaryJob({
          options: { leaseMillis: 5_000, storageMode: "upload-back", outputDir: distributedOutputDir },
          tasks: [{ taskId: "task_heartbeat_lease", payload: { panoid: "7000000000000003" } }],
        }),
      })).json();
      const leased = await (await fetch(`${baseUrl}${registered.body.endpoints.lease}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-panoon-node-token": registered.body.nodeToken,
        },
        body: JSON.stringify({}),
      })).json();
      const originalExpiry = leased.lease.expiresAtMillis;

      timestamp += 4_000;
      const heartbeat = await fetch(`${baseUrl}${registered.body.endpoints.heartbeat}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-panoon-node-token": registered.body.nodeToken,
        },
        body: JSON.stringify({
          version: serverPackage.version,
          protocolVersion: "p3.2",
          state: "running",
          current: {
            jobId: created.jobId,
            taskId: leased.task.taskId,
            panoid: leased.task.payload.panoid,
          },
        }),
      });
      assert.equal(heartbeat.status, 200);

      timestamp += 4_000;
      const active = await (await fetch(`${baseUrl}/v1/distributed/jobs/${created.jobId}`)).json();
      assert.equal(active.progress.leased, 1);
      assert.equal(active.progress.queued, 0);
      assert.equal(active.sampleTasks[0].attempt, 1);
      assert(active.sampleTasks[0].lease.expiresAtMillis > originalExpiry);

      timestamp += 1_001;
      const expired = await (await fetch(`${baseUrl}/v1/distributed/jobs/${created.jobId}`)).json();
      assert.equal(expired.progress.leased, 0);
      assert.equal(expired.progress.queued, 1);
      assert.equal(expired.sampleTasks[0].attempt, 2);
    });
  });

  it("leases up to worker capacity and tracks concurrent task heartbeats independently", async () => {
    let timestamp = now();
    const clock = () => timestamp;

    await withDistributedServer({ distributedPairingCode: "PAIR-123", now: clock }, async (baseUrl) => {
      const registered = await registerWorker(baseUrl, { capacity: { maxWorkers: 2 } });
      const created = await (await fetch(`${baseUrl}/v1/distributed/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: mapillaryJob({
          options: { leaseMillis: 5_000, storageMode: "upload-back", outputDir: distributedOutputDir },
          tasks: [
            { taskId: "task_parallel_a", payload: { panoid: "7000000000000004" } },
            { taskId: "task_parallel_b", payload: { panoid: "7000000000000005" } },
            { taskId: "task_parallel_c", payload: { panoid: "7000000000000006" } },
          ],
        }),
      })).json();
      const lease = async () => (await (await fetch(`${baseUrl}${registered.body.endpoints.lease}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-panoon-node-token": registered.body.nodeToken,
        },
        body: JSON.stringify({}),
      })).json());

      const first = await lease();
      const second = await lease();
      const blocked = await lease();
      assert.equal(blocked.task, null);

      let listed = await (await fetch(`${baseUrl}/v1/distributed/workers`)).json();
      assert.equal(listed.workers[0].activeTasks, 2);
      assert.deepEqual(
        new Set(listed.workers[0].currents.map((current) => current.taskId)),
        new Set([first.task.taskId, second.task.taskId]),
      );

      timestamp += 4_000;
      const heartbeat = await fetch(`${baseUrl}${registered.body.endpoints.heartbeat}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-panoon-node-token": registered.body.nodeToken,
        },
        body: JSON.stringify({
          version: serverPackage.version,
          protocolVersion: "p3.2",
          state: "running",
          currents: [
            { jobId: created.jobId, taskId: first.task.taskId, panoid: first.task.payload.panoid },
            { jobId: created.jobId, taskId: second.task.taskId, panoid: second.task.payload.panoid },
          ],
        }),
      });
      assert.equal(heartbeat.status, 200);

      timestamp += 4_000;
      const active = await (await fetch(`${baseUrl}/v1/distributed/jobs/${created.jobId}`)).json();
      assert.equal(active.progress.leased, 2);
      assert.equal(active.progress.queued, 1);

      await fetch(`${baseUrl}/v1/distributed/workers/${registered.body.nodeId}/tasks/${first.task.taskId}/artifacts/${first.task.payload.panoid}.jpg`, {
        method: "PUT",
        headers: { "x-panoon-node-token": registered.body.nodeToken },
        body: Buffer.from([0xFF, 0xD8, 0xFF, 0xD9]),
      });

      const result = await fetch(`${baseUrl}/v1/distributed/workers/${registered.body.nodeId}/tasks/${first.task.taskId}/result`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-panoon-node-token": registered.body.nodeToken,
        },
        body: JSON.stringify({ status: "success", bytesWritten: 1 }),
      });
      assert.equal(result.status, 202);
      assert.equal((await result.json()).worker.activeTasks, 1);

      const lateHeartbeat = await (await fetch(`${baseUrl}${registered.body.endpoints.heartbeat}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-panoon-node-token": registered.body.nodeToken },
        body: JSON.stringify({ current: { jobId: created.jobId, taskId: first.task.taskId },
          state: "running", metrics: { imagesPerMinute: 200 } }),
      })).json();
      assert.deepEqual(lateHeartbeat.worker.currents.map(task => task.taskId), [second.task.taskId]);
      assert.equal(lateHeartbeat.jobs.find(job => job.jobId === created.jobId).progress.imagesPerMinute, 200);

      const third = await lease();
      assert.equal(third.task.taskId, "task_parallel_c");
    });
  });

  it("assigns one shared job to two workers without duplicate panoid work", async () => {
    await withDistributedServer({ distributedPairingCode: "PAIR-123", now }, async (baseUrl) => {
      const duplicate = await fetch(`${baseUrl}/v1/distributed/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: mapillaryJob({
          options: { storageMode: "upload-back", outputDir: distributedOutputDir },
          tasks: [
            { taskId: "task_duplicate_a", payload: { panoid: "7000000000000007" } },
            { taskId: "task_duplicate_b", payload: { panoid: "7000000000000007" } },
          ],
        }),
      });
      assert.equal(duplicate.status, 400);
      const duplicateBody = await duplicate.json();
      assert.equal(duplicateBody.error, "invalid_distributed_job");
      assert.match(duplicateBody.message, /duplicate image: mapillary:7000000000000007/);

      const workerA = await registerWorker(baseUrl, { name: "Worker A" });
      const workerB = await registerWorker(baseUrl, { name: "Worker B" });
      assert.notEqual(workerA.body.nodeId, workerB.body.nodeId);

      const createJob = await fetch(`${baseUrl}/v1/distributed/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: mapillaryJob({
          options: { storageMode: "upload-back", outputDir: distributedOutputDir },
          tasks: [
            { taskId: "task_worker_a", payload: { panoid: "7000000000000008", outputMode: "upload-result" } },
            { taskId: "task_worker_b", payload: { panoid: "7000000000000009", outputMode: "upload-result" } },
          ],
        }),
      });
      assert.equal(createJob.status, 201);
      const job = await createJob.json();

      const leaseFor = async (registered) => {
        const response = await fetch(`${baseUrl}${registered.body.endpoints.lease}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-panoon-node-token": registered.body.nodeToken,
          },
          body: JSON.stringify({}),
        });
        assert.equal(response.status, 200);
        return response.json();
      };
      const [leaseA, leaseB] = await Promise.all([leaseFor(workerA), leaseFor(workerB)]);
      assert.deepEqual(new Set([leaseA.task.taskId, leaseB.task.taskId]), new Set(["task_worker_a", "task_worker_b"]));
      assert.notEqual(leaseA.task.payload.panoid, leaseB.task.payload.panoid);
      assert.equal(leaseA.lease.nodeId, workerA.body.nodeId);
      assert.equal(leaseB.lease.nodeId, workerB.body.nodeId);

      const submit = async (registered, task) => {
        await fetch(`${baseUrl}/v1/distributed/workers/${registered.body.nodeId}/tasks/${task.taskId}/artifacts/${task.payload.panoid}.jpg`, {
          method: "PUT",
          headers: { "x-panoon-node-token": registered.body.nodeToken },
          body: Buffer.from([0xFF, 0xD8, 0xFF, 0xD9]),
        });
        const response = await fetch(`${baseUrl}/v1/distributed/workers/${registered.body.nodeId}/tasks/${task.taskId}/result`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-panoon-node-token": registered.body.nodeToken,
          },
          body: JSON.stringify({ status: "success", bytesWritten: 1, artifacts: [`${task.payload.panoid}.jpg`] }),
        });
        assert.equal(response.status, 202);
      };
      await Promise.all([submit(workerA, leaseA.task), submit(workerB, leaseB.task)]);

      const finalResponse = await fetch(`${baseUrl}/v1/distributed/jobs/${job.jobId}`);
      const final = await finalResponse.json();
      assert.equal(final.state, "completed");
      assert.equal(final.progress.completed, 2);
      assert.equal(final.progress.queued, 0);
      assert.equal(final.progress.leased, 0);
      assert.equal(final.progress.percent, 100);
      assert.equal(final.leases.active, 0);
      assert.equal(final.leases.nextExpiryMillis, null);
    });
  });

  it("pauses one worker gracefully while another continues the shared job", async () => {
    await withDistributedServer({ distributedPairingCode: "PAIR-123", now }, async (baseUrl) => {
      const workerA = await registerWorker(baseUrl, { name: "Pause Worker A" });
      const workerB = await registerWorker(baseUrl, { name: "Pause Worker B" });
      const createJob = await fetch(`${baseUrl}/v1/distributed/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: mapillaryJob({
          options: { storageMode: "upload-back", outputDir: distributedOutputDir },
          tasks: [
            { taskId: "task_pause_a", payload: { panoid: "7100000000000001" } },
            { taskId: "task_pause_b", payload: { panoid: "7100000000000002" } },
            { taskId: "task_pause_c", payload: { panoid: "7100000000000003" } },
            { taskId: "task_pause_d", payload: { panoid: "7100000000000004" } },
          ],
        }),
      });
      assert.equal(createJob.status, 201);
      const job = await createJob.json();

      const leaseFor = async (registered) => {
        const response = await fetch(`${baseUrl}${registered.body.endpoints.lease}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-panoon-node-token": registered.body.nodeToken,
          },
          body: JSON.stringify({}),
        });
        assert.equal(response.status, 200);
        return response.json();
      };
      const heartbeatFor = async (registered, state, current = null) => {
        const response = await fetch(`${baseUrl}${registered.body.endpoints.heartbeat}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-panoon-node-token": registered.body.nodeToken,
          },
          body: JSON.stringify({ version: serverPackage.version, protocolVersion: "p3.2", state, current }),
        });
        assert.equal(response.status, 200);
        return response.json();
      };
      const submitFor = async (registered, task) => {
        await fetch(`${baseUrl}/v1/distributed/workers/${registered.body.nodeId}/tasks/${task.taskId}/artifacts/${task.taskId}.jpg`, {
          method: "PUT",
          headers: { "x-panoon-node-token": registered.body.nodeToken },
          body: Buffer.from([0xFF, 0xD8, 0xFF, 0xD9]),
        });
        const response = await fetch(`${baseUrl}/v1/distributed/workers/${registered.body.nodeId}/tasks/${task.taskId}/result`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-panoon-node-token": registered.body.nodeToken,
          },
          body: JSON.stringify({ status: "success", bytesWritten: 1 }),
        });
        assert.equal(response.status, 202);
        return response.json();
      };

      const leaseA = await leaseFor(workerA);
      assert.equal(leaseA.task.taskId, "task_pause_a");
      const currentA = {
        jobId: job.jobId,
        taskId: leaseA.task.taskId,
        panoid: leaseA.task.payload.panoid,
      };

      const pauseA = await fetch(`${baseUrl}/v1/distributed/workers/${workerA.body.nodeId}/pause`, { method: "POST" });
      assert.equal(pauseA.status, 202);
      const pausing = await pauseA.json();
      assert.equal(pausing.changed, true);
      assert.equal(pausing.worker.pauseRequested, true);
      assert.equal(pausing.worker.state, "pausing");
      assert.equal(pausing.controller.action, "finish-current-then-pause");

      const repeatedPause = await fetch(`${baseUrl}/v1/distributed/workers/${workerA.body.nodeId}/pause`, { method: "POST" });
      assert.equal((await repeatedPause.json()).changed, false);

      const pausingHeartbeat = await heartbeatFor(workerA, "running", currentA);
      assert.equal(pausingHeartbeat.controller.action, "finish-current-then-pause");
      assert.equal(pausingHeartbeat.worker.state, "pausing");

      const whilePausing = await (await fetch(`${baseUrl}/v1/distributed/jobs/${job.jobId}`)).json();
      assert.equal(whilePausing.state, "running");
      assert.equal(whilePausing.cancelRequested, false);
      assert.equal(whilePausing.progress.leased, 1);
      assert.equal(whilePausing.progress.queued, 3);
      assert.equal(whilePausing.sampleTasks[0].lease.nodeId, workerA.body.nodeId);

      const resultA = await submitFor(workerA, leaseA.task);
      assert.equal(resultA.worker.state, "paused");
      assert.equal(resultA.worker.pauseRequested, true);

      const pausedHeartbeat = await heartbeatFor(workerA, "idle", null);
      assert.equal(pausedHeartbeat.controller.action, "pause-worker");
      assert.equal(pausedHeartbeat.worker.state, "paused");

      const blockedLeaseA = await leaseFor(workerA);
      assert.equal(blockedLeaseA.task, null);
      assert.equal(blockedLeaseA.lease, null);
      assert.equal(blockedLeaseA.paused, true);
      assert.equal(blockedLeaseA.controller.action, "pause-worker");

      const listed = await (await fetch(`${baseUrl}/v1/distributed/workers`)).json();
      assert.equal(listed.summary.paused, 1);

      const leaseB = await leaseFor(workerB);
      assert.equal(leaseB.task.taskId, "task_pause_b");
      await submitFor(workerB, leaseB.task);
      const afterWorkerB = await (await fetch(`${baseUrl}/v1/distributed/jobs/${job.jobId}`)).json();
      assert.equal(afterWorkerB.state, "running");
      assert.equal(afterWorkerB.cancelRequested, false);
      assert.equal(afterWorkerB.progress.completed, 2);
      assert.equal(afterWorkerB.progress.queued, 2);

      const resumeA = await fetch(`${baseUrl}/v1/distributed/workers/${workerA.body.nodeId}/resume`, { method: "POST" });
      assert.equal(resumeA.status, 202);
      const resumed = await resumeA.json();
      assert.equal(resumed.changed, true);
      assert.equal(resumed.worker.pauseRequested, false);
      assert.equal(resumed.worker.state, "idle");
      assert.equal(resumed.controller.action, "continue");

      const repeatedResume = await fetch(`${baseUrl}/v1/distributed/workers/${workerA.body.nodeId}/resume`, { method: "POST" });
      assert.equal((await repeatedResume.json()).changed, false);
      const leaseAfterResume = await leaseFor(workerA);
      assert.equal(leaseAfterResume.task.taskId, "task_pause_c");

      const pauseAgain = await fetch(`${baseUrl}/v1/distributed/workers/${workerA.body.nodeId}/pause`, { method: "POST" });
      assert.equal((await pauseAgain.json()).worker.state, "pausing");
      const cancel = await fetch(`${baseUrl}/v1/distributed/jobs/${job.jobId}/cancel`, { method: "POST" });
      assert.equal(cancel.status, 202);
      const cancelHeartbeat = await heartbeatFor(workerA, "running", {
        jobId: job.jobId,
        taskId: leaseAfterResume.task.taskId,
        panoid: leaseAfterResume.task.payload.panoid,
      });
      assert.equal(cancelHeartbeat.controller.action, "cancel-current-task");
      assert.equal(cancelHeartbeat.worker.state, "stopping");
    });
  });

  it("cancels every active worker lease for a distributed job", async () => {
    await withDistributedServer({ distributedPairingCode: "PAIR-123", now }, async (baseUrl) => {
      const workerA = await registerWorker(baseUrl, { name: "Cancel Worker A" });
      const workerB = await registerWorker(baseUrl, { name: "Cancel Worker B" });
      const createJob = await fetch(`${baseUrl}/v1/distributed/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: mapillaryJob({
          options: { storageMode: "upload-back", outputDir: distributedOutputDir },
          tasks: [
            { taskId: "task_cancel_a", payload: { panoid: "7200000000000001" } },
            { taskId: "task_cancel_b", payload: { panoid: "7200000000000002" } },
          ],
        }),
      });
      const job = await createJob.json();

      const leaseFor = async (registered) => {
        const response = await fetch(`${baseUrl}${registered.body.endpoints.lease}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-panoon-node-token": registered.body.nodeToken,
          },
          body: JSON.stringify({}),
        });
        return response.json();
      };
      const [leaseA, leaseB] = await Promise.all([leaseFor(workerA), leaseFor(workerB)]);

      const cancel = await fetch(`${baseUrl}/v1/distributed/jobs/${job.jobId}/cancel`, { method: "POST" });
      assert.equal(cancel.status, 202);
      const cancelled = await cancel.json();
      assert.equal(cancelled.state, "cancelled");
      assert.equal(cancelled.cancelRequested, true);
      assert.equal(cancelled.progress.cancelled, 2);
      assert.equal(cancelled.progress.leased, 0);
      assert.equal(cancelled.progress.percent, 0);
      assert.equal(cancelled.progress.resolution, "cancelled");

      const heartbeatFor = async (registered, task) => {
        const response = await fetch(`${baseUrl}${registered.body.endpoints.heartbeat}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-panoon-node-token": registered.body.nodeToken,
          },
          body: JSON.stringify({
            version: serverPackage.version,
            protocolVersion: "p3.2",
            state: "running",
            current: { jobId: job.jobId, taskId: task.taskId, panoid: task.payload.panoid },
          }),
        });
        assert.equal(response.status, 200);
        return response.json();
      };
      const [heartbeatA, heartbeatB] = await Promise.all([
        heartbeatFor(workerA, leaseA.task),
        heartbeatFor(workerB, leaseB.task),
      ]);
      for (const heartbeat of [heartbeatA, heartbeatB]) {
        assert.equal(heartbeat.controller.action, "cancel-current-task");
        assert.equal(heartbeat.controller.jobId, job.jobId);
        assert.equal(heartbeat.worker.state, "stopping");
      }

      const lateResult = await fetch(`${baseUrl}/v1/distributed/workers/${workerA.body.nodeId}/tasks/${leaseA.task.taskId}/result`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-panoon-node-token": workerA.body.nodeToken,
        },
        body: JSON.stringify({ status: "success", bytesWritten: 1 }),
      });
      assert.equal(lateResult.status, 409);
      assert.equal((await lateResult.json()).error, "distributed_job_cancelled");

      const repeatedCancel = await fetch(`${baseUrl}/v1/distributed/jobs/${job.jobId}/cancel`, { method: "POST" });
      assert.equal(repeatedCancel.status, 202);
      assert.equal((await repeatedCancel.json()).state, "cancelled");
    });
  });

  it("accepts upload-back artifacts and writes them under the controller output directory", async () => {
    const outputDir = mkdtempSync(join(tmpdir(), "panoon-upload-back-"));
    try {
      await withDistributedServer({ distributedPairingCode: "PAIR-123", now }, async (baseUrl) => {
        const registered = await registerWorker(baseUrl);
        const createJob = await fetch(`${baseUrl}/v1/distributed/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: mapillaryJob({
            options: { storageMode: "upload-back", outputDir },
            tasks: [
              { taskId: "task_upload", payload: { panoid: "7300000000000001", outputMode: "upload-back" } },
            ],
          }),
        });
        assert.equal(createJob.status, 201);

        const lease = await fetch(`${baseUrl}${registered.body.endpoints.lease}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-panoon-node-token": registered.body.nodeToken,
          },
          body: JSON.stringify({}),
        });
        assert.equal(lease.status, 200);
        const leased = await lease.json();
        assert.equal(leased.task.taskId, "task_upload");

        const bytes = Buffer.from("uploaded panorama bytes");
        const upload = await fetch(`${baseUrl}/v1/distributed/workers/${registered.body.nodeId}/tasks/task_upload/artifacts/folder%2F7300000000000001.jpg`, {
          method: "PUT",
          headers: { "x-panoon-node-token": registered.body.nodeToken },
          body: bytes,
        });
        assert.equal(upload.status, 201);
        const uploaded = await upload.json();
        assert.equal(uploaded.artifact.name, "folder/7300000000000001.jpg");
        assert.equal(readFileSync(join(outputDir, "folder", "7300000000000001.jpg"), "utf8"), "uploaded panorama bytes");
      });
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it("protects worker endpoints with node tokens", async () => {
    await withDistributedServer({ distributedPairingCode: "PAIR-123", now }, async (baseUrl) => {
      const registered = await registerWorker(baseUrl);
      const heartbeat = await fetch(`${baseUrl}${registered.body.endpoints.heartbeat}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nodeToken: "bad-token", state: "idle" }),
      });
      assert.equal(heartbeat.status, 401);
      assert.equal((await heartbeat.json()).error, "invalid_worker_token");
    });
  });
});


describe("area metadata", () => {
  const boundsCoordinates = [
    { lat: -37.8136, lng: 145.0406 },
    { lat: -37.8136, lng: 145 },
    { lat: -37.84, lng: 145 },
    { lat: -37.84, lng: 145.0406 },
  ];

  it("samples a very large result set without overflowing the call stack", () => {
    const results = Array.from({ length: 200_000 }, (_, index) => ({
      panoId: "large-result-" + index,
      location: {
        lat: -37.9 + (index % 500) * 0.0001,
        lng: 144.9 + Math.floor(index / 500) * 0.0001,
      },
    }));

    const sampled = sampleSpatialResults(results, 5_000);

    assert.equal(sampled.length, 5_000);
    assert.equal(new Set(sampled.map((item) => item.panoId)).size, 5_000);
  });

  it("returns structured errors when the Google key is missing", async () => {
    const result = await collectAreaMetadata(
      {
        boundsCoordinates,
        crawlingDistanceMeters: 463,
        options: { outdoorOnly: true, searchType: "METADATA_GRID" },
        filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 1 },
      },
      { googleMapsKey: "", now },
    );

    assert.equal(result.successResults.length, 0);
    assert.equal(result.uniquePanoIds.length, 0);
    assert.equal(result.errorResults.length, 1);
    assert.ok(result.checkedLocations > 0);
    assert.equal(result.observationMetrics.failedProbes, result.checkedLocations);
    assert.equal(result.coverageQa.schemaVersion, 1);
    assert.equal(result.coverageQa.probeSummary.plannedProbes, result.checkedLocations);
    assert.equal(result.coverageQa.probeSummary.failedProbes, result.checkedLocations);
    assert.equal(result.coverageQa.probeSummary.complete, true);
    assert.ok(result.coverageQa.gapClassification.summary.byCategory["probes-failed"] > 0);
  });

  it("reports the true failed-probe count while bounding error samples at 200", async () => {
    const seedPoints = Array.from({ length: 600 }, (_, index) => ({
      lat: -37.839 + Math.floor(index / 30) * 0.001,
      lng: 145.001 + (index % 30) * 0.001,
    }));
    let latestProgress = null;
    const result = await collectAreaMetadata(
      {
        strategy: "fast-geophoto",
        boundsCoordinates,
        crawlingDistanceMeters: 40,
        seedPoints,
        options: { outdoorOnly: true },
        filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
      },
      {
        fetchImpl: async () => {
          throw new Error("proxy connection refused");
        },
        concurrency: 128,
        initialConcurrency: 128,
        schedulerMode: "fixed-concurrency",
        now: () => Date.now(),
        onProgress: (progress) => {
          latestProgress = progress;
        },
      },
    );

    assert.equal(result.errorResults.length, 200);
    assert.ok(result.errorCount > result.errorResults.length);
    assert.equal(result.errorCount, result.observationMetrics.failedProbes);
    assert.equal(result.errorSampleLimit, 200);
    assert.equal(result.errorSampleTruncated, true);
    assert.equal(result.terminationReason, "error-budget");
    assert.equal(latestProgress.errorCount, result.errorCount);
  });

  it("maps Google Street View RPC candidates into area result JSON", async () => {
    let callCount = 0;
    const fetchImpl = async (_url, request = {}) => {
      if (request.method !== "POST") throw new Error("GeoPhoto unavailable in this mock");
      callCount += 1;
      const payload = JSON.parse(request.body);
      const lat = payload[1][0][2];
      const lng = payload[1][0][3];
      return {
        ok: true,
        status: 200,
        async json() {
          return [
            null,
            [null, null, null, null, null, [[null, null, null, [[
              [[null, `rpc-pano-${callCount}`], null, [[null, null, lat, lng]], [null, "Google"], null, [[2020, 5]]],
            ]]]]],
          ];
        },
      };
    };

    const result = await collectAreaMetadata(
      {
        boundsCoordinates,
        crawlingDistanceMeters: 463,
        seedPoints: [{ lat: -37.83, lng: 145.02 }],
        options: { outdoorOnly: true, searchType: "SVV_TILE_RPC_PHOTO", searchMode: "rpc" },
        filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 1 },
      },
      { fetchImpl, now },
    );

    assert.equal(result.successResults.length, 1);
    assert.equal(result.successResults[0].panoId, "rpc-pano-1");
    assert.equal(result.input.strategy, "dense-rpc-grid");
    assert.equal(result.coverage.strategy, "dense-rpc-grid");
    assert.equal(result.coverage.strategyVersion, "p2.2");
    assert.equal(result.coverage.executionStrategy, "client-coverage-seeds-rpc");
    assert.equal(result.coverage.searchMode, "rpc");
    assert.equal(result.coverage.schedulerVersion, "p6.2-adaptive-v2");
    assert.equal(result.coverage.schedulerMode, "adaptive-concurrency");
    assert.equal(result.coverage.initialConcurrency, 24);
    assert.equal(result.coverage.minConcurrency, 4);
    assert.equal(result.coverage.maxConcurrency, 24);
    assert.equal(result.checkedLocations, 1);
    assert.deepEqual(result.observationMetrics, {
      candidateObservations: 1,
      acceptedObservations: 1,
      duplicateObservations: 0,
      filteredObservations: 0,
      probesWithCandidates: 1,
      failedProbes: 0,
    });
    assert.equal(result.coverageQa.generatorVersion, "p6.3-probe-cell-summary-v1");
    assert.equal(result.coverageQa.probeSummary.plannedProbes, 1);
    assert.equal(result.coverageQa.probeSummary.checkedProbes, 1);
    assert.equal(result.coverageQa.probeSummary.newUniquePanoIds, 1);
    assert.equal(result.coverageQa.cells.reduce((sum, cell) => sum + cell.plannedProbes, 0), 1);
  });

  it("summarizes accepted, empty, filtered, and failed probes by cell", async () => {
    const seedPoints = [
      { lat: -37.839, lng: 145.01 },
      { lat: -37.838, lng: 145.02 },
      { lat: -37.837, lng: 145.03 },
      { lat: -37.836, lng: 145.035 },
    ];
    const fetchImpl = async (url) => {
      const [latitude] = new URL(url).searchParams.get("location").split(",").map(Number);
      if (latitude === -37.837) throw new Error("mock metadata timeout");
      if (latitude === -37.838) {
        return { ok: true, status: 200, async json() { return { status: "ZERO_RESULTS" }; } };
      }
      const accepted = latitude === -37.839;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            status: "OK",
            pano_id: accepted ? "accepted-pano" : "filtered-pano",
            location: { lat: latitude, lng: accepted ? 145.01 : 145.035 },
            date: accepted ? "2022-06" : "2010-01",
            copyright: "Google",
          };
        },
      };
    };

    const result = await collectAreaMetadata(
      {
        boundsCoordinates,
        crawlingDistanceMeters: 463,
        seedPoints,
        options: { outdoorOnly: true, searchType: "METADATA_GRID" },
        filters: { date: { from: "2020-01", to: "2024-12" }, copyright: "", sampleSize: 0 },
      },
      { googleMapsKey: "fake-key", fetchImpl, now, concurrency: 1 },
    );

    assert.deepEqual(result.uniquePanoIds, ["accepted-pano"]);
    assert.deepEqual(result.coverageQa.probeSummary, {
      plannedProbes: 4,
      checkedProbes: 4,
      completedProbes: 3,
      failedProbes: 1,
      probesWithCandidates: 2,
      emptyProbes: 1,
      candidateObservations: 2,
      acceptedObservations: 1,
      duplicateObservations: 0,
      filteredObservations: 1,
      outsideAreaObservations: 0,
      dateFilteredObservations: 1,
      copyrightFilteredObservations: 0,
      unattributedFilteredObservations: 0,
      newUniquePanoIds: 1,
      unprocessedProbes: 0,
      distinctAcceptedPanoIds: 1,
      complete: true,
    });
    assert.ok(result.coverage.serverFeatureFlags.includes("coverage-qa-summary-v1"));
    assert.ok(result.coverage.serverFeatureFlags.includes("coverage-gap-classification-v1"));
    assert.equal(result.coverageQa.cells.reduce((sum, cell) => sum + cell.checkedProbes, 0), 4);
    assert.equal(result.coverageQa.cells.reduce((sum, cell) => sum + cell.failedProbes, 0), 1);
    assert.equal(result.coverageQa.cells.reduce((sum, cell) => sum + cell.filteredObservations, 0), 1);
    assert.equal(result.coverageQa.cells.reduce((sum, cell) => sum + cell.dateFilteredObservations, 0), 1);
    assert.equal(result.coverageQa.gapClassification.schemaVersion, 1);
    assert.ok(result.coverageQa.gapClassification.summary.byCategory.covered >= 1);
    assert.ok(result.coverageQa.gapClassification.summary.byCategory["probes-failed"] >= 1);
    assert.ok(result.coverageQa.gapClassification.summary.byCategory["no-probes-planned"] >= 1);
    assert.ok(result.coverageQa.gapClassification.summary.retryRecommendedCells >= 1);
  });

  it("preserves date and copyright filter causes in gap classifications", async () => {
    const seedPoints = [
      { lat: -37.839, lng: 145.005 },
      { lat: -37.815, lng: 145.035 },
    ];
    const fetchImpl = async (url) => {
      const [latitude, longitude] = new URL(url).searchParams.get("location").split(",").map(Number);
      const dateFiltered = latitude === -37.839;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            status: "OK",
            pano_id: dateFiltered ? "old-pano" : "other-copyright-pano",
            location: { lat: latitude, lng: longitude },
            date: dateFiltered ? "2010-01" : "2022-06",
            copyright: dateFiltered ? "Google" : "Other provider",
          };
        },
      };
    };

    const result = await collectAreaMetadata(
      {
        boundsCoordinates,
        crawlingDistanceMeters: 463,
        seedPoints,
        options: { outdoorOnly: true, searchType: "METADATA_GRID" },
        filters: { date: { from: "2020-01", to: "2024-12" }, copyright: "Google", sampleSize: 0 },
      },
      { googleMapsKey: "fake-key", fetchImpl, now, concurrency: 1 },
    );

    assert.deepEqual(result.uniquePanoIds, []);
    assert.equal(result.coverageQa.probeSummary.filteredObservations, 2);
    assert.equal(result.coverageQa.probeSummary.dateFilteredObservations, 1);
    assert.equal(result.coverageQa.probeSummary.copyrightFilteredObservations, 1);
    assert.equal(result.coverageQa.probeSummary.unattributedFilteredObservations, 0);
    const filteredCells = result.coverageQa.gapClassification.cells.filter((cell) => cell.category === "filtered-out");
    const reasons = new Set(filteredCells.flatMap((cell) => cell.reasonCodes));
    assert.equal(filteredCells.length, 2);
    assert.ok(reasons.has("date-filtered-observations"));
    assert.ok(reasons.has("copyright-filtered-observations"));
  });

  it("uses scheduler concurrency normalization for invalid collector input", async () => {
    const fetchImpl = async (_url, request = {}) => {
      const payload = JSON.parse(request.body);
      const lat = payload[1][0][2];
      const lng = payload[1][0][3];
      return {
        ok: true,
        status: 200,
        async json() {
          return [
            null,
            [null, null, null, null, null, [[null, null, null, [[
              [[null, "normalized-concurrency-pano"], null, [[null, null, lat, lng]], [null, "Google"], null, [[2020, 5]]],
            ]]]]],
          ];
        },
      };
    };

    const result = await collectAreaMetadata(
      {
        strategy: "dense-rpc-grid",
        boundsCoordinates,
        crawlingDistanceMeters: 463,
        seedPoints: [{ lat: -37.83, lng: 145.02 }],
        options: { outdoorOnly: true },
        filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
      },
      { fetchImpl, now, concurrency: Number.NaN },
    );

    assert.equal(result.checkedLocations, 1);
    assert.equal(result.coverage.concurrency, 24);
  });

  it("records accepted and duplicate candidate observations for parity reports", async () => {
    const fetchImpl = async (_url, request = {}) => {
      const payload = JSON.parse(request.body);
      const lat = payload[1][0][2];
      const lng = payload[1][0][3];
      return {
        ok: true,
        status: 200,
        async json() {
          return [
            null,
            [null, null, null, null, null, [[null, null, null, [[
              [[null, "shared-pano"], null, [[null, null, lat, lng]], [null, "Google"], null, [[2020, 5]]],
            ]]]]],
          ];
        },
      };
    };

    const result = await collectAreaMetadata(
      {
        strategy: "dense-rpc-grid",
        boundsCoordinates,
        crawlingDistanceMeters: 463,
        seedPoints: [
          { lat: -37.83, lng: 145.02 },
          { lat: -37.831, lng: 145.021 },
        ],
        options: { outdoorOnly: true },
        filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
      },
      { fetchImpl, now, concurrency: 1 },
    );

    assert.equal(result.uniquePanoIds.length, 1);
    assert.equal(result.observationMetrics.candidateObservations, 2);
    assert.equal(result.observationMetrics.acceptedObservations, 2);
    assert.equal(result.observationMetrics.duplicateObservations, 1);
    assert.equal(result.observationMetrics.probesWithCandidates, 2);
  });

  it("maps fast Google GeoPhoto candidates into area result JSON", async () => {
    const fetchImpl = async (url, request = {}) => {
      assert.equal(String(url).includes("/maps/photometa/ac/v1?pb="), true);
      assert.equal(String(url).includes("maps_sv.tactile"), true);
      assert.equal(request.method ?? "GET", "GET");
      assert.ok(request.signal instanceof AbortSignal);
      const payload = [
        null,
        [null, [
          [[[2, "geo-photo-pano"], null, [[null, null, -37.83, 145.02]]], [0, 2]],
        ]],
      ];
      return {
        ok: true,
        status: 200,
        async text() {
          return ")]}'\n" + JSON.stringify(payload);
        },
      };
    };

    const result = await collectAreaMetadata(
      {
        boundsCoordinates,
        crawlingDistanceMeters: 463,
        seedPoints: [{ lat: -37.83, lng: 145.02 }],
        options: { outdoorOnly: true, searchType: "SVV_TILE_RPC_PHOTO" },
        filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 1 },
      },
      { fetchImpl, now, fetchTimeoutMs: 6_000 },
    );

    assert.equal(result.successResults.length, 1);
    assert.equal(result.successResults[0].panoId, "geo-photo-pano");
    assert.deepEqual(result.successResults[0].date, { year: 0, month: 0, day: 0 });
    assert.equal(result.input.strategy, "fast-geophoto");
    assert.equal(result.coverage.strategy, "fast-geophoto");
    assert.equal(result.coverage.executionStrategy, "client-coverage-seeds-geophoto");
    assert.equal(result.coverage.searchMode, "geophoto");
  });

  it("uses the StreetViewDownload multiscale GeoPhoto contract when compatibility is enabled", async () => {
    const requestedUrls = [];
    const fetchImpl = async (url, request = {}) => {
      requestedUrls.push(new URL(url));
      assert.equal(request.method ?? "GET", "GET");
      const payload = [
        null,
        [null, [
          [[[2, "legacy-geophoto-pano"], null, [[null, null, -37.831, 145.001]]], [0, 2]],
        ]],
      ];
      return {
        ok: true,
        status: 200,
        async text() {
          return ")]}'\n" + JSON.stringify(payload);
        },
      };
    };
    const smallBounds = [
      { lat: -37.83, lng: 145 },
      { lat: -37.83, lng: 145.002 },
      { lat: -37.832, lng: 145.002 },
      { lat: -37.832, lng: 145 },
    ];

    const result = await collectAreaMetadata(
      {
        strategy: "fast-geophoto",
        boundsCoordinates: smallBounds,
        crawlingDistanceMeters: 100,
        options: { outdoorOnly: true, legacyCompatibility: true },
        filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
      },
      { fetchImpl, now, concurrency: 64, legacyRequestIntervalMs: 0 },
    );

    assert.ok(requestedUrls.length > 0);
    assert.ok(requestedUrls.length < 20);
    assert.equal(requestedUrls[0].pathname, "/maps/photometa/ac/v1");
    assert.match(requestedUrls[0].searchParams.get("pb"), /maps_sv\.tactile/);
    assert.equal(result.coverage.executionStrategy, "streetviewdownload-geophoto");
    assert.deepEqual(result.coverage.coveragePasses, ["streetviewdownload-multiscale-geophoto"]);
    assert.ok(result.coverage.serverFeatureFlags.includes("streetviewdownload-compat-v1"));
    assert.equal(result.coverage.schedulerMode, "fixed-concurrency");
    assert.equal(result.input.options.legacyCompatibility, true);
  });

  it("runs dense and legacy-wide GeoPhoto passes for the recommended hybrid plan", async () => {
    let tileRequests = 0;
    const fetchImpl = async (url, request = {}) => {
      assert.equal(request.method ?? "GET", "GET");
      const parsed = new URL(url);
      if (parsed.pathname === "/maps/photometa/ac/v1") tileRequests += 1;
      const payload = [
        null,
        [null, [
          [[[2, "hybrid-pano"], null, [[null, null, -37.83, 145.001]]], [0, 2]],
        ]],
      ];
      return {
        ok: true,
        status: 200,
        async text() {
          return ")]}'\n" + JSON.stringify(payload);
        },
      };
    };
    const smallBounds = [
      { lat: -37.83, lng: 145 },
      { lat: -37.83, lng: 145.002 },
      { lat: -37.832, lng: 145.002 },
      { lat: -37.832, lng: 145 },
    ];

    const result = await collectAreaMetadata(
      {
        strategy: "hybrid",
        boundsCoordinates: smallBounds,
        crawlingDistanceMeters: 100,
        options: { outdoorOnly: true },
        filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
      },
      { fetchImpl, now, concurrency: 64 },
    );

    assert.equal(result.coverage.executionStrategy, "recommended-hybrid-geophoto");
    assert.deepEqual(result.coverage.coveragePasses, ["dense-geophoto", "legacy-wide-geophoto"]);
    assert.ok(tileRequests > 0);
    assert.ok(result.checkedLocations > 1);
  });

  it("does not stop a geophoto crawl after only the first small burst of errors", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls <= 220) throw new Error("temporary tile timeout");
      const payload = [
        null,
        [null, [
          [[[2, "late-tile-pano"], null, [[null, null, -37.83, 145.02]]], [0, 2]],
        ]],
      ];
      return {
        ok: true,
        status: 200,
        async text() {
          return ")]}'\n" + JSON.stringify(payload);
        },
      };
    };
    const seedPoints = Array.from({ length: 260 }, (_, index) => ({
      lat: -37.83 + index * 0.000001,
      lng: 145.02,
    }));

    const result = await collectAreaMetadata(
      {
        boundsCoordinates,
        crawlingDistanceMeters: 463,
        seedPoints,
        options: { outdoorOnly: true, searchType: "SVV_TILE_RPC_PHOTO", searchMode: "geophoto" },
        filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 1 },
      },
      { fetchImpl, now, areaMetadataConcurrency: 64 },
    );

    assert.equal(result.successResults.length, 1);
    assert.equal(result.successResults[0].panoId, "late-tile-pano");
    assert.ok(result.checkedLocations > 220);
  });

  it("maps Google Street View metadata into area result JSON", async () => {
    const fetchImpl = async (_url, request = {}) => {
      assert.ok(request.signal instanceof AbortSignal);
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            status: "OK",
            pano_id: "QC0-zHkFOMXF4zJ_copiAA",
            location: { lat: -37.83866008105496, lng: 145.0332062910361 },
            date: "2009-12",
            copyright: "Google",
          };
        },
      };
    };

    const result = await collectAreaMetadata(
      {
        boundsCoordinates,
        crawlingDistanceMeters: 463,
        options: { outdoorOnly: true, searchType: "METADATA_GRID" },
        filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 1 },
      },
      { googleMapsKey: "fake-key", fetchImpl, now, fetchTimeoutMs: 6_000 },
    );

    assert.equal(result.successResults.length, 1);
    assert.equal(result.successResults[0].panoId, "QC0-zHkFOMXF4zJ_copiAA");
    assert.deepEqual(result.successResults[0].date, { year: 2009, month: 12, day: 0 });
    assert.deepEqual(result.uniquePanoIds, ["QC0-zHkFOMXF4zJ_copiAA"]);
    assert.equal(result.input.crawlingDistanceMeters, 463);
    assert.equal(result.input.strategy, "official-metadata");
    assert.equal(result.coverage.strategy, "official-metadata");
    assert.equal(result.coverage.executionStrategy, "metadata-grid");
  });

  it("treats official metadata quota status as a failed probe", async () => {
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      async json() {
        return { status: "OVER_QUERY_LIMIT" };
      },
    });

    const result = await collectAreaMetadata(
      {
        boundsCoordinates,
        crawlingDistanceMeters: 463,
        seedPoints: [{ lat: -37.83, lng: 145.02 }],
        options: { outdoorOnly: true, searchType: "METADATA_GRID" },
        filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
      },
      { googleMapsKey: "fake-key", fetchImpl, now, concurrency: 4 },
    );

    assert.equal(result.successResults.length, 0);
    assert.equal(result.observationMetrics.failedProbes, 1);
    assert.equal(result.errorResults.length, 1);
    assert.match(result.errorResults[0].message, /OVER_QUERY_LIMIT/);
  });

  it("honors the public strategy contract in requests", async () => {
    const fetchImpl = async (_url, request = {}) => {
      assert.equal(request.method, undefined);
      assert.ok(request.signal instanceof AbortSignal);
      return {
        ok: true,
        status: 200,
        async text() {
          return "callbackfunc(" + JSON.stringify([
            null,
            [null, null, null, null, null, [[null, null, null, [[
              [[null, "contract-pano"], null, [[null, null, -37.83, 145.02]], [null, "Google"], null, [[2020, 5]]],
            ]]]]],
          ]) + ")";
        },
      };
    };

    const result = await collectAreaMetadata(
      {
        strategy: "hybrid",
        boundsCoordinates,
        crawlingDistanceMeters: 463,
        seedPoints: [{ lat: -37.83, lng: 145.02 }],
        options: { outdoorOnly: true },
        filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 1 },
      },
      { fetchImpl, now },
    );

    assert.equal(result.input.strategy, "hybrid");
    assert.equal(result.input.options.searchMode, "geophoto");
    assert.equal(result.coverage.strategy, "hybrid");
    assert.equal(result.coverage.executionStrategy, "client-coverage-seeds-geophoto");
    assert.equal(result.coverage.outdoorOnly, true);
    assert.ok(result.coverage.serverFeatureFlags.includes("strategy:hybrid"));
    assert.equal(result.coverage.estimateSource, "server-plan");
  });

  it("honors configured area metadata concurrency on the HTTP endpoint", async () => {
    const stateRoot = join(fixtureDir, "..", ".integration", "area-http", randomUUID());
    mkdirSync(stateRoot, { recursive: true });
    const server = createServer({ googleMapsKey: "", areaMetadataConcurrency: 8, areaJobStateFile: join(stateRoot, "queue.json") });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/area/metadata`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          boundsCoordinates,
          crawlingDistanceMeters: 463,
          options: { outdoorOnly: true, searchType: "METADATA_GRID" },
          filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
        }),
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.ok(body.checkedLocations > 3);
       assert.equal(body.coverage.concurrency, 8);
       assert.equal(body.terminationReason, "configuration-error");
    } finally {
      await server.shutdownAreaJobs();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("area metadata jobs", () => {
  async function refusedProxy() {
    const server = createTcpServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    await new Promise((resolve) => server.close(resolve));
    return `http://127.0.0.1:${port}`;
  }
  const areaJobBoundsCoordinates = [
    { lat: -37.8136, lng: 145.0406 },
    { lat: -37.8136, lng: 145 },
    { lat: -37.84, lng: 145 },
    { lat: -37.84, lng: 145.0406 },
  ];

  async function withAreaServer(options, run) {
    const directory = join(fixtureDir, "..", ".integration", "area-server", randomUUID());
    mkdirSync(directory, { recursive: true });
    const server = createServer({ areaJobStateFile: join(directory, "queue.json"), ...options });
    const port = await listenOnFetchablePort(server);
    try {
      await run(`http://127.0.0.1:${port}`);
    } finally {
      await server.shutdownAreaJobs();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  async function waitForAreaJob(baseUrl, jobId, terminalStates = ["completed", "cancelled", "failed", "interrupted"]) {
    for (let attempt = 0; attempt < 2000; attempt += 1) {
      const response = await fetch(`${baseUrl}/v1/area/jobs/${jobId}`);
      assert.equal(response.status, 200);
      const snapshot = await response.json();
      if (terminalStates.includes(snapshot.state)) return snapshot;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`area job ${jobId} did not reach ${terminalStates.join(",")}`);
  }

  async function waitForAreaJobStage(baseUrl, jobId, stage) {
    for (let attempt = 0; attempt < 2000; attempt += 1) {
      const response = await fetch(`${baseUrl}/v1/area/jobs/${jobId}`);
      assert.equal(response.status, 200);
      const snapshot = await response.json();
      if (snapshot.stage === stage) return snapshot;
      if (["completed", "cancelled", "failed"].includes(snapshot.state)) {
        throw new Error(`area job ${jobId} reached ${snapshot.state}/${snapshot.stage} before stage ${stage}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`area job ${jobId} did not expose stage ${stage}`);
  }

  it("creates, polls, and returns area job results", async () => {
    await withAreaServer({
      googleMapsKey: "",
      areaMetadataConcurrency: 4,
      areaMetadataInitialConcurrency: 1,
      areaMetadataSchedulerMode: "fixed-concurrency",
    }, async (baseUrl) => {
      const create = await fetch(`${baseUrl}/v1/area/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          boundsCoordinates: areaJobBoundsCoordinates,
          crawlingDistanceMeters: 463,
          seedPoints: [{ lat: -37.83, lng: 145.02 }],
          options: { outdoorOnly: true, searchType: "METADATA_GRID" },
          filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 1 },
        }),
      });
      assert.equal(create.status, 202);
      const created = await create.json();
      assert.match(created.jobId, /^area_/);
      assert.equal(created.type, "area-metadata");
      assert.ok(["queued", "running"].includes(created.state));
      assert.ok(Number.isSafeInteger(created.revision) && created.revision >= 0);
      assert.equal(created.scheduler.version, "p6.2-adaptive-v2");
      assert.equal(created.scheduler.mode, "fixed-concurrency");
      assert.equal(created.scheduler.targetConcurrency, 4);
      assert.equal(created.scheduler.activeConcurrency, 0);
      assert.equal(created.scheduler.recentFailureRate, 0);
      assert.equal(created.coverage.initialConcurrency, 4);
      assert.equal(created.coverage.schedulerMode, "fixed-concurrency");

      const final = await waitForAreaJob(baseUrl, created.jobId);
      assert.equal(final.state, "failed");
      assert.ok(final.revision > created.revision);
      assert.ok(final.updatedAtMillis >= created.updatedAtMillis);
      assert.equal(final.progress.uniquePanoIds, 0);
      assert.equal(final.progress.totalLocations, 1);
      assert.equal(final.coverage.strategy, "official-metadata");
      assert.equal(final.coverage.executionStrategy, "metadata-grid");
      assert.equal(final.coverage.searchMode, "metadata");
      assert.equal(final.scheduler.state, "failed");
      assert.equal(final.scheduler.activeConcurrency, 0);
      assert.equal(final.execution.exitCode, 0);
      assert.equal(final.result.previewLocations.length, 0);

      const repeatedSnapshotResponse = await fetch(`${baseUrl}/v1/area/jobs/${created.jobId}`);
      assert.equal(repeatedSnapshotResponse.status, 200);
      const repeatedSnapshot = await repeatedSnapshotResponse.json();
      assert.equal(repeatedSnapshot.revision, final.revision);

      const resultResponse = await fetch(`${baseUrl}/v1/area/jobs/${created.jobId}/result`);
      assert.equal(resultResponse.status, 200);
      const result = await resultResponse.json();
      assert.equal(result.jobId, created.jobId);
      assert.equal(result.state, "failed");
      assert.equal(result.terminationReason, "configuration-error");
      assert.deepEqual(result.uniquePanoIds, []);
    });
  });

  it("实际连接拒绝在任务快照中显示恢复等待，取消后停止重试", async () => {
    const seedPoints = Array.from({ length: 12 }, (_, index) => ({ lat: -37.839 + index * 0.0005, lng: 145.001 + index * 0.0005 }));
    const proxyUrl = await refusedProxy();
    await withAreaServer({
      areaCollectionRetryBaseMillis: 5_000,
      areaMetadataConcurrency: 8,
      areaMetadataInitialConcurrency: 8,
    }, async (baseUrl) => {
      const create = await fetch(`${baseUrl}/v1/area/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          boundsCoordinates: areaJobBoundsCoordinates,
          crawlingDistanceMeters: 463,
          seedPoints,
          options: { outdoorOnly: true, searchMode: "rpc", proxyUrl },
          filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
        }),
      });
      assert.equal(create.status, 202);
      const created = await create.json();
      assert.ok(Number.isSafeInteger(created.revision) && created.revision >= 0);

      const recovering = await waitForAreaJobStage(baseUrl, created.jobId, "recovering");
      assert.equal(recovering.state, "running");
      assert.equal(recovering.scheduler.initialConcurrency, 8);
      assert.equal(recovering.scheduler.minConcurrency, 4);
      assert.equal(recovering.scheduler.maxConcurrency, 8);
      assert.ok(recovering.scheduler.recentFailureRate > 0);
      assert.ok(recovering.scheduler.totalFailures > 0);
      assert.ok(recovering.scheduler.dispatchedProbes > 0);
      assert.equal(recovering.recovery.status, "waiting");
      assert.ok(recovering.recovery.nextRetryAtMillis > 0, "the recovery wait must expose its next attempt time");
      assert.ok(
        recovering.recentErrors.some((message) => /fetch failed|ECONNREFUSED/.test(message)),
        `任务记录需要包含真实请求失败原因：${JSON.stringify(recovering.recentErrors)}`,
      );

      const cancel = await fetch(`${baseUrl}/v1/area/jobs/${created.jobId}/cancel`, { method: "POST" });
      assert.equal(cancel.status, 202);
      const cancelled = await waitForAreaJob(baseUrl, created.jobId);
      assert.equal(cancelled.state, "cancelled");
      assert.equal(cancelled.recovery.status, "cancelled");
    });
  });

  it("returns not-ready for running area job results and supports cancellation", async () => {
    const seedPoints = Array.from({ length: 20 }, (_, index) => ({ lat: -37.839 + index * 0.0005, lng: 145.001 + index * 0.0005 }));
    const proxyUrl = await refusedProxy();
    await withAreaServer({ areaMetadataConcurrency: 4, areaCollectionRetryBaseMillis: 5_000 }, async (baseUrl) => {
      const create = await fetch(`${baseUrl}/v1/area/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          boundsCoordinates: areaJobBoundsCoordinates,
          crawlingDistanceMeters: 463,
          seedPoints,
          options: { outdoorOnly: true, searchMode: "rpc", proxyUrl },
          filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
        }),
      });
      assert.equal(create.status, 202);
      const created = await create.json();
      await waitForAreaJobStage(baseUrl, created.jobId, "recovering");

      const pending = await fetch(`${baseUrl}/v1/area/jobs/${created.jobId}/result`);
      assert.equal(pending.status, 409);

      const cancel = await fetch(`${baseUrl}/v1/area/jobs/${created.jobId}/cancel`, { method: "POST" });
      assert.equal(cancel.status, 202);
      const cancelling = await cancel.json();
      assert.equal(cancelling.state, "cancelling");
      assert.ok(cancelling.revision > created.revision);
      assert.equal(cancelling.stopReason, "cancelled");

      const final = await waitForAreaJob(baseUrl, created.jobId, ["cancelled"]);
      assert.equal(final.state, "cancelled");
      assert.ok(final.revision > cancelling.revision);
      assert.equal(final.scheduler.state, "cancelled");
      assert.equal(final.scheduler.activeConcurrency, 0);
      assert.ok(final.progress.checkedLocations <= seedPoints.length);

      const resultResponse = await fetch(`${baseUrl}/v1/area/jobs/${created.jobId}/result`);
      assert.equal(resultResponse.status, 200);
      const result = await resultResponse.json();
      assert.equal(result.state, "cancelled");
      assert.ok(Array.isArray(result.successResults));
      assert.equal(final.execution.exitCode, 0);
      assert.ok(existsSync(result.outputPath));
    });
  });

  it("实际任务队列支持编辑、调整顺序、取消、继续和重启恢复", async () => {
    const root = join(fixtureDir, "..", ".integration", "area-queue", randomUUID());
    mkdirSync(root, { recursive: true });
    const stateFile = join(root, "state", "queue.json");
    const outputDir = join(root, "output");
    const proxyUrl = await refusedProxy();
    let interruptedState = "";
    let restoredJobIds = [];
    const createJob = async (baseUrl, seedPoints) => {
      const response = await fetch(`${baseUrl}/v1/area/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          boundsCoordinates: areaJobBoundsCoordinates,
          crawlingDistanceMeters: 463,
          seedPoints,
          options: { outdoorOnly: true, searchMode: "rpc", proxyUrl },
          filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
          outputDir,
        }),
      });
      assert.equal(response.status, 202);
      return response.json();
    };

    try {
      await withAreaServer({
        areaCollectionRetryBaseMillis: 30_000,
        areaMetadataConcurrency: 1,
        areaMetadataInitialConcurrency: 1,
        areaMetadataSchedulerMode: "fixed-concurrency",
        areaJobStateFile: stateFile,
        distributedPairingCode: "PAIR-123",
      }, async (baseUrl) => {
        const first = await createJob(baseUrl, [
          { lat: -37.831, lng: 145.021 },
          { lat: -37.832, lng: 145.022 },
        ]);
        const second = await createJob(baseUrl, [{ lat: -37.833, lng: 145.023 }]);
        const third = await createJob(baseUrl, [{ lat: -37.834, lng: 145.024 }]);
        await waitForAreaJobStage(baseUrl, first.jobId, "recovering");

        const initialListResponse = await fetch(`${baseUrl}/v1/area/jobs`);
        assert.equal(initialListResponse.status, 200);
        const initialList = (await initialListResponse.json()).jobs;
        assert.equal(initialList[0].jobId, first.jobId);
        assert.equal(initialList[0].state, "running");
        assert.equal(initialList[1].jobId, second.jobId);
        assert.equal(initialList[1].state, "queued");
        assert.equal(initialList[2].jobId, third.jobId);

        // Street View jobs must lease and complete while the first Area job
        // waits on its upstream request and two more Area jobs are queued.
        const post = async (path, body, token) => {
          const response = await fetch(baseUrl + path, {
            method: "POST",
            headers: { "content-type": "application/json", ...(token ? { "x-panoon-node-token": token } : {}) },
            body: JSON.stringify(body),
          });
          assert.ok(response.ok, await response.clone().text());
          return response.json();
        };
        const worker = await post("/v1/distributed/workers/register", {
          pairingCode: "PAIR-123", name: "Parallel test Worker",
          version: serverPackage.version, protocolVersion: "p3.2",
          providers: ["google", "mapillary"],
          capacity: { maxWorkers: 1 },
        });
        const imageJob = await post("/v1/distributed/jobs", withMapillary({
          options: { outputDir: join(root, "images") },
          tasks: [{ taskId: "parallel-image", payload: { panoid: "7400000000000001" } }],
        }));
        const imageLease = await post(worker.endpoints.lease, {}, worker.nodeToken);
        assert.equal(imageLease.task.taskId, "parallel-image");
        const imageUpload = await fetch(`${baseUrl}/v1/distributed/workers/${worker.nodeId}/tasks/parallel-image/artifacts/parallel-image.jpg`, {
          method: "PUT",
          headers: { "x-panoon-node-token": worker.nodeToken },
          body: jpegFixture(),
        });
        assert.equal(imageUpload.status, 201);
        const imageResult = await post("/v1/distributed/workers/" + worker.nodeId + "/tasks/parallel-image/result",
          { status: "success", bytesWritten: 4096, artifacts: ["parallel-image.jpg"] }, worker.nodeToken);
        assert.equal(imageResult.job.jobId, imageJob.jobId);
        assert.equal(imageResult.job.progress.completed, 1);
        const parallelArea = (await (await fetch(baseUrl + "/v1/area/jobs")).json()).jobs;
        assert.deepEqual(parallelArea.slice(0, 3).map((job) => job.state), ["running", "queued", "queued"]);

        const move = await fetch(`${baseUrl}/v1/area/jobs/${third.jobId}/move`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ toIndex: 0 }),
        });
        assert.equal(move.status, 200);
        const movedList = (await (await fetch(`${baseUrl}/v1/area/jobs`)).json()).jobs;
        assert.deepEqual(movedList.slice(0, 3).map((job) => job.jobId), [first.jobId, third.jobId, second.jobId]);

        const editedSeed = [{ lat: -37.835, lng: 145.025 }];
        const update = await fetch(`${baseUrl}/v1/area/jobs/${second.jobId}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            boundsCoordinates: areaJobBoundsCoordinates,
            crawlingDistanceMeters: 250,
            seedPoints: editedSeed,
            options: { outdoorOnly: true, searchMode: "rpc", proxyUrl },
            filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
            outputDir,
          }),
        });
        assert.equal(update.status, 200);
        assert.equal((await update.json()).input.crawlingDistanceMeters, 250);

        const live = await waitForAreaJobStage(baseUrl, first.jobId, "recovering");
        assert.equal(live.state, "running");
        assert.equal(live.result.previewLocations.length, 0);
        assert.equal(live.progress.uniquePanoIds, 0);
        interruptedState = readFileSync(stateFile, "utf8");
        restoredJobIds = [first.jobId, third.jobId, second.jobId];

        const cancel = await fetch(`${baseUrl}/v1/area/jobs/${second.jobId}/cancel`, { method: "POST" });
        assert.equal(cancel.status, 202);
        assert.equal((await cancel.json()).state, "cancelled");

        await fetch(`${baseUrl}/v1/area/jobs/${first.jobId}/cancel`, { method: "POST" });
        const firstFinal = await waitForAreaJob(baseUrl, first.jobId);
        assert.equal(firstFinal.state, "cancelled");
        assert.ok(existsSync(firstFinal.result.outputPath));
        assert.ok(existsSync(firstFinal.result.partialPath));
        const savedPreview = await (await fetch(baseUrl + "/v1/area/jobs/" + first.jobId + "/result?view=preview")).json();
        assert.equal(savedPreview.outputPath, firstFinal.result.outputPath);
        assert.ok(existsSync(savedPreview.files.panoidsTxt));

        await waitForAreaJobStage(baseUrl, third.jobId, "recovering");
        await fetch(`${baseUrl}/v1/area/jobs/${third.jobId}/cancel`, { method: "POST" });
        const thirdFinal = await waitForAreaJob(baseUrl, third.jobId);
        assert.equal(thirdFinal.state, "cancelled");

        const resume = await fetch(`${baseUrl}/v1/area/jobs/${second.jobId}/resume`, { method: "POST" });
        assert.equal(resume.status, 202);
        assert.equal((await resume.json()).state, "queued");
        await waitForAreaJobStage(baseUrl, second.jobId, "recovering");
        await fetch(`${baseUrl}/v1/area/jobs/${second.jobId}/cancel`, { method: "POST" });
        const secondFinal = await waitForAreaJob(baseUrl, second.jobId);
        assert.equal(secondFinal.state, "cancelled");
        assert.equal(secondFinal.progress.totalLocations, editedSeed.length);
        assert.ok(existsSync(secondFinal.result.outputPath));
        assert.ok(existsSync(stateFile));
        const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
        assert.equal(persisted.version, 2);
        assert.equal(persisted.jobs.length, 3);
      });

      const recoveryStateFile = join(root, "recovery-queue.json");
      writeFileSync(recoveryStateFile, interruptedState, "utf8");
      await withAreaServer({
        areaMetadataConcurrency: 1,
        areaMetadataInitialConcurrency: 1,
        areaMetadataSchedulerMode: "fixed-concurrency",
        areaJobStateFile: recoveryStateFile,
      }, async (baseUrl) => {
        for (const jobId of restoredJobIds) {
          const restored = await waitForAreaJob(baseUrl, jobId);
          assert.equal(restored.state, "interrupted");
          assert.equal(restored.execution?.pid, null);
        }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("deployment artifacts", () => {
  it("keeps the Docker runtime minimal and health checked", () => {
    const dockerfile = readArtifact("Dockerfile");
    const packageMetadata = JSON.parse(readArtifact("package.json"));

    assert.match(dockerfile, /^FROM node:24-bookworm-slim/m);
    assert.equal(packageMetadata.engines.node, ">=24");
    assert.ok(
      dockerfile.includes(`ARG PANOON_SERVER_VERSION=${packageMetadata.version}`),
      "Dockerfile default version must match package.json",
    );
    assert.match(dockerfile, /^ARG PANOON_SERVER_BUILD_ID=dev$/m);
    assert.match(dockerfile, /^LABEL org\.opencontainers\.image\.version="\$\{PANOON_SERVER_VERSION\}"$/m);
    assert.match(dockerfile, /^LABEL org\.opencontainers\.image\.revision="\$\{PANOON_SERVER_BUILD_ID\}"$/m);
    assert.match(dockerfile, /^ENV NODE_ENV=production/m);
    assert.match(dockerfile, /^ENV NODE_USE_ENV_PROXY=1$/m);
    assert.match(dockerfile, /^ENV PANOON_SERVER_BUILD_ID=\$\{PANOON_SERVER_BUILD_ID\}$/m);
    assert.match(dockerfile, /^COPY package\.json package-lock\.json \.\/$/m);
    assert.match(dockerfile, /^RUN npm ci --omit=dev$/m);
    const sourceCopy = dockerfile.match(/^COPY (server\.js(?: [\w.-]+\.js)+) \.\/$/m);
    assert.ok(sourceCopy, "Dockerfile must copy server.js with its sibling modules");
    for (const moduleName of ["distributed-session-store.js", "area-probe-scheduler.js", "area-probe-scheduler-policy.js"]) {
      assert.ok(
        sourceCopy[1].split(" ").includes(moduleName),
        `Dockerfile source COPY must include ${moduleName}`,
      );
    }
    assert.match(dockerfile, /^EXPOSE 8787$/m);
    assert.match(dockerfile, /^HEALTHCHECK .*\/health/m);
    assert.match(dockerfile, /^CMD \["node", "--use-env-proxy", "server\.js"\]$/m);
    assert.equal(packageMetadata.scripts.start, "node --use-env-proxy server.js");
  });

  it("documents a credential-free local service and exposed port", () => {
    const compose = readArtifact("docker-compose.yml");
    const packageMetadata = JSON.parse(readArtifact("package.json"));

    assert.ok(
      compose.includes(`image: panoon-service:\${PANOON_SERVER_VERSION:-${packageMetadata.version}}`),
      "Compose default image version must match package.json",
    );
    assert.match(compose, /PANOON_SERVER_BUILD_ID: \$\{PANOON_SERVER_BUILD_ID:-dev\}/);
    assert.match(compose, /"8787:8787"/);
    assert.doesNotMatch(compose, /LICENSE_SIGNING_SECRET|LICENSE_KEYS_JSON|GOOGLE_MAPS_API_KEY/);
    assert.match(compose, /AREA_TILE_CHECKPOINT_DIR: \/data\/area-tile-jobs/);
    assert.match(compose, /AREA_TILE_PARTIAL_RESULT_MAX_BYTES: "268435456"/);
    assert.match(compose, /panoon-area-data:\/data/);
    assert.match(compose, /^volumes:\s*\n\s+panoon-area-data:/m);
    assert.match(compose, /AREA_METADATA_CONCURRENCY: "512"/);
    assert.match(compose, /AREA_METADATA_INITIAL_CONCURRENCY: "32"/);
    assert.match(compose, /AREA_METADATA_SCHEDULER_MODE: "adaptive-concurrency"/);
    assert.match(compose, /AREA_METADATA_FETCH_TIMEOUT_MS: "6000"/);
    assert.match(compose, /AREA_METADATA_SEARCH_MODE: "geophoto"/);
    assert.match(compose, /NODE_USE_ENV_PROXY: "1"/);
  });

  it("excludes local secrets, tests, and dependencies from the Docker context", () => {
    const ignores = new Set(
      readArtifact(".dockerignore")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );

    assert.ok(ignores.has("node_modules"));
    assert.ok(ignores.has(".env"));
    assert.ok(ignores.has(".env.*"));
    assert.ok(ignores.has("*.test.js"));
    assert.ok(ignores.has("coverage"));
  });
});
