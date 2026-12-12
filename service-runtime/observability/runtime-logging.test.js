import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir, stat, writeFile, utimes, mkdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createRuntimeLogger } from "./logger.js";
import { registerSecret, redactText, sanitize } from "./redaction.js";
import { cleanupReports } from "./storage.js";
import { defaultSettings } from "./settings.js";
import { observeStderr } from "./stderr.js";
import { jsonlRecords } from "./jsonl.js";

const directory = (name) => resolve(fileURLToPath(new URL("../../", import.meta.url)), ".integration/runtime-logging/node", `${name}-${randomUUID()}`);

test("日志元信息与子进程环境使用当前应用版本", async (context) => {
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  for (const inProcess of [false, true]) {
    await context.test(inProcess ? "in-process" : "worker-thread", async (child) => {
      const logger = createRuntimeLogger({ root: directory("app-version"), inProcess });
      child.after(() => logger.close());
      await logger.ready;
      assert.equal(logger.identity.version, version);
      assert.equal(logger.childEnvironment().PANOON_APP_VERSION, version);
      const state = JSON.parse(await readFile(join(logger.directory, "process.json"), "utf8"));
      assert.equal(state.identity.version, version);
    });
  }
});

async function detailedLogger(name) {
  const root = directory(name);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "settings.json"), JSON.stringify({ ...defaultSettings, level: "debug", debugExpiresAtMillis: Date.now() + 1800000 }));
  const logger = createRuntimeLogger({ root });
  await logger.ready;
  return logger;
}

test("服务地址标识保持稳定，重复处理保留同一结果", () => {
  const first = redactText("HTTP://user:password@10.31.4.5:8787/first?key=private");
  assert.equal(redactText("http://10.31.4.5:8787/second"), first);
  assert.notEqual(redactText("http://10.31.4.6:8787/first"), first);
  const input = { hostname: "controller.internal", summary: "host='controller.internal', port=8787; ECONNREFUSED 10.31.4.5:8787" };
  const value = sanitize(input);
  assert.deepEqual(sanitize(value), value);
  assert.equal(JSON.stringify(value).includes("controller.internal"), false);
  assert.equal(JSON.stringify(value).includes("10.31.4.5"), false);
  assert.equal(redactText(redactText(input.summary)), redactText(input.summary));
  const identifier = randomUUID(); registerSecret(identifier.slice(0, 6));
  assert.equal(sanitize({ errorId: identifier }).errorId, identifier);
});

test("记录实际文件错误并自动发布包含原因链的报告", async () => {
  const logger = createRuntimeLogger({ root: directory("file-error") });
  await logger.ready;
  await assert.rejects(logger.operation("read-input", {}, () => readFile(join(logger.root, "missing.json"))), { code: "ENOENT" });
  await logger.close();
  const { reports } = await logger.listDiagnosticsReports();
  assert.equal(reports.length, 1);
  const report = JSON.parse(await readFile(await logger.getReportPath(reports[0].reportId), "utf8"));
  assert.equal(report.bundle.schemaVersion, 2);
  assert.ok(report.bundle.events.some((event) => event.event === "operation.started"));
  const error = report.bundle.events.find((event) => event.level === "error");
  assert.equal(report.bundle.collection.sources.reduce((sum, source) => sum + source.readEventCount, 0), report.bundle.events.length);
  assert.ok(report.bundle.collection.sources.every((source) => source.producerRanges.length > 0));
  assert.equal(error.error.code, "OPERATION_FAILED");
  assert.match(error.error.stack, /ENOENT/);
  for (const event of report.bundle.events) assert.equal(logger.validate(event), true, JSON.stringify(logger.validate.errors));
});

test("实际连接拒绝保存网络异常原因", async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const logger = createRuntimeLogger({ root: directory("connection") });
  await logger.ready;
  await assert.rejects(logger.operation("network-check", {}, () => fetch(`http://127.0.0.1:${port}`)));
  await logger.close();
  const { reports } = await logger.listDiagnosticsReports();
  const report = JSON.parse(await readFile(await logger.getReportPath(reports[0].reportId), "utf8"));
  const error = report.bundle.events.find((event) => event.level === "error").error;
  assert.ok(error.causes.some((cause) => cause.code === "ECONNREFUSED"));
});

test("启动时诊断目录被实际文件阻挡，标准错误保留原因并以 74 结束", async () => {
  const root = directory("initialization-obstruction");
  await mkdir(root, { recursive: true });
  const blocker = join(root, "ordinary-file");
  await writeFile(blocker, "目录创建失败检查");
  const child = spawn(process.execPath, [fileURLToPath(new URL("../server.js", import.meta.url))], {
    env: { ...process.env, PANOON_DIAGNOSTICS_DIR: blocker }, windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  assert.equal(await new Promise((done, reject) => { child.once("error", reject); child.once("close", done); }), 74);
  assert.match(stderr, /EEXIST/);
  assert.match(stderr, /LOG_INITIALIZE_FAILED/);
  assert.equal(stderr.includes(root), false);
});

test("初始化期间真实异常保留运行登记，缺失登记恢复时注明未知范围", async () => {
  const root = directory("initialization-error");
  const runId = randomUUID();
  const child = spawn(process.execPath, [fileURLToPath(new URL("../test-support/process-error.mjs", import.meta.url)), "exception", join(root, "missing.json")], {
    env: { ...process.env, PANOON_DIAGNOSTICS_DIR: root, PANOON_LOG_RUN_ID: runId, PANOON_LOG_PROCESS_ID: randomUUID() },
    windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  assert.equal(await new Promise((done, reject) => { child.once("error", reject); child.once("close", done); }), 1);
  assert.match(stderr, /ENOENT/);
  const runPath = join(root, "runs", runId, "run.json");
  assert.equal(JSON.parse(await readFile(runPath, "utf8")).identity.runId, runId);
  await unlink(runPath);
  const logger = createRuntimeLogger({ root });
  await logger.ready;
  await logger.recordEvent("info", "operation.started", "恢复后开始操作");
  await logger.flushLogs();
  await logger.close();
  const run = JSON.parse(await readFile(runPath, "utf8"));
  assert.equal(run.state, "closed");
  assert.ok(run.unconfirmedRange.reason);
  const { reports } = await logger.listDiagnosticsReports();
  assert.equal(reports.length, 1);
  const report = JSON.parse(await readFile(await logger.getReportPath(reports[0].reportId), "utf8"));
  assert.equal(report.bundle.collection.completeForRequestedScope, false);
  assert.ok(report.bundle.collection.omissions.some((item) => item.runId === runId && item.reason === "unknownRange"));
  assert.ok(report.bundle.events.some((item) => item.error?.details.systemCode === "ENOENT"));
  const currentDirectory = join(root, "runs", logger.identity.runId, "processes", logger.identity.processInstanceId);
  const current = [];
  for await (const record of jsonlRecords(join(currentDirectory, "events.jsonl"))) {
    assert.ok(record.value);
    current.push(record.value);
  }
  assert.deepEqual(current.map((item) => item.writerSequence), current.map((_, index) => index + 1));
  for (const producerId of new Set(current.map((item) => item.producerId))) {
    const sequences = current.filter((item) => item.producerId === producerId).map((item) => item.sequence);
    assert.equal(new Set(sequences).size, sequences.length);
  }
});

test("详细记录按 2 MiB 轮换，报告限制为 8 MiB 并注明省略内容", async () => {
  const logger = await detailedLogger("rotation");
  for (let count = 0; count < 2200; count += 1) await logger.recordEvent("info", "operation.progress", "轮换检查", { count, summary: "x".repeat(7900) });
  await logger.flushLogs();
  const names = await readdir(logger.directory);
  assert.ok(names.includes("events.jsonl.1"));
  const result = await logger.createDiagnosticsReport({ scope: "run" });
  const report = JSON.parse(await readFile(result.path, "utf8"));
  assert.ok(report.bundle.events.some(event => event.event === "operation.progress"));
  assert.equal(report.bundle.collection.completeForRequestedScope, false);
  assert.ok(report.bundle.collection.omissions.some(item => item.reason === "sizeLimit"));
  assert.ok((await stat(result.path)).size <= 8 * 1024 * 1024);
  await logger.close();
});

test("进程登记文件实际缺失时报告等待确认，并保护对应日志", async () => {
  const root = directory("missing-process-state");
  const previous = createRuntimeLogger({ root });
  await previous.ready;
  await previous.close();
  await unlink(join(previous.directory, "process.json"));
  const logger = createRuntimeLogger({ root });
  await logger.ready;
  const result = await logger.createDiagnosticsReport({ scope: "run", runId: previous.identity.runId });
  const report = JSON.parse(await readFile(result.path, "utf8"));
  assert.equal(report.bundle.collection.completeForRequestedScope, false);
  assert.equal(report.bundle.collection.sources[0].status, "pending");
  assert.equal(report.bundle.collection.sources[0].readEventCount, null);
  const old = new Date(Date.now() - 40 * 86400_000);
  await utimes(join(root, "runs", previous.identity.runId, "run.json"), old, old);
  await cleanupReports(root);
  assert.ok((await stat(previous.directory)).isDirectory());
  await logger.close();
});

test("读取去重统计达到容量后保留实际数量与省略说明", async () => {
  const logger = await detailedLogger("bounded-statistics");
  for (let count = 0; count < 17000; count += 1) await logger.recordEvent("info", "operation.progress", "统计容量检查", { count });
  const result = await logger.createDiagnosticsReport({ scope: "run" });
  const report = JSON.parse(await readFile(result.path, "utf8"));
  assert.ok(report.bundle.events.length < 17000);
  assert.equal(new Set(report.bundle.events.map((event) => event.eventId)).size, report.bundle.events.length);
  assert.equal(report.bundle.collection.sources[0].readEventCount, null);
  assert.ok(report.bundle.collection.sources[0].readRecordCount >= 17001);
  assert.equal(report.bundle.collection.completeForRequestedScope, false);
  assert.ok(report.bundle.collection.omissions.some((item) => item.field === "readEventCount"));
  await logger.close();
});

test("敏感字段、循环引用、BigInt 和访问器经过明确处理", async () => {
  const secret = `credential-${randomUUID()}`;
  registerSecret(secret);
  const logger = await detailedLogger("redaction");
  const summary = { accessToken: secret, original: `Bearer ${secret}`, counter: 10n };
  summary.circular = summary;
  Object.defineProperty(summary, "accessor", { enumerable: true, get() { throw new Error("访问器不应执行"); } });
  await logger.recordEvent("info", "operation.progress", "敏感信息检查", { summary });
  const result = await logger.createDiagnosticsReport({ scope: "run" });
  const text = await readFile(result.path, "utf8");
  assert.equal(text.includes(secret), false);
  const event = JSON.parse(text).bundle.events.find((event) => event.event === "operation.progress");
  assert.equal(event.data.summary.counter, "10");
  assert.equal(event.data.summary.circular, "<CIRCULAR>");
  assert.equal(event.data.summary.accessor, "<ACCESSOR>");
  assert.equal(event.contentLimits.truncated, true);
  await logger.close();
});

test("日志中间损坏和未完成末条分别标明", async () => {
  const logger = createRuntimeLogger({ root: directory("corrupt") });
  await logger.ready;
  const first = await logger.recordEvent("info", "operation.started", "损坏内容之前的事件");
  const last = await logger.recordEvent("info", "operation.finished", "损坏内容之后的事件");
  await logger.close();
  await writeFile(join(logger.directory, "events.jsonl"), `${JSON.stringify(first)}\ninvalid-json\n${JSON.stringify(last)}\n{"schemaVersion":`);
  const reader = createRuntimeLogger({ root: logger.root });
  await reader.ready;
  const result = await reader.createDiagnosticsReport({ scope: "run", runId: logger.identity.runId });
  const report = JSON.parse(await readFile(result.path, "utf8"));
  assert.equal(report.bundle.collection.completeForRequestedScope, false);
  assert.ok(report.bundle.collection.omissions.some((entry) => entry.reason === "corruptLog"));
  assert.ok(report.bundle.collection.omissions.some((entry) => entry.reason === "incompleteTail"));
  assert.ok(report.bundle.events.some((event) => event.eventId === last.eventId));
  await reader.close();
});

test("过期运行与报告清理后移除所属错误关联和远程缓存", async () => {
  const logger = createRuntimeLogger({ root: directory("retention") });
  await logger.ready;
  await assert.rejects(logger.operation("read-retained-file", {}, () => readFile(join(logger.root, "missing.json"))), { code: "ENOENT" });
  await logger.close();
  const { reports } = await logger.listDiagnosticsReports();
  const old = new Date(Date.now() - 3 * 86400_000);
  await writeFile(join(logger.root, "settings.json"), JSON.stringify({ ...defaultSettings, logRetentionDays: 1, reportRetentionDays: 1 }));
  for (const name of await readdir(join(logger.root, "incidents"))) if (name.endsWith(".json")) {
    const path = join(logger.root, "incidents", name), incident = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...incident, lastSeenAtMillis: old.getTime() }));
  }
  await utimes(join(logger.root, "runs", logger.identity.runId, "run.json"), old, old);
  for (const report of reports) await utimes(await logger.getReportPath(report.reportId), old, old);
  const remote = join(logger.root, "remote", randomUUID(), randomUUID());
  await mkdir(remote, { recursive: true });
  await writeFile(join(remote, "source.json"), JSON.stringify({ controllerRunId: logger.identity.runId }));
  await cleanupReports(logger.root);
  assert.deepEqual(await readdir(join(logger.root, "runs")), []);
  assert.deepEqual(await readdir(join(logger.root, "reports")), []);
  assert.deepEqual(await readdir(join(logger.root, "incidents")), []);
  assert.deepEqual(await readdir(join(logger.root, "error-refs")), []);
  assert.deepEqual(await readdir(join(logger.root, "remote")), []);
});

test("同一错误传播保持标识，并发导出保存不同报告", async () => {
  const logger = createRuntimeLogger({ root: directory("concurrent") });
  await logger.ready;
  let reason;
  try { await readFile(join(logger.root, "missing.json")); } catch (error) { reason = error; }
  assert.ok(reason);
  const first = await logger.recordCritical("operation.failed", "文件读取失败", reason, "FILE_READ_FAILED");
  const second = await logger.recordCritical("operation.failed", "操作返回文件错误", reason, "OPERATION_FAILED");
  assert.equal(first.error.errorId, second.error.errorId);
  assert.equal(first.error.incidentId, second.error.incidentId);
  const reports = await Promise.all(Array.from({ length: 4 }, () => logger.createDiagnosticsReport({ scope: "run" })));
  assert.equal(new Set(reports.map((report) => report.reportId)).size, 4);
  for (const report of reports) {
    const document = JSON.parse(await readFile(report.path, "utf8"));
    assert.ok(document.bundle.events.some((event) => event.error?.errorId === first.error.errorId));
    assert.equal(document.bundle.collection.completeForRequestedScope, true);
  }
  await logger.close();
  const incident = JSON.parse(await readFile(join(logger.root, "incidents", `${first.error.incidentId}.json`), "utf8"));
  assert.equal(incident.occurrenceCount, 1);
  assert.equal(incident.state, "ready");
});

test("真实子进程分段输出的凭据在整行处理后隐藏", async () => {
  const secret = `stderr-${randomUUID()}`;
  registerSecret(secret);
  const logger = createRuntimeLogger({ root: directory("stderr") });
  await logger.ready;
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../scripts/tests/runtime-stderr-probe.mjs", import.meta.url))], {
    env: { ...process.env, PANOON_TEST_STDERR_SECRET: secret }, windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
  });
  const received = [];
  observeStderr(child.stderr, logger, child.pid, {}, (text) => received.push(text));
  assert.equal(await new Promise((done, reject) => { child.once("error", reject); child.once("close", done); }), 0);
  assert.deepEqual(received, ["读取错误：[REDACTED]\n", "<STDERR_LINE_LIMIT>", "末条输出"]);
  await logger.flushLogs();
  const report = await logger.createDiagnosticsReport({ scope: "run" });
  const text = await readFile(report.path, "utf8");
  assert.equal(text.includes(secret), false);
  assert.ok(JSON.parse(text).bundle.events.some((event) => event.data.summary?.truncated === true));
  await logger.close();
});
