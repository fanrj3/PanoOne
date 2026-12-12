import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, copyFile, cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { createServer } from "node:net";
import { basename, isAbsolute, join, relative, resolve, toNamespacedPath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { EXPECTED_TOOLS } from "../../mcp/test/fixtures/tool-names.mjs";

assert.equal(process.platform, "win32", "The embedded executable check requires Windows.");
const root = resolve(import.meta.dirname, "../..");
const options = new Set(process.argv.slice(2).filter((argument) => argument.startsWith("--")));
for (const option of options) assert.ok(["--prepare-only", "--keep-installation"].includes(option), `Unknown option: ${option}`);
const input = resolve(process.env.PANOON_EMBEDDED_MCP_EXE || process.argv.slice(2).find((argument) => !argument.startsWith("--")) || join(root, "src-tauri/target/debug/panoon.exe"));
await access(input);
const output = join(root, ".integration", "embedded-mcp", randomUUID());
const installation = join(output, "PanoOne portable 空格 中文");
const executable = join(installation, "panoon.exe");
const unrelatedCwd = join(output, "unrelated working directory");
const data = join(output, "isolated data");
const tauriRoot = join(root, "src-tauri");
const config = JSON.parse(await readFile(join(tauriRoot, "tauri.conf.json"), "utf8"));
const appPackage = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const target = process.env.TAURI_ENV_TARGET_TRIPLE || `${process.arch === "arm64" ? "aarch64" : "x86_64"}-pc-windows-msvc`;
const report = { passed: false, input, output, target, checks: {}, sessions: [], service: null };
const sessions = [];
let observedService = null;
let externalService = null;
let testPort = null;
let testError;

function inside(parent, destination) {
  const absolute = resolve(destination);
  const child = relative(resolve(parent), absolute);
  assert.ok(child && !child.startsWith("..") && !isAbsolute(child), `Test path escaped its directory: ${absolute}`);
  return absolute;
}

function sameWindowsPath(left, right) {
  return toNamespacedPath(resolve(left)).toLowerCase() === toNamespacedPath(resolve(right)).toLowerCase();
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function prepareInstallation() {
  await Promise.all([installation, unrelatedCwd, join(data, "roaming"), join(data, "local"), join(data, "temp")].map((directory) => mkdir(directory, { recursive: true })));
  await copyFile(input, executable);
  assert.ok(config.bundle.resources && !Array.isArray(config.bundle.resources), "The test requires Tauri's explicit resource mapping.");
  for (const [source, destination] of Object.entries(config.bundle.resources)) {
    assert.ok(!/[?*]/.test(source), `A new resource glob needs an explicit portable-copy implementation: ${source}`);
    const from = resolve(tauriRoot, source);
    const to = inside(installation, join(installation, destination));
    await access(from);
    await mkdir(resolve(to, ".."), { recursive: true });
    await cp(from, to, { recursive: true, dereference: true });
  }
  for (const binary of config.bundle.externalBin) {
    const suffixed = resolve(tauriRoot, `${binary}-${target}.exe`);
    const destination = inside(installation, join(installation, `${basename(binary)}.exe`));
    await access(suffixed);
    await copyFile(suffixed, destination);
  }
  report.executableSha256 = await sha256(executable);
  assert.equal(report.executableSha256, await sha256(input));
  report.resourceMappings = Object.keys(config.bundle.resources).length;
  report.externalBinaries = [...config.bundle.externalBin];
}

async function availablePort() {
  const server = createServer();
  await new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  const port = server.address().port;
  await new Promise((done, reject) => server.close((error) => error ? reject(error) : done()));
  assert.ok(port >= 1024);
  return port;
}

function isolatedEnvironment(port) {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PANOON_|NODE_OPTIONS$|NODE_PATH$|PATH$|(?:HTTPS?|ALL)_PROXY$)/i.test(key)));
  return {
    ...environment,
    PATH: "", NODE_PATH: "", NO_PROXY: "127.0.0.1,localhost,::1",
    APPDATA: join(data, "roaming"), LOCALAPPDATA: join(data, "local"),
    TEMP: join(data, "temp"), TMP: join(data, "temp"),
    PANOON_SERVICE_URL: `http://127.0.0.1:${port}`,
    PANOON_RUNTIME_STATE_DIR: join(data, "runtime"),
    PANOON_AREA_JOB_STATE_FILE: join(data, "area-jobs", "queue.json"),
    PANOON_DISTRIBUTED_STATE_FILE: join(data, "distributed-jobs.json"),
    PANOON_DIAGNOSTICS_DIR: join(data, "diagnostics"),
  };
}

function health(port) {
  return new Promise((done) => {
    const request = get({ host: "127.0.0.1", port, path: "/health", timeout: 1000, agent: false }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; if (body.length > 256 * 1024) request.destroy(); });
      response.once("end", () => {
        try { done(response.statusCode === 200 ? JSON.parse(body) : null); } catch { done(null); }
      });
      response.once("error", () => done(null));
    });
    request.once("timeout", () => request.destroy());
    request.once("error", () => done(null));
  });
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; if (error.code === "EPERM") return true; throw error; }
}

async function until(predicate, message, milliseconds = 12_000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) { if (await predicate()) return; await delay(100); }
  throw new Error(message);
}

async function bounded(promise, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); })]);
  } finally { clearTimeout(timer); }
}

async function runCheck(environment) {
  const child = spawn(executable, ["mcp", "--check"], { cwd: unrelatedCwd, env: environment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-16_384); });
  const exit = await new Promise((done, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error("mcp --check timed out")); }, 15_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => { clearTimeout(timer); done({ code, signal }); });
  });
  let status;
  try { status = JSON.parse(stdout); } catch { throw new Error(`mcp --check did not emit one JSON object (exit ${exit.code}): ${stderr.slice(-1500)}`); }
  return { ...exit, status };
}

function startSession(name, environment, modern = false) {
  const startedAt = Date.now();
  const child = spawn(executable, ["mcp"], { cwd: unrelatedCwd, env: environment, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let tail = "", stderr = "", protocolError = null, nextId = 0;
  const pending = new Map();
  const summary = { name, pid: child.pid, protocol: modern ? "2026-07-28" : "2025-06-18", responseCount: 0 };
  report.sessions.push(summary);
  child.once("exit", (code, signal) => { summary.processExit = { code, signal, afterMs: Date.now() - startedAt }; });
  child.stdout.once("end", () => { summary.stdoutEnded = true; });
  child.stderr.once("end", () => { summary.stderrEnded = true; });
  const exited = new Promise((done, reject) => { child.once("error", reject); child.once("close", (code, signal) => done({ code, signal })); });
  child.stdin.on("error", (error) => { protocolError ??= error; });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    tail += chunk;
    const lines = tail.split("\n"); tail = lines.pop();
    for (const line of lines) {
      try {
        assert.ok(line.trim(), "MCP stdout contains an empty non-protocol line");
        const message = JSON.parse(line);
        assert.equal(message.jsonrpc, "2.0", "MCP stdout must contain only JSON-RPC");
        summary.responseCount += 1;
        pending.get(message.id)?.resolve(message);
      } catch (error) { protocolError ??= error; }
    }
  });
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-32_768); });
  child.once("close", (code) => {
    for (const waiter of pending.values()) waiter.reject(new Error(`${name} exited (${code}) before replying: ${stderr.slice(-1500)}`));
  });
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
  const request = (method, params = {}) => new Promise((resolveRequest, rejectRequest) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); rejectRequest(new Error(`${name} ${method} timed out: ${stderr.slice(-1500)}`)); }, ["initialize", "server/discover"].includes(method) ? 45_000 : 20_000);
    const finish = (callback) => (value) => { clearTimeout(timer); pending.delete(id); callback(value); };
    pending.set(id, { resolve: finish((message) => {
      if (message.error) rejectRequest(new Error(`${name} ${method}: ${JSON.stringify(message.error)}`)); else resolveRequest(message.result);
    }), reject: finish(rejectRequest) });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: modern ? { ...params, _meta: meta } : params })}\n`);
  });
  const session = {
    child, exited, request, summary,
    async initialize(version) {
      if (modern) {
        const result = await request("server/discover");
        assert.equal(result._meta["io.modelcontextprotocol/serverInfo"].version, version);
        assert.ok(result.supportedVersions.includes("2026-07-28"));
      } else {
        const result = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "embedded-executable-test", version: "1" } });
        assert.equal(result.serverInfo.version, version);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      }
      summary.bootstrapMs = Date.now() - startedAt;
    },
    async close() {
      child.stdin.end();
      const exit = await bounded(exited, 20_000, `${name} did not close its process and pipes after EOF: ${stderr.slice(-1500)}`);
      assert.equal(exit.code, 0, `${name} exit: ${stderr.slice(-1500)}`);
      assert.equal(tail.trim(), "", "MCP stdout ended with a partial non-protocol frame");
      assert.equal(protocolError, null);
      summary.exitCode = exit.code;
      summary.stdoutOnlyJsonRpc = true;
      if (stderr) await writeFile(join(output, `${name}-stderr.txt`), stderr, "utf8");
    },
  };
  sessions.push(session);
  return session;
}

async function status(session, version) {
  const result = await session.request("tools/call", { name: "panoon_status", arguments: {} });
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  assert.equal(result.structuredContent.mcpVersion, version);
  assert.equal(result.structuredContent.version, appPackage.version);
  assert.equal(result.structuredContent.health.ok, true);
  return result.structuredContent.health.runtime;
}

async function missingFileCheck(relativePath, description, environment, port) {
  const original = inside(installation, join(installation, relativePath));
  const saved = inside(installation, `${original}.held-by-integration-test`);
  await rename(original, saved);
  try {
    const result = await runCheck(environment);
    assert.equal(result.code, 78, `${description} should reject an incomplete installation`);
    assert.equal(result.status.ready, false);
    assert.ok(result.status.missing.some((message) => description.test(message)), `${description}: ${JSON.stringify(result.status.missing)}`);
    assert.equal(await health(port), null, "An installation check started a service");
  } finally { await rename(saved, original); }
}

function startExternalService(environment, port) {
  const binary = join(installation, "panoon-service-runtime.exe");
  const instanceId = randomUUID();
  const child = spawn(binary, [join(installation, "service-runtime", "server.js")], {
    cwd: unrelatedCwd,
    env: {
      ...environment, PORT: String(port), PANOON_RUNTIME_INSTANCE_ID: instanceId,
      PANOON_OWNER_PID: String(process.pid), PANOON_OWNER_EXECUTABLE: binary,
      PANOON_WORKER_BINARY: join(installation, "panoon-worker.exe"),
    },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-32_768); });
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-32_768); });
  const exited = new Promise((done, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => done({ code, signal }));
  });
  // Keep startup failures available to bounded readiness/cleanup without an
  // unhandled rejection before those checks have attached their awaiters.
  void exited.catch(() => {});
  return {
    child, exited, binary, instanceId, port,
    async waitReady() {
      await until(async () => {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Independent controller exited during startup: ${stderr.slice(-1500)}`);
        const current = await health(port);
        return current?.runtime?.pid === child.pid && current.runtime.instanceId === instanceId;
      }, "Independent bundled controller did not become ready", 15_000);
    },
    async stop() {
      // This handle belongs only to the Node process spawned above. Reused
      // controllers outside this isolated test are never signalled.
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await bounded(exited, 8000, "Independent test controller did not stop");
      if (stdout) await writeFile(join(output, "independent-controller-stdout.txt"), stdout, "utf8");
      if (stderr) await writeFile(join(output, "independent-controller-stderr.txt"), stderr, "utf8");
    },
  };
}

try {
  await prepareInstallation();
  if (options.has("--prepare-only")) {
    report.preparedOnly = true;
  } else {
    const port = await availablePort();
    testPort = port;
    const environment = isolatedEnvironment(port);
    report.serviceUrl = environment.PANOON_SERVICE_URL;
    const metadata = JSON.parse(await readFile(join(installation, "mcp", "integration.json"), "utf8"));
    assert.equal(await health(port), null, "The isolated test port is already serving HTTP");
    const checked = await runCheck(environment);
    assert.equal(checked.code, 0);
    assert.equal(checked.status.ready, true, checked.status.missing.join("\n"));
    assert.equal(checked.status.appVersion, appPackage.version);
    assert.equal(checked.status.mcpVersion, metadata.version);
    assert.equal(checked.status.transport, "stdio");
    assert.deepEqual(checked.status.args, ["mcp"]);
    assert.ok(sameWindowsPath(checked.status.command, executable));
    assert.ok(sameWindowsPath(checked.status.resourceDir, installation));
    assert.ok(Number(checked.status.nodeVersion.replace(/^v/, "").split(".")[0]) >= 24);
    assert.deepEqual([...checked.status.tools].sort(), [...metadata.tools].sort());
    assert.equal(await health(port), null, "mcp --check must not create a controller");
    report.checks.installation = { version: metadata.version, tools: metadata.tools.length, node: checked.status.nodeVersion, noServiceStarted: true };
    // A client may inherit an unavailable TEMP/TMP. Installation validation
    // must not need a writable global temp directory just to read Node's version.
    const unavailableTemp = inside(data, join(data, "unavailable temp is a file"));
    await writeFile(unavailableTemp, "The version probe must not write here.\n", "utf8");
    const checkedWithoutTemp = await runCheck({ ...environment, TEMP: unavailableTemp, TMP: unavailableTemp });
    assert.equal(checkedWithoutTemp.code, 0);
    assert.equal(checkedWithoutTemp.status.ready, true, checkedWithoutTemp.status.missing.join("\n"));
    assert.equal(checkedWithoutTemp.status.nodeVersion, checked.status.nodeVersion);
    assert.equal(await health(port), null, "The unavailable-temp installation check started a controller");
    report.checks.unavailableTemp = { ready: true, node: checkedWithoutTemp.status.nodeVersion, noServiceStarted: true };
    await missingFileCheck("panoon-worker.exe", /panoon-worker/i, environment, port);
    await missingFileCheck("mcp/integration.json", /manifest|integration\.json/i, environment, port);
    await missingFileCheck("python-runtime/python/python.exe", /python-runtime/i, environment, port);
    await missingFileCheck("python-runtime/mapillary-runtime/fetch.py", /python-runtime/i, environment, port);
    report.checks.incompleteInstallation = { missingWorker: true, missingManifest: true, missingMetadataRuntime: true };

    const first = startSession("client-a", environment);
    await first.initialize(metadata.version);
    const tools = await first.request("tools/list");
    assert.deepEqual(tools.tools.map(tool => tool.name).sort(), EXPECTED_TOOLS);
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [...metadata.tools].sort());
    const resources = await first.request("resources/list");
    const prompts = await first.request("prompts/list");
    assert.equal(resources.resources.length, 5);
    assert.ok(resources.resources.some(resource => resource.uri === "panoon://metadata/development"));
    assert.equal(prompts.prompts.length, 3);
    const firstIdentity = await status(first, metadata.version);
    assert.ok(firstIdentity.pid > 0 && firstIdentity.instanceId && firstIdentity.protocolVersion === 2);
    assert.ok(firstIdentity.ownerExecutable, "The isolated controller must identify its bundled service host");
    assert.ok(sameWindowsPath(firstIdentity.ownerExecutable, executable));
    observedService = firstIdentity;
    report.service = { pid: firstIdentity.pid, ownerPid: firstIdentity.ownerPid, instanceId: firstIdentity.instanceId };
    report.checks.catalog = { tools: tools.tools.length, resources: resources.resources.length, prompts: prompts.prompts.length };
    const call = async (name, args) => {
      const result = await first.request("tools/call", { name, arguments: args });
      assert.ok(!result.isError, `${name}: ${JSON.stringify(result)}`);
      return result.structuredContent;
    };
    const network = await call("panoon_network_status", { proxyUrl: null });
    assert.equal(network.checked, false);
    assert.equal(network.mcpRequest.route, "direct");
    const project = await call("panoon_project_create", { parentDir: data, name: "研究项目 空格" });
    assert.ok(sameWindowsPath(project.workspaceDir, join(data, "研究项目 空格")));
    await access(project.projectFile);
    const opened = await call("panoon_project_open", { workspaceDir: project.projectFile });
    assert.equal(opened.project.id, project.project.id);
    const operations = await call("panoon_project_operations", { provider: "google" });
    assert.ok(operations.operations.some(operation => operation.name === "random_sample"));
    report.checks.nativeProjectTools = { created: true, reopened: true, builtInOperations: operations.operations.length, path: project.workspaceDir, noExternalRuntimeOnPath: true };
    report.checks.networkTool = { route: network.mcpRequest.route, noOutboundProbe: true };

    const second = startSession("client-b", environment, true);
    await second.initialize(metadata.version);
    const secondIdentity = await status(second, metadata.version);
    assert.equal(secondIdentity.pid, firstIdentity.pid, "The second client started a duplicate controller");
    assert.equal(secondIdentity.instanceId, firstIdentity.instanceId);
    await first.close();
    const survivingIdentity = await status(second, metadata.version);
    assert.equal(survivingIdentity.instanceId, firstIdentity.instanceId, "Closing the first client stopped the shared controller");
    await second.close();
    await until(async () => !(await health(port)) && !alive(firstIdentity.pid), "The final MCP client left its controller running");
    if (firstIdentity.ownerPid && firstIdentity.ownerExecutable
      && sameWindowsPath(firstIdentity.ownerExecutable, executable)) {
      await until(() => !alive(firstIdentity.ownerPid), "The MCP service host remained after the final client exited");
    }
    report.checks.sharedLifecycle = { reusedController: true, firstEofKeepsSecondAlive: true, finalEofStopsOwnedController: true };

    let externalPort = await availablePort();
    for (let attempt = 0; externalPort === port && attempt < 5; attempt += 1) externalPort = await availablePort();
    assert.notEqual(externalPort, port, "Independent service reuse needs a separate isolated port");
    assert.equal(await health(externalPort), null);
    const externalEnvironment = isolatedEnvironment(externalPort);
    externalService = startExternalService(externalEnvironment, externalPort);
    report.externalService = { pid: externalService.child.pid, instanceId: externalService.instanceId, port: externalPort };
    await externalService.waitReady();
    const third = startSession("client-c", externalEnvironment);
    await third.initialize(metadata.version);
    const externalIdentity = await status(third, metadata.version);
    assert.equal(externalIdentity.pid, externalService.child.pid);
    assert.equal(externalIdentity.instanceId, externalService.instanceId);
    assert.equal(externalIdentity.ownerPid, process.pid);
    assert.ok(sameWindowsPath(externalIdentity.ownerExecutable, externalService.binary));
    await third.close();
    // Observe beyond the owned host's one-second lease grace period, so a
    // delayed shutdown of an independent controller also fails this check.
    await delay(1500);
    const remaining = await health(externalPort);
    assert.equal(remaining?.runtime?.pid, externalService.child.pid, "MCP EOF stopped a controller owned by the caller");
    assert.equal(remaining.runtime.instanceId, externalService.instanceId);
    assert.equal(externalService.child.exitCode, null);
    await externalService.stop();
    await until(async () => !(await health(externalPort)) && !alive(externalService.child.pid), "Independent test controller cleanup failed");
    report.checks.externalController = {
      reusedExistingPid: true, preservedRuntimeIdentity: true, eofLeavesExistingControllerHealthy: true,
      stoppedOnlyTestOwnedProcess: true, port: externalPort,
    };
    report.passed = true;
  }
} catch (error) {
  testError = error;
  report.error = error.stack || String(error);
} finally {
  for (const session of sessions) {
    if (session.child.exitCode === null && session.child.signalCode === null) {
      session.child.stdin.end();
      await bounded(session.exited, 2000, "Client cleanup timeout").catch(() => {});
      if (session.child.exitCode === null && session.child.signalCode === null) { session.child.kill(); await session.exited.catch(() => {}); }
    }
  }
  if (externalService) {
    await externalService.stop().catch((error) => {
      report.cleanupErrors ??= [];
      report.cleanupErrors.push(error.message);
      if (!testError) { testError = error; report.error = error.stack || String(error); report.passed = false; }
    });
  }
  if (observedService && alive(observedService.pid)) {
    await until(() => !alive(observedService.pid), "MCP service did not stop during test cleanup", 12_000).catch(async () => {
      const current = await health(testPort);
      // Re-check the instance and executable before killing a failed test's
      // service, so cleanup cannot target a recycled PID or another controller.
      if (current?.runtime?.pid === observedService.pid && current.runtime.instanceId === observedService.instanceId
        && current.runtime.ownerExecutable && sameWindowsPath(current.runtime.ownerExecutable, executable)) {
        process.kill(observedService.pid);
      }
    });
  }
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  if (report.passed && !options.has("--keep-installation")) {
    await rm(inside(output, installation), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

if (testError) {
  console.error(`embedded MCP failed: ${testError.message}\nReport: ${join(output, "report.json")}`);
  process.exitCode = 1;
} else {
  console.log(`${report.preparedOnly ? "embedded MCP portable prepared" : "embedded MCP passed"}: ${join(output, "report.json")}`);
}
