import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createFixtureServer } from "node:http";
import { request, createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startNodeP4Pairing } from "./node-p4-pairing.js";
import { createProjectAcquisitionManager } from "./project-acquisition.js";

const workerBinary = process.env.PANOONE_P4_WORKER;
const fixtureBuild = process.env.PANOONE_P4_TRANSFER_FIXTURE === "1";
const registrationPath = "/v2/nodes/executors/register";

async function worker(command, origin, nodeId, input, ...args) {
  const child = spawn(workerBinary, [command, origin, nodeId, ...args], { windowsHide: true });
  child.stdin.on("error", () => {});
  const done = once(child, "close");
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  child.stdin.end(JSON.stringify(input));
  const [code] = await done;
  if (code !== 0) throw new Error(stderr.trim());
  return JSON.parse(stdout);
}

function httpsStatus(origin, path, certificate, body, credential) {
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, origin), {
      method: body === undefined ? "GET" : "POST",
      ca: certificate,
      checkServerIdentity: () => undefined,
      headers: credential ? { authorization: `Bearer ${credential}` } : undefined,
    }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

test("p4 pairs, registers, and leases groups on the pinned HTTPS listener", {
  skip: !workerBinary && "Set PANOONE_P4_WORKER to a locally built panoon-worker",
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "panoone-node-p4-"));
  const stateDir = join(root, "controller");
  const otherDir = join(root, "other");
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = 1000;
  const controller = await startNodeP4Pairing({ workerBinary, stateDir, now: () => now });
  t.after(controller.close);
  const origin = `https://127.0.0.1:${controller.address.port}`;
  const { code } = await controller.open();
  const wrongCode = code === "000000" ? "000001" : "000000";
  await assert.rejects(worker("pair-p4", origin, "executor-a", { code: wrongCode }), /403/);
  const joinUrl = new URL("panoone://join");
  joinUrl.searchParams.set("origin", origin);
  joinUrl.searchParams.set("fp", controller.fingerprint);
  await assert.rejects(worker("pair-p4", joinUrl.toString(), "executor-a", {
    code, fingerprint: Buffer.alloc(32).toString("base64url"),
  }), /fingerprint does not match/);
  const paired = await worker("pair-p4", joinUrl.toString(), "executor-a", { code });
  assert.equal(paired.fingerprint, controller.fingerprint);
  await controller.closeWindow();
  await assert.rejects(worker("pair-p4", origin, "executor-b", { code }), /403/);

  const heartbeat = { activeLeases: ["lease-1"], stats: { downloaded: 3 } };
  const heartbeatInput = { ...paired, ...heartbeat };
  await assert.rejects(worker("heartbeat-p4", origin, "executor-a", heartbeatInput), /404/);
  const input = { ...paired, nodeName: "Executor A", network: { mode: "direct" }, concurrency: 2 };
  const registered = await worker("register-p4", origin, "executor-a", input);
  assert.equal(registered.compatible, true);
  assert.equal(registered.controllerId, controller.controllerId);
  assert.equal(registered.endpoints.heartbeat, "/v2/nodes/executors/executor-a/heartbeat");
  const [capabilities] = controller.registeredExecutors();
  assert.deepEqual(capabilities.strategies, ["single", "tiles", "multi"]);
  assert.deepEqual(capabilities.encoders, ["jpeg", "png"]);
  assert.equal(capabilities.concurrency, 2);
  assert.deepEqual(controller.executorStatus("executor-a"), { activeLeases: [], stats: {}, lastSeenAt: now });
  now += 1000;
  assert.deepEqual(await worker("heartbeat-p4", origin, "executor-a", heartbeatInput), { directives: [] });
  assert.deepEqual(controller.executorStatus("executor-a"), { ...heartbeat, lastSeenAt: now });
  await assert.rejects(worker("heartbeat-p4", origin, "executor-b", heartbeatInput), /401/);

  const { certificate } = JSON.parse(await readFile(join(stateDir, "identity.json"), "utf8"));
  assert.equal(await httpsStatus(origin, registrationPath, certificate, capabilities), 401);
  assert.equal(await httpsStatus(origin, registrationPath, certificate, { ...capabilities, nodeId: "executor-b" }, paired.nodeCredential), 401);
  assert.equal(await httpsStatus(origin, registrationPath, certificate, { ...capabilities, protocolVersion: "p3.2" }), 426);
  assert.equal(await httpsStatus(origin, registered.endpoints.heartbeat, certificate, heartbeat), 401);
  assert.equal(await httpsStatus(origin, registered.endpoints.heartbeat, certificate, { ...heartbeat, activeLeases: ["lease-1", "lease-1"] }, paired.nodeCredential), 400);
  assert.deepEqual(controller.registeredExecutors(), [capabilities]);

  const leaseInput = { ...paired, capacity: 2 };
  assert.equal(await worker("lease-p4", origin, "executor-a", leaseInput), null);
  const plan = {
    planVersion: 1, asset: { kind: "image" }, stages: [],
    fetch: { strategy: "single", url: "{record.url}" },
    postprocess: [{ op: "encode", format: "png" }],
  };
  const records = [1, 2, 3].map((id) => ({ key: `fixture:${id}`, record: { id: String(id) } }));
  assert.throws(() => controller.enqueueJob({
    templates: { image: { ...plan, credentials: ["token"] } }, records,
  }), /requires the controller executor/);
  const jobId = controller.enqueueJob({ templates: { image: plan }, records, nodeCount: 2 });
  const reopening = await controller.open();
  const pairedB = await worker("pair-p4", origin, "executor-b", reopening);
  await controller.closeWindow();
  const executorB = { ...capabilities, nodeId: "executor-b", encoders: ["jpeg"] };
  assert.equal(await httpsStatus(origin, registrationPath, certificate, executorB, pairedB.nodeCredential), 200);
  assert.equal(await worker("lease-p4", origin, "executor-b", { ...pairedB, capacity: 2 }), null);

  const first = await worker("lease-p4", origin, "executor-a", leaseInput);
  assert.equal(first.lease.jobId, jobId);
  assert.deepEqual(first.lease.templates, { image: plan });
  assert.deepEqual(first.input.tasks.map(({ key }) => key), ["fixture:1", "fixture:2"]);
  assert.deepEqual(await worker("lease-p4", origin, "executor-a", leaseInput), first);
  assert.equal(await httpsStatus(origin, first.lease.inputUrl, certificate, undefined, pairedB.nodeCredential), 401);
  assert.equal(await httpsStatus(origin, first.lease.inputUrl.replace("executor-a", "executor-b"), certificate, undefined, pairedB.nodeCredential), 404);

  now += registered.leaseSeconds * 500;
  await worker("heartbeat-p4", origin, "executor-a", { ...heartbeatInput, activeLeases: [first.lease.leaseId] });
  now += registered.leaseSeconds * 500;
  assert.deepEqual(await worker("lease-p4", origin, "executor-a", leaseInput), first);
  now += registered.leaseSeconds * 500;
  assert.equal(await httpsStatus(origin, first.lease.inputUrl, certificate, undefined, paired.nodeCredential), 404);
  const reassigned = await worker("lease-p4", origin, "executor-a", { ...leaseInput, capacity: 1 });
  assert.notEqual(reassigned.lease.leaseId, first.lease.leaseId);
  assert.deepEqual(reassigned.input.tasks, first.input.tasks.slice(0, 1));
  const [{ taskId, key }] = reassigned.input.tasks;
  const start = { ...paired, body: { leaseId: reassigned.lease.leaseId } };
  const result = { ...paired, body: {
    leaseId: reassigned.lease.leaseId, outcome: "failed",
    failure: { code: "missing_input", category: "invalid_data" },
    vars: {}, manifestRow: {}, artifacts: [],
  } };
  await assert.rejects(worker("task-p4", origin, "executor-a", result, taskId, "result"), /409/);
  await assert.rejects(worker("task-p4", origin, "executor-a", {
    ...paired, body: { leaseId: first.lease.leaseId },
  }, taskId, "start"), /409/);
  await assert.rejects(worker("task-p4", origin, "executor-b", {
    ...pairedB, body: start.body,
  }, taskId, "start"), /409/);
  assert.equal(await worker("task-p4", origin, "executor-a", start, taskId, "start"), null);
  assert.equal(await worker("task-p4", origin, "executor-a", result, taskId, "result"), null);
  assert.equal(await worker("task-p4", origin, "executor-a", result, taskId, "result"), null);
  assert.deepEqual(controller.jobResults(jobId), [{ key, assetKind: "image", result: result.body }]);
  const next = await worker("lease-p4", origin, "executor-a", leaseInput);
  assert.deepEqual(next.input.tasks.map((task) => task.key), ["fixture:2", "fixture:3"]);
  const uploadTask = next.input.tasks[0];
  const uploadLease = next.lease.leaseId;
  const file = Buffer.from("p4 fixture artifact");
  const artifact = { name: "nested/image.png", size: file.length, sha256: createHash("sha256").update(file).digest("hex") };
  const path = join(root, "local-artifact.png");
  await writeFile(path, file);
  const upload = { ...paired, ...artifact, path, leaseId: uploadLease };
  const success = { ...paired, body: {
    leaseId: uploadLease, outcome: "success", vars: {}, manifestRow: {}, artifacts: [artifact],
  } };
  await assert.rejects(worker("upload-p4", origin, "executor-a", upload, uploadTask.taskId), /409/);
  await worker("task-p4", origin, "executor-a", { ...paired, body: { leaseId: uploadLease } }, uploadTask.taskId, "start");
  await assert.rejects(worker("task-p4", origin, "executor-a", success, uploadTask.taskId, "result"), /409/);
  await assert.rejects(worker("upload-p4", origin, "executor-a", { ...upload, sha256: "0".repeat(64) }, uploadTask.taskId), /400/);
  assert.deepEqual(await worker("upload-p4", origin, "executor-a", upload, uploadTask.taskId), artifact);
  assert.deepEqual(await worker("upload-p4", origin, "executor-a", upload, uploadTask.taskId), artifact);
  assert.equal(await worker("task-p4", origin, "executor-a", success, uploadTask.taskId, "result"), null);
  const saved = controller.jobResults(jobId).find(({ key }) => key === uploadTask.key);
  assert.deepEqual(saved.result, success.body);
  assert.deepEqual(await readFile(saved.files[0].path), file);
  assert.deepEqual((await worker("lease-p4", origin, "executor-a", leaseInput)).input.tasks.map(({ key }) => key), ["fixture:3"]);

  const other = await startNodeP4Pairing({ workerBinary, stateDir: otherDir });
  t.after(other.close);
  const otherIdentity = JSON.parse(await readFile(join(otherDir, "identity.json"), "utf8"));
  await other.close();
  await controller.close();
  let receivedRequests = 0;
  const replacement = createServer({ cert: otherIdentity.certificate, key: otherIdentity.privateKey }, (_req, res) => {
    receivedRequests += 1;
    res.end(JSON.stringify(registered));
  });
  const listening = once(replacement, "listening");
  replacement.listen(controller.address.port, "127.0.0.1");
  await listening;
  t.after(() => new Promise((resolve) => replacement.close(resolve)));
  await assert.rejects(worker("register-p4", origin, "executor-a", input), /pinned p4 controller/);
  assert.equal(receivedRequests, 0);
});

test("p4 executor runs the leased transfer plan and uploads the image", {
  skip: !(workerBinary && fixtureBuild) && "Use the test-fixtures worker build and set PANOONE_P4_TRANSFER_FIXTURE=1",
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "panoone-p4-transfer-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7iUAAAAASUVORK5CYII=", "base64");
  const requests = [];
  const fixture = createFixtureServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { "content-type": "image/png" });
    res.end(image);
  });
  const listening = once(fixture, "listening");
  fixture.listen(0, "127.0.0.1");
  await listening;
  t.after(() => new Promise((resolve) => fixture.close(resolve)));
  const previous = process.env.PANOONE_TEST_FIXTURE_ORIGIN;
  process.env.PANOONE_TEST_FIXTURE_ORIGIN = `http://127.0.0.1:${fixture.address().port}`;
  t.after(() => {
    if (previous === undefined) delete process.env.PANOONE_TEST_FIXTURE_ORIGIN;
    else process.env.PANOONE_TEST_FIXTURE_ORIGIN = previous;
  });
  const controller = await startNodeP4Pairing({ workerBinary, stateDir: join(root, "controller") });
  t.after(controller.close);
  const origin = `https://127.0.0.1:${controller.address.port}`;
  const { code } = await controller.open();
  const nodeId = "transfer-node";
  const paired = await worker("pair-p4", origin, nodeId, { code });
  await controller.closeWindow();
  const network = { mode: "direct" };
  await worker("register-p4", origin, nodeId, { ...paired, nodeName: "Transfer node", concurrency: 2, network });
  const template = (kind, filename) => ({
    planVersion: 1, asset: { kind }, stages: [],
    fetch: { strategy: "single", url: "{record.url}" },
    output: { template: `'${filename}'` },
    postprocess: [{ op: "checksum" }],
  });
  const jobId = controller.enqueueJob({
    templates: {
      image: template("image", "fixture.png"),
      "image/preview": template("image/preview", "preview.png"),
    },
    records: [{ key: "fixture:image", record: { id: "image", url: "https://p4-image.invalid/image.png" } }],
    execution: { source: "fixture", allowedHosts: ["p4-image.invalid"] },
  });
  const reply = await worker("run-p4-group", origin, nodeId, { ...paired, capacity: 2, network });
  assert.equal(reply.completed, 2);
  assert.deepEqual(requests, ["/p4-image.invalid/image.png", "/p4-image.invalid/image.png"]);
  const results = controller.jobResults(jobId);
  assert.deepEqual(results.map(({ assetKind }) => assetKind), ["image", "image/preview"]);
  assert.deepEqual(results.map(({ files }) => files[0].name), ["fixture.png", "preview.png"]);
  for (const record of results) {
    assert.equal(record.result.outcome, "success", JSON.stringify(record.result.manifestRow));
    assert.equal(record.result.manifestRow.record_key, "fixture:image");
    assert.deepEqual(await readFile(record.files[0].path), image);
  }

  const workspaceDir = join(root, "project");
  const workspaceRecords = join(workspaceDir, "records.json");
  const outputDir = join(root, "published");
  await mkdir(workspaceDir);
  await writeFile(workspaceRecords, JSON.stringify([{ id: "saved", url: "https://p4-image.invalid/saved.png" }]));
  const manager = createProjectAcquisitionManager({
    workerBinary: () => workerBinary,
    nodeController: async () => controller,
    metadata: {
      submit: () => ({ jobId: "inspect" }),
      result: async () => ({ manifest: { id: "project-1" }, workspaceDir, revision: "r1", files: { json: workspaceRecords }, provider: "fixture" }),
    },
    plugins: {
      resolveAcquisition: async () => ({
        source: { namespace: "fixture", legacyProvider: "fixture", allowedHosts: ["p4-image.invalid"] },
        templates: [template("image", "project.png")],
      }),
    },
  });
  t.after(() => manager.shutdown());
  const task = manager.submit("project-1", {
    workspaceDir, assets: [{ kind: "image" }], output: { directory: outputDir }, execution: { mode: "p4" },
  });
  let executed;
  for (let attempt = 0; attempt < 5 && !executed; attempt += 1) {
    executed = await worker("run-p4-group", origin, nodeId, { ...paired, capacity: 2, network });
  }
  assert.equal(executed?.completed, 1);
  for (let attempt = 0; attempt < 50 && manager.inspect(task.id).state === "running"; attempt += 1) {
    await delay(50);
  }
  const projectTask = manager.inspect(task.id);
  assert.equal(projectTask.state, "completed", JSON.stringify(projectTask));
  assert.equal(projectTask.result.revision, "r1");
  assert.deepEqual(await readFile(join(outputDir, "project.png")), image);
  assert.match(await readFile(projectTask.result.manifestPath, "utf8"), /fixture:saved/);

  const window = await controller.open();
  const contributor = spawn(workerBinary, ["run-p4", origin, "continuous-node"], { windowsHide: true });
  const stopped = once(contributor, "close");
  t.after(() => contributor.kill());
  const lines = createInterface({ input: contributor.stdout });
  let errors = "";
  contributor.stderr.setEncoding("utf8").on("data", (chunk) => { errors += chunk; });
  contributor.stdin.end(JSON.stringify({
    code: window.code, fingerprint: controller.fingerprint, nodeName: "Continuous node",
    concurrency: 1, network,
  }));
  const registration = await Promise.race([
    once(lines, "line").then(([line]) => JSON.parse(line)),
    stopped.then(() => { throw new Error(errors); }),
  ]);
  assert.equal(registration.compatible, true);
  await controller.closeWindow();
  assert.ok(controller.setDirective("continuous-node", "pause"));
  for (const id of ["first", "second"]) {
    const job = controller.enqueueJob({
      templates: { image: template("image", `${id}.png`) },
      records: [{ key: `fixture:${id}`, record: { id, url: "https://p4-image.invalid/image.png" } }],
      execution: { source: "fixture", allowedHosts: ["p4-image.invalid"] },
    });
    if (id === "first") {
      await delay(2200);
      assert.deepEqual(controller.jobResults(job), []);
      assert.ok(controller.setDirective("continuous-node", "resume"));
    }
    for (let attempt = 0; attempt < 100 && !controller.jobResults(job).length; attempt += 1) {
      await delay(50);
    }
    assert.equal(controller.jobResults(job)[0]?.result.outcome, "success", errors);
  }
  assert.ok(controller.setDirective("continuous-node", "drain"));
  const [exitCode] = await stopped;
  assert.equal(exitCode, 0, errors);
  assert.equal(controller.listExecutors().some(({ nodeId }) => nodeId === "continuous-node"), false);
});

test("p4 restores a running project checkpoint and rejects a lease from before restart", {
  skip: !(workerBinary && fixtureBuild) && "Use the test-fixtures worker build and set PANOONE_P4_TRANSFER_FIXTURE=1",
  timeout: 60_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "panoone-p4-restart-"));
  const stateDir = join(root, "controller");
  const stateFile = join(root, "tasks.json");
  const outputDir = join(root, "output");
  const workspaceDir = join(root, "project");
  const recordsPath = join(workspaceDir, "records.json");
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7iUAAAAASUVORK5CYII=", "base64");
  const requests = [];
  const fixture = createFixtureServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { "content-type": "image/png" });
    res.end(image);
  });
  const listening = once(fixture, "listening");
  fixture.listen(0, "127.0.0.1");
  await listening;
  const previous = process.env.PANOONE_TEST_FIXTURE_ORIGIN;
  process.env.PANOONE_TEST_FIXTURE_ORIGIN = `http://127.0.0.1:${fixture.address().port}`;
  let controller, manager;
  t.after(async () => {
    await manager?.shutdown();
    await controller?.close();
    await new Promise((resolve) => fixture.close(resolve));
    if (previous === undefined) delete process.env.PANOONE_TEST_FIXTURE_ORIGIN;
    else process.env.PANOONE_TEST_FIXTURE_ORIGIN = previous;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const network = { mode: "direct" };
  const nodeId = "restart-worker";
  const origin = () => `https://127.0.0.1:${controller.address.port}`;
  const enroll = async () => {
    const { code } = await controller.open();
    const paired = await worker("pair-p4", origin(), nodeId, { code });
    await worker("register-p4", origin(), nodeId, { ...paired, nodeName: "Restart Worker", concurrency: 1, network });
    await controller.closeWindow();
    return paired;
  };
  const waitFor = async (check) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const value = await check();
      if (value) return value;
      await delay(50);
    }
    throw new Error("The P4 project did not reach the expected restart state");
  };

  await mkdir(workspaceDir);
  await writeFile(recordsPath, JSON.stringify(["settled", "removed", "pending"].map((id) => ({
    id, url: `https://p4-restart.invalid/${id}.png`, filename: `${id}.png`,
  }))));
  const configuration = {
    stateFile, workerBinary: () => workerBinary, nodeController: async () => controller,
    metadata: {
      submit: () => ({ jobId: "inspect" }),
      result: async () => ({ manifest: { id: "project-1" }, workspaceDir, revision: "r1", files: { json: recordsPath }, provider: "fixture" }),
    },
    plugins: {
      resolveAcquisition: async () => ({
        source: { namespace: "fixture", legacyProvider: "fixture", allowedHosts: ["p4-restart.invalid"] },
        templates: [{
          planVersion: 1, asset: { kind: "image" }, stages: [],
          fetch: { strategy: "single", url: "{record.url}" },
          output: { template: "record.filename" }, postprocess: [{ op: "checksum" }],
        }],
      }),
    },
  };
  controller = await startNodeP4Pairing({ workerBinary, stateDir });
  const originalIdentity = controller.fingerprint;
  const paired = await enroll();
  manager = createProjectAcquisitionManager(configuration);
  const { id } = manager.submit("project-1", {
    workspaceDir, assets: [{ kind: "image" }], output: { directory: outputDir }, execution: { mode: "p4" },
  });
  const leaseInput = { ...paired, capacity: 1 };
  const first = await waitFor(() => worker("lease-p4", origin(), nodeId, leaseInput));
  assert.deepEqual(first.input.tasks.map(({ key }) => key), ["fixture:settled"]);
  // Let the running task's normal checkpoint write include the first completion.
  await delay(2100);
  assert.equal((await worker("run-p4-group", origin(), nodeId, { ...leaseInput, network })).completed, 1);
  await waitFor(() => manager.inspect(id).progress.completed === 1);
  await delay(2100);
  assert.equal((await worker("run-p4-group", origin(), nodeId, { ...leaseInput, network })).completed, 1);
  await waitFor(() => manager.inspect(id).progress.completed === 2);
  const active = await worker("lease-p4", origin(), nodeId, leaseInput);
  const [unfinished] = active.input.tasks;
  assert.equal(unfinished.key, "fixture:pending");
  const previousLease = { body: { leaseId: active.lease.leaseId } };
  await worker("task-p4", origin(), nodeId, { ...paired, ...previousLease }, unfinished.taskId, "start");
  const runningState = await waitFor(async () => {
    const contents = await readFile(stateFile, "utf8");
    const [saved] = JSON.parse(contents).tasks;
    return saved.state === "running" && saved.checkpoint.results.length === 2 && contents;
  });

  await manager.shutdown();
  await controller.close();
  // Load the snapshot from before graceful shutdown to exercise crash recovery.
  await writeFile(stateFile, runningState);
  await rm(join(outputDir, "removed.png"));
  controller = await startNodeP4Pairing({ workerBinary, stateDir });
  assert.equal(controller.fingerprint, originalIdentity);
  await assert.rejects(worker("lease-p4", origin(), nodeId, leaseInput), /401/);
  const repaired = await enroll();
  await assert.rejects(worker("task-p4", origin(), nodeId, { ...repaired, ...previousLease }, unfinished.taskId, "start"), /409/);

  manager = createProjectAcquisitionManager(configuration);
  assert.equal(manager.inspect(id).state, "paused");
  assert.equal(manager.inspect(id).progress.completed, 2);
  manager.resume(id);
  const newLeaseInput = { ...repaired, capacity: 1 };
  const resumed = await waitFor(() => worker("lease-p4", origin(), nodeId, newLeaseInput));
  assert.notEqual(resumed.lease.leaseId, active.lease.leaseId);
  assert.deepEqual(resumed.input.tasks.map(({ key }) => key), ["fixture:removed"]);
  assert.equal((await worker("run-p4-group", origin(), nodeId, { ...newLeaseInput, network })).completed, 1);
  assert.equal((await worker("run-p4-group", origin(), nodeId, { ...newLeaseInput, network })).completed, 1);
  const task = await waitFor(() => {
    const snapshot = manager.inspect(id);
    return !["queued", "running"].includes(snapshot.state) && snapshot;
  });
  assert.equal(task.state, "completed", JSON.stringify(task));
  assert.deepEqual(requests, [
    "/p4-restart.invalid/settled.png",
    "/p4-restart.invalid/removed.png",
    "/p4-restart.invalid/removed.png",
    "/p4-restart.invalid/pending.png",
  ]);
  assert.deepEqual(await readFile(join(outputDir, "settled.png")), image);
  assert.deepEqual(await readFile(join(outputDir, "removed.png")), image);
  assert.deepEqual(await readFile(join(outputDir, "pending.png")), image);
  assert.match(await readFile(task.result.manifestPath, "utf8"), /fixture:settled[^\n]*\n[^\n]*fixture:removed[^\n]*\n[^\n]*fixture:pending/);
});
