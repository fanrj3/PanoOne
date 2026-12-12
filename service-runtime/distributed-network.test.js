import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createDistributedJob } from "./distributed/jobs.js";
import { leaseDistributedGroup, leaseDistributedTask, normalizeDistributedTask } from "./distributed/tasks.js";
import { createServer } from "./server.js";
import { listenOnFetchablePort } from "./listen-support.mjs";

const feature = "task-network-v1";
let nextId = 0;
function jobFor(tasks, options = {}) {
  return createDistributedJob({ tasks, options: { outputDir: "unused-test-output", nodeCount: 1, ...options } },
    () => `dist_network_${++nextId}`, () => `task_network_${++nextId}`, 1000);
}
// Legacy distributed jobs carry Mapillary images only since M5 (F-065).
function taskFor(panoid, network) {
  return { payload: { panoid, provider: "mapillary", ...(network === undefined ? {} : { network }) } };
}
function workerFor(features = [feature]) {
  return { nodeId: `node_network_${++nextId}`, features, providers: ["google", "mapillary"], capacity: { maxWorkers: 20 } };
}

test("download network options survive task normalization with explicit direct, manual, and automatic routing", () => {
  for (const [options, expected] of [
    [{}, undefined],
    [{ proxyUrl: "" }, { mode: "direct" }],
    [{ proxyUrl: null }, { mode: "direct" }],
    [{ proxyUrl: "http://127.0.0.1:7897/", noProxy: "example.org,localhost" }, { mode: "manual", url: "http://127.0.0.1:7897", noProxy: "example.org,localhost" }],
    [{ noProxy: "*.example.org" }, { mode: "auto", noProxy: "*.example.org" }],
  ]) {
    const job = jobFor([taskFor("1001")], options);
    assert.deepEqual(job.tasks[0].payload.network, expected);
    assert.deepEqual(normalizeDistributedTask(job.tasks[0]).payload.network, expected);
  }
  const overridden = jobFor([taskFor("1002", { mode: "direct" })], { proxyUrl: "http://127.0.0.1:7897" });
  assert.deepEqual(overridden.tasks[0].payload.network, { mode: "direct" });
  for (const options of [{ proxyUrl: "socks5://127.0.0.1:1080" }, { proxyUrl: 123 }, { proxyUrl: "http://127.0.0.1:7897/path" }, { noProxy: null }, { noProxy: "bad\nvalue" }]) {
    assert.throws(() => jobFor([taskFor("1003")], options));
  }
  for (const network of [null, {}, [], { mode: "unknown" }, { mode: "manual" }, { mode: "direct", url: "http://127.0.0.1:7897" },
    { mode: "manual", url: "http://user:password@127.0.0.1:7897" }, { mode: "auto", noProxy: 1 }]) {
    assert.throws(() => normalizeDistributedTask(taskFor("1004", network)));
  }
});

test("single leases keep legacy workers compatible and give routed tasks only to workers that read task networks", () => {
  const job = jobFor([
    taskFor("2001"), taskFor("2002", { mode: "auto", noProxy: "example.org" }),
    taskFor("2003", { mode: "manual", url: "http://127.0.0.1:7897" }), taskFor("2004", { mode: "direct" }),
  ]);
  const jobs = new Map([[job.jobId, job]]);
  const oldWorker = workerFor([]);
  assert.equal(leaseDistributedTask(jobs, [], oldWorker, 1000, {}).task.payload.panoid, "2001");
  assert.equal(leaseDistributedTask(jobs, [], oldWorker, 1001, {}), null, "a worker without task-network-v1 never receives a routed task");
  // defaultProxyOnline held back GSV tasks on the worker's default proxy;
  // jobs no longer carry GSV tasks, so it holds nothing back (F-065).
  const modern = workerFor();
  const offline = { defaultProxyOnline: false };
  const routed = leaseDistributedTask(jobs, [], modern, 1002, offline);
  assert.equal(routed.task.payload.panoid, "2002");
  assert.deepEqual(routed.task.payload.network, { mode: "auto", noProxy: "example.org" });
  assert.equal(leaseDistributedTask(jobs, [], modern, 1003, offline).task.payload.panoid, "2003");
  assert.equal(leaseDistributedTask(jobs, [], modern, 1004, offline).task.payload.panoid, "2004");
  assert.equal(leaseDistributedTask(jobs, [], modern, 1005, offline), null);
});

test("group leases filter new assignments and already owned tasks by task-network capability", () => {
  const job = jobFor([
    taskFor("3001"), taskFor("3002", { mode: "auto" }),
    taskFor("3003", { mode: "manual", url: "http://127.0.0.1:7897" }), taskFor("3004", { mode: "direct" }),
  ]);
  const jobs = new Map([[job.jobId, job]]);
  const modern = workerFor();
  const group = leaseDistributedGroup(jobs, modern, 1000);
  assert.equal(group.tasks.length, 4);
  modern.features = [];
  const legacyOwn = leaseDistributedGroup(jobs, modern, 1001);
  assert.equal(legacyOwn.groupId, group.groupId);
  assert.deepEqual(legacyOwn.tasks.map(task => task.payload.panoid), ["3001"]);
  assert.equal(job.tasks.filter(task => task.state === "leased").length, 4, "owned tasks it cannot run stay leased for later recovery");
  const gated = jobFor([taskFor("3005", { mode: "manual", url: "http://127.0.0.1:7897" })]);
  assert.equal(leaseDistributedGroup(new Map([[gated.jobId, gated]]), workerFor([]), 1000), null);
  assert.equal(gated.tasks[0].state, "queued");
});

test("HTTP creation, registration, lease and group input preserve routing and reject unsupported network options", async (context) => {
  const directory = fileURLToPath(new URL(`../.integration/distributed-network/${randomUUID()}/`, import.meta.url));
  mkdirSync(directory, { recursive: true });
  const version = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
  const server = createServer({ distributedPairingCode: "NETWORK-TEST", areaJobStateFile: join(directory, "area.json"), distributedStateFile: join(directory, "distributed.json") });
  context.after(async () => {
    await server.shutdownAreaJobs();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  const port = await listenOnFetchablePort(server);
  const base = `http://127.0.0.1:${port}`;
  async function post(path, body = {}, token) {
    const response = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { "x-panoon-node-token": token } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const meta = await (await fetch(`${base}/version`)).json();
  assert(meta.features.includes(feature));
  const register = features => post("/v1/distributed/workers/register", { pairingCode: "NETWORK-TEST", version, protocolVersion: "p3.2", features, providers: ["google", "mapillary"] });
  const old = (await register(undefined)).body;
  const modern = (await register([feature, "unrecognized-future-feature", feature])).body;
  assert.deepEqual(old.worker.features, []);
  assert.deepEqual(modern.worker.features, [feature]);
  const create = (panoid, options = {}) => post("/v1/distributed/jobs", { panoids: [panoid], payload: { provider: "mapillary" }, options: { outputDir: join(directory, "images"), nodeCount: 1, ...options } });
  const created = await create("4001", { proxyUrl: "http://127.0.0.1:7897", noProxy: "example.org" });
  assert.equal(created.status, 201);
  const pathFor = (worker, kind) => `/v1/distributed/workers/${worker.nodeId}/${kind}/lease`;
  assert.equal((await post(pathFor(old, "tasks"), {}, old.nodeToken)).body.task, null);
  assert.equal((await post(pathFor(old, "groups"), {}, old.nodeToken)).body.group, null);
  const manual = await post(pathFor(modern, "tasks"), { defaultProxyOnline: false }, modern.nodeToken);
  assert.deepEqual(manual.body.task.payload.network, { mode: "manual", url: "http://127.0.0.1:7897", noProxy: "example.org" });
  await post(`/v1/distributed/jobs/${created.body.jobId}/cancel`);
  assert.equal((await create("4002", { proxyUrl: null })).status, 201);
  const groupLease = await post(pathFor(modern, "groups"), { defaultProxyOnline: false }, modern.nodeToken);
  assert.equal(groupLease.body.group.count, 1);
  const input = await (await fetch(`${base}${groupLease.body.group.inputPath}`, { headers: { "x-panoon-node-token": modern.nodeToken } })).json();
  assert.deepEqual(input.tasks[0].payload.network, { mode: "direct" });
  const heartbeat = await post(`/v1/distributed/workers/${modern.nodeId}/heartbeat`, { state: "idle" }, modern.nodeToken);
  assert.deepEqual(heartbeat.body.worker.features, [feature]);
  const invalid = await create("4003", { proxyUrl: "socks5://127.0.0.1:1080" });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error, "invalid_distributed_job");
  const workers = await (await fetch(`${base}/v1/distributed/workers`)).json();
  assert.deepEqual(workers.workers.find(worker => worker.nodeId === modern.nodeId).features, [feature]);
});
