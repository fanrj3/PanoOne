import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { join, resolve, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { atomicJson, directoryUsage, exportSlot, cleanupReports, captureSnapshot, copySnapshot } from "../../service-runtime/observability/storage.js";
import { jsonlRecords } from "../../service-runtime/observability/jsonl.js";

assert.equal(process.platform, "win32", "桌面容量检查需要 Windows WebView2");
const root = resolve(".integration/runtime-logging", `desktop-capacity-${randomUUID()}`);
const diagnostics = join(root, "diagnostics");
const executable = resolve(process.argv[2] ?? "src-tauri/target/release/panoon.exe");
const baseline = process.argv[3] ? resolve(process.argv[3]) : null;
const probe = resolve("src-tauri/target/debug/examples/runtime_logging_probe.exe");
const python = resolve(".build-tools/mapillary-env/Scripts/python.exe");
await Promise.all([executable, probe, python].map(path => access(path)));
await mkdir(diagnostics, { recursive: true });
const settings = { level: "info", logRetentionDays: 14, logBudgetBytes: 128 * 1024 * 1024,
  reportRetentionDays: 30, reportBudgetBytes: 512 * 1024 * 1024, reportLimit: 100 };
await atomicJson(join(diagnostics, "settings.json"), settings);
const children = [], checks = {}, errors = [];
let browser, desktop, completed = false;

function launch(name, command, args, extra = {}) {
  const child = spawn(command, args, { cwd: dirname(executable), windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PANOON_DIAGNOSTICS_DIR: diagnostics, PANOON_RUNTIME_STATE_DIR: join(root, "runtime"),
      PANOON_AREA_JOB_STATE_FILE: join(root, "area-queue.json"), TEMP: root, TMP: root, PYTHONIOENCODING: "utf-8", ...extra } });
  const stdout = [], stderr = [];
  const done = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", code => resolve(code)); });
  child.stdout.on("data", chunk => stdout.push(chunk)); child.stderr.on("data", chunk => stderr.push(chunk));
  const item = { name, child, done, stdout, stderr }; children.push(item); return item;
}
async function until(check, message, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (!await check()) { assert.ok(Date.now() < deadline, message); await delay(100); }
}
function running(item) { assert.equal(item.child.exitCode, null, `${item.name} 提前退出：${Buffer.concat(item.stderr)}`); }
async function source(name) {
  const item = launch(name, probe, ["capacity-source", diagnostics]);
  await until(() => { running(item); return Buffer.concat(item.stdout).includes(10); }, "容量事件生成超时", 180000);
  item.receipt = JSON.parse(Buffer.concat(item.stdout).toString("utf8"));
  return item;
}
async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); return port;
}
async function startDesktop(name) {
  const port = await freePort();
  desktop = launch(name, executable, [], { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    WEBVIEW2_USER_DATA_FOLDER: join(root, "webview") });
  await until(async () => {
    running(desktop);
    return new Promise(resolve => { const socket = connect({ host: "127.0.0.1", port });
      socket.once("connect", () => { socket.destroy(); resolve(true); }); socket.once("error", () => resolve(false)); });
  }, "WebView2 连接等待超时");
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const context = browser.contexts()[0];
  await until(() => context.pages().some(page => page.url().includes("window=start")), "启动页面没有创建");
  const page = context.pages().find(page => page.url().includes("window=start"));
  page.on("pageerror", error => errors.push(error.message));
  await page.locator(".runtime-diagnostics-access").waitFor();
  await page.locator(".runtime-diagnostics-access").click();
  await page.locator(".runtime-diagnostics-panel").waitFor();
  return page;
}
const invoke = (page, command, args = {}) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
async function closeDesktop(page) {
  await page.evaluate(() => { void window.__TAURI_INTERNALS__.invoke("plugin:window|close", { label: "main" }); });
  assert.equal(await Promise.race([desktop.done, delay(20000).then(() => { throw new Error("桌面关闭超时"); })]), 0);
  await browser.close(); browser = null;
}
async function saveBudget(page, mib) {
  const form = page.locator(".runtime-diagnostics-panel form");
  await form.locator('input[type="number"]').nth(1).fill(String(mib));
  await form.locator('button[type="submit"]').click();
  await until(async () => (await invoke(page, "get_logging_status")).settings.logBudgetBytes === mib * 1024 * 1024, "日志容量设置没有生效");
}

try {
  const sources = await Promise.all([source("source-one"), source("source-two")]);
  checks.initialLogBytes = await directoryUsage(diagnostics);
  assert.ok(checks.initialLogBytes > settings.logBudgetBytes, "真实日志目录没有超过容量设置");
  checks.rotatedFiles = (await readdir(join(diagnostics, "runs"), { recursive: true })).filter(path => /events\.jsonl\.[1-7]$/.test(path)).length;
  assert.ok(checks.rotatedFiles > 0, "实际写入没有产生轮换文件");
  if (baseline) {
    const original = launch("baseline", baseline, [], { WEBVIEW2_USER_DATA_FOLDER: join(root, "baseline-webview") });
    const exitCode = await Promise.race([original.done, delay(25000).then(() => { throw new Error("原始程序没有触发容量退出"); })]);
    assert.equal(exitCode, 74);
    let capacityFailure = false;
    for (const file of (await readdir(join(diagnostics, "runs"), { recursive: true })).filter(path => path.endsWith("fatal.jsonl"))) {
      for await (const record of jsonlRecords(join(diagnostics, "runs", file))) {
        if (record.value?.error?.message?.includes("LOG_STORAGE_CAPACITY")) capacityFailure = true;
      }
    }
    assert.equal(capacityFailure, true, "原始程序的退出记录没有确认容量原因");
    checks.baselineExitCode = exitCode;
  }
  let page = await startDesktop("over-capacity-start");
  await delay(12000); running(desktop); sources.forEach(running);
  let status = await invoke(page, "get_logging_status");
  assert.equal(status.storage.overBudget, true); assert.equal(status.failure, null);
  await page.getByRole("status").filter({ hasText: /容量|capacity/ }).waitFor();
  await page.screenshot({ path: join(root, "over-capacity.png"), fullPage: true });
  checks.overCapacityStatus = status;
  await closeDesktop(page);
  page = await startDesktop("over-capacity-restart");
  await delay(11000); running(desktop); sources.forEach(running);
  status = await invoke(page, "get_logging_status"); assert.equal(status.storage.overBudget, true); assert.equal(status.failure, null);
  checks.restartOverCapacity = true;

  const releaseSlot = await exportSlot(diagnostics);
  const staging = join(diagnostics, "staging", randomUUID()); await mkdir(staging);
  const first = sources[0].receipt.identity;
  const sourcePath = join(diagnostics, "runs", first.runId, "processes", first.processInstanceId, "events.jsonl.1");
  await copySnapshot(await captureSnapshot(sourcePath, join(staging, "events.jsonl.1")));
  await cleanupReports(diagnostics); await access(staging);
  checks.activeSnapshotRetained = true;
  await releaseSlot();
  await cleanupReports(diagnostics);
  assert.equal((await readdir(join(diagnostics, "staging"))).includes(staging.split(/[\\/]/).at(-1)), false);
  checks.orphanSnapshotRemoved = true;

  const node = launch("node-maintenance", process.execPath, [resolve("scripts/tests/runtime-logging-contention.mjs"), "node-writer", diagnostics]);
  const pythonProcess = launch("python-maintenance", python, [resolve("scripts/tests/runtime_logging_probe.py"), "capacity", diagnostics]);
  await until(async () => {
    running(node); running(pythonProcess);
    const files = await readdir(diagnostics); return files.includes("progress-node.json") && files.includes("progress-python.json");
  }, "记录器没有启动");
  await delay(12000); running(node); running(pythonProcess);
  assert.equal((await invoke(page, "get_logging_status")).storage.overBudget, true);
  checks.crossRuntimeSurvivedCapacity = true;

  const previousReports = (await invoke(page, "list_diagnostics_reports")).total;
  await page.locator(".runtime-diagnostics-panel .control-row").first().getByRole("button", { name: /保存诊断 JSON|Save diagnostics JSON/, exact: true }).click();
  await until(async () => (await invoke(page, "list_diagnostics_reports")).total > previousReports, "诊断报告没有生成");
  await until(async () => await page.getByRole("button", { name: /查看报告|View report/, exact: true }).count() > 0, "报告列表没有显示");
  await page.getByRole("button", { name: /查看报告|View report/, exact: true }).first().click();
  await page.locator(".runtime-report-details pre").waitFor();
  checks.reportViewed = true;
  await page.locator(".runtime-report-details button").click();
  await saveBudget(page, 512);
  await writeFile(join(diagnostics, "contention-stop"), "");
  assert.equal(await node.done, 0); assert.equal(await pythonProcess.done, 0);
  for (const item of sources) item.child.stdin.end("close\n");
  for (const item of sources) assert.equal(await item.done, 0);
  for (const item of sources) {
    const id = item.receipt.identity.runId;
    const row = page.getByRole("listitem").filter({ hasText: id });
    await row.locator('input[type="checkbox"]').waitFor();
    await row.locator('input[type="checkbox"]').check();
  }
  await page.getByRole("button", { name: /删除所选日志|Delete selected logs/ }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: /确认删除历史记录|Confirm deletion of historical records/ }).click();
  await until(async () => {
    const runs = await readdir(join(diagnostics, "runs")); return sources.every(item => !runs.includes(item.receipt.identity.runId));
  }, "界面清理没有删除所选历史日志");
  checks.manualCleanup = true;
  await saveBudget(page, 128);
  await delay(11000); running(desktop);
  status = await invoke(page, "get_logging_status");
  assert.equal(status.storage.overBudget, false); assert.equal(status.failure, null);
  checks.afterCleanupStatus = status;
  await page.screenshot({ path: join(root, "after-cleanup.png"), fullPage: true });

  const automatic = await Promise.all([source("automatic-one"), source("automatic-two")]);
  const closedRun = automatic[0].receipt.identity.runId;
  automatic[0].child.stdin.end("close\n"); assert.equal(await automatic[0].done, 0);
  await until(async () => !(await readdir(join(diagnostics, "runs"))).includes(closedRun), "超限历史日志没有自动清理", 20000);
  running(automatic[1]); checks.automaticCleanup = true;
  automatic[1].child.stdin.end("close\n"); assert.equal(await automatic[1].done, 0);
  await closeDesktop(page);
  page = await startDesktop("after-cleanup-restart");
  await delay(11000); running(desktop);
  status = await invoke(page, "get_logging_status");
  assert.equal(status.storage.overBudget, false); assert.equal(status.failure, null);
  assert.ok(status.lastPersistedSequence > 0);
  checks.normalRestart = true;
  assert.deepEqual(errors, []);
  await closeDesktop(page);
  completed = true;
} finally {
  if (browser) await browser.close();
  for (const item of children) if (item.child.exitCode === null) item.child.kill();
  await Promise.all(children.map(async item => {
    const exitCode = await item.done;
    await writeFile(join(root, `${item.name}.stdout.log`), Buffer.concat(item.stdout));
    await writeFile(join(root, `${item.name}.stderr.log`), Buffer.concat(item.stderr));
    item.exitCode = exitCode;
  }));
  await writeFile(join(root, "verification.json"), JSON.stringify({ completed, executable, baseline,
    sha256: createHash("sha256").update(await readFile(executable)).digest("hex"), settings, checks, errors,
    processes: children.map(({ name, exitCode }) => ({ name, exitCode })), generatedAt: new Date().toISOString() }, null, 2));
  process.stdout.write(`桌面日志容量检查记录：${root}\n`);
}
