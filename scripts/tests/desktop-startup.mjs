import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer, connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { chromium } from "playwright-core";
import { requestDesktopClose } from "./desktop-close-helper.mjs";
import { EXPECTED_TOOLS } from "../../mcp/test/fixtures/tool-names.mjs";

const runtimeRequire = createRequire(new URL("../../service-runtime/package.json", import.meta.url));
const JsonlParser = runtimeRequire("stream-json/jsonl/Parser.js");

assert.equal(process.platform, "win32", "桌面启动检查需要 Windows WebView2");
const root = fileURLToPath(new URL("../../", import.meta.url));
const executable = resolve(process.argv[2] ?? join(root, "src-tauri/target/release/panoon.exe"));
await access(executable);
const output = join(root, ".integration/desktop-startup", randomUUID());
await mkdir(output, { recursive: true });
const server = createServer();
await new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
const port = server.address().port;
await new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
const controllerServer = createServer();
await new Promise((done, reject) => { controllerServer.once("error", reject); controllerServer.listen(0, "127.0.0.1", done); });
const controllerPort = controllerServer.address().port;
const proxyServer = createServer();
await new Promise((done, reject) => { proxyServer.once("error", reject); proxyServer.listen(0, "127.0.0.1", done); });
const proxyPort = proxyServer.address().port;
await new Promise((done, reject) => controllerServer.close(error => error ? reject(error) : done()));
await new Promise((done, reject) => proxyServer.close(error => error ? reject(error) : done()));
const errors = [];
const windows = [];
const frontendEvents = [];
const metadataEvents = [];
const checks = {};
async function selectItem(page, trigger, label) {
  await trigger.click();
  await page.getByRole("option", {name:label,exact:true}).click();
}
async function expandRecent(page) {
  const trigger = page.locator(".start-recent-toggle");
  await trigger.waitFor();
  if (await trigger.getAttribute("aria-expanded") === "false") await trigger.click();
  assert.equal(await trigger.getAttribute("aria-expanded"), "true");
}

// A new selection ID is assigned before the native window handoff finishes.
// Poll from Node because the hidden WebView can pause animation frames.
async function returnToStart(main, start) {
  const visible = (page, label) => page.evaluate(label =>
    window.__TAURI_INTERNALS__.invoke("plugin:window|is_visible", { label }), label);
  async function waitForWindow(label) {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const [atStart, atMain] = await Promise.all([visible(start, "start"), visible(main, "main")]);
      if (atStart === (label === "start") && atMain === (label === "main")) return;
      await delay(100);
    }
    throw new Error("Native window handoff timed out: " + label);
  }
  await waitForWindow("main");
  await start.locator(".start-busy-overlay").waitFor({ state: "detached" });
  await start.locator(".start-recent-toggle:enabled").waitFor({ state: "attached" });
  await main.locator(".sidebar-home-button").click();
  await waitForWindow("start");
  await start.locator('.start-recent-toggle[aria-expanded="false"]:enabled').waitFor();
  await expandRecent(start);
}

const stdout = [], stderr = [];
let browser;
let appVersion;
let completed = false;
const child = spawn(executable, [], {
  cwd: dirname(executable), windowsHide: true,
  env: {
    ...process.env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    WEBVIEW2_USER_DATA_FOLDER: join(output, "webview"),
    PANOON_DIAGNOSTICS_DIR: join(output, "diagnostics"),
    PANOON_RUNTIME_STATE_DIR: join(output, "runtime"),
    PANOON_AREA_JOB_STATE_FILE: join(output, "area-queue.json"),
    PANOONE_PLUGINS_DIR: join(output, "plugins"),
    TEMP: output, TMP: output,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.on("data", data => stdout.push(data));
child.stderr.on("data", data => stderr.push(data));
let spawnError;
child.once("error", error => { spawnError = error; });
const exited = new Promise(done => child.once("close", done));

async function waitForDebugger() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    assert.equal(child.exitCode, null, "应用在 WebView2 初始化之前退出");
    const ready = await new Promise(done => {
      const socket = connect({ host: "127.0.0.1", port });
      socket.once("connect", () => { socket.destroy(); done(true); });
      socket.once("error", () => done(false));
    });
    if (ready) return;
    await delay(100);
  }
  throw new Error("WebView2 调试连接等待超时");
}

async function readRuntimeEvents() {
  const directory = join(output, "diagnostics", "runs");
  const events = [];
  const files = (await readdir(directory, { recursive: true })).filter(file => file.endsWith("events.jsonl"));
  for (const file of files) {
    await pipeline(createReadStream(join(directory, file)), JsonlParser.make(), async source => {
      for await (const { value } of source) events.push(value);
    });
  }
  return events;
}

try {
  await waitForDebugger();
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const context = browser.contexts()[0];
  const deadline = Date.now() + 15000;
  while (context.pages().filter(page => page.url().includes("tauri.localhost")).length < 2 && Date.now() < deadline) await delay(100);
  const pages = context.pages();
  const start = pages.find(page => new URL(page.url()).searchParams.get("window") === "start");
  const main = pages.find(page => page.url().includes("tauri.localhost") && !new URL(page.url()).searchParams.has("window"));
  assert.ok(start, "应用没有创建启动窗口");
  assert.ok(main, "应用没有创建主窗口");
  await main.waitForFunction(() => localStorage.getItem("panoon.theme.v2") === "system");
  const defaults = await main.evaluate(() => {
    const { palette, contrast, theme } = document.documentElement.dataset;
    return { mode: localStorage.getItem("panoon.theme.v2"), palette, contrast, resolved: theme,
      system: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light" };
  });
  assert.deepEqual({ mode: defaults.mode, palette: defaults.palette, contrast: defaults.contrast },
    { mode: "system", palette: "calcite", contrast: process.env.PANOON_DESKTOP_EXPECTED_CONTRAST ?? "medium" });
  assert.equal(defaults.resolved,defaults.system);
  checks.calciteSystemTheme = defaults;
  // Exercise the actual installed WebView2 media protocol, including seeks;
  // HTTP browser fixtures alone cannot establish random-start support here.
  await start.addInitScript(() => {
    const fraction = sessionStorage.getItem("panoone.media-test-fraction");
    if (fraction !== null) Math.random = () => Number(fraction);
  });
  checks.randomStartupPositions = [];
  for (const fraction of [0.25, 0.75]) {
    await start.evaluate(fraction => sessionStorage.setItem("panoone.media-test-fraction", String(fraction)), fraction);
    await start.reload({ waitUntil: "load" });
    await start.evaluate(() => window.__TAURI_INTERNALS__.invoke("plugin:window|set_focus", { label: "start" }));
    await start.waitForFunction(fraction => {
      const video = document.querySelector(".start-earth-video");
      if (!Number.isFinite(video?.duration)) return false;
      const second = Math.floor(fraction * (Math.floor(video.duration - 5) + 1));
      return video?.currentTime >= second && video.currentTime < second + 5
        && !video.seeking && !video.paused
        && document.querySelector(".start-earth-background")?.dataset.state === "playing";
    }, fraction, { timeout: 20000 });
    checks.randomStartupPositions.push(await start.evaluate(() => {
      const video = document.querySelector(".start-earth-video");
      return { time: video.currentTime, duration: video.duration, paused: video.paused, seeking: video.seeking };
    }));
  }
  await start.evaluate(() => sessionStorage.removeItem("panoone.media-test-fraction"));
  const previous = await main.evaluate(parentDir => window.__TAURI_INTERNALS__.invoke("metadata_request", {
    request: { action: "session_create", parentDir, name: "previous-project", kind: "project" },
  }), output);
  const selected = await main.evaluate(parentDir => window.__TAURI_INTERNALS__.invoke("metadata_request", {
    request: { action: "session_create", parentDir, name: "selected-project", kind: "project" },
  }), output);
  await main.evaluate(({ previousPath, selectedPath, missingPath, controllerPort, proxyPort }) => {
    localStorage.setItem("panoon.language.v1", JSON.stringify("zh"));
    localStorage.setItem("panoon.pendingProject", selectedPath);
    localStorage.setItem("panoon.metadata.session.v1", previousPath);
    localStorage.setItem("panoon.workerSetup.v1", JSON.stringify({ controllerPort, proxyPort, controllerUrl: `http://127.0.0.1:${controllerPort}` }));
    localStorage.setItem("panoon.recent-projects.v1", JSON.stringify([
      { path: selectedPath, name: "selected-project", openedAt: Date.now() },
      { path: previousPath, name: "previous-project", openedAt: Date.now() },
      { path: missingPath, name: "missing-project", openedAt: Date.now() },
    ]));
  }, { previousPath: previous.workspaceDir, selectedPath: selected.workspaceDir, missingPath: join(output, "missing-project"), controllerPort, proxyPort });
  for (const [name, page] of [["start", start], ["main", main]]) {
    page.on("pageerror", error => errors.push({ window: name, message: error.message, stack: error.stack }));
    await page.reload({ waitUntil: "load" });
    await page.waitForFunction(() => document.getElementById("root")?.childElementCount > 0, null, { timeout: 15000 });
    await page.waitForFunction(() => Array.from(document.images).every(image => image.complete && image.naturalWidth > 0), null, { timeout: 15000 });
    windows.push({ name, url: page.url(), text: await page.locator("body").innerText() });
    await page.screenshot({ path: join(output, `${name}.png`) });
  }
  assert.deepEqual(errors, [], "窗口启动出现 JavaScript 异常");
  await main.evaluate(() => window.__TAURI_INTERNALS__.invoke("append_frontend_log_events", { events: [] }));
  assert.equal(await main.evaluate(() => window.__TAURI_INTERNALS__.invoke("get_launch_selection")), null);
  assert.equal((await readRuntimeEvents()).filter(event => event.event === "operation.started" && event.data.action === "session_open").length, 0,
    "选择项目之前触发了项目读取");
  checks.savedProjectWaitsForSelection = true;
  assert.equal(await start.locator(".start-world-button").count(), 0, "启动入口不再需要展开");
  assert.deepEqual(await start.evaluate(() => ({ width: innerWidth, height: innerHeight })), { width: 900, height: 600 });
  assert.equal(await start.locator(".start-entry").isVisible(), true, "项目入口没有显示");
  assert.equal(await start.locator(".start-recent-toggle").getAttribute("aria-expanded"), "false", "最近项目默认未收起");
  assert.equal(await start.locator(".start-recent-item").count(), 0, "默认仍挂载历史列表");
  await start.screenshot({ path: join(output, "start-projects.png") });
  appVersion = await main.evaluate(() => window.__TAURI_INTERNALS__.invoke("get_app_version"));
  const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const buildInfo = process.env.PANOON_DESKTOP_EXPECTED_BUILD_ID
    ? { buildId: process.env.PANOON_DESKTOP_EXPECTED_BUILD_ID }
    : JSON.parse(await readFile(join(root, "build/build-info.json"), "utf8"));
  assert.equal(appVersion.version, packageJson.version);
  assert.equal(appVersion.buildId, buildInfo.buildId, "应用与前端的构建标识不同");
  // Validate the frontend actually embedded in this executable. The shared
  // build-info file can belong to a later build while testing a portable copy.
  const debuggerSession = await main.context().newCDPSession(main);
  const embeddedScripts = [];
  debuggerSession.on("Debugger.scriptParsed", (script) => embeddedScripts.push(script));
  await debuggerSession.send("Debugger.enable");
  let matchingFrontend = false;
  try {
    for (const script of embeddedScripts.filter((script) => script.url.includes("/assets/"))) {
      const { scriptSource } = await debuggerSession.send("Debugger.getScriptSource", { scriptId: script.scriptId });
      if (scriptSource.includes(JSON.stringify(buildInfo.buildId))) { matchingFrontend = true; break; }
    }
  } finally { await debuggerSession.detach(); }
  assert(matchingFrontend, "实际嵌入的前端必须与桌面构建标识一致");
  checks.embeddedFrontendBuildId = buildInfo.buildId;
  const blockerId = randomUUID();
  const blocker = main.evaluate(({ path, operationId }) => window.__TAURI_INTERNALS__.invoke("metadata_request", {
    request: { action: "session_open", workspaceDir: path, operationId },
  }), { path: previous.workspaceDir, operationId: blockerId });
  await start.waitForFunction(async operationId => {
    const progress = await window.__TAURI_INTERNALS__.invoke("metadata_progress");
    return progress.operationId === operationId && progress.stage === "opening_project";
  }, blockerId, { timeout: 15000 });
  const selectionStarted = Date.now();
  await expandRecent(start);
  await start.getByRole("button", { name: /^(打开|Open) selected-project$/ }).click();
  await start.locator(".start-busy-project-name").waitFor();
  assert.equal(await start.locator(".start-busy-project-name").innerText(), "selected-project");
  assert.equal(await start.locator(".start-busy-project-path").textContent(), selected.workspaceDir);
  assert.equal(await start.locator(".start-window-content").evaluate(element => element.hasAttribute("inert")), true);
  await start.screenshot({ path: join(output, "start-project-loading.png") });
  checks.busyPreservesSelectedProject = true;
  await blocker;
  await main.locator(".app-shell").waitFor();
  await main.waitForFunction(path => document.querySelector(".session-project-overview")?.getAttribute("data-project-path") === path
    && !document.querySelector(".session-project-loading"), selected.workspaceDir, { timeout: 60000 });
  checks.queuedSelectionDurationMs = Date.now() - selectionStarted;
  const firstSelection = await main.evaluate(() => window.__TAURI_INTERNALS__.invoke("get_launch_selection"));
  assert.equal(firstSelection.projectDir, selected.workspaceDir);
  assert.ok(firstSelection.selectionId);
  await main.evaluate(() => window.__TAURI_INTERNALS__.invoke("append_frontend_log_events", { events: [] }));
  const selectedEvents = await readRuntimeEvents();
  assert.equal(selectedEvents.filter(event => event.component === "desktop" && event.event === "operation.started" && event.data.action === "session_open").length, 2,
    "等待中的项目选择没有按预期完成一次读取");
  assert.equal(selectedEvents.filter(event => event.error?.message === "已有元信息任务正在运行").length, 0,
    "等待项目读取时生成了任务占用错误");
  assert.equal(selectedEvents.filter(event => event.component === "frontend" && event.event === "operation.started"
    && event.context.windowId === "start" && event.data.action === "metadata_request").length, 1,
    "启动窗口重复提交了项目读取请求");
  checks.queuedSelectionUsesOneRequest = true;
  checks.busyErrorCount = 0;
  const staged = await main.evaluate(path => window.__TAURI_INTERNALS__.invoke("take_project_workspace", { path }), selected.workspaceDir);
  assert.equal(staged, null, "主窗口没有接收已经读取的项目数据");
  await main.reload({ waitUntil: "load" });
  await main.waitForFunction(path => document.querySelector(".session-project-overview")?.getAttribute("data-project-path") === path
    && !document.querySelector(".session-project-loading"), selected.workspaceDir, { timeout: 60000 });
  checks.mainReloadKeepsSelection = true;
  const mcpStatus = await main.evaluate(() => window.__TAURI_INTERNALS__.invoke("get_mcp_integration_status"));
  assert.equal(mcpStatus.ready, true, JSON.stringify(mcpStatus));
  assert.deepEqual(mcpStatus.missing, []);
  assert.equal(mcpStatus.command, executable);
  assert.deepEqual(mcpStatus.args, ["mcp"]);
  assert.deepEqual([...mcpStatus.tools].sort(), EXPECTED_TOOLS);
  checks.mcpRealWebviewInvoke = mcpStatus;
  await main.locator('[data-slot="sidebar-menu-button"]').filter({ hasText: /^Agent$/ }).click();
  await main.locator("#agent-draft").waitFor();
  await main.getByRole("button", { name: /^(会话选项|Conversation options)$/ }).click();
  await main.locator("[data-agent-actions]").getByRole("button", { name: /^(MCP 接入|MCP connection)$/ }).click();
  await main.getByText(/^(内置资源就绪|Bundled resources ready)$/).waitFor();
  const refreshMcp = main.locator(".ai-integration-workbench").getByRole("button", { name: /^(刷新|Refresh)$/ });
  await refreshMcp.click();
  await main.getByText(/^(内置资源就绪|Bundled resources ready)$/).waitFor();
  assert(!/not allowed|Command not found/.test(await main.locator(".ai-integration-workbench").innerText()));
  await main.getByRole("button", { name: /^(配置与帮助|Setup and help)$/ }).click();
  const configuration = main.locator("#mcp-client-configuration");
  assert.equal(JSON.parse(await configuration.inputValue()).mcpServers.panoone.command, executable);
  const format = main.locator("#mcp-configuration-format");
  await selectItem(main, format, "Codex");
  assert((await configuration.inputValue()).includes("[mcp_servers.panoone]"));
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {origin: new URL(main.url()).origin});
  await main.getByRole("button", {name:/^(复制配置|Copy configuration)$/}).click();
  await main.locator("[data-mcp-details]").getByText(/^(已复制|Copied)$/).waitFor();
  assert.equal((await main.evaluate(() => navigator.clipboard.readText())).replaceAll("\r\n","\n"), await configuration.inputValue());
  await format.click();
  await main.getByRole("listbox").waitFor();
  await main.screenshot({path:join(output,"ai-integration-select.png"),animations:"disabled"});
  await main.keyboard.press("Escape");
  checks.mcpRefreshFormatAndRealClipboard = true;
  // The progress line is an accessible description, separate from the menu label.
  await main.getByRole("button", { name: /^(元信息采集|Collect metadata)$/ }).click();
  const resources = JSON.parse(await readFile(join(root, "src-tauri/tauri.conf.json"), "utf8")).bundle.resources;
  if (resources["../plugins/panoone.gsv"]) {
    const outdoorOnly = main.getByLabel(/仅包含室外影像|Outdoor images only/);
    const collectionMode = main.getByLabel(/采集模式|Collection mode/);
    await selectItem(main,collectionMode,/精确采集|Sample point collection/);
    await outdoorOnly.waitFor();
    await outdoorOnly.click({ trial: true });
    assert.equal(await outdoorOnly.isChecked(), true, "室外影像筛选默认状态不正确");
    await outdoorOnly.uncheck();
    await selectItem(main,collectionMode,/瓦片采集|Tile collection/);
    assert.equal(await outdoorOnly.count(), 0, "室外影像选项的采集模式不正确");
    await selectItem(main,collectionMode,/精确采集|Sample point collection/);
    assert.equal(await outdoorOnly.isChecked(), false, "切换采集模式时没有保留室外影像设置");
    const sampleOptions = main.locator(".session-sample-options");
    assert.equal(await sampleOptions.getByLabel(/包含历史影像|Include historical images/).count(), 1);
    assert.equal(await sampleOptions.getByLabel(/包含邻接影像|Include adjacent images/).count(), 1);
    await main.screenshot({ path: join(output, "outdoor-sample-options.png") });
    await outdoorOnly.check();
    await selectItem(main,collectionMode,/瓦片采集|Tile collection/);
    await selectItem(main,collectionMode,/精确采集|Sample point collection/);
    assert.equal(await outdoorOnly.isChecked(), true, "返回精确采集时没有保留室外影像设置");
    checks.outdoorOnlyDefaultAndModeSwitch = true;
  } else {
    // A fresh desktop installation offers Mapillary until GSV is installed.
    const source = main.locator("#area-source");
    await source.waitFor();
    await source.click();
    await main.getByRole("option", { name: /Mapillary/ }).waitFor();
    assert.equal(await main.getByRole("option", { name: /Google Street View/ }).count(), 0);
    await main.getByRole("option", { name: /Mapillary/ }).click();
    await main.locator("[data-mapillary-credential]:visible").waitFor();
    checks.mapillaryOnlyInstall = true;
  }
  await main.screenshot({ path: join(output, "main-workspace.png") });
  await returnToStart(main, start);
  await start.getByRole("button", { name: /^(打开|Open) selected-project$/ }).click();
  await main.waitForFunction(async selectionId => {
    const selection = await window.__TAURI_INTERNALS__.invoke("get_launch_selection");
    return selection.selectionId !== selectionId;
  }, firstSelection.selectionId, { timeout: 30000 });
  await returnToStart(main, start);
  checks.sameProjectSelectionUsesOneRead = true;
  await start.getByRole("button", { name: /^(打开|Open) missing-project$/ }).click();
  const failureAlert = start.locator("#start-project-error");
  await failureAlert.waitFor({ timeout: 30000 });
  await start.locator("#start-project-error:focus").waitFor();
  assert.match(await failureAlert.innerText(), /找不到项目文件夹|Project folder not found/);
  assert.equal(await failureAlert.evaluate(element => document.activeElement === element), true, "错误提示没有接收键盘焦点");
  await start.screenshot({ path: join(output, "start-project-error.png") });
  await failureAlert.getByRole("button", { name: /重试|Retry/ }).click();
  await failureAlert.waitFor({ timeout: 30000 });
  await failureAlert.getByRole("button", { name: /关闭提示|Dismiss/ }).click();
  await failureAlert.waitFor({ state: "detached" });
  await assert.rejects(access(join(output, "missing-project")));
  checks.missingProjectRetryAndDismiss = true;
  checks.missingProjectShowsError = true;
  // Wait for the asynchronous incident writer before requesting normal shutdown.
  await start.waitForFunction(async () => {
    const reports = await window.__TAURI_INTERNALS__.invoke("list_diagnostics_reports");
    return reports.total > 0;
  }, null, { polling: 200, timeout: 30000 });
  const status = await main.evaluate(() => window.__TAURI_INTERNALS__.invoke("get_logging_status"));
  await writeFile(join(output, "logging-status.json"), JSON.stringify(status, null, 2));
  assert.equal(status.failure, null, "运行日志写入失败");
  assert.ok(status.lastPersistedSequence > 0, "运行日志尚未保存");
  assert.deepEqual(errors, [], "窗口操作出现 JavaScript 异常");
  await requestDesktopClose(start, "start");
  const exitCode = await Promise.race([exited, delay(15000).then(() => { throw new Error("应用关闭等待超时"); })]);
  assert.equal(exitCode, 0, "应用关闭异常");
  const diagnosticsRoot = join(output, "diagnostics");
  const finalEvents = await readRuntimeEvents();
  for (const value of finalEvents) {
    if (value.component === "frontend") frontendEvents.push({ event: value.event, context: value.context, data: value.data, error: value.error });
    if (value.data.action === "session_open") metadataEvents.push({ component: value.component, event: value.event, context: value.context, data: value.data });
  }
  console.info("Desktop startup checks", {
    opened: metadataEvents.filter(event => event.component === "desktop" && event.event === "operation.started").length,
    finished: metadataEvents.filter(event => event.component === "desktop" && event.event === "operation.finished").length,
    received: frontendEvents.filter(event => event.event === "operation.started" && event.data.action === "take_project_workspace").length,
  });
  for (const component of ["metadata", "controller"]) {
    const launches = finalEvents.filter(event => event.component === component && event.event === "application.started");
    assert.ok(launches.length > 0, `${component} 没有保存启动日志`);
    for (const launch of launches) assert.equal(launch.data.version, appVersion.version, `${component} 的版本与应用版本不一致`);
  }
  checks.componentVersionsMatch = true;
  assert.equal(metadataEvents.filter(event => event.component === "desktop" && event.event === "operation.started").length, 6,
    "主窗口重新加载时没有按预期读取一次项目");
  assert.equal(metadataEvents.filter(event => event.component === "desktop" && event.event === "operation.finished").length, 4,
    "有效项目读取没有全部完成");
  assert.equal(frontendEvents.filter(event => event.event === "operation.started" && event.data.action === "take_project_workspace").length, 3,
    "主窗口没有接收每次选择对应的项目数据");
  assert.equal(frontendEvents.filter(event => event.error?.message === "已有元信息任务正在运行").length, 0);
  const reports = await readdir(join(diagnosticsRoot, "reports"));
  let missingProjectReports = 0;
  for (const file of reports.filter(file => file.endsWith(".json"))) {
    const report = JSON.parse(await readFile(join(diagnosticsRoot, "reports", file), "utf8"));
    assert.notEqual(report.bundle.incident?.originalError?.message, "已有元信息任务正在运行", "等待项目读取时生成了错误诊断报告");
    if (report.bundle.incident?.originalError?.message?.includes("项目文件夹不存在")) missingProjectReports += 1;
  }
  assert.ok(missingProjectReports > 0, "项目读取失败没有生成诊断报告");
  checks.missingProjectReports = missingProjectReports;
  for (const windowId of ["start", "main"]) {
    const startup = frontendEvents.find(event => event.event === "application.started" && event.context.windowId === windowId);
    assert.ok(startup, `${windowId} 没有保存启动日志`);
    assert.equal(startup.data.buildId, appVersion.buildId, `${windowId} 的前端构建标识不同`);
  }
  assert.equal(frontendEvents.filter(event => event.event === "operation.started" && event.data.action === "reveal_start_window").length, 0, "直接入口不应调用旧展开流程");
  completed = true;
} catch (error) {
  errors.push({ phase: "verification", message: error.message });
  throw error;
} finally {
  if (browser) await browser.close();
  if (child.exitCode === null) child.kill();
  await exited;
  await writeFile(join(output, "stdout.log"), Buffer.concat(stdout));
  await writeFile(join(output, "stderr.log"), Buffer.concat(stderr));
  await writeFile(join(output, "verification.json"), JSON.stringify({ completed, executable, appVersion,
    sha256: createHash("sha256").update(await readFile(executable)).digest("hex"), windows, errors, frontendEvents, metadataEvents, checks,
    generatedAt: new Date().toISOString() }, null, 2));
  process.stdout.write(`桌面启动检查记录：${output}\n`);
}
