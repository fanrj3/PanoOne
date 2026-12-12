import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "./server.js";
import { listenOnFetchablePort } from "./listen-support.mjs";

test("controller startup takes explicit options before the launcher name environment", async () => {
  const directory = await mkdtemp(join(tmpdir(), "panoon-controller-name-env-"));
  const previous = process.env.PANOON_CONTROLLER_NAME;
  const services = [];
  const options = { areaJobStateFile: join(directory, "area.json"), distributedStateFile: join(directory, "jobs.json") };
  try {
    process.env.PANOON_CONTROLLER_NAME = "Launcher controller";
    services.push(createServer(options));
    assert.equal(JSON.parse(await readFile(join(directory, "controller-credentials.json"), "utf8")).controllerName, "Launcher controller");
    services.push(createServer({ ...options, controllerName: "Explicit controller" }));
    assert.equal(JSON.parse(await readFile(join(directory, "controller-credentials.json"), "utf8")).controllerName, "Explicit controller");
  } finally {
    if (previous === undefined) delete process.env.PANOON_CONTROLLER_NAME;
    else process.env.PANOON_CONTROLLER_NAME = previous;
    for (const service of services) {
      await service.shutdownAreaJobs();
      await new Promise(resolve => service.close(resolve));
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test("controller names persist across restarts without changing identity or disconnecting workers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "panoon-controller-name-"));
  const workers = new Map([["node_existing", { transportScope: "lan", nodeToken: "private-session", state: "idle", leftAtMillis: null }]]);
  const options = { areaJobStateFile: join(directory, "area.json"), distributedStateFile: join(directory, "jobs.json"),
    distributedWorkers: workers, distributedPairingCode: "012345" };
  let service;
  const start = async () => {
    service = createServer(options);
    const port = await listenOnFetchablePort(service);
    return async (path, body) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, body === undefined ? {} : {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
  };
  const stop = async () => {
    await service.shutdownAreaJobs();
    service.closeAllConnections();
    await new Promise(resolve => service.close(resolve));
    service = null;
  };
  try {
    let request = await start();
    const initial = (await request("/v1/distributed/local-pairing")).body;
    assert.equal(initial.controllerName, "PanoOne Controller");
    const named = await request("/v1/distributed/local-sharing", { enabled: true, controllerName: "  研究室 Mac 🗺️  " });
    assert.equal(named.status, 200);
    assert.equal(named.body.controllerName, "研究室 Mac 🗺️");
    assert.equal(named.body.controllerId, initial.controllerId);
    assert.equal(named.body.lanSharingEnabled, true);
    const rename = await request("/v1/distributed/local-sharing", { enabled: true, controllerName: "出差主控" });
    assert.equal(rename.body.controllerName, "出差主控");
    assert.equal(workers.get("node_existing").nodeToken, "private-session");
    assert.equal(workers.get("node_existing").leftAtMillis, null);
    const paired = (await request("/v1/distributed/local-pairing")).body;
    assert.equal(paired.controllerName, "出差主控");
    const handshake = await request("/v1/distributed/connect", { pairingCode: "012345", expectedControllerId: initial.controllerId });
    assert.equal(handshake.body.controller.name, "出差主控");
    assert.equal(handshake.body.controller.id, initial.controllerId);
    for (const name of ["", "   ", 42, "a\nb", "a\u0085b", "🗺".repeat(81)]) {
      const rejected = await request("/v1/distributed/local-sharing", { enabled: false, controllerName: name });
      assert.equal(rejected.status, 400);
      const current = (await request("/v1/distributed/local-sharing")).body;
      assert.equal(current.lanSharingEnabled, true, "invalid input must not close the controller");
      assert.equal(current.controllerName, "出差主控");
    }
    const eightyCharacters = "🗺".repeat(80);
    assert.equal((await request("/v1/distributed/local-sharing", { enabled: true, controllerName: eightyCharacters })).status, 200);
    const saved = JSON.parse(await readFile(join(directory, "controller-credentials.json"), "utf8"));
    assert.equal(saved.controllerName, eightyCharacters);
    assert.equal(saved.controllerId, initial.controllerId);
    await stop();
    request = await start();
    const restored = (await request("/v1/distributed/local-pairing")).body;
    assert.equal(restored.controllerName, eightyCharacters);
    assert.equal(restored.controllerId, initial.controllerId);
    assert.equal(restored.pairingCode, initial.pairingCode);
  } finally {
    if (service) await stop();
    await rm(directory, { recursive: true, force: true });
  }
});
