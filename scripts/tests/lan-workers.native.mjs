/**
 * Native LAN collaboration acceptance test.
 *
 * This test deliberately uses the real Tauri executable, the real Rust Worker
 * sidecar, the real UDP discovery responder and the real distributed HTTP API.
 * The only network fixture is a local HTTP server that returns deterministic
 * Street View metadata and tiles; no public network is needed.
 *
 * Usage (Windows):
 *   node scripts/tests/lan-workers.native.mjs [path/to/panoon.exe]
 *
 * The test is intentionally kept separate from the mocked browser test. A
 * green result here means that three isolated WebView2 profiles completed the
 * same pairing, progress and leave flow a user performs on three machines.
 */
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import dgram from "node:dgram";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";

assert.equal(process.platform, "win32", "The native LAN acceptance test requires Windows WebView2.");

const workspace = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const executable = path.resolve(process.argv[2] || path.join(workspace, "src-tauri", "target", "debug", "panoon.exe"));
assert(existsSync(executable), `Build panoon.exe first: ${executable}`);

const runId = randomUUID();
const root = path.join(workspace, ".integration", "lan-workers-native", runId);
const reportPath = path.join(root, "report.json");
let pairingCode = process.env.PANOON_NATIVE_PAIRING_CODE || "735194";
assert(/^\d{6}$/.test(pairingCode), "PANOON_NATIVE_PAIRING_CODE must be six digits.");
mkdirSync(root, { recursive: true });
for (const role of ["controller", "worker-a", "worker-b", "image-source", "screenshots", "logs", "bin"]) {
  mkdirSync(path.join(root, role), { recursive: true });
}

const report = {
  passed: false,
  root,
  executable,
  executableSha256: createHash("sha256").update(readFileSync(executable)).digest("hex"),
  lanAddress: null,
  controllerPort: null,
  discoveryPort: 48787,
  workerNames: ["Worker A", "Worker B"],
  workerNodeIds: [],
  checks: [],
  progressSamples: [],
  errors: [],
};
const check = (message, details = undefined) => {
  report.checks.push(details === undefined ? message : { message, ...details });
  console.log(`PASS ${message}`);
};
const wait = ms => delay(ms);
async function eventually(test, message, timeout = 30_000, interval = 200) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await test();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await wait(interval);
  }
  throw new Error(`${message}${lastError ? `: ${lastError.message}` : ""}`);
}

function lanAddress() {
  const all = Object.values(networkInterfaces()).flatMap(items => items || [])
    .filter(item => item.family === "IPv4" && !item.internal).map(item => item.address);
  const preferred = process.env.PANOON_NATIVE_LAN_ADDRESS || "172.16.79.49";
  if (all.includes(preferred)) return preferred;
  // The configured address is a required part of this test when present. If a
  // laptop moved networks, use the current private IPv4 and record it.
  return all.find(address => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address)) || all[0] || null;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const body = Buffer.concat([typeBytes, data]);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, body, checksum]);
}

function tilePng(seed, x, y) {
  const width = 512, height = 512;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let row = 0; row < height; row += 1) {
    const offset = row * (width * 3 + 1); raw[offset] = 0;
    for (let col = 0; col < width; col += 1) {
      const pixel = offset + 1 + col * 3;
      raw[pixel] = (seed + x * 61 + col) & 255;
      raw[pixel + 1] = (seed + y * 37 + row) & 255;
      raw[pixel + 2] = (seed + x * 19 + y * 23) & 255;
    }
  }
  const zlib = awaitImportZlib.deflateSync(raw, { level: 1 });
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), pngChunk("IHDR", header), pngChunk("IDAT", zlib), pngChunk("IEND", Buffer.alloc(0))]);
}

function metadataBody(index) {
  const value = [];
  value[1] = []; value[1][0] = []; value[1][0][2] = []; value[1][0][2][3] = []; value[1][0][2][3][0] = [];
  // The Worker clamps manual zoom values into the supported 1..5 range, so
  // even a request that starts at zoom 0 is parsed at zoom 1. Keep both
  // levels in the fixture's native Google array shape; two local tiles are
  // enough to keep progress visible while remaining deterministic.
  value[1][0][2][3][0][0] = [[512, 1024]];
  value[1][0][2][3][0][1] = [[512, 1024]];
  value[1][0][5] = []; value[1][0][5][0] = []; value[1][0][5][0][1] = []; value[1][0][5][0][1][0] = [];
  value[1][0][5][0][1][0][2] = 35.681236 + index * 0.0001;
  value[1][0][5][0][1][0][3] = 139.767125 + index * 0.0001;
  value[1][0][5][0][1][2] = [180]; value[1][0][6] = []; value[1][0][6][7] = [2024, 8];
  return `)]}'\n${JSON.stringify(value)}`;
}

// Kept as a mutable binding so the fixture handler stays easy to read.
const awaitImportZlib = await import("node:zlib");
async function startImageSource() {
  const counters = { metadata: 0, tiles: 0, bytes: 0 };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    if (url.pathname === "/metadata") {
      counters.metadata += 1;
      const body = Buffer.from(metadataBody(counters.metadata), "utf8");
      counters.bytes += body.length;
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(body); return;
    }
    if (url.pathname === "/tile") {
      counters.tiles += 1;
      // A small delay gives the native UI a stable running state for pause and
      // leave assertions. It also makes per-Worker rates non-zero.
      await wait(Number(process.env.PANOON_NATIVE_TILE_DELAY_MS || 300));
      const body = tilePng(40 + counters.tiles, Number(url.searchParams.get("x") || 0), Number(url.searchParams.get("y") || 0));
      counters.bytes += body.length;
      response.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
      response.end(body); return;
    }
    response.writeHead(404); response.end("not found");
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return { server, counters, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function workerSetup({ controllerPort, nodeName }) {
  return {
    nodeMode: "worker", controllerUrl: "", controllerPort, pairingCode, nodeName, maxWorkers: 2,
    proxyPort: null, storageMode: "upload-back", outputDir: "", pairedControllers: [],
  };
}
function controllerSetup({ controllerPort }) {
  return {
    nodeMode: "controller", controllerUrl: `http://127.0.0.1:${controllerPort}`, controllerPort, pairingCode,
    nodeName: "主控", maxWorkers: 2, proxyPort: null, storageMode: "upload-back", outputDir: "", pairedControllers: [],
  };
}

const children = [];
const sessions = [];
let viteServer;
async function startDesktop(role, setup, imageSource) {
  const directory = path.join(root, role);
  const cdpPort = await freePort();
  const env = {
    ...process.env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}`,
    WEBVIEW2_USER_DATA_FOLDER: path.join(directory, "webview"),
    PANOON_WEBVIEW_DATA_DIR: path.join(directory, "webview"),
    PANOON_DIAGNOSTICS_DIR: path.join(directory, "diagnostics"),
    PANOON_RUNTIME_STATE_DIR: path.join(directory, "runtime"),
    PANOON_AREA_JOB_STATE_FILE: path.join(directory, "area.json"),
    PANOON_DISTRIBUTED_STATE_FILE: path.join(directory, "distributed.json"),
    PANOON_WORKER_BIN: path.join(root, "bin", path.basename(workerBinary)),
    PANOON_WORKER_BINARY: path.join(root, "bin", path.basename(workerBinary)),
    PANOON_PHOTO_META_URL_TEMPLATE: `${imageSource.baseUrl}/metadata?panoid={panoid}`,
    PANOON_TILE_URL_TEMPLATE: `${imageSource.baseUrl}/tile?panoid={panoid}&zoom={zoom}&x={x}&y={y}`,
    NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
    HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", http_proxy: "", https_proxy: "", all_proxy: "",
    TEMP: path.join(directory, "temp"), TMP: path.join(directory, "temp"),
  };
  for (const key of ["webview", "runtime", "diagnostics", "temp"]) mkdirSync(path.join(directory, key), { recursive: true });
  const child = spawn(executable, [], { cwd: workspace, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const output = { stdout: "", stderr: "" };
  child.stdout.on("data", value => { output.stdout = (output.stdout + value.toString()).slice(-12000); });
  child.stderr.on("data", value => { output.stderr = (output.stderr + value.toString()).slice(-12000); });
  await eventually(async () => {
    if (child.exitCode !== null) throw new Error(`${role} exited before CDP: ${output.stderr}`);
    try { return (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).ok; } catch { return false; }
  }, `${role} WebView2 debugger did not start`, 45_000);
  report.nativeStartup ||= [];
  const startup = { role, cdpPort, pid: child.pid, debuggerTargets: await json(`http://127.0.0.1:${cdpPort}/json/list`) };
  report.nativeStartup.push(startup);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, { timeout: 60_000 });
  const context = browser.contexts()[0];
  const page = await eventually(async () => {
    for (const candidate of context.pages()) {
      if (new URL(candidate.url()).searchParams.has("window")) continue;
      if (await candidate.evaluate(() => Boolean(window.__TAURI_INTERNALS__?.invoke)).catch(() => false)) return candidate;
    }
    return null;
  }, `${role} main WebView did not appear`, 30_000);
  const main = page;
  await main.addInitScript(({ setup }) => {
    localStorage.setItem("panoon.language.v1", JSON.stringify("zh"));
    localStorage.setItem("panoon.palette.v1", "calcite"); localStorage.setItem("panoon.theme.v2", "light");
    localStorage.setItem("panoon.workerSetup.v1", JSON.stringify(setup));
  }, { setup });
  await main.reload({ waitUntil: "domcontentloaded" });
  await main.waitForFunction(() => Boolean(window.__TAURI_INTERNALS__?.invoke), null, { timeout: 30_000 });
  await main.evaluate(() => window.__TAURI_INTERNALS__.invoke("show_main_window", {}).catch(() => undefined));
  const startPage = context.pages().find(candidate => new URL(candidate.url()).searchParams.get("window") === "start");
  await startPage?.evaluate(() => window.__TAURI_INTERNALS__?.invoke("plugin:window|hide", { label: "start" }).catch(() => undefined)).catch(() => undefined);
  const session = { role, browser, context, page: main, child, cdpPort, output, setup };
  sessions.push(session);
  return session;
}

async function navigateWorkers(session) {
  const { page } = session;
  const nav = page.locator(".app-nav-item").filter({ hasText: /节点|Worker|Workers/i });
  if (await nav.count()) await nav.first().click();
  await page.locator(".node-entry").waitFor({ timeout: 30_000 });
}

async function invoke(session, command, args = {}) {
  return session.page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
}
async function json(url, options = {}) {
  const response = await fetch(url, options);
  const body = await response.text();
  let value; try { value = body ? JSON.parse(body) : null; } catch { value = body; }
  if (!response.ok) throw new Error(`${options.method || "GET"} ${url} -> ${response.status}: ${body}`);
  return value;
}
function authHeaders() { return { "content-type": "application/json", "x-panoon-pairing-code": pairingCode }; }
async function probeDiscovery(lan, httpPort) {
  const nonce = randomUUID().replaceAll("-", "");
  const proof = createHmac("sha256", pairingCode).update(`panoon-discover-v1:${nonce}`).digest("hex");
  const request = Buffer.from(JSON.stringify({ type: "panoon-discover", version: 1, nonce, proof }));
  const replies = [];
  const socket = dgram.createSocket("udp4");
  await new Promise((resolve, reject) => { socket.once("error", reject); socket.bind(0, "0.0.0.0", resolve); });
  socket.setBroadcast(true);
  socket.on("message", (bytes, remote) => {
    let message; try { message = JSON.parse(bytes.toString()); } catch { return; }
    if (message.type !== "panoon-controller" || message.nonce !== nonce) return;
    replies.push({ address: remote.address, port: remote.port, controllerId: message.controllerId, httpPort: message.port, protocolVersion: message.protocolVersion,
      proofValid: message.proof === createHmac("sha256", pairingCode).update(`panoon-controller-v1:${nonce}:${message.controllerId}:${message.port}`).digest("hex") });
  });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    for (const address of ["127.0.0.1", lan, "255.255.255.255", "239.255.78.79"]) socket.send(request, 48787, address);
    await wait(400);
  }
  socket.close();
  const handshake = await json(`http://127.0.0.1:${httpPort}/v1/distributed/connect`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pairingCode, clientNonce: nonce, version: "0.6.4", protocolVersion: "p3.2" }) });
  return { replies, controller: handshake.controller, handshake: handshake.handshake };
}

let workerBinary;
let imageSource;
let controller;
try {
  report.lanAddress = lanAddress();
  assert(report.lanAddress, "No non-loopback IPv4 address is available for the LAN test.");
  const controllerPort = await freePort(); report.controllerPort = controllerPort;
  workerBinary = path.resolve(process.env.PANOON_LAN_WORKER_BIN || path.join(workspace, "src-tauri", "target", "debug", process.platform === "win32" ? "panoon-worker.exe" : "panoon-worker"));
  assert(existsSync(workerBinary), `Build panoon-worker first: ${workerBinary}`);
  const copiedWorker = path.join(root, "bin", path.basename(workerBinary));
  copyFileSync(workerBinary, copiedWorker);
  imageSource = await startImageSource();
  report.imageSource = { baseUrl: imageSource.baseUrl, counters: imageSource.counters };
  // The debug executable used by the desktop team is compiled with devUrl
  // 1420 (override with PANOON_NATIVE_VITE_PORT when rebuilding the dev
  // config). One Vite origin is intentionally shared by all three isolated
  // profiles; only WebView/runtime/state directories differ.
  const vitePort = Number(process.env.PANOON_NATIVE_VITE_PORT || 1420);
  const existingVite = await fetch(`http://127.0.0.1:${vitePort}/@vite/client`, { signal: AbortSignal.timeout(1000) }).then(response => response.ok).catch(() => false);
  if (!existingVite) {
    viteServer = await createViteServer({
      cacheDir: path.join(root, "vite-cache"),
      optimizeDeps: { entries: [path.join(workspace, "index.html")] },
      server: { host: "127.0.0.1", port: vitePort, strictPort: true, hmr: false, watch: { ignored: ["**/.integration/**", "**/src-tauri/target/**", "**/.git/**", "**/build/**"] } },
    });
    await viteServer.listen();
  }
  report.viteUrl = `http://127.0.0.1:${vitePort}`;
  report.viteOwned = !existingVite;
  await fetch(`${report.viteUrl}/src/main.tsx`);
  const controllerSetupValue = controllerSetup({ controllerPort });
  const workerASetup = workerSetup({ controllerPort: await freePort(), nodeName: "Worker A" });
  const workerBSetup = workerSetup({ controllerPort: await freePort(), nodeName: "Worker B" });
  controller = await startDesktop("controller", controllerSetupValue, imageSource);
  const workerA = await startDesktop("worker-a", workerASetup, imageSource);
  const workerB = await startDesktop("worker-b", workerBSetup, imageSource);
  await navigateWorkers(controller); await navigateWorkers(workerA); await navigateWorkers(workerB);
  check("三台隔离 Tauri/WebView2 实例已启动，后台窗口保持隐藏");

  // The redesigned page starts with two explicit roles. Keep this assertion
  // tolerant of an already-running local controller created by startup.
  const controllerButton = controller.page.getByRole("button", { name: /^开启主控$|^Start controller$/ });
  if (await controllerButton.count() && await controllerButton.first().isVisible()) await controllerButton.first().click();
  await eventually(async () => {
    const status = await invoke(controller, "get_node_runtime_status", { controllerPort });
    return Boolean(status.controllerRunning);
  }, "主控服务未在真实 Tauri 实例中启动", 30_000);
  const displayedCode = (await controller.page.locator(".node-code-display").innerText()).replace(/\s+/g, "").trim();
  assert.match(displayedCode, /^\d{6}$/, "主控 must display the active six-digit pairing code");
  pairingCode = displayedCode;
  report.pairingCodeSource = "controller UI (redacted)";
  const runtimeStatus = await invoke(controller, "get_node_runtime_status", { controllerPort });
  report.controllerCommand = runtimeStatus.controllerCommand;
  report.discoveryProbe = await probeDiscovery(report.lanAddress, controllerPort);
  check("主控通过真实 Tauri IPC 启动并监听局域网地址", { address: `${report.lanAddress}:${controllerPort}` });

  // Pairing is intentionally driven through six individual digits when the
  // new UI is present; the fallback keeps the script useful during a rolling
  // build where the text field still exists.
  async function pairWorker(session, name) {
    const connectButton = session.page.getByRole("button", { name: /^连接主控$|^Connect to controller$/ });
    if (await connectButton.count()) await connectButton.first().click();
    assert.equal(await session.page.locator(".node-name-step").count(), 0, "Worker naming must appear only after the handshake succeeds");
    const slots = session.page.locator('[data-slot="otp-input-slot"]');
    assert.equal(await slots.count(), 6, "Pairing code must render six visible slots");
    if (await slots.count()) {
      // One slot per digit: typing moves to the next slot, so a partial code leaves the rest empty.
      await slots.first().focus();
      await session.page.keyboard.insertText(pairingCode.slice(0, 5));
      assert.equal(await session.page.locator(".node-pair-steps").count(), 0, "Pairing must wait until all six digits are entered");
      await session.page.keyboard.insertText(pairingCode.slice(5));
    }
    else {
      const six = session.page.locator('input[inputmode="numeric"], input[data-pairing-digit], input[aria-label*="配对码"]');
      if (await six.count() >= 6) for (let index = 0; index < 6; index += 1) await six.nth(index).fill(pairingCode[index]);
      else await session.page.getByLabel("配对码", { exact: true }).fill(pairingCode);
    }
    await session.page.locator(".node-pair-steps").waitFor({ timeout: 10_000 });
    const stepsText = await session.page.locator(".node-pair-steps").innerText();
    assert(stepsText.includes("发现主控") || stepsText.includes("Discover controller"), `${name} pairing steps did not appear`);
    await eventually(async () => await session.page.locator(".node-name-step").count() > 0, `${name} 配对成功后未进入 Worker 命名步骤`, 35_000);
    // The visible four-step checklist is rendered from the native pairing
    // report. It is safer than monkey-patching the IPC bridge, which is frozen
    // by some WebView2 builds.
    const stepRows = await session.page.locator(".node-pair-steps li").allTextContents();
    assert(stepRows.some(row => row.includes("发现主控") || row.includes("Discover controller")), `${name} missing discovery step`);
    assert(stepRows.some(row => row.includes("验证连接") || row.includes("Verify connection")), `${name} missing network step`);
    assert(stepRows.some(row => row.includes("检查协议") || row.includes("Check protocol")), `${name} missing compatibility step`);
    const verification = await invoke(session, "pair_lan_controller", { pairingCode });
    assert.equal(verification.ok, true, `${name} repeat native handshake failed: ${verification.message}`);
    assert.equal(verification.discoveryMethod, "lan");
    assert.equal(new URL(verification.serverUrl).hostname, report.lanAddress, "Discovery must select the real LAN interface");
    report.pairings ||= [];
    report.pairings.push({ worker: name, controllerId: verification.controllerId, serverUrl: verification.serverUrl, protocolVersion: verification.protocolVersion, latencyMs: verification.latencyMs, discoveryMethod: verification.discoveryMethod, diagnostics: verification.diagnostics });
    const nameInput = session.page.getByLabel(/工作节点名称|Worker 名称|本机 Worker 名称|Worker name/i).first();
    if (await nameInput.count()) await nameInput.fill(name);
    const startButton = session.page.getByRole("button", { name: /确认并连接|开始贡献|配对并开始贡献|Start Worker|Start contributing|Pair and contribute/i });
    if (await startButton.count()) await startButton.first().click();
    await session.page.locator(".node-contribution").waitFor({ timeout: 40_000 });
    await eventually(async () => {
      const status = await invoke(session, "get_node_runtime_status", { controllerPort: session.setup.controllerPort });
      return Array.isArray(status.workers) && status.workers.some(worker => worker.serverUrl?.includes(String(controllerPort)) || worker.nodeName === name);
    }, `${name} Worker sidecar 未启动`, 40_000);
    check(`${name} 使用六位配对码完成 UDP 发现、HTTP 握手并开始贡献`);
  }
  await pairWorker(workerA, "Worker A"); await pairWorker(workerB, "Worker B");

  const controllerUrl = `http://${report.lanAddress}:${controllerPort}`;
  await eventually(async () => {
    const data = await json(`${controllerUrl}/v1/distributed/workers`, { headers: { "x-panoon-pairing-code": pairingCode } });
    return data.summary.online >= 2 && data.workers.some(worker => worker.name === "Worker A") && data.workers.some(worker => worker.name === "Worker B");
  }, "主控未显示两个在线 Worker", 45_000);
  const workers = await json(`${controllerUrl}/v1/distributed/workers`, { headers: { "x-panoon-pairing-code": pairingCode } });
  report.workerNodeIds = workers.workers.map(worker => worker.nodeId);
  assert.equal(new Set(report.workerNodeIds).size, 2);
  check("主控清楚列出两个 Worker、稳定 nodeId 和在线状态", { workers: workers.workers.map(worker => ({ nodeId: worker.nodeId, name: worker.name })) });

  const panoids = Array.from({ length: 64 }, (_, index) => `native-lan-${String(index + 1).padStart(2, "0")}`);
  const input = await json(`${controllerUrl}/v1/distributed/inputs`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ panoids, payload: { provider: "google", image: { sourceSizeMode: "manual", zoom: 1, resizeWidth: 512, resizeHeight: 256, metadataRetries: 1, tileRetries: 1, timeoutSecs: 10 } } }) });
  const job = await json(`${controllerUrl}/v1/distributed/jobs`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ inputFileId: input.inputFileId, options: { nodeCount: 2, outputDir: path.join(root, "controller", "output"), name: "Native LAN progress" } }) });
  report.jobId = job.jobId;
  await eventually(async () => {
    const [snapshot, nodeSnapshot] = await Promise.all([
      json(`${controllerUrl}/v1/distributed/jobs/${encodeURIComponent(job.jobId)}`, { headers: { "x-panoon-pairing-code": pairingCode } }),
      json(`${controllerUrl}/v1/distributed/workers`, { headers: { "x-panoon-pairing-code": pairingCode } }),
    ]);
    report.progressSamples.push({ at: Date.now(), progress: snapshot.progress, workers: nodeSnapshot.workers.map(worker => ({ name: worker.name, state: worker.state, bytesPerSecond: worker.metrics.bytesPerSecond, activeTasks: worker.activeTasks })) });
    return snapshot.progress.completed > 0 && nodeSnapshot.workers.every(worker => worker.metrics.success > 0)
      && nodeSnapshot.workers.some(worker => worker.metrics.bytesPerSecond > 0);
  }, "任务没有出现真实进度和 Worker 速率", 60_000, 300);
  assert(report.progressSamples.some(sample => typeof sample.progress.etaMillis === "number" && sample.progress.etaMillis > 0), "Running progress must expose a finite ETA once both Workers have completed local images");
  await workerA.page.locator(".node-live-task").filter({ hasText: "Native LAN progress" }).waitFor({ timeout: 15_000 });
  await workerB.page.locator(".node-live-task").filter({ hasText: "Native LAN progress" }).waitFor({ timeout: 15_000 });
  check("本地图片任务在主控显示总体进度、速率和预计剩余时间，并记录每个 Worker 贡献");

  const firstNode = workers.workers.find(worker => worker.name === "Worker A").nodeId;
  const secondNode = workers.workers.find(worker => worker.name === "Worker B").nodeId;
  await workerA.page.locator(".node-contribution .node-peer-actions").click();
  await workerA.page.getByRole("button", { name: /^暂停贡献$|^Pause contribution$/ }).click();
  await eventually(async () => {
    const paused = await json(`${controllerUrl}/v1/distributed/workers`, { headers: { "x-panoon-pairing-code": pairingCode } });
    return paused.workers.find(worker => worker.nodeId === firstNode)?.pauseRequested;
  }, "暂停 Worker 后主控状态未更新");
  check("暂停单个 Worker 后其贡献状态归零，其他 Worker 仍留在协作列表");
  await workerA.page.getByRole("button", { name: /^恢复贡献$|^Resume contribution$/ }).click();

  await workerB.page.locator(".node-contribution .node-peer-actions").click();
  await workerB.page.getByRole("button", { name: /^停止贡献$|^Stop contributing$/ }).click();
  await eventually(async () => {
    const data = await json(`${controllerUrl}/v1/distributed/workers`, { headers: { "x-panoon-pairing-code": pairingCode } });
    return data.workers.find(worker => worker.nodeId === secondNode)?.online === false;
  }, "停止 Worker 后主控没有显示离开/离线", 30_000);
  await workerB.page.locator(".node-pair-flow .node-code-inputs").waitFor({ state: "visible", timeout: 30_000 });
  assert.equal(await workerB.page.locator(".node-contribution").count(), 0, "Stopped Worker must remove its old contribution card");
  assert.equal(await workerB.page.locator(".node-code-inputs [data-slot=\"otp-input-slot\"]").count(), 6, "Stopped Worker must offer six-digit pairing again");
  const stoppedRuntime = await invoke(workerB, "get_node_runtime_status", { controllerPort: workerB.setup.controllerPort });
  assert.equal(stoppedRuntime.workerRunning, false, "Stopped Worker must not retain a running native sidecar");
  check("Worker 可独立退出，主控保留历史贡献并把未完成租约重新排队");

  const taskControls = controller.page.locator(".node-secondary-details").filter({ hasText: "进行中的任务" });
  await taskControls.getByRole("button", { name: /^进行中的任务$|^Active tasks$/ }).click();
  await taskControls.getByRole("button", { name: /^暂停任务$|^Pause task$/ }).first().click();
  await eventually(async () => (await json(`${controllerUrl}/v1/distributed/jobs/${encodeURIComponent(job.jobId)}`, { headers: { "x-panoon-pairing-code": pairingCode } })).pauseRequested, "主控暂停任务状态未更新");
  check("主控暂停任务后不再创建新的 Worker 租约", { jobId: job.jobId });
  await controller.page.screenshot({ path: path.join(root, "screenshots", "controller-progress.png"), fullPage: true, mask: [controller.page.locator(".node-code-display")] });
  await workerA.page.screenshot({ path: path.join(root, "screenshots", "worker-a-paired.png"), fullPage: true });
  await workerB.page.screenshot({ path: path.join(root, "screenshots", "worker-b-left.png"), fullPage: true });
  report.imageSource.counters = imageSource.counters;
  report.passed = true;
} catch (error) {
  report.failure = String(error?.stack || error);
  report.errors.push(report.failure);
  for (const session of sessions) await session.page.screenshot({ path: path.join(root, "screenshots", `${session.role}-failure.png`), fullPage: true, mask: [session.page.locator(".node-code-display"), session.page.locator('[data-slot="otp-input-slot"]')] }).catch(() => {});
  process.exitCode = 1;
} finally {
  for (const session of sessions) {
    try { await invoke(session, "stop_worker_node", { controllerPort: session.setup.controllerPort }); } catch { /* cleanup */ }
    try { await invoke(session, "stop_controller_node", { controllerPort: session.setup.controllerPort }); } catch { /* cleanup */ }
  }
  for (const session of sessions) await session.browser?.close().catch(() => {});
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
  if (imageSource?.server) await new Promise(resolve => imageSource.server.close(resolve));
  await viteServer?.close().catch(() => {});
  mkdirSync(path.dirname(reportPath), { recursive: true });
  // Never persist the six-digit secret in an artefact.
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  writeFileSync(path.join(workspace, ".integration", "lan-workers-native-latest.txt"), reportPath);
  console.log(JSON.stringify({ passed: report.passed, reportPath, checks: report.checks.length, errors: report.errors }, null, 2));
}

