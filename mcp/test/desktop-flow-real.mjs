import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { spawn } from "node:child_process";
import { createServer as createTcpServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { EXPECTED_TOOLS } from "./fixtures/tool-names.mjs";

const repository = resolve(import.meta.dirname, "../..");
const source = process.env.PANOON_METADATA_REAL_SOURCE;
assert(source && process.env.PANOON_MAPILLARY_PYTHON, "需要真实 Mapillary 元信息文件及 Python 运行环境。");
const sourceSha256 = createHash("sha256").update(await readFile(source)).digest("hex");
const appVersion = JSON.parse(await readFile(join(repository, "package.json"), "utf8")).version;
const apiOnly = process.argv.includes("--api-only");
const output = join(repository, ".integration", "desktop-flow-real", randomUUID());
await mkdir(output, { recursive: true });
for (const key of Object.keys(process.env)) if (key.startsWith("PANOON_LOG_")) delete process.env[key];
Object.assign(process.env, { PANOON_DIAGNOSTICS_DIR: join(output, "service-logs"), TEMP: output, TMP: output, TMPDIR: output });
const { createServer } = await import("../../service-runtime/server.js");
const { getLogger } = await import("../../service-runtime/observability/logger.js");
const code = randomUUID();
const service = createServer({ areaJobStateFile: join(output, "queue.json"),
  distributedStateFile: join(output, "distributed-jobs.json"), distributedPairingCode: code });
await new Promise((done, reject) => { service.once("error", reject); service.listen(0, "127.0.0.1", done); });
const base = "http://127.0.0.1:" + service.address().port;
const client = new Client({ name: "desktop-flow-real", version: "1" });
const transport = new StdioClientTransport({ command: process.execPath, args: [join(repository, "mcp/panoon-mcp.mjs")],
  cwd: repository, stderr: "pipe", env: { ...process.env, PANOON_SERVICE_URL: base,
    PANOON_SERVICE_PAIRING_CODE: code, PANOON_DIAGNOSTICS_DIR: join(output, "mcp-logs") } });
let mcpErrors = "";
transport.stderr.on("data", bytes => { mcpErrors = (mcpErrors + bytes).slice(-12000); });
const desktops = [];
const report = { passed: false, apiOnly, output, source: resolve(source), sourceSha256, appVersion, desktopVersions: [], checks: [] };
const check = message => { report.checks.push(message); console.log(message); };
const call = async (name, args = {}, expectedError = false) => {
  if (!/(_status|_get|_contexts)$/.test(name)) console.log("调用 " + name);
  const value = await client.callTool({ name, arguments: args }, { timeout: 180000 });
  assert.equal(Boolean(value.isError), expectedError, JSON.stringify(value));
  if (expectedError) return value;
  assert(value.structuredContent, "MCP 缺少 structuredContent。");
  return value.structuredContent;
};
const until = async (inspect, message, timeout = 120000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await inspect();
    if (value) return value;
    await delay(150);
  }
  throw new Error(message);
};
async function freePort() {
  const listener = createTcpServer();
  await new Promise(done => listener.listen(0, "127.0.0.1", done));
  const port = listener.address().port;
  await new Promise(done => listener.close(done));
  return port;
}
async function stopDesktop(desktop) {
  if (desktop.child.exitCode !== null || desktop.child.signalCode !== null) return;
  const killer = spawn("taskkill.exe", ["/PID", String(desktop.child.pid), "/T", "/F"], { windowsHide: true, stdio: "pipe" });
  let details = "";
  killer.stdout.on("data", bytes => { details += bytes; });
  killer.stderr.on("data", bytes => { details += bytes; });
  const status = await new Promise((done, reject) => { killer.once("error", reject); killer.once("exit", done); });
  assert.equal(status, 0, details);
  await until(() => desktop.child.exitCode !== null || desktop.child.signalCode !== null, "验证窗口未退出。", 15000);
}
async function startDesktop(workspaceDir) {
  const directory = join(output, "desktop-" + desktops.length);
  const port = await freePort();
  for (const part of ["webview", "roaming", "local", "logs", "runtime", "history", "temp"]) {
    await mkdir(join(directory, part), { recursive: true });
  }
  const fileCredentials = desktops.length === 1;
  if (fileCredentials) await writeFile(join(directory, "runtime", "controller-credentials.json"), JSON.stringify({ pairingCode: code }));
  const child = spawn(resolve(process.env.PANOON_DESKTOP_FLOW_EXE || join(repository, "src-tauri/target/debug/panoon.exe")), [], {
    cwd: repository, windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=" + port,
      WEBVIEW2_USER_DATA_FOLDER: join(directory, "webview"), PANOON_WEBVIEW_DATA_DIR: join(directory, "webview"),
      APPDATA: join(directory, "roaming"), LOCALAPPDATA: join(directory, "local"),
      PANOON_DIAGNOSTICS_DIR: join(directory, "logs"), PANOON_RUNTIME_STATE_DIR: join(directory, "runtime"),
      PANOON_AGENT_HISTORY_DIR: join(directory, "history"), PANOON_CLI_CONFIG: join(directory, "cli.json"),
      PANOON_AREA_JOB_STATE_FILE: join(directory, "runtime", "area-jobs.json"),
      PANOON_DISTRIBUTED_STATE_FILE: join(directory, "runtime", "distributed-jobs.json"),
      PANOON_CONTROLLER_CREDENTIALS_FILE: undefined,
      PANOON_SERVICE_URL: base, PANOON_SERVICE_PINNED: "1", PANOON_SERVICE_PAIRING_CODE: fileCredentials ? undefined : code,
      TEMP: join(directory, "temp"), TMP: join(directory, "temp") },
  });
  const desktop = { child, directory, stderr: "" };
  desktops.push(desktop);
  console.log("启动桌面验证：" + directory + "，PID=" + child.pid);
  child.stderr.on("data", bytes => { desktop.stderr = (desktop.stderr + bytes).slice(-12000); });
  await until(async () => {
    assert.equal(child.exitCode, null, desktop.stderr);
    try { return (await fetch("http://127.0.0.1:" + port + "/json/version", { signal: AbortSignal.timeout(500) })).ok; }
    catch { return false; }
  }, "WebView2 未启动。", 60000);
  desktop.browser = await chromium.connectOverCDP("http://127.0.0.1:" + port);
  desktop.page = await until(() => desktop.browser.contexts()[0].pages()
    .find(page => page.url().includes("tauri.localhost") && !new URL(page.url()).searchParams.has("window")), "项目窗口不存在。");
  await desktop.page.waitForFunction(() => Boolean(window.__TAURI_INTERNALS__));
  const version = await desktop.page.evaluate(() => window.__TAURI_INTERNALS__.invoke("get_app_version"));
  assert.equal(version.version, appVersion);
  report.desktopVersions.push(version.version);
  await desktop.page.evaluate(projectDir => window.__TAURI_INTERNALS__.invoke("show_main_window", { mode: "project", projectDir }), workspaceDir);
  desktop.target = await until(async () => {
    desktop.contexts = (await call("metadata_desktop_contexts")).contexts;
    return desktop.contexts.find(value => value.workspaceDir === workspaceDir && !value.unavailable);
  }, "桌面项目未连接。");
  return desktop;
}
const target = value => ({ instanceId: value.instanceId, windowId: value.windowId });
async function apply(state, payload, expected = "completed") {
  const args = { ...target(state), requestId: randomUUID(), workspaceDir: state.workspaceDir,
    revision: state.revision, draftRevision: state.draftRevision, ...payload };
  const receipt = await call("metadata_desktop_flow_apply", args);
  const result = await until(async () => {
    const state = await call("metadata_desktop_request_status", { requestId: receipt.requestId });
    return state.state === "running" ? null : state;
  }, "桌面写入请求未结束。", 140000);
  assert.equal(result.state, expected, JSON.stringify(result));
  return { args, result };
}

try {
  await client.connect(transport);
  assert.deepEqual((await client.listTools()).tools.map(value => value.name).sort(), EXPECTED_TOOLS);
  const unauthorized = await fetch(base + "/v1/metadata/desktop/contexts");
  assert.equal(unauthorized.status, 401);
  const first = await call("metadata_import", { provider: "mapillary", inputPaths: [resolve(source)], parentDir: output, name: "真实流程验证" });
  assert(first.summary.count > 0);
  const modulePath = join(repository, "examples/metadata-operations/image_type_note.py");
  const flow = { format: "panoon-flow", schemaVersion: 2, name: "全景影像与说明", description: "真实 Mapillary 元信息处理",
    provider: "mapillary", operationModules: [modulePath], extensions: [],
    steps: [{ name: "user_image_type_note", keep_panorama: true }] };
  const flowPath = join(output, "verified.panoon-flow.json");
  await call("metadata_flow_export", { path: flowPath, flow });
  const imported = await call("metadata_flow_import", { path: flowPath });
  assert.deepEqual(imported.flow.steps, flow.steps);
  assert(imported.operations.some(value => value.name === "user_image_type_note"));
  const input = { workspaceDir: first.workspaceDir, revision: first.revision, flowPath };
  assert.equal((await call("metadata_validate", input)).valid, true);
  const preview = await call("metadata_preview", input);
  assert(preview.after > 0 && preview.after <= first.summary.count);
  const job = await call("metadata_process", { ...input, name: "真实流程结果" });
  const processed = await until(async () => {
    const state = await call("metadata_job_status", { jobId: job.jobId });
    return ["completed", "failed", "cancelled"].includes(state.state) ? state : null;
  }, "真实处理未结束。");
  assert.equal(processed.state, "completed", JSON.stringify(processed));
  assert.equal(processed.result.summary.count, preview.after);
  check("真实 MCP 完成流程导出、导入、依赖加载、验证、预览及处理。");
  report.inputCount = first.summary.count;
  report.outputCount = preview.after;
  if (!apiOnly) {
    const second = await call("metadata_import", { provider: "mapillary", inputPaths: [resolve(source)], parentDir: output, name: "第二个真实项目" });
    const a = await startDesktop(first.workspaceDir);
    const b = await startDesktop(second.workspaceDir);
    const readA = () => call("metadata_desktop_flow_get", target(a.target));
    const readB = () => call("metadata_desktop_flow_get", target(b.target));
    const beforeB = await readB();
    const written = await apply(await readA(), { flowPath, replaceExisting: true });
    assert.deepEqual(written.result.result.flow.steps, flow.steps);
    assert.deepEqual((await readB()).flow, beforeB.flow);
    assert.equal((await readB()).draftRevision, beforeB.draftRevision);
    await a.page.locator(".metadata-flow-disclosure > button").click();
    assert.equal(await a.page.locator("#metadata-flow-name").inputValue(), flow.name);
    assert.equal(await a.page.locator("#metadata-flow-description").inputValue(), flow.description);
    assert.equal(await a.page.locator(".session-step").count(), flow.steps.length);
    assert.equal(await a.page.locator("#metadata-step-0").getByRole("checkbox").getAttribute("aria-checked"), "true");
    await a.page.screenshot({ path: join(output, "desktop-flow.png"), fullPage: true });
    check("两个真实桌面实例只更新指定窗口，界面名称、说明与 MCP 返回方案一致。");
    const duplicate = await call("metadata_desktop_flow_apply", written.args);
    assert.equal(duplicate.state, "completed");
    assert.equal((await readA()).draftRevision, written.result.result.draftRevision);
    await call("metadata_desktop_flow_apply", { ...written.args, flowPath: flowPath + ".changed" }, true);
    const direct = await apply(await readA(), { flow: { ...flow, name: "结构化处理方案" }, replaceExisting: true });
    assert.equal(direct.result.result.flow.name, "结构化处理方案");
    assert.equal(direct.result.result.dirty, true);
    assert.deepEqual(direct.result.result.flow.steps, flow.steps);
    const stale = await readA();
    await a.page.locator("#metadata-flow-name").fill("用户继续编辑的方案");
    await apply(stale, { flowPath, replaceExisting: true }, "failed");
    assert.equal((await readA()).flow.name, "用户继续编辑的方案");
    await apply(await readA(), { flowPath }, "failed");
    check("重复请求保留原结果，旧版本及未明确替换的请求保留用户编辑。");
    const concurrent = await readA();
    const concurrentArgs = { ...target(concurrent), requestId: randomUUID(), workspaceDir: concurrent.workspaceDir,
      revision: concurrent.revision, draftRevision: concurrent.draftRevision, flowPath, replaceExisting: true };
    const submitted = await call("metadata_desktop_flow_apply", concurrentArgs);
    await a.page.locator("#metadata-flow-description").fill("验证期间继续编辑");
    const rejected = await until(async () => {
      const status = await call("metadata_desktop_request_status", { requestId: submitted.requestId });
      return status.state === "running" ? null : status;
    }, "并发编辑检查未结束。", 140000);
    assert.equal(rejected.state, "failed");
    assert.equal((await readA()).flow.description, "验证期间继续编辑");
    const current = await readA();
    await apply(current, { flow: { ...flow, provider: "google" }, replaceExisting: true }, "failed");
    await apply(current, { flow: { ...flow, steps: [{ name: "user_image_type_note", unknown_parameter: true }] }, replaceExisting: true }, "failed");
    assert.equal((await readA()).draftRevision, current.draftRevision);
    check("验证期间编辑及来源不匹配的请求均保留当前方案。");
    await a.page.evaluate(projectDir => window.__TAURI_INTERNALS__.invoke("show_main_window", { mode: "project", projectDir }), second.workspaceDir);
    await until(async () => (await call("metadata_desktop_contexts")).contexts
      .find(value => value.instanceId === a.target.instanceId && value.workspaceDir === second.workspaceDir && !value.unavailable), "项目未切换。");
    await apply(current, { flowPath, replaceExisting: true }, "failed");
    await call("metadata_desktop_flow_get", { instanceId: randomUUID(), windowId: "main" }, true);
    check("项目切换后拒绝旧请求，并明确报告不存在的桌面窗口。");
    await b.page.reload();
    await b.page.waitForFunction(() => Boolean(window.__TAURI_INTERNALS__));
    await b.page.evaluate(projectDir => window.__TAURI_INTERNALS__.invoke("show_main_window", { mode: "project", projectDir }), second.workspaceDir);
    await until(async () => (await call("metadata_desktop_contexts")).contexts
      .find(value => value.instanceId === b.target.instanceId && value.workspaceDir === second.workspaceDir && !value.unavailable), "重新加载后桌面未连接。");
    await apply(await readB(), { flowPath, replaceExisting: true });
    await stopDesktop(b);
    await call("metadata_desktop_flow_get", target(b.target), true);
    check("桌面重新加载后可以继续写入；关闭的窗口明确返回错误。");
  }
  assert.equal(createHash("sha256").update(await readFile(source)).digest("hex"), sourceSha256);
  report.passed = true;
} catch (error) {
  report.error = String(error.stack || error);
  const response = await fetch(base + "/v1/metadata/jobs", { headers: { "x-panoon-pairing-code": code } });
  const diagnostics = await response.json();
  report.metadataJobs = diagnostics.jobs?.map(({ jobId, action, state, error }) => ({ jobId, action, state, error }));
  process.exitCode = 1;
} finally {
  report.cleanupErrors = [];
  for (const desktop of desktops) {
    const cleanup = await Promise.allSettled([
      (async () => {
        if (!report.passed && desktop.page && !desktop.page.isClosed()) {
          await desktop.page.screenshot({ path: join(desktop.directory, "failure.png"), fullPage: true });
          await writeFile(join(desktop.directory, "page.txt"), await desktop.page.locator("body").innerText());
        }
      })(),
    ]);
    cleanup.push(...await Promise.allSettled([stopDesktop(desktop)]));
    if (desktop.browser?.isConnected()) cleanup.push(...await Promise.allSettled([desktop.browser.close()]));
    for (const result of cleanup) if (result.status === "rejected") report.cleanupErrors.push(String(result.reason));
    await writeFile(join(desktop.directory, "stderr.log"), desktop.stderr);
    await writeFile(join(desktop.directory, "contexts.json"), JSON.stringify(desktop.contexts ?? [], null, 2));
  }
  if (report.cleanupErrors.length) { report.passed = false; process.exitCode = 1; }
  await client.close();
  await service.shutdownMetadataJobs();
  await new Promise(done => service.close(done));
  await getLogger().close();
  report.mcpStderr = mcpErrors;
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
