import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

// Cross-subnet simulation: the controller deliberately has no UDP discovery
// responder. The Worker must ask a relay for the controller endpoint and then
// complete the normal direct HTTP handshake.
const workspace = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const root = join(workspace, ".integration", `lan-worker-relay-${randomUUID()}`);
mkdirSync(root, { recursive: true });
process.env.PANOON_DIAGNOSTICS_DIR = join(root, "controller-logs");
const { createServer } = await import("../../service-runtime/server.js");
const { getLogger } = await import("../../service-runtime/observability/logger.js");
const binary = process.env.PANOON_LAN_WORKER_BIN || join(workspace, "src-tauri", "target", "debug", process.platform === "win32" ? "panoon-worker.exe" : "panoon-worker");
assert(existsSync(binary), "Build the Worker first: cargo build --manifest-path src-tauri/Cargo.toml --no-default-features --bin panoon-worker");

const pairingCode = `RELAY-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const controllerId = `controller_${randomUUID()}`;
const nodeId = `node_${randomUUID().replaceAll("-", "")}`;
const stopFile = join(root, "worker-stop.signal");
const statusFile = join(root, "worker-status.json");
let controller;
let relay;
let worker;
let workerOutput = "";
let relayRequests = 0;
const workers = new Map();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test, message, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await test()) return; await delay(100); }
  const status = existsSync(statusFile) ? readFileSync(statusFile, "utf8") : "";
  throw new Error(`${message}\nrelayRequests=${relayRequests}\nstatus=${status}\n${workerOutput}`);
}

try {
  controller = createServer({
    controllerId,
    lanDiscovery: false,
    lanSharingEnabled: true,
    distributedPairingCode: pairingCode,
    areaJobStateFile: join(root, "area.json"),
    distributedStateFile: join(root, "distributed.json"),
    distributedWorkers: workers,
  });
  await new Promise((resolve, reject) => { controller.once("error", reject); controller.listen(0, "0.0.0.0", resolve); });
  const controllerPort = controller.address().port;

  relay = createHttpServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/lookup") { response.writeHead(404); response.end(); return; }
    request.resume();
    await new Promise(resolve => request.once("end", resolve));
    relayRequests += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, controllers: [{ controllerId, controllerName: "Relay Fixture", protocolVersion: "p3.2", addresses: [`http://127.0.0.1:${controllerPort}`] }] }));
  });
  await new Promise((resolve, reject) => { relay.once("error", reject); relay.listen(0, "127.0.0.1", resolve); });
  const relayUrl = `http://127.0.0.1:${relay.address().port}/lookup`;

  worker = spawn(binary, ["run", "--server", "http://127.0.0.1:1", "--pairing-code", pairingCode, "--node-id", nodeId, "--name", "Relay fixture", "--workers", "1", "--interval-ms", "100", "--proxy-mode", "direct", "--stop-file", stopFile, "--status-file", statusFile], {
    cwd: workspace,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", PANOON_DISCOVERY_RELAY_URL: relayUrl, PANOON_DIAGNOSTICS_DIR: join(root, "worker-logs") },
  });
  worker.stdout.on("data", data => { workerOutput += data; });
  worker.stderr.on("data", data => { workerOutput += data; });
  await until(() => workers.has(nodeId), "Worker did not register through relay discovery.");
  await until(() => existsSync(statusFile) && JSON.parse(readFileSync(statusFile, "utf8")).connectionState === "connected", "Worker did not publish relay-connected status.");
  assert.ok(relayRequests > 0, "Worker never queried the relay");
  console.log(`PASS relay fallback registered ${nodeId} through ${relayUrl}`);
  writeFileSync(stopFile, "stop");
  await new Promise(resolve => worker.once("exit", resolve));
} finally {
  if (worker && worker.exitCode === null) worker.kill();
  if (relay) await new Promise(resolve => relay.close(resolve));
  if (controller) {
    await controller.shutdownAreaJobs();
    controller.closeAllConnections();
    await new Promise(resolve => controller.close(resolve));
  }
  await getLogger().close({ deferReports: true });
}
