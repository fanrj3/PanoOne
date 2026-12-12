import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { acceptDesktopClose } from "./desktop-close-helper.mjs";

assert.equal(process.platform, "win32", "This check requires Windows WebView2.");
assert.ok(process.argv[2], "Usage: node scripts/tests/metadata-bundled.desktop.mjs ABSOLUTE_PREVIEW_EXE");
assert.ok(isAbsolute(process.argv[2]), "Pass an absolute portable preview executable path.");
const executable = resolve(process.argv[2]);
await access(executable);
const root = fileURLToPath(new URL("../../", import.meta.url));
const output = join(root, ".integration/metadata-bundled-desktop", randomUUID());
const projectParent = join(output, "项目父目录 with spaces");
const projectName = "研究项目 中文 空格";
await mkdir(projectParent, { recursive: true });

async function freePort() {
  const server = createServer();
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  const port = server.address().port;
  await new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
  return port;
}

const port = await freePort();
const controllerPort = await freePort();
const proxyPort = await freePort();
const environment = { ...process.env };
const removedRuntimeOverrides = [];
for (const key of Object.keys(environment)) {
  if (["PANOON_MAPILLARY_RUNTIME", "PANOON_MAPILLARY_PYTHON"].includes(key.toUpperCase())) {
    removedRuntimeOverrides.push(key);
    delete environment[key];
  }
}
Object.assign(environment, {
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  WEBVIEW2_USER_DATA_FOLDER: join(output, "webview"),
  PANOON_WEBVIEW_DATA_DIR: join(output, "webview"),
  PANOON_DIAGNOSTICS_DIR: join(output, "diagnostics"),
  PANOON_RUNTIME_STATE_DIR: join(output, "runtime"),
  PANOON_AGENT_HISTORY_DIR: join(output, "history"),
  PANOON_AREA_JOB_STATE_FILE: join(output, "area-queue.json"),
});
// Inherit the normal Windows temporary directory. Moving TEMP/TMP into the
// workspace would conceal the integrity-label regression this check targets.
assert.equal(environment.TEMP, process.env.TEMP);
assert.equal(environment.TMP, process.env.TMP);

const checks = {
  temporaryEnvironment: { unchanged: true, TEMP: environment.TEMP, TMP: environment.TMP },
  removedRuntimeOverrides,
};
const stdout = [], stderr = [], errors = [];
let browser, main, start, spawnError, finishedExit;
let completed = false;
const child = spawn(executable, [], {
  cwd: dirname(executable), windowsHide: true,
  env: environment, stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.on("data", data => stdout.push(data));
child.stderr.on("data", data => stderr.push(data));
child.once("error", error => { spawnError = error; });
const exited = new Promise(done => child.once("close", (code, signal) => {
  finishedExit = { code, signal };
  done(finishedExit);
}));

async function waitForDebugger() {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    assert.equal(finishedExit, undefined, "The preview exited before initializing WebView2.");
    const ready = await new Promise(done => {
      const socket = connect({ host: "127.0.0.1", port });
      socket.once("connect", () => { socket.destroy(); done(true); });
      socket.once("error", () => done(false));
    });
    if (ready) return;
    await delay(100);
  }
  throw new Error("Timed out connecting to the preview's WebView2.");
}

async function metadata(request) {
  const startedAt = Date.now();
  const operationId = randomUUID();
  let timeout;
  try {
    const result = await Promise.race([
      main.evaluate(request => window.__TAURI_INTERNALS__.invoke("metadata_request", { request }),
        { ...request, operationId }),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(`${request.action} timed out`)), 60000); }),
    ]);
    return { result, operationId, durationMs: Date.now() - startedAt };
  } finally { clearTimeout(timeout); }
}

async function readRuntimeEvents() {
  const directory = join(output, "diagnostics", "runs");
  const files = (await readdir(directory, { recursive: true })).filter(file => file.endsWith("events.jsonl"));
  const events = [];
  for (const file of files) {
    const lines = (await readFile(join(directory, file), "utf8")).trimEnd().split(/\r?\n/);
    for (const line of lines) if (line.trim()) events.push(JSON.parse(line));
  }
  return events;
}

function normalizedWindowsPath(path) {
  // Diagnostic logs redact the user-profile prefix before persistence.
  return resolve(path.replace(/^<USER_HOME>(?=[\\/]|$)/, homedir()).replace(/^\\\\\?\\/, "")).toLowerCase();
}

async function closeOwnPreview() {
  if (finishedExit) return finishedExit;
  if (main && !main.isClosed()) {
    try {
      await main.evaluate(() => {
        void window.__TAURI_INTERNALS__.invoke("plugin:window|close", { label: "main" });
      });
    } catch (error) {
      if (!/closed|destroyed|disconnect/i.test(String(error))) throw error;
    }
    if (!main.isClosed()) await acceptDesktopClose(main);
  }
  let timeout;
  try {
    return await Promise.race([exited, new Promise(done => { timeout = setTimeout(() => done(null), 15000); })]);
  } finally { clearTimeout(timeout); }
}

try {
  await waitForDebugger();
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const context = browser.contexts()[0];
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const pages = context.pages().filter(page => page.url().includes("tauri.localhost"));
    start = pages.find(page => new URL(page.url()).searchParams.get("window") === "start");
    main = pages.find(page => !new URL(page.url()).searchParams.has("window"));
    if (start && main) break;
    await delay(100);
  }
  assert.ok(start, "The preview must create a start window.");
  assert.ok(main, "The preview must create a main window.");
  for (const [name, page] of [["start", start], ["main", main]]) {
    page.on("pageerror", error => errors.push({ window: name, message: error.message }));
    await page.waitForFunction(() => Boolean(window.__TAURI_INTERNALS__));
  }
  await start.evaluate(({ controllerPort, proxyPort }) => {
    localStorage.setItem("panoon.language.v1", JSON.stringify("zh"));
    localStorage.setItem("panoon.workerSetup.v1", JSON.stringify({
      controllerPort, proxyPort, controllerUrl: `http://127.0.0.1:${controllerPort}`,
    }));
  }, { controllerPort, proxyPort });
  for (const page of [start, main]) await page.reload({ waitUntil: "load" });
  checks.appVersion = await main.evaluate(() => window.__TAURI_INTERNALS__.invoke("get_app_version"));

  const created = await metadata({ action: "session_create", parentDir: projectParent, name: projectName, kind: "project" });
  const workspaceDir = created.result.workspaceDir;
  assert.equal(normalizedWindowsPath(workspaceDir), normalizedWindowsPath(join(projectParent, projectName)));
  assert.equal(created.result.manifest.name, projectName);
  assert.ok(created.result.manifest.id);
  checks.create = { workspaceDir, id: created.result.manifest.id, operationId: created.operationId, durationMs: created.durationMs };
  await access(join(workspaceDir, "session.json"));

  const opened = await metadata({ action: "session_open", workspaceDir, operationModules: [] });
  assert.equal(opened.result.manifest.id, created.result.manifest.id);
  assert.equal(normalizedWindowsPath(opened.result.workspaceDir), normalizedWindowsPath(workspaceDir));
  checks.directoryReopen = { id: opened.result.manifest.id, operationId: opened.operationId, durationMs: opened.durationMs };

  const projectFile = join(workspaceDir, "project.pano");
  const projectManifest = JSON.parse(await readFile(projectFile, "utf8"));
  assert.equal(projectManifest.kind, "pano-project");
  assert.equal(projectManifest.name, projectName);
  // StartWindow maps the chosen .pano file to its parent directory before
  // invoking session_open. Test that real UI contract, not a new file API.
  const fromFile = await metadata({ action: "session_open", workspaceDir: dirname(projectFile), operationModules: [] });
  assert.equal(fromFile.result.manifest.id, created.result.manifest.id);
  checks.projectFileReopen = { projectFile, semantics: "project.pano -> parent directory -> session_open", id: fromFile.result.manifest.id,
    operationId: fromFile.operationId, durationMs: fromFile.durationMs };

  await start.evaluate(({ path, name }) => {
    localStorage.setItem("panoon.recent-projects.v1", JSON.stringify([{ path, name, openedAt: Date.now() }]));
  }, { path: workspaceDir, name: projectName });
  await start.reload({ waitUntil: "load" });
  const recent = start.locator(".start-recent-toggle");
  await recent.waitFor();
  if (await recent.getAttribute("aria-expanded") === "false") await recent.click();
  await start.getByRole("button", { name: `打开 ${projectName}`, exact: true }).click();
  await main.locator(".app-shell").waitFor();
  await main.waitForFunction(path => document.querySelector(".session-project-overview")?.getAttribute("data-project-path") === path
    && !document.querySelector(".session-project-loading"), workspaceDir, { timeout: 60000 });
  const selection = await main.evaluate(() => window.__TAURI_INTERNALS__.invoke("get_launch_selection"));
  assert.equal(normalizedWindowsPath(selection.projectDir), normalizedWindowsPath(workspaceDir));
  assert.ok(selection.selectionId);
  checks.recentProjectOpensMain = selection;

  // The native picker is intentionally not automated here: Tauri defines its
  // IPC invoke property as non-configurable. The same StartWindow path maps a
  // selected project.pano file to its parent before the native session_open
  // above, which is covered by checks.projectFileReopen.
  checks.projectFileStartupUi = { coveredBy: "projectFileReopen", picker: "native-dialog-not-automated" };
  await main.screenshot({ path: join(output, "opened-project.png"), animations: "disabled" });
  await main.evaluate(() => window.__TAURI_INTERNALS__.invoke("append_frontend_log_events", { events: [] }));
  checks.loggingStatus = await main.evaluate(() => window.__TAURI_INTERNALS__.invoke("get_logging_status"));
  assert.equal(checks.loggingStatus.failure, null);
  assert.deepEqual(errors, [], "The preview reported JavaScript errors.");
  checks.gracefulExit = await closeOwnPreview();
  assert.deepEqual(checks.gracefulExit, { code: 0, signal: null }, "The preview must close cleanly.");

  const events = await readRuntimeEvents();
  const failedOperations = events.filter(event => event.event === "operation.failed");
  checks.failedOperations = failedOperations.map(event => ({ component: event.component, context: event.context, data: event.data, error: event.error }));
  assert.deepEqual(checks.failedOperations, [], "The project run recorded failed operations.");
  const failedSessions = events.filter(event => ["session_create", "session_open"].includes(event.data?.action)
    && (event.error || ["error", "failed", "failure"].includes(event.data?.outcome)));
  assert.deepEqual(failedSessions, [], "Project create/open recorded an error.");
  checks.sessionFailures = 0;
  const launches = events.filter(event => event.event === "process.started" && event.data?.summary?.role === "metadata");
  assert.ok(launches.length >= 4, "Expected native metadata launches for create, both direct reopens and the startup selection.");
  for (const operationId of [created.operationId, opened.operationId, fromFile.operationId]) {
    assert.ok(launches.some(event => event.context?.operationId === operationId), `Missing runtime launch for ${operationId}`);
  }
  checks.metadataLaunches = launches.map(event => event.data.summary);
  for (const launch of checks.metadataLaunches) {
    assert.equal(launch.parentPid, child.pid, "Metadata process belongs to a different desktop instance.");
    const runtimePath = normalizedWindowsPath(launch.executable);
    const packagedRelativePath = relative(normalizedWindowsPath(dirname(executable)), runtimePath);
    assert.ok(packagedRelativePath && !packagedRelativePath.startsWith("..") && !isAbsolute(packagedRelativePath),
      `Metadata runtime must be inside the preview package: ${launch.executable}`);
    // The bundled CPython (python-runtime/python/python.exe) runs the data engine.
    assert.equal(basename(runtimePath), "python.exe");
    assert.ok(/[\\/]python-runtime[\\/]python[\\/]python\.exe$/i.test(runtimePath), `Expected the bundled CPython: ${runtimePath}`);
    assert.ok(!/[\\/]src-tauri[\\/]binaries[\\/]|[\\/]build[\\/]mapillary-onedir[\\/]/i.test(runtimePath),
      "The preview unexpectedly used a source-workspace runtime.");
  }
  checks.bundledRuntimeWithSystemTemp = true;
  completed = true;
} catch (error) {
  errors.push({ phase: "verification", message: error.message, stack: error.stack });
  if (main && !main.isClosed()) {
    try { await main.screenshot({ path: join(output, "failure.png"), animations: "disabled", timeout: 5000 }); } catch { /* App may have exited. */ }
  }
  process.exitCode = 1;
} finally {
  try { if (!finishedExit) await closeOwnPreview(); } catch (error) { errors.push({ phase: "close", message: error.message }); }
  if (!finishedExit) {
    child.kill(); // Only this script's direct child; never an installed MCP service.
    await Promise.race([exited, delay(5000)]);
  }
  if (browser) { try { await browser.close(); } catch { /* Native close disconnects CDP. */ } }
  await writeFile(join(output, "stdout.log"), Buffer.concat(stdout));
  await writeFile(join(output, "stderr.log"), Buffer.concat(stderr));
  await writeFile(join(output, "verification.json"), JSON.stringify({ completed, executable, pid: child.pid,
    sha256: createHash("sha256").update(await readFile(executable)).digest("hex"), checks, errors, exit: finishedExit,
    generatedAt: new Date().toISOString() }, null, 2));
  process.stdout.write(`${completed ? "PASS" : "FAIL"}: ${join(output, "verification.json")}\n`);
  for (const error of errors) process.stderr.write(`${error.phase ?? error.window}: ${error.message}\n`);
}
