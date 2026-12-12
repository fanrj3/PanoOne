import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer as createTcpServer } from "node:net";
import { resolve, join } from "node:path";

const root = resolve(process.argv[2] ?? `.integration/runtime-logging/worker-${randomUUID()}`);
await mkdir(root, { recursive: true });
process.env.PANOON_DIAGNOSTICS_DIR = join(root, "controller");
const { createServer } = await import("../../service-runtime/server.js");
const { getLogger } = await import("../../service-runtime/observability/logger.js");
const pairingCode = randomUUID();
const workers = new Map(), jobs = new Map();
const server = createServer({ distributedPairingCode: pairingCode, distributedWorkers: workers, distributedJobs: jobs,
  areaJobStateFile: join(root, "state/area.json"), distributedStateFile: join(root, "state/distributed.json") });
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const base = `http://127.0.0.1:${server.address().port}`;
const headers = { "Content-Type": "application/json", "x-panoon-pairing-code": pairingCode };
const closed = createTcpServer();
await new Promise((done) => closed.listen(0, "127.0.0.1", done));
const unavailablePort = closed.address().port;
await new Promise((done) => closed.close(done));
let child;
try {
  // Legacy distributed jobs take Mapillary images only since M5 (F-065). The
  // task's proxy is a closed loopback port, so it fails without leaving this computer.
  const created = await fetch(`${base}/v1/distributed/jobs`, { method: "POST", headers, body: JSON.stringify({
    panoids: ["1000000000000001"], options: { nodeCount: 1, outputDir: join(root, "output") },
    payload: { provider: "mapillary", network: { mode: "manual", url: `http://127.0.0.1:${unavailablePort}` },
      image: { metadataRetries: 1, tileRetries: 1, timeoutSecs: 5 } } }) });
  const job = await created.json();
  assert.equal(created.status, 201, JSON.stringify(job));
  const binary = resolve("src-tauri/target/debug", process.platform === "win32" ? "panoon-worker.exe" : "panoon-worker");
  child = spawn(binary, ["run", "--server", base, "--pairing-code", pairingCode, "--real", "--proxy-mode", "direct",
    "--workers", "1", "--max-tasks", "1", "--interval-ms", "100", "--temp-dir", join(root, "worker-cache")],
    { windowsHide: true, env: { ...process.env, PANOON_DIAGNOSTICS_DIR: join(root, "worker"),
      MAPILLARY_ACCESS_TOKEN: "MLY|0|runtime-logging-fixture" }, stdio: ["ignore", "pipe", "pipe"] });
  const stdout = [], stderr = [];
  child.stdout.on("data", (value) => stdout.push(value)); child.stderr.on("data", (value) => stderr.push(value));
  const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
  const code = await new Promise((done, reject) => { child.once("error", reject); child.once("close", done); });
  clearTimeout(timer);
  await writeFile(join(root, "worker.stdout.log"), Buffer.concat(stdout));
  await writeFile(join(root, "worker.stderr.log"), Buffer.concat(stderr));
  assert.equal(code, 0, Buffer.concat(stderr).toString("utf8"));
  assert.equal(jobs.get(job.jobId).tasks[0].state, "failed");
  const worker = [...workers.values()][0], task = jobs.get(job.jobId).tasks[0];
  // The worker leaves when it exits; the page checks below need it connected.
  worker.leftAtMillis = null;
  assert.ok(worker.diagnostics);
  const processDirectory = join(root, "controller/remote", worker.diagnostics.processInstanceId);
  const requestId = (await readdir(processDirectory)).find((name) => /^[0-9a-f-]{36}$/.test(name));
  assert.ok(requestId, "Worker 未发送任务诊断");
  const directory = join(processDirectory, requestId);
  const source = JSON.parse(await readFile(join(directory, "source.json"), "utf8"));
  assert.equal(source.status, "available");
  const events = [];
  for (const name of await readdir(directory)) if (/^\d+\.jsonl$/.test(name)) {
    const content = await readFile(join(directory, name), "utf8");
    for (const line of content.trim().split("\n").filter(Boolean)) events.push(JSON.parse(line));
  }
  assert.ok(events.some((event) => event.level === "error"));
  assert.ok(events.every((event) => event.context.jobId === job.jobId && event.context.taskId === task.taskId));
  const page = { requestId: randomUUID(), processInstanceId: worker.diagnostics.processInstanceId, leaseId: task.lease.leaseId,
    afterSequence: 0, nextSequence: source.throughSequence, throughSequence: source.throughSequence, complete: true, omissions: [], events: events.slice(0, 100) };
  const path = `${base}/v1/distributed/workers/${worker.nodeId}/tasks/${task.taskId}/diagnostics`;
  const post = (body, authenticated = true) => fetch(path, { method: "POST", headers: { "Content-Type": "application/json",
    ...(authenticated ? { "x-panoon-node-token": worker.nodeToken } : {}) }, body: JSON.stringify(body) });
  assert.equal((await post(page, false)).status, 401);
  assert.equal((await post({ ...page, leaseId: randomUUID() })).status, 403);
  assert.equal((await post(page)).status, 202);
  const repeated = await post(page);
  assert.equal(repeated.status, 202); assert.equal((await repeated.json()).duplicate, true);
  assert.equal((await post({ ...page, omissions: [{ reason: "sizeLimit" }] })).status, 409);
  const report = await getLogger().createDiagnosticsReport({ scope: "run" });
  const document = JSON.parse(await readFile(report.path, "utf8"));
  assert.ok(document.bundle.collection.sources.some((item) => item.processInstanceId === worker.diagnostics.processInstanceId));
  const ids = new Set(events.filter((event) => event.error).map((event) => event.error.errorId));
  assert.ok(document.bundle.events.some((event) => event.event === "diagnostics.remote.error" && ids.has(event.error.errorId)));
  assert.equal(JSON.stringify(document).includes(pairingCode), false);
  assert.equal(JSON.stringify(document).includes(worker.nodeToken), false);
  process.stdout.write(JSON.stringify({ jobId: job.jobId, eventCount: events.length, reportId: report.reportId, directory: root }) + "\n");
} finally {
  if (child && child.exitCode === null) child.kill("SIGKILL");
  await server.shutdownAreaJobs(); server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await getLogger().close();
}
