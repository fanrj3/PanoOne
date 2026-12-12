import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRuntimeLogger } from "../../service-runtime/observability/logger.js";
import { defaultSettings } from "../../service-runtime/observability/settings.js";
import { directoryUsage } from "../../service-runtime/observability/storage.js";
import { jsonlRecords } from "../../service-runtime/observability/jsonl.js";

const output = resolve(".integration/runtime-logging", `policy-${randomUUID()}`);
await mkdir(output, { recursive: true });
const result = { output, completed: false };
async function loggerFor(name, settings = {}) {
  const root = join(output, name);
  await mkdir(root);
  await writeFile(join(root, "settings.json"), JSON.stringify({ ...defaultSettings, ...settings }));
  const logger = createRuntimeLogger({ root });
  await logger.ready;
  return logger;
}
async function events(logger) {
  const values = [];
  for (const name of await readdir(logger.directory)) {
    if (!/^events\.jsonl(?:\.[1-7])?$/.test(name)) continue;
    for await (const record of jsonlRecords(join(logger.directory, name))) {
      assert.equal(record.error, undefined); values.push(record.value);
    }
  }
  return values;
}
async function fileWork(level) {
  const logger = await loggerFor(level, { level, debugExpiresAtMillis: level === "debug" ? Date.now() + 1800000 : 0 });
  const directory = join(output, `${level}-files`);
  await mkdir(directory);
  const context = { jobId: randomUUID() }, content = await readFile("package-lock.json");
  await logger.recordEvent("info", "operation.started", "执行文件保存和读取", { action: "file-check", total: 500 }, context);
  for (let index = 0; index < 500; index += 1) {
    const path = join(directory, `${index}.json`), started = performance.now();
    await logger.recordEvent("info", "file.write.started", "开始保存文件", { fileKind: "json", action: "write" }, context);
    await writeFile(path, content);
    await logger.recordEvent("info", "file.write.finished", "文件保存完成", { fileKind: "json", action: "write", bytesWritten: content.length, durationMs: performance.now() - started, outcome: "completed" }, context);
    const readStarted = performance.now();
    await logger.recordEvent("info", "file.read.started", "开始读取文件", { fileKind: "json", action: "read" }, context);
    assert.deepEqual(await readFile(path), content);
    await logger.recordEvent("info", "file.read.finished", "文件读取完成", { fileKind: "json", action: "read", bytesRead: content.length, durationMs: performance.now() - readStarted, outcome: "completed" }, context);
  }
  await logger.recordEvent("info", "operation.finished", "文件检查完成", { action: "file-check", completed: 500, outcome: "completed" }, context);
  await logger.close();
  const records = await events(logger);
  const groups = records.filter(item => item.event === "telemetry.summary").flatMap(item => item.data.summary.groups);
  assert.equal(groups.reduce((sum, item) => sum + item.count, 0), 2000);
  assert.equal(groups.reduce((sum, item) => sum + item.successCount, 0), 1000);
  return { bytes: await directoryUsage(logger.root), eventCount: records.length, files: 500, bytesTransferred: content.length * 1000 };
}
try {
  result.normal = await fileWork("info");
  result.detailed = await fileWork("debug");
  result.reduction = 1 - result.normal.bytes / result.detailed.bytes;
  assert.ok(result.reduction >= 0.9);
  process.stdout.write(`文件操作日志减少：${(result.reduction * 100).toFixed(2)}%\n`);
  const logger = await loggerFor("errors"), context = { jobId: randomUUID() };
  let first, last;
  for (let index = 0; index < 30; index += 1) {
    try { await readFile(join(output, `missing-${index}.json`)); assert.fail("读取不存在的文件应当失败"); }
    catch (error) {
      assert.equal(error.code, "ENOENT");
      const event = await logger.recordCritical("file.read.failed", "文件读取失败", error, "FILE_READ_FAILED", { action: "read" }, context);
      first ??= event; last = event;
    }
  }
  await logger.createDiagnosticsReport({ scope: "run" });
  await delay(32000);
  let history = await logger.listDiagnosticsReports();
  const automatic = history.reports.find(item => item.incidentId === first.error.incidentId && item.hasReport);
  assert.ok(automatic, "错误发生 30 秒后应当产生自动报告");
  const automaticPath = await logger.getReportPath(automatic.reportId);
  const report = JSON.parse(await readFile(automaticPath, "utf8"));
  assert.equal(report.bundle.incident.occurrenceCount, 30);
  assert.equal(report.bundle.events.filter(item => item.level === "error").length, 30);
  assert.equal((await events(logger)).filter(item => item.level === "error").length, 30);
  assert.ok(report.bundle.events.some(item => item.error?.errorId === first.error.errorId));
  assert.ok(report.bundle.events.some(item => item.error?.errorId === last.error.errorId));
  assert.ok((await stat(automaticPath)).size <= 2 * 1024 * 1024);
  await logger.recordEvent("info", "file.read.finished", "文件读取完成", { action: "read", outcome: "completed" }, context);
  let recovered;
  try { await readFile(join(output, "missing-after-recovery.json")); }
  catch (error) { recovered = await logger.recordCritical("file.read.failed", "文件读取失败", error, "FILE_READ_FAILED", { action: "read" }, context); }
  assert.notEqual(recovered.error.incidentId, first.error.incidentId);
  const operationErrors = [];
  for (const path of [join(output, "missing-operation-first.json"), resolve("package.json"), join(output, "missing-operation-last.json")]) {
    try { await logger.operation("read-project", context, () => readFile(path)); }
    catch (error) { assert.equal(error.code, "ENOENT"); operationErrors.push(error.panoonDiagnostics.incidentId); }
  }
  assert.equal(operationErrors.length, 2);
  assert.notEqual(operationErrors[0], operationErrors[1]);
  await logger.close();
  result.repeatedError = { count: report.bundle.incident.occurrenceCount, automaticBytes: (await stat(automaticPath)).size, recoveredAsNewIncident: true };
  const expired = await loggerFor("expired", { level: "debug", debugExpiresAtMillis: Date.now() - 1 });
  const rejected = await expired.recordEvent("debug", "operation.progress", "过期调试记录");
  assert.equal(rejected.accepted, false);
  await expired.close();
  result.debugExpired = true;
  result.completed = true;
} finally {
  await writeFile(join(output, "verification.json"), JSON.stringify(result, null, 2));
  process.stdout.write(`${join(output, "verification.json")}\n`);
}
