// Run with the locally built headless app and test-fixtures Worker.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { gsvRoutes, panorama } from "../fixtures/cassettes/gsv.mjs";
import { startFixtureServer } from "../fixtures/fixture-server.mjs";
import { listenOnFetchablePort } from "../../service-runtime/listen-support.mjs";
import { createMetadataManager } from "../../service-runtime/metadata/manager.js";
import { createServer } from "../../service-runtime/server.js";

const appBinary = process.env.PANOON_WEB_TEST_BIN;
const workerBinary = process.env.PANOONE_P4_WORKER;
const executablePath = process.env.PANOON_BROWSER_PATH || [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
assert(appBinary && existsSync(appBinary), "Set PANOON_WEB_TEST_BIN to a locally built headless app");
assert(workerBinary && existsSync(workerBinary), "Set PANOONE_P4_WORKER to a local test-fixtures Worker");
assert(executablePath, "Use an installed Chromium browser");
assert(process.env.PANOON_MAPILLARY_PYTHON, "Set PANOON_MAPILLARY_PYTHON to the project Python runtime");

async function until(check) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  throw new Error("Timed out waiting for the Web acquisition fixture");
}

const root = await mkdtemp(join(tmpdir(), "panoon-web-acquisition-"));
const record = panorama("WebAcquisitionFixture0");
const fixture = await startFixtureServer({ routes: gsvRoutes([record]) });
process.env.PANOONE_TEST_FIXTURE_ORIGIN = fixture.origin;
const kernelDir = join(root, "kernel");
const controller = createServer({
  kernelDir, configDir: join(root, "config"), pluginsDir: join(root, "plugins"),
  workerBinaryPath: workerBinary, nodeP4Host: "127.0.0.1", nodeP4RelayBase: "",
  areaJobStateFile: join(root, "area.json"), distributedStateFile: join(root, "distributed.json"),
});
const controllerPort = await listenOnFetchablePort(controller);
const reservation = createHttpServer();
const webPort = await listenOnFetchablePort(reservation);
await new Promise((done) => reservation.close(done));
const base = `http://127.0.0.1:${webPort}`;
let app, worker, browser, appExit, workerExit;

try {
  const metadata = createMetadataManager();
  let project;
  try {
    const input = join(root, "input.json");
    await writeFile(input, JSON.stringify([{
      id: record.id, panoid: record.id, lat: record.lat, lon: record.lon, heading: record.rawHeading,
    }]));
    const imported = metadata.submit("session_import", { parentDir: root, name: "Web Fixture Project", provider: "google", inputPaths: [input] });
    project = await metadata.result(imported.jobId);
    assert(project.workspaceDir);
  } finally {
    await metadata.shutdown();
  }
  const env = { ...process.env, PANOONE_KERNEL_DIR: kernelDir };
  app = spawn(appBinary, ["--bind", "127.0.0.1", "--port", String(webPort), "--dist-dir", resolve("dist")], {
    env: { ...env, MAPILLARY_ACCESS_TOKEN: "web-status-only-fixture" }, windowsHide: true,
  });
  appExit = once(app, "close");
  let startup = "";
  app.stdout.setEncoding("utf8").on("data", (chunk) => { startup += chunk; });
  app.stderr.resume();
  const accessToken = await until(() => {
    assert.equal(app.exitCode, null, "The Web launcher exited during startup");
    return /Web 访问 Token：([a-f0-9]{64})/.exec(startup)?.[1];
  });
  const bridge = `${base}/api/invoke`;
  assert.equal((await fetch(bridge, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cmd: "get_app_version" }),
  })).status, 401);

  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["clipboard-read", "clipboard-write"] });
  await context.route("**/*", (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await context.addInitScript((port) => {
    localStorage.setItem("panoon.language.v1", JSON.stringify("zh"));
    localStorage.setItem("panoon.workerSetup.v1", JSON.stringify({ controllerPort: port }));
  }, controllerPort);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(base);
  await page.getByRole("dialog").getByLabel("诊断访问 Token", { exact: true }).fill(accessToken);
  await page.getByRole("button", { name: "建立连接", exact: true }).click();
  await page.getByRole("button", { name: "打开项目", exact: true }).click();
  const credentialStatus = await context.request.post(bridge, { data: { cmd: "get_mapillary_credential_status" } });
  assert.deepEqual(await credentialStatus.json(), { value: "present" });
  const oldCredentialRead = await context.request.post(bridge, { data: { cmd: "load_mapillary_token" } });
  assert.equal(oldCredentialRead.ok(), false);
  assert.doesNotMatch(await oldCredentialRead.text(), /web-status-only-fixture/);
  await page.getByRole("dialog").getByRole("textbox").fill(project.workspaceDir);
  await page.getByRole("dialog").getByRole("button", { name: "确定", exact: true }).click();
  await page.getByRole("button", { name: "影像下载", exact: true }).click();
  await page.getByText("保存到服务器", { exact: true }).waitFor();

  const kernel = async (method, path) => {
    const response = await context.request.post(bridge, { data: { cmd: "kernel_request", args: { controllerPort, method, path } } });
    assert(response.ok(), `Web command failed with HTTP ${response.status()}`);
    const { value } = await response.json();
    assert.equal(value.status, 200);
    return value.body;
  };

  async function download(name, choice, mode) {
    await page.getByLabel("下载任务名称").fill(name);
    await page.locator(".session-download-form").getByRole("radio", { name: new RegExp(`^${choice}`) }).click();
    const [submission] = await Promise.all([
      page.waitForResponse((response) => {
        if (response.url() !== bridge) return false;
        const payload = response.request().postDataJSON();
        return payload?.cmd === "kernel_request" && payload.args?.path?.endsWith("/acquisitions");
      }),
      page.locator(".session-download-form").getByRole("button", { name: "开始下载", exact: true }).click(),
    ]);
    const { body } = submission.request().postDataJSON().args;
    assert.equal(body.execution.mode, mode);
    const { value } = await submission.json();
    assert.equal(value.status, 202);
    const task = await until(async () => {
      const snapshot = await kernel("GET", `/v2/tasks/${value.body.id}`);
      assert.notEqual(snapshot.state, "failed", snapshot.error?.message);
      return snapshot.state === "completed" && snapshot;
    });
    const files = await readdir(body.output.directory);
    assert(files.some((filename) => /\.jpe?g$/i.test(filename)), "The acquisition should write an image");
    assert((await readFile(task.result.manifestPath, "utf8")).includes(record.id));
    const history = page.locator(".session-step").filter({ hasText: name });
    await history.getByText("已完成", { exact: true }).waitFor();
    await history.getByRole("button", { name: "复制服务器路径" }).click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), body.output.directory);
    return task;
  }

  await download("Web local fixture", "自动", "local");
  const pairing = await kernel("POST", "/v2/nodes/pairing/open");
  worker = spawn(workerBinary, ["run-p4", pairing.joinUrl, "web-fixture-worker"], { env, windowsHide: true });
  workerExit = once(worker, "close");
  worker.stdout.resume();
  worker.stderr.resume();
  worker.stdin.end(JSON.stringify({ code: pairing.code, nodeName: "Web fixture Worker", concurrency: 1, network: { mode: "direct" } }));
  await until(async () => (await kernel("GET", "/v2/nodes/executors")).executors.some(({ nodeId }) => nodeId === "web-fixture-worker"));
  await kernel("POST", "/v2/nodes/pairing/close");
  await download("Web P4 fixture", "远程执行器", "p4");
  assert.deepEqual(fixture.misses, []);
  assert.deepEqual(pageErrors, []);
  console.log("Web project acquisition passed with local and P4 execution");
} finally {
  await browser?.close();
  worker?.kill();
  app?.kill();
  await Promise.all([workerExit, appExit]);
  await controller.shutdownAcquisitionJobs();
  await controller.shutdownPlugins();
  controller.closeAllConnections();
  await new Promise((done) => controller.close(done));
  await fixture.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
