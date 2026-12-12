import assert from "node:assert/strict";
import { readFileSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import semver from "semver";
import { createServer } from "./server.js";
import { listenOnFetchablePort } from "./listen-support.mjs";

const currentVersion = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
const nextVersion = semver.inc(currentVersion, "patch");

test("实际 HTTP 注册与 heartbeat 接受兼容版本并拒绝不兼容版本", async (context) => {
  const pairingCode = "PANOON-VERSION-CHECK";
  const protocolVersion = "p3.2";
  const directory = fileURLToPath(new URL(`../.integration/runtime-logging/worker-compatibility-${randomUUID()}/`, import.meta.url));
  mkdirSync(directory, { recursive: true });
  const server = createServer({ distributedPairingCode: pairingCode, areaJobStateFile: join(directory, "area.json"), distributedStateFile: join(directory, "distributed.json") });
  context.after(async () => {
    await server.shutdownAreaJobs();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const port = await listenOnFetchablePort(server);
  const baseUrl = `http://127.0.0.1:${port}`;

  async function register(version, protocol = protocolVersion) {
    return fetch(`${baseUrl}/v1/distributed/workers/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pairingCode,
        version,
        protocolVersion: protocol,
        name: "版本兼容验证",
        providers: ["google", "mapillary"],
        capacity: { maxWorkers: 2 },
      }),
    });
  }

  async function heartbeat(worker, version, protocol = protocolVersion) {
    return fetch(`${baseUrl}/v1/distributed/workers/${worker.nodeId}/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-panoon-node-token": worker.nodeToken },
      body: JSON.stringify({ version, protocolVersion: protocol, state: "idle" }),
    });
  }

  for (const version of new Set([currentVersion, `${currentVersion}-beta`, `${currentVersion}-gsv`, "0.4.4", "0.5.0", "0.5.0-beta", "0.5.0-gsv", "0.5.1", "0.5.1-beta", "0.5.1-gsv", "0.5.2", "0.5.2-beta", "0.5.2-gsv", "0.5.3", "0.5.3-beta", "0.5.3-gsv", "0.5.4", "0.5.4-beta", "0.5.4-gsv", "0.5.5", "0.5.5-beta", "0.5.5-gsv"])) {
    const response = await register(version);
    assert.equal(response.status, 201, version);
    const worker = await response.json();
    assert.equal(worker.compatibility.compatible, true);
    assert.equal(worker.worker.version, version);
    const heartbeatResponse = await heartbeat(worker, version);
    assert.equal(heartbeatResponse.status, 200, version);
    assert.equal((await heartbeatResponse.json()).compatibility.compatible, true);
  }

  const accepted = await register(currentVersion);
  assert.equal(accepted.status, 201);
  const worker = await accepted.json();
  for (const version of ["0.0.9", "0.1.0", "0.4.2", "0.4.3-gsv", "0.4.3", nextVersion, `${nextVersion}-gsv`, "1.0.0", "invalid", "0.4.3-01"]) {
    const response = await register(version);
    assert.equal(response.status, 426, version);
    const rejected = await response.json();
    assert.equal(rejected.error, "incompatible_worker_version");
    assert.equal(rejected.compatibility.minWorkerVersion, "0.4.4");
    const heartbeatResponse = await heartbeat(worker, version);
    assert.equal(heartbeatResponse.status, 426, version);
    assert.equal((await heartbeatResponse.json()).compatibility.compatible, false);
  }
  const rejectedProtocol = await register(currentVersion, "p0");
  assert.equal(rejectedProtocol.status, 426);
  assert.equal((await rejectedProtocol.json()).compatibility.compatible, false);
  const rejectedHeartbeat = await heartbeat(worker, currentVersion, "p0");
  assert.equal(rejectedHeartbeat.status, 426);
  assert.equal((await rejectedHeartbeat.json()).compatibility.compatible, false);
  const finalHeartbeat = await heartbeat(worker, currentVersion);
  assert.equal(finalHeartbeat.status, 200);
  assert.equal((await finalHeartbeat.json()).worker.version, currentVersion);
});
