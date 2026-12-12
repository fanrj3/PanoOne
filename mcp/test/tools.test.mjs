import test from "node:test";
import assert from "node:assert/strict";
import { startFakeService } from "./fixtures/fake-service.mjs";
import { EXPECTED_TOOLS } from "./fixtures/tool-names.mjs";

const fake = await startFakeService();
process.env.PANOON_SERVICE_URL = fake.url;
process.env.PANOON_DIAGNOSTICS_DIR = `${process.env.TEMP || "."}/panoon-mcp-test-${process.pid}`;

const { Client } = await import("@modelcontextprotocol/client");
const { InMemoryTransport } = await import("@modelcontextprotocol/server");
const { createMcpServer } = await import("../src/server.mjs");

async function connect() {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  const server = createMcpServer();
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, server };
}

test("lists the complete tool contract, 5 resources and 3 prompts", async () => {
  const { client, server } = await connect();
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((t) => t.name).sort(), EXPECTED_TOOLS);
  const resources = await client.listResources();
  assert.equal(resources.resources.length, 5);
  const prompts = await client.listPrompts();
  assert.equal(prompts.prompts.length, 3);
  await client.close();
  await server.close();
});

test("status returns structured content", async () => {
  const { client, server } = await connect();
  const result = await client.callTool({ name: "panoon_status", arguments: {} });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.version, "0.5.5");
  assert.equal(result.structuredContent.mcpVersion, "1.0.0");
  await client.close();
  await server.close();
});

test("pause and resume preserve the original download, progress and an immediate paused wait", async () => {
  const { client, server } = await connect();
  const jobId = 'test-pause-original';
  fake.jobs.set(jobId, { jobId, state: 'running', options: { outputDir: '.' }, progress: { total: 100, completed: 37, failed: 1, cancelled: 0, skippedExisting: 2, percent: 38 } });
  try {
    const count = fake.jobs.size;
    const tools = await client.listTools();
    for (const name of ['panoon_pause_job', 'panoon_resume_job']) {
      const tool = tools.tools.find(tool => tool.name === name);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.annotations.idempotentHint, true);
    }
    const pause = await client.callTool({ name: 'panoon_pause_job', arguments: { jobId } });
    assert.equal(pause.isError, undefined, JSON.stringify(pause));
    assert.equal(pause.structuredContent.jobId, jobId);
    assert.equal(pause.structuredContent.state, 'paused');
    assert.equal(pause.structuredContent.completed, 37);
    assert.equal(pause.structuredContent.pauseRequested, true);
    const waited = await client.callTool({ name: 'panoon_wait', arguments: { jobId, kind: 'download', timeoutSeconds: 1 } });
    assert.equal(waited.isError, undefined, JSON.stringify(waited));
    assert.equal(waited.structuredContent.paused, true);
    assert.equal(waited.structuredContent.timedOut, false);
    const resume = await client.callTool({ name: 'panoon_resume_job', arguments: { jobId } });
    assert.equal(resume.isError, undefined, JSON.stringify(resume));
    assert.equal(resume.structuredContent.jobId, jobId);
    assert.equal(resume.structuredContent.state, 'running');
    assert.equal(resume.structuredContent.completed, 37);
    assert.equal(fake.jobs.size, count);
    fake.jobs.get(jobId).state = 'completed';
    const rejected = await client.callTool({ name: 'panoon_resume_job', arguments: { jobId } });
    assert.equal(rejected.isError, true);
    assert.equal(fake.jobs.get(jobId).state, 'completed');
  } finally { fake.jobs.delete(jobId); await client.close(); await server.close(); }
});

test("area scan and result preview/ids", async () => {
  const { client, server } = await connect();
  const scan = await client.callTool({ name: "panoon_area_scan", arguments: { polygon: [{ lat: 1, lng: 2 }, { lat: 2, lng: 3 }, { lat: 3, lng: 2 }] } });
  assert.equal(scan.isError, undefined, JSON.stringify(scan));
  const jobId = scan.structuredContent.jobId;
  assert.match(jobId, /^job-/);
  const preview = await client.callTool({ name: "panoon_area_result", arguments: { jobId, maxIds: 2 } });
  assert.equal(preview.isError, undefined, JSON.stringify(preview));
  assert.deepEqual(preview.structuredContent.previewPanoIds, ["pano-a", "pano-b"]);
  assert.equal(preview.structuredContent.uniquePanoIds, 3);
  const ids = await client.callTool({ name: "panoon_area_result", arguments: { jobId, view: "ids", limit: 2 } });
  assert.deepEqual(ids.structuredContent.panoIds, ["pano-a", "pano-b"]);
  assert.ok(ids.structuredContent.nextCursor);
  await client.close();
  await server.close();
});

test("download accepts panoids and returns job summary", async () => {
  const { client, server } = await connect();
  const result = await client.callTool({ name: "panoon_download", arguments: { panoids: ["a", "b"], outputDir: ".", name: "demo" } });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.equal(result.structuredContent.kind, "download");
  assert.equal(result.structuredContent.total, 2);
  assert.equal(result.structuredContent.workerAutoStart?.ok, true);
  assert.equal(result.structuredContent.workerAutoStart?.registered, true);
  assert.equal(result.structuredContent.serviceUrl, fake.url);
  await client.close();
  await server.close();
});

test("local download fails before job creation when its bundled Worker cannot start", async () => {
  const broken = await startFakeService({ workerStartError: "PanoOn Worker runtime is unavailable." });
  const { client, server } = await connect();
  try {
    const result = await client.callTool({ name: "panoon_download", arguments: { panoids: ["pano-a"], outputDir: ".", serverUrl: broken.url } });
    assert.equal(result.isError, true);
    assert.equal(result._meta?.panoonError?.code, "LOCAL_WORKER_UNAVAILABLE");
    assert.match(result.content[0].text, /无需重新采集/);
    assert.equal(broken.jobs.size, 0);
    assert.equal(broken.requests.some(request => request.path === "/v1/distributed/jobs" && request.method === "POST"), false);
  } finally { await client.close(); await server.close(); await broken.close(); }
});

test("local download does not create a queued duplicate when Worker registration times out", { timeout: 15000 }, async () => {
  const stalled = await startFakeService({ workerRegisters: false });
  const { client, server } = await connect();
  try {
    const result = await client.callTool({ name: "panoon_download", arguments: { panoids: ["pano-a"], outputDir: ".", serverUrl: stalled.url } });
    assert.equal(result.isError, true);
    assert.equal(result._meta?.panoonError?.code, "LOCAL_WORKER_UNAVAILABLE");
    assert.match(result.content[0].text, /尚未完成注册/);
    assert.equal(stalled.jobs.size, 0);
  } finally { await client.close(); await server.close(); await stalled.close(); }
});

test("explicit Worker start continues the same queued download without submitting a new job", async () => {
  const service = await startFakeService();
  const { client, server } = await connect();
  const existing = { jobId: "existing-queued", state: "queued", progress: { total: 399, completed: 0, failed: 0, skippedExisting: 0, percent: 0 }, options: { outputDir: "." }, tasks: [{ panoid: "pano-a" }] };
  service.jobs.set(existing.jobId, existing);
  try {
    const tools = await client.listTools();
    assert.equal(tools.tools.find(tool => tool.name === "panoon_start_worker").annotations.readOnlyHint, false);
    assert.equal(tools.tools.find(tool => tool.name === "panoon_workers").annotations.readOnlyHint, true);
    await client.callTool({ name: "panoon_workers", arguments: { serverUrl: service.url } });
    assert.equal(service.requests.some(request => request.path.endsWith("/local-worker/start")), false, "read-only Worker listing must not start downloads");
    const result = await client.callTool({ name: "panoon_start_worker", arguments: { serverUrl: service.url, jobId: existing.jobId, workers: 12, proxyUrl: null } });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(result.structuredContent.registered, true);
    assert.equal(result.structuredContent.job.jobId, existing.jobId);
    assert.equal(result.structuredContent.job.kind, "download");
    assert.equal(result.structuredContent.job.total, 399);
    assert.equal(result.structuredContent.serviceUrl, service.url);
    assert.equal(service.jobs.size, 1);
    assert.equal(service.jobs.get(existing.jobId), existing);
    assert.equal(service.requests.some(request => request.path === "/v1/distributed/jobs" && request.method === "POST"), false);
    assert.equal(service.requests.find(request => request.path.endsWith("/local-worker/start")).body.workers, 12);
  } finally { await client.close(); await server.close(); await service.close(); }
});

test("Worker start validates the existing task and proxy before mutating the queue", async () => {
  const service = await startFakeService();
  const { client, server } = await connect();
  service.jobs.set("terminal", { jobId: "terminal", state: "cancelled", progress: {}, options: {} });
  try {
    for (const args of [{ jobId: "missing" }, { jobId: "terminal" }, { proxyUrl: "file:///invalid" }]) {
      const result = await client.callTool({ name: "panoon_start_worker", arguments: { ...args, serverUrl: service.url } });
      assert.equal(result.isError, true, JSON.stringify(result));
    }
    assert.equal(service.requests.some(request => request.path.endsWith("/local-worker/start")), false);
    assert.equal(service.jobs.size, 1);
  } finally { await client.close(); await server.close(); await service.close(); }
});

test("Worker recovery preserves the original queued task when its binary is missing", async () => {
  const service = await startFakeService({ workerStartError: "PanoOn Worker runtime is unavailable." });
  const { client, server } = await connect();
  service.jobs.set("existing", { jobId: "existing", state: "queued", progress: { total: 399 }, options: {} });
  try {
    const result = await client.callTool({ name: "panoon_start_worker", arguments: { jobId: "existing", serverUrl: service.url } });
    assert.equal(result.isError, true);
    assert.equal(result._meta?.panoonError?.code, "LOCAL_WORKER_UNAVAILABLE");
    assert.equal(service.jobs.get("existing").state, "queued");
    assert.equal(service.jobs.size, 1);
  } finally { await client.close(); await server.close(); await service.close(); }
});

test("download, status and wait identify their actual default or explicit controller without a prior status call", async () => {
  const explicit = await startFakeService();
  const { client, server } = await connect();
  const call = async (name, args) => {
    const response = await client.callTool({ name, arguments: args });
    assert.equal(response.isError, undefined, JSON.stringify(response));
    return response.structuredContent;
  };
  try {
    const local = await call("panoon_download", { panoids: ["pano-a", "pano-b"], outputDir: ".", proxyUrl: null, noProxy: "" });
    assert.equal(local.serviceUrl, fake.url);
    const localStatus = await call("panoon_job_status", { jobId: local.jobId });
    assert.equal(localStatus.serviceUrl, fake.url);
    const localJob = fake.jobs.get(local.jobId);
    localJob.state = "completed"; localJob.progress.completed = 2; localJob.progress.percent = 100;
    const localWait = await call("panoon_wait", { jobId: local.jobId, kind: "download", timeoutSeconds: 1 });
    assert.equal(localWait.serviceUrl, fake.url);
    assert.equal(localWait.timedOut, false);
    assert.equal(localWait.snapshot.completed, 2);

    // controllerBase strips search/hash and rejects userinfo; origin metadata
    // must use that same validated value instead of echoing raw arguments.
    const serverUrl = `${explicit.url}/?diagnostic=private-value#private-fragment`;
    const other = await call("panoon_download", { panoids: ["pano-c"], outputDir: ".", serverUrl, proxyUrl: null, noProxy: "" });
    assert.equal(other.serviceUrl, explicit.url);
    const otherStatus = await call("panoon_job_status", { jobId: other.jobId, serverUrl });
    assert.equal(otherStatus.serviceUrl, explicit.url);
    assert.equal(otherStatus.total, 1);
    const timedOut = await call("panoon_wait", { jobId: other.jobId, kind: "download", serverUrl, timeoutSeconds: 1 });
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.serviceUrl, explicit.url);
    assert.equal(timedOut.snapshot.total, 1);
    const otherJob = explicit.jobs.get(other.jobId);
    otherJob.state = "completed"; otherJob.progress.completed = 1; otherJob.progress.percent = 100;
    const otherWait = await call("panoon_wait", { jobId: other.jobId, kind: "download", serverUrl, timeoutSeconds: 1 });
    assert.equal(otherWait.serviceUrl, explicit.url);
    assert.equal(otherWait.timedOut, false);
    assert.equal(JSON.stringify([other, otherStatus, timedOut, otherWait]).includes("private-"), false);

    const scan = await call("panoon_area_scan", { polygon: [{ lat: 1, lng: 2 }, { lat: 2, lng: 3 }, { lat: 3, lng: 2 }] });
    fake.jobs.get(scan.jobId).state = "completed";
    const areaWait = await call("panoon_wait", { jobId: scan.jobId, kind: "area", timeoutSeconds: 1 });
    assert.equal(Object.hasOwn(areaWait, "serviceUrl"), false, "Download-only tracking must not claim area support");
  } finally {
    await client.close(); await server.close(); await explicit.close();
  }
});

test("unknown job returns error with incident/report metadata", async () => {
  const { client, server } = await connect();
  const result = await client.callTool({ name: "panoon_area_status", arguments: { jobId: "missing" } });
  assert.equal(result.isError, true);
  assert.ok(result._meta?.panoonError?.code);
  assert.ok(result._meta?.incidentId);
  assert.ok(result._meta?.reportId);
  await client.close();
  await server.close();
});

test.after(async () => {
  await fake.close();
});
