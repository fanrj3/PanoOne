import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdir, readdir, access, utimes, rename, writeFile, readFile, unlink } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeAreaJobRequest, updateAreaJobRequest } from "./area/request.js";
import { collectAreaMetadata } from "./area/gsv-collector.js";
import { selectGsvSampleCandidates } from "../plugins/panoone.gsv/collector/collection-results.mjs";
import { createRuntimeLogger } from "./observability/logger.js";
import { lockDirectory, maintenanceWarnings } from "./observability/storage.js";
import { reserveEvents } from "./observability/capacity.js";
import { createServer } from "./server.js";
import { getLogger } from "./observability/logger.js";
import { listenOnFetchablePort } from "./listen-support.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { WRITE_ACK_TIMEOUT_MS } from "./observability/budget.js";
import { SERVER_VERSION } from "./util/version.js";

const geometry = { type: "Polygon", coordinates: [[[145.02, -37.83], [145.021, -37.83],
  [145.021, -37.829], [145.02, -37.829], [145.02, -37.83]]] };
const request = () => ({ collectionMode: "sample", collectionPlannerVersion: "gsv-collection-units-v2",
  regionGeometry: geometry, samplingIntervalMeters: 100, radiusMultiplier: 1, includeHistory: true, includeAdjacent: true });
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const directory = () => join(repoRoot, ".integration/runtime-logging", `pr5-${randomUUID()}`);
const loggingTestTimeout = WRITE_ACK_TIMEOUT_MS * 3;
process.env.PANOON_DIAGNOSTICS_DIR = directory();
after(async () => { await getLogger().close(); });

function launch(command, args, env = process.env) {
  const child = spawn(command, args, { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => { lines.close(); resolve(code); });
  });
  const ready = Promise.race([
    new Promise(resolve => lines.once("line", line => resolve(JSON.parse(line)))),
    exited.then(code => { throw new Error(`子进程在准备完成前退出 ${code} ${stderr}`); }),
  ]);
  return { child, ready, exited };
}

test("v1 任务使用原有 fingerprint，v2 保存宽容边界规则并限制执行后修改", () => {
  const legacy = normalizeAreaJobRequest({ ...request(), collectionPlannerVersion: "gsv-collection-units-v1" });
  const originalCollection = { collectionMode: "sample", collectionPlannerVersion: "gsv-collection-units-v1",
    samplingIntervalMeters: 100, radiusMultiplier: 1, searchRadiusMeters: 100,
    includeHistory: true, includeAdjacent: true, historySpatialPolicy: "root-linked" };
  const fingerprint = `sha256:${createHash("sha256").update(JSON.stringify({ ...originalCollection,
    geometryFingerprint: legacy.geometryFingerprint, seedPoints: null })).digest("hex")}`;
  assert.equal(legacy.collectionPlanFingerprint, fingerprint);
  assert.deepEqual(normalizeAreaJobRequest(legacy), legacy);
  const current = normalizeAreaJobRequest(request());
  assert.equal(current.resultBoundaryPolicy, "query-unit");
  assert.notEqual(current.collectionPlanFingerprint, legacy.collectionPlanFingerprint);
  assert.throws(() => updateAreaJobRequest(legacy, { collectionPlannerVersion: "gsv-collection-units-v2" },
    { hasExecuted: true }), /已执行/);
  assert.throws(() => normalizeAreaJobRequest({ ...request(), resultBoundaryPolicy: "region" }), /边界规则/);
});

test("实际任务取消遇到诊断登记文件锁等待后，控制器继续执行下一任务", { timeout: 120000 }, async () => {
  await getLogger().ready;
  process.stdout.write(JSON.stringify({ diagnosticsDirectory: getLogger().root }) + "\n");
  const root = directory();
  process.stdout.write(JSON.stringify({ taskDirectory: root }) + "\n");
  await mkdir(root, { recursive: true });
  const server = createServer({ areaJobStateFile: join(root, "queue.json"), distributedStateFile: join(root, "distributed.json"),
    areaMetadataConcurrency: 8, areaMetadataInitialConcurrency: 8 });
  const port = await listenOnFetchablePort(server);
  const base = `http://127.0.0.1:${port}`;
  async function call(path, body) {
    const response = await fetch(base + path, body === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.ok(response.ok, `任务接口返回 HTTP ${response.status}`);
    return response.json();
  }
  async function waitJob(jobId, predicate) {
    const deadline = Date.now() + 25000;
    for (;;) {
      const snapshot = await call(`/v1/area/jobs/${jobId}`);
      if (predicate(snapshot)) return snapshot;
      assert.ok(Date.now() < deadline, `任务等待超时 ${snapshot.state} ${snapshot.stage}`);
      await delay(250);
    }
  }
  try {
    const job = await call("/v1/area/jobs", { ...request(), samplingIntervalMeters: 10,
      includeHistory: false, includeAdjacent: false, outputDir: join(root, "first") });
    const running = await waitJob(job.jobId, value => ["probing", "failed", "completed"].includes(value.stage));
    assert.equal(running.stage, "probing");
    process.stdout.write(JSON.stringify({ jobId: job.jobId, step: "probing" }) + "\n");
    const release = await lockDirectory(join(getLogger().root, "recovery.guard"));
    try {
      await call(`/v1/area/jobs/${job.jobId}/cancel`, { executionId: running.executionId });
      const stopped = await waitJob(job.jobId, value => ["cancelled", "failed"].includes(value.state));
      process.stdout.write(JSON.stringify({ jobId: job.jobId, state: stopped.state, step: "stopped" }) + "\n");
      assert.equal(stopped.state, "cancelled", JSON.stringify(stopped.recentErrors));
      assert.equal(stopped.execution.pid, null);
      assert.ok(stopped.recentErrors.some(value => value.includes("诊断停止登记")));
    } finally { await release(); }
    const next = await call("/v1/area/jobs", { ...request(), samplingIntervalMeters: 10,
      includeHistory: false, includeAdjacent: false, outputDir: join(root, "next") });
    const nextRunning = await waitJob(next.jobId, value => ["probing", "failed", "completed"].includes(value.stage));
    assert.equal(nextRunning.stage, "probing");
    process.stdout.write(JSON.stringify({ jobId: next.jobId, step: "next-probing" }) + "\n");
    await call(`/v1/area/jobs/${next.jobId}/cancel`, { executionId: nextRunning.executionId });
    assert.equal((await waitJob(next.jobId, value => ["cancelled", "failed"].includes(value.state))).state, "cancelled");
    assert.equal((await call("/version")).version, SERVER_VERSION);
  } finally {
    await server.shutdownAreaJobs();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("已经取消的实际采集仍报告生效并发和规划间隔", async () => {
  for (const concurrency of [8, 64, 512]) {
    const controller = new AbortController();
    controller.abort();
    const result = await collectAreaMetadata({ ...request(), collectionMode: "tile", includeHistory: false,
      includeAdjacent: false }, { concurrency, initialConcurrency: 32, signal: controller.signal });
    assert.equal(result.coverage.maxConcurrency, concurrency);
    assert.equal(result.coverage.initialConcurrency, Math.min(32, concurrency));
    assert.equal(result.requestAttempts, 0);
    assert.equal(result.coverage.requestedSpacingMeters, 100);
    assert.equal(result.coverage.probeSpacingMeaning, "target");
    assert.ok(result.coverage.collectionPlan.components.every(item => item.effectiveSpacingMeters > 100));
  }
});

test("合法空候选保留空匹配，缺少主全景的非空候选立即报告结构错误", () => {
  assert.deepEqual(selectGsvSampleCandidates([], {}, {}, {}), { selected: [], rootPanoId: null });
  assert.throws(() => selectGsvSampleCandidates([{ capture_type: "adjacent" }], {}, {}, {}), { code: "GSV_RESPONSE_INVALID" });
});

test("报告目录不可写且错误索引文件锁被占用时，日志关闭仍然完成", { timeout: loggingTestTimeout }, async () => {
  const root = directory();
  const logger = createRuntimeLogger({ root });
  await logger.ready;
  await assert.rejects(logger.operation("read-input", {}, () => readFile(join(root, "missing.json"))), { code: "ENOENT" });
  const reports = join(root, "reports");
  const retained = join(root, "retained-reports");
  await rename(reports, retained);
  await writeFile(reports, "报告目录占用检查");
  const release = await lockDirectory(join(root, "incidents.guard"));
  try {
    await logger.close();
    assert.equal(JSON.parse(await readFile(join(logger.directory, "process.json"), "utf8")).state, "closed");
  } finally {
    await release();
    await unlink(reports);
    await rename(retained, reports);
    if (!logger.isClosed()) await logger.close();
  }
});

test("实际写入文件锁占用十二秒后，日志同步取得真实确认", { timeout: loggingTestTimeout }, async () => {
  const logger = createRuntimeLogger({ root: directory() });
  await logger.ready;
  const release = await lockDirectory(join(logger.directory, "snapshot.guard"));
  let acknowledged = false;
  const writing = logger.recordEvent("info", "operation.started", "同步确认检查").then(event => {
    acknowledged = true;
    return event;
  });
  try {
    await delay(6000);
    assert.equal(acknowledged, false);
    await delay(6000);
  }
  finally { await release(); }
  try {
    const event = await writing;
    await logger.flushLogs();
    assert.ok((await readFile(join(logger.directory, "events.jsonl"), "utf8")).includes(event.eventId));
    assert.equal((await logger.getLoggingStatus()).failure, null);
  } finally { await logger.close(); }
});

test("实际父子进程日志和停止登记文件锁等待能够完成收尾", { timeout: loggingTestTimeout }, async () => {
  const root = directory();
  const logger = createRuntimeLogger({ root: relative(process.cwd(), root) });
  await logger.ready;
  assert.equal(logger.root, root);
  const running = launch(process.execPath, [join(repoRoot, "scripts/tests/pr5-child-logger.mjs")],
    { ...process.env, ...logger.childEnvironment() });
  try {
    const { identity } = await running.ready;
    assert.equal(identity.parentProcessInstanceId, logger.identity.processInstanceId);
    running.child.stdin.end("close\n");
    assert.equal(await running.exited, 0);
    const release = await lockDirectory(join(logger.root, "recovery.guard"));
    try {
      const stopped = assert.rejects(logger.markChildStopped(identity.processInstanceId, identity.pid, "cancelled"),
        error => ["LOG_LOCK_TIMEOUT", "LOG_ACK_TIMEOUT"].includes(error.code));
      await logger.recordEvent("info", "operation.started", "诊断停止登记等待期间继续记录");
      await logger.flushLogs();
      await stopped;
    } finally { await release(); }
    await logger.recordEvent("info", "operation.started", "停止登记后继续执行");
    await logger.flushLogs();
    assert.equal((await logger.getLoggingStatus()).failure, null);
  } finally {
    if (running.child.exitCode === null) { running.child.stdin.end("close\n"); await running.exited; }
    await logger.close();
  }
});

test("多个实际子进程并发保存容量省略记录时文件保持完整", { timeout: loggingTestTimeout }, async () => {
  const logger = createRuntimeLogger({ root: directory() });
  await logger.ready;
  const release = await lockDirectory(join(logger.root, "capacity.guard"));
  const children = Array.from({ length: 4 }, () => launch(process.execPath,
    [join(repoRoot, "scripts/tests/pr5-child-logger.mjs"), "capacity"],
    { ...process.env, ...logger.childEnvironment() }));
  try {
    const receipts = await Promise.all(children.map(child => child.ready));
    for (const receipt of receipts) assert.deepEqual(receipt.reservations, [0, 0, 0]);
    const omission = JSON.parse(await readFile(join(logger.root, "capacity-omission.json"), "utf8"));
    assert.equal(omission.unknownEventCount, true);
    assert.equal(omission.reason, "retention");
  } finally {
    await release();
    for (const running of children) if (running.child.exitCode === null) running.child.stdin.end("close\n");
    const outcomes = await Promise.all(children.map(child => child.exited));
    await logger.close();
    assert.deepEqual(outcomes, [0, 0, 0, 0]);
  }
});

test("Windows 实际文件占用期间容量清理保留占用，释放后完成删除", {
  skip: process.platform !== "win32", timeout: loggingTestTimeout,
}, async () => {
  const root = directory();
  await mkdir(root, { recursive: true });
  const logger = createRuntimeLogger({ root, fileBytes: 1024 });
  await logger.ready;
  let running;
  try {
    for (let count = 0; count < 4; count += 1) {
      await logger.recordEvent("info", "operation.started", "文件占用检查", { count });
    }
    await logger.flushLogs();
    const rotated = (await readdir(logger.directory)).find(name => name === "events.jsonl.1");
    assert.ok(rotated);
    const path = join(logger.directory, rotated);
    const powershell = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
    running = launch(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
      join(repoRoot, "scripts/tests/runtime-file-lease.ps1"), "-Path", path]);
    assert.equal((await running.ready).ready, true);
    const expired = new Date(Date.now() - 30 * 86400000);
    await utimes(path, expired, expired);
    await reserveEvents(root, logger.directory, 100);
    await access(path);
    assert.ok(maintenanceWarnings(root).some(item => ["EPERM", "EACCES", "EBUSY"].includes(item.code)));
    running.child.stdin.end("release\n");
    assert.equal(await running.exited, 0);
    await reserveEvents(root, logger.directory, 100);
    await assert.rejects(access(path), { code: "ENOENT" });
    await logger.recordEvent("info", "operation.finished", "文件占用检查完成");
    await logger.flushLogs();
  } finally {
    if (running?.child.exitCode === null) { running.child.stdin.end("release\n"); await running.exited; }
    await logger.close();
  }
});
