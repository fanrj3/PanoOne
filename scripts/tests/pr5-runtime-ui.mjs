import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { reserveFetchablePort } from "../../service-runtime/listen-support.mjs";

assert.equal(process.platform, "win32");
const root = resolve(".integration/runtime-logging", `pr5-ui-${randomUUID()}`);
const diagnostics = join(root, "diagnostics");
await mkdir(root, { recursive: true });
const port = await reserveFetchablePort(createServer);
const child = spawn(resolve(process.argv[2] ?? "src-tauri/target/debug/panoon.exe"), ["--bind", "127.0.0.1", "--port", String(port),
  "--dist-dir", resolve(".integration/runtime-logging/ui-dist")], {
  windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, PANOON_DIAGNOSTICS_DIR: diagnostics, PANOON_RUNTIME_STATE_DIR: join(root, "runtime") },
});
let stdout = "";
let stderr = "";
child.stdout.on("data", chunk => { stdout += chunk; });
child.stderr.on("data", chunk => { stderr += chunk; });
const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
const powershell = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
async function permissions(action) {
  const permissionChild = spawn(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
    resolve("scripts/tests/runtime-directory-access.ps1"), "-Directory", join(diagnostics, "reports"), "-Action", action],
  { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  let error = "";
  permissionChild.stderr.on("data", chunk => { error += chunk; });
  const code = await new Promise((resolve, reject) => { permissionChild.once("error", reject); permissionChild.once("close", resolve); });
  assert.equal(code, 0, error);
}
let browser;
let preview;
let restricted = false;
const checks = {};
try {
  const deadline = Date.now() + 30000;
  while (!/Web 访问 Token[：:]\s*[^\r\n]+\r?\n/.test(stdout)) {
    assert.equal(child.exitCode, null, stderr);
    assert.ok(Date.now() < deadline, "Web 服务启动超时");
    await delay(100);
  }
  const token = stdout.match(/Web 访问 Token[：:]\s*([^\r\n]+)/)?.[1];
  assert.ok(token);
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}`);
  await page.locator("input[type=password]").fill(token);
  await page.getByRole("button", { name: "建立连接", exact: true }).click();
  await page.getByRole("button", { name: "执行普通状态命令" }).waitFor();
  await page.waitForFunction(() => document.querySelector('[data-testid="probe-failure"]')?.textContent === "");
  await permissions("deny-list");
  restricted = true;
  await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="probe-failure"]')?.textContent), null, { timeout: 20000 });
  assert.equal(await page.getByTestId("logging-failure").textContent(), "");
  await page.getByRole("button", { name: "执行普通状态命令" }).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="ordinary-command"]')?.textContent === "false");
  assert.equal(child.exitCode, null);
  checks.probeFailureAllowsOrdinaryCommand = true;
  await permissions("restore");
  restricted = false;
  await page.waitForFunction(() => document.querySelector('[data-testid="probe-failure"]')?.textContent === "", null, { timeout: 20000 });
  assert.equal(await page.getByTestId("logging-failure").textContent(), "");
  checks.recoveredWithoutReload = true;
  await page.screenshot({ path: join(root, "recovered.png"), fullPage: true });
  const previewPort = await reserveFetchablePort(createServer);
  preview = spawn(process.execPath, [resolve("node_modules/vite/bin/vite.js"), "preview", "--config",
    resolve("scripts/tests/runtime-ui/vite.config.ts"), "--host", "127.0.0.1", "--port", String(previewPort), "--strictPort"],
  { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  preview.stderr.on("data", chunk => { stderr += chunk; });
  const previewUrl = `http://127.0.0.1:${previewPort}`;
  const previewDeadline = Date.now() + 15000;
  for (;;) {
    assert.equal(preview.exitCode, null, stderr);
    try { if ((await fetch(previewUrl)).ok) break; }
    catch (error) { if (error.cause?.code !== "ECONNREFUSED") throw error; }
    assert.ok(Date.now() < previewDeadline, "浏览器预览服务启动超时");
    await delay(100);
  }
  const plainPage = await browser.newPage();
  await plainPage.goto(previewUrl);
  const downloading = plainPage.waitForEvent("download");
  await plainPage.getByRole("button", { name: "导出诊断文件", exact: true }).click();
  const download = await downloading;
  const reportPath = join(root, "browser-report.json");
  await download.saveAs(reportPath);
  const report = JSON.parse(await readFile(reportPath, "utf8"));
  assert.equal(report.bundle.schemaVersion, 2);
  assert.equal(report.bundle.app.version, "0.6.0");
  assert.equal(report.bundle.collection.scope, "frontend");
  assert.ok(report.bundle.events.some(event => event.component === "frontend"));
  checks.browserDiagnosticsDownload = true;
  await writeFile(join(root, "verification.json"), JSON.stringify({ completed: true, passed: true, checks }, null, 2));
  process.stdout.write(JSON.stringify({ directory: root, checks }) + "\n");
} finally {
  if (restricted) await permissions("restore");
  if (browser) await browser.close();
  if (preview && preview.exitCode === null) {
    const previewExited = new Promise(resolve => preview.once("close", resolve));
    preview.kill();
    await previewExited;
  }
  if (child.exitCode === null) { child.kill(); await exited; }
  await writeFile(join(root, "stderr.log"), stderr);
}
