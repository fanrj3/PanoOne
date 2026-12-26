import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { assertDesktopNodeVersion, validateBundledNodeRuntime } from "../lib/bundled-node.mjs";
import { EXPECTED_TOOLS } from "../../mcp/test/fixtures/tool-names.mjs";

const repoRoot = resolve(import.meta.dirname, "../..");
const dist = join(repoRoot, "mcp", "dist");
const pkg = JSON.parse(readFileSync(join(repoRoot, "mcp", "package.json"), "utf8"));

test("packaged MCP includes the controller's current logging storage and capacity fixes", () => {
  for (const name of ["capacity.js", "storage.js"]) {
    const source = readFileSync(join(repoRoot, "service-runtime", "observability", name));
    assert(source.equals(readFileSync(join(repoRoot, "mcp", "vendor", "runtime-logging", name))),
      `MCP vendor is stale: ${name}; run npm run build:mcp`);
    assert(source.equals(readFileSync(join(dist, "vendor", "runtime-logging", name))),
      `MCP distribution is stale: ${name}; run npm run prepare:mcp-dist`);
  }
});

test("desktop bundles reject Node.js older than 24", () => {
  assertDesktopNodeVersion("v24.0.0");
  assertDesktopNodeVersion("25.2.1");
  assert.throws(() => assertDesktopNodeVersion("v23.11.0"), />=24/);
  assert.throws(() => assertDesktopNodeVersion("unknown"), />=24/);
  assert.match(validateBundledNodeRuntime(process.execPath), /^v\d+\./);
});

test("Tauri ships the production MCP distribution and local worker", () => {
  const tauri = JSON.parse(readFileSync(join(repoRoot, "src-tauri", "tauri.conf.json"), "utf8"));
  assert.equal(tauri.bundle.resources["../mcp/dist/"], "mcp/");
  assert.equal(tauri.bundle.resources["../service-runtime/network-mapillary.js"], "service-runtime/network-mapillary.js");
  assert.equal(tauri.bundle.resources["../service-runtime/discovery-relay.js"], "service-runtime/discovery-relay.js");
  assert.ok(tauri.bundle.externalBin.includes("binaries/panoon-service-runtime"));
  assert.ok(tauri.bundle.externalBin.includes("binaries/panoon-worker"));
  assert.ok(existsSync(join(dist, "src", "server.bundle.mjs")), "run npm run prepare:mcp-dist first");
  for (const dependency of Object.keys(pkg.dependencies)) {
    assert.ok(existsSync(join(dist, "node_modules", dependency, "package.json")), `production dependency missing: ${dependency}`);
  }
  const installed = JSON.parse(readFileSync(join(dist, "node_modules", ".package-lock.json"), "utf8")).packages;
  assert.equal(Object.values(installed).filter((dependency) => dependency.dev).length, 0);
  assert.equal(existsSync(join(dist, "node_modules", "@modelcontextprotocol", "server")), false);
  assert.equal(existsSync(join(dist, "src", "index.mjs")), false);
  const storage = readFileSync(join(repoRoot, "service-runtime", "observability", "storage.js"));
  assert.ok(storage.equals(readFileSync(join(repoRoot, "mcp", "vendor", "runtime-logging", "storage.js"))), "MCP's vendored directory security must match the service runtime");
  assert.ok(storage.equals(readFileSync(join(dist, "vendor", "runtime-logging", "storage.js"))), "The installed MCP must ship the current directory security fix");
});

test("packaged MCP runs from a path with spaces without Node on PATH and metadata matches tools/list", { timeout: 300_000 }, async () => {
  const scratchRoot = join(repoRoot, ".build-tools", "mcp-dist-tests");
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, "PanoOne MCP integration "));
  const relativeScratch = relative(scratchRoot, scratch);
  assert.ok(relativeScratch && !relativeScratch.startsWith("..") && !isAbsolute(relativeScratch));
  const installed = join(scratch, "PanoOne install", "mcp");
  cpSync(dist, installed, { recursive: true });
  const metadata = JSON.parse(readFileSync(join(installed, "integration.json"), "utf8"));
  assert.equal(metadata.version, pkg.version);
  assert.deepEqual([...metadata.tools].sort(), EXPECTED_TOOLS);
  const child = spawn(process.env.PANOON_TEST_NODE_BIN || process.execPath, [join(installed, "panoon-mcp.mjs")], {
    cwd: scratch,
    env: { ...process.env, PATH: "", NODE_PATH: "", PANOON_DIAGNOSTICS_DIR: join(scratch, "diagnostics"), PANOON_SERVICE_URL: "http://127.0.0.1:1" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const messages = new Map();
  const waiters = new Map();
  let stdout = "";
  let stderr = "";
  let parseError = null;
  const exited = new Promise((done, reject) => { child.once("exit", (code, signal) => done({ code, signal })); child.once("error", reject); });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    const lines = stdout.split("\n");
    stdout = lines.pop();
    for (const line of lines.filter(Boolean)) {
      try {
        const message = JSON.parse(line);
        assert.equal(message.jsonrpc, "2.0", "stdout must contain only MCP JSON-RPC");
        messages.set(message.id, message);
        waiters.get(message.id)?.(message);
      } catch (error) { parseError = error; }
    }
  });
  const request = (id, method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise((done, reject) => {
      const timeout = setTimeout(() => reject(new Error(`${method} timed out: ${stderr}`)), 120_000);
      const finish = (message) => { clearTimeout(timeout); waiters.delete(id); done(message); };
      if (messages.has(id)) finish(messages.get(id)); else waiters.set(id, finish);
    });
  };
  try {
    const initialized = await request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "desktop-distribution-test", version: "1" } });
    assert.equal(initialized.result.serverInfo.version, metadata.version);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const listed = await request(2, "tools/list", {});
    assert.deepEqual(listed.result.tools.map((tool) => tool.name).sort(), [...metadata.tools].sort());
    const status = await request(3, "tools/call", { name: "panoon_status", arguments: {} });
    assert.equal(status.result.isError, true);
    assert.ok(status.result._meta?.incidentId, "vendored logging must still work with production dependencies");
    assert.ok(existsSync(join(scratch, "diagnostics", "incidents", `${status.result._meta.incidentId}.json`)), "production logging must persist the incident using its native file locks");
    assert.equal(parseError, null);
    child.stdin.end();
    const result = await Promise.race([exited, new Promise((_, reject) => { const timeout = setTimeout(() => reject(new Error(`MCP did not exit after stdin closed: ${stderr}`)), 120_000); timeout.unref(); })]);
    assert.equal(result.code, 0);
    assert.equal(stdout.trim(), "");
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited; }
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
