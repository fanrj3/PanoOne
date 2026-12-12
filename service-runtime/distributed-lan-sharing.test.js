import assert from "node:assert/strict";
import dgram from "node:dgram";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "./server.js";
import { listenOnFetchablePort } from "./listen-support.mjs";
import { discoveryRequestProof } from "./distributed/discovery.js";

const pairingCode = "012345";
const pairedHeaders = { "x-panoon-pairing-code": pairingCode };
const registration = { pairingCode, version: "0.6.4", protocolVersion: "p3.2", providers: ["google", "mapillary"], capacity: { maxWorkers: 1 } };
// Legacy distributed jobs carry Mapillary images only since M5 (F-065); the
// image IDs here must not appear in what remote callers see.
const privateIds = ["9100000000000001", "9100000000000002", "9100000000000003"];

async function fixture(context, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "panoon-lan-sharing-"));
  const workers = new Map();
  const jobs = new Map();
  const service = createServer({ areaJobStateFile: join(root, "area.json"), distributedStateFile: join(root, "jobs.json"),
    distributedPairingCode: pairingCode, distributedWorkers: workers, distributedJobs: jobs,
    isLoopbackRequest: request => request.headers["x-test-remote"] !== "1", ...options });
  const port = await listenOnFetchablePort(service);
  context.after(async () => {
    await service.shutdownAreaJobs();
    service.closeAllConnections();
    await new Promise(resolve => service.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const request = async (path, { remote = false, method = "GET", body, headers = {} } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method,
      headers: { "content-type": "application/json", ...(remote ? { "x-test-remote": "1" } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const sharing = enabled => request("/v1/distributed/local-sharing", { method: "POST", body: { enabled } });
  const register = (nodeId, remote = true, extra = {}) => request("/v1/distributed/workers/register", {
    remote, method: "POST", body: { ...registration, nodeId, name: nodeId, ...extra },
  });
  const createJob = async (panoids = privateIds) => {
    const response = await request("/v1/distributed/jobs", { method: "POST", body: {
      panoids, payload: { provider: "mapillary" }, options: { outputDir: join(root, "private-images"), name: "Shared task", nodeCount: 4, overwrite: true },
    } });
    assert.equal(response.status, 201);
    return response.body;
  };
  return { request, sharing, register, createJob, root, workers, jobs };
}

test("background service is private until the local controller explicitly opens the room", async context => {
  const f = await fixture(context);
  const initial = await f.request("/v1/distributed/local-sharing");
  assert.equal(initial.body.lanSharingEnabled, false);
  assert.equal(initial.body.discovery.status, "closed");
  assert.equal((await f.request("/health")).body.runtime.lanSharingEnabled, false);
  for (const path of ["/v1/distributed/connect", "/v1/distributed/workers/register"]) {
    const response = await f.request(path, { remote: true, method: "POST", body: registration });
    assert.equal(response.status, 403);
    assert.equal(response.body.error, "lan_sharing_closed");
  }
  assert.equal((await f.sharing(true)).body.lanSharingEnabled, true);
  const connected = await f.request("/v1/distributed/connect", { remote: true, method: "POST", body: { pairingCode } });
  assert.equal(connected.status, 200);
  assert.equal((await f.register("node_room_guest")).status, 201);
  assert.equal((await f.request("/v1/distributed/local-sharing")).body.lanSharingEnabled, true, "reading another page does not close the room");
  const remoteHealth = await f.request("/health", { remote: true });
  assert.equal(remoteHealth.body.runtime.lanSharingEnabled, true);
  assert.equal(remoteHealth.body.runtime.ownerExecutable, undefined);
  assert.equal(remoteHealth.body.runtime.pid, undefined);
  assert.equal((await f.request("/v1/distributed/local-sharing", { remote: true, method: "POST", body: { enabled: false }, headers: pairedHeaders })).status, 403);
  assert.equal((await f.request("/v1/distributed/local-sharing", { method: "POST", body: { enabled: "true" } })).status, 400);
});

test("a Worker joining after the room opens claims remaining images of the same running Mapillary job", async context => {
  const f = await fixture(context);
  const local = (await f.register("node_local_first", false)).body;
  const job = await f.createJob();
  const leaseGroup = (node, remote) => f.request(`/v1/distributed/workers/${node.nodeId}/groups/lease`, {
    remote, method: "POST", body: {}, headers: { "x-panoon-node-token": node.nodeToken },
  });
  const localGroup = (await leaseGroup(local, false)).body.group;
  const localHeaders = { "x-panoon-node-token": local.nodeToken };
  const localInput = (await f.request(localGroup.inputPath, { headers: localHeaders })).body;
  assert.equal(localInput.jobId, job.jobId);
  const [localTask] = localInput.tasks;
  const start = await f.request(`/v1/distributed/workers/${local.nodeId}/tasks/${localTask.taskId}/start`, {
    method: "POST", body: { leaseId: localTask.leaseId }, headers: localHeaders,
  });
  assert.equal(start.status, 200);
  assert.equal((await f.register("node_joining_later")).body.error, "lan_sharing_closed");

  await f.sharing(true);
  const remote = (await f.register("node_joining_later")).body;
  const remoteGroup = (await leaseGroup(remote, true)).body.group;
  const remoteInput = (await f.request(remoteGroup.inputPath, {
    remote: true, headers: { "x-panoon-node-token": remote.nodeToken },
  })).body;
  assert.equal(remoteInput.jobId, job.jobId);
  assert.ok(remoteInput.tasks.length > 0);
  assert.ok(remoteInput.tasks.every(task => task.payload.provider === "mapillary" && task.taskId !== localTask.taskId));
  assert.equal(f.jobs.get(job.jobId).tasks.find(task => task.taskId === localTask.taskId).lease.nodeId, local.nodeId);
});

test("pairing grants sanitized progress only, never controller management, files or diagnostics", async context => {
  const f = await fixture(context);
  await f.sharing(true);
  const job = await f.createJob();
  const node = (await f.register("node_summary_guest", true, { current: { jobId: job.jobId, taskId: "private-task", panoid: privateIds[0] }, proxyRoute: "private-proxy" })).body;
  for (const path of ["/v1/distributed/jobs", "/v1/distributed/workers"]) {
    assert.equal((await f.request(path, { remote: true })).status, 403);
    const response = await f.request(path, { remote: true, headers: pairedHeaders });
    assert.equal(response.status, 200);
    const text = JSON.stringify(response.body);
    for (const secret of ["private-images", privateIds[0], "private-proxy", "outputDir", "sampleTasks", "nodeToken", "diagnostics"]) assert.equal(text.includes(secret), false, secret);
  }
  const summaries = await f.request("/v1/distributed/jobs", { remote: true, headers: pairedHeaders });
  assert.equal(summaries.body.jobs[0].options.name, "Shared task");
  assert.equal(summaries.body.jobs[0].progress.total, 3);
  for (const [method, path] of [
    ["POST", "/v1/distributed/jobs"], ["POST", "/v1/distributed/inputs"],
    ["GET", `/v1/distributed/jobs/${job.jobId}`], ["GET", `/v1/distributed/jobs/${job.jobId}/result`],
    ["POST", `/v1/distributed/jobs/${job.jobId}/cancel`], ["POST", `/v1/distributed/jobs/${job.jobId}/pause`],
    ["POST", "/v1/distributed/local-worker/start"], ["GET", "/v1/diagnostics/reports"],
    ["GET", "/v1/metadata/catalog"], ["GET", "/v1/area/jobs"], ["GET", "/files/private.jpg"],
  ]) {
    const result = await f.request(path, { remote: true, method, headers: pairedHeaders, ...(method === "POST" ? { body: {} } : {}) });
    assert.equal(result.status, 403, path);
    assert.equal(result.body.error, "controller_local_only", path);
  }
  const lease = await f.request(`/v1/distributed/workers/${node.nodeId}/tasks/lease`, {
    remote: true, method: "POST", body: {}, headers: { "x-panoon-node-token": node.nodeToken },
  });
  assert.equal(lease.status, 200);
  assert.equal(lease.body.task.payload.panoid, privateIds[0], "only the leased work item reaches the downloader");
  assert.equal(lease.body.job.options.outputDir, undefined);
  assert.equal(lease.body.job.sampleTasks, undefined);
  const uploaded = await f.request(`/v1/distributed/workers/${node.nodeId}/tasks/${lease.body.task.taskId}/artifacts/fixture.json`, {
    remote: true, method: "PUT", body: { fixture: true }, headers: { "x-panoon-node-token": node.nodeToken, "x-panoon-lease-id": lease.body.lease.leaseId },
  });
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.body.artifact.path, "fixture.json", "legacy workers receive a relative receipt path");
  assert.equal(JSON.stringify(uploaded.body).includes(f.root), false, "an upload receipt never discloses the controller path");
  assert.equal(uploaded.body.artifact.name, "fixture.json");
  const result = await f.request(`/v1/distributed/workers/${node.nodeId}/tasks/${lease.body.task.taskId}/result`, {
    remote: true, method: "POST", body: { status: "failed", error: "fixture", leaseId: lease.body.lease.leaseId }, headers: { "x-panoon-node-token": node.nodeToken },
  });
  assert.equal(result.status, 202);
  assert.equal(result.body.job.options.outputDir, undefined);
  assert.equal(privateIds.some((id) => JSON.stringify(result.body).includes(id)), false);
  assert.equal((await f.request(`/v1/distributed/jobs/${job.jobId}`)).status, 200, "the local controller retains management access");
});

test("LAN uploads acknowledge legacy workers and record controller-owned result paths", async context => {
  const f = await fixture(context);
  await f.sharing(true);
  const job = await f.createJob(["9100000000000009"]);
  const node = (await f.register("node_receipt_guest")).body;
  const headers = { "x-panoon-node-token": node.nodeToken };
  const lease = (await f.request(`/v1/distributed/workers/${node.nodeId}/tasks/lease`, {
    remote: true, method: "POST", body: {}, headers,
  })).body;
  const taskPath = `/v1/distributed/workers/${node.nodeId}/tasks/${lease.task.taskId}`;
  const upload = name => f.request(`${taskPath}/artifacts/${encodeURIComponent(name)}`, {
    remote: true, method: "PUT", body: { fixture: true },
    headers: { ...headers, "x-panoon-lease-id": lease.lease.leaseId },
  });
  const image = await upload("nested/image.jpg");
  const metadata = await upload("nested/image.depthmap.json");
  assert.equal(image.status, 201);
  assert.equal(image.body.artifact.path, "nested/image.jpg");
  assert.equal(image.body.artifact.name, "nested/image.jpg");
  assert.equal(JSON.stringify(image.body).includes(f.root), false);
  const completed = await f.request(`${taskPath}/result`, {
    remote: true, method: "POST", headers,
    body: { status: "success", leaseId: lease.lease.leaseId, bytesWritten: 999999,
      outputPath: "C:\\worker-cache\\nested\\image.jpg",
      artifacts: [image.body.artifact.path, metadata.body.artifact.path, "/untrusted/extra.jpg"],
      row: { status: "success", panoid: "9100000000000009", filename: "nested/image.jpg" } },
  });
  assert.equal(completed.status, 202);
  assert.equal(completed.body.job.state, "completed");
  assert.equal(JSON.stringify(completed.body).includes(f.root), false);
  const saved = f.jobs.get(job.jobId).tasks[0].result;
  const output = join(f.root, "private-images", "nested", "image.jpg");
  assert.equal(saved.outputPath, output);
  assert.equal(saved.bytesWritten, image.body.artifact.bytes);
  assert.deepEqual(saved.artifacts, [output, join(f.root, "private-images", "nested", "image.depthmap.json")]);
  const status = await f.request(`/v1/distributed/jobs/${job.jobId}`);
  assert.equal(status.body.outputFiles, 2);
  assert.equal(status.body.progress.completed, 1);
  assert.equal(status.body.progress.bytesCompleted, image.body.artifact.bytes);
  assert.equal(status.body.previewImagePath, output);
  assert.equal(completed.body.job.previewImagePath, undefined);
});

test("workers can control only their own connection and cannot overwrite another registered node", async context => {
  const f = await fixture(context);
  await f.sharing(true);
  const first = (await f.register("node_first_guest")).body;
  const second = (await f.register("node_second_guest")).body;
  const local = (await f.register("node_integrated", false)).body;
  assert.equal((await f.register(first.nodeId)).status, 409, "a pairing code cannot take over an existing worker identity");
  assert.equal((await f.register(local.nodeId)).status, 409, "a remote worker cannot replace the local downloader");
  for (const action of ["pause", "resume", "leave"]) {
    const path = `/v1/distributed/workers/${first.nodeId}/${action}`;
    assert.equal((await f.request(path, { remote: true, method: "POST", body: {}, headers: pairedHeaders })).status, 401, action);
    assert.equal((await f.request(path, { remote: true, method: "POST", body: {}, headers: { "x-panoon-node-token": second.nodeToken } })).status, 401, action);
    assert.equal((await f.request(path, { remote: true, method: "POST", body: {}, headers: { "x-panoon-node-token": first.nodeToken } })).status, action === "leave" ? 200 : 202, action);
  }
  const rejoined = await f.register(first.nodeId);
  assert.equal(rejoined.status, 201, "an explicitly left node may rejoin the room");
  const refreshed = await f.register(first.nodeId, true, { nodeToken: rejoined.body.nodeToken });
  assert.equal(refreshed.status, 201, "a reconnect proves ownership using the existing token");
  assert.equal(refreshed.body.nodeToken, rejoined.body.nodeToken, "an idempotent retry keeps the token when the response was lost");
});

test("closing the room revokes remote leases and tokens while local downloads continue", async context => {
  const f = await fixture(context);
  await f.sharing(true);
  const job = await f.createJob();
  const remote = (await f.register("node_remote_close")).body;
  const local = (await f.register("node_local_close", false)).body;
  const lease = (node, isRemote) => f.request(`/v1/distributed/workers/${node.nodeId}/tasks/lease`, {
    remote: isRemote, method: "POST", body: {}, headers: { "x-panoon-node-token": node.nodeToken },
  });
  const remoteLease = (await lease(remote, true)).body;
  const localLease = (await lease(local, false)).body;
  assert.ok(remoteLease.lease);
  assert.ok(localLease.lease);
  assert.equal((await f.sharing(false)).body.lanSharingEnabled, false);
  assert.equal(f.jobs.get(job.jobId).tasks.find(task => task.taskId === remoteLease.task.taskId).state, "queued");
  assert.equal(f.jobs.get(job.jobId).tasks.find(task => task.taskId === localLease.task.taskId).state, "leased");
  assert.notEqual(f.workers.get(remote.nodeId).nodeToken, remote.nodeToken);
  assert.equal(f.workers.get(local.nodeId).nodeToken, local.nodeToken);
  assert.equal((await lease(remote, true)).body.error, "lan_sharing_closed");
  const heartbeat = await f.request(`/v1/distributed/workers/${local.nodeId}/heartbeat`, {
    method: "POST", body: {}, headers: { "x-panoon-node-token": local.nodeToken },
  });
  assert.equal(heartbeat.status, 200);
  await f.sharing(true);
  assert.equal((await lease(remote, true)).body.error, "invalid_worker_token");
  const rejoined = await f.register(remote.nodeId);
  assert.equal(rejoined.status, 201);
  assert.ok((await lease(rejoined.body, true)).body.lease);
});

test("remote grouped input contains only the caller's still-assigned work", async context => {
  const f = await fixture(context);
  await f.sharing(true);
  const job = await f.createJob();
  const first = (await f.register("node_group_first")).body;
  const second = (await f.register("node_group_second")).body;
  const headers = { "x-panoon-node-token": first.nodeToken };
  const leased = await f.request(`/v1/distributed/workers/${first.nodeId}/groups/lease`, {
    remote: true, method: "POST", body: {}, headers,
  });
  assert.equal(leased.status, 200);
  const path = leased.body.group.inputPath;
  assert.equal((await f.request(path, { remote: true, headers: { "x-panoon-node-token": second.nodeToken } })).status, 401);
  const input = await f.request(path, { remote: true, headers });
  assert.equal(input.status, 200);
  assert.ok(input.body.tasks.length > 0);
  assert.ok(input.body.tasks.every(task => task.payload.outputDir === ""));
  await f.request(`/v1/distributed/jobs/${job.jobId}/pause`, { method: "POST", body: {} });
  assert.equal((await f.request(path, { remote: true, headers })).status, 404, "released group payloads cannot be downloaded again");
});

test("a loopback request from a foreign browser origin cannot open or manage a room", async context => {
  const f = await fixture(context);
  for (const [method, path, body] of [["POST", "/v1/distributed/local-sharing", { enabled: true }], ["POST", "/v1/distributed/jobs", {}], ["GET", "/health"]]) {
    const response = await f.request(path, { method, body, headers: { origin: "http://172.16.79.49:1420" } });
    assert.equal(response.status, 403);
    assert.equal(response.body.error, "local_origin_required");
  }
  assert.equal((await f.request("/v1/distributed/local-sharing")).body.lanSharingEnabled, false);
});

test("discovery answers only while the local room is open", { timeout: 5000 }, async context => {
  const f = await fixture(context, { lanDiscovery: true, discoveryPort: 0, discoveryAddress: "127.0.0.1" });
  const client = dgram.createSocket("udp4");
  await new Promise(resolve => client.bind(0, "127.0.0.1", resolve));
  context.after(() => client.close());
  const discover = async () => {
    const sharing = (await f.request("/v1/distributed/local-sharing")).body;
    const nonce = "0123456789abcdef0123456789abcdef";
    return new Promise(resolve => {
      const finish = packet => { clearTimeout(timer); client.off("message", onMessage); resolve(packet ? JSON.parse(packet.toString("utf8")) : null); };
      const onMessage = packet => finish(packet);
      const timer = setTimeout(() => finish(null), 150);
      client.on("message", onMessage);
      client.send(JSON.stringify({ type: "panoon-discover", version: 1, nonce, proof: discoveryRequestProof(pairingCode, nonce) }), sharing.discovery.port, "127.0.0.1");
    });
  };
  assert.equal(await discover(), null);
  await f.sharing(true);
  assert.equal((await discover()).type, "panoon-controller");
  await f.sharing(false);
  assert.equal(await discover(), null);
});
