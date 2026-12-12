import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { reserveFetchablePort } from "./listen-support.mjs";

const serviceDirectory = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(serviceDirectory, "server.js");

function reserveFreePort() {
  // Fetch refuses the Fetch-spec bad ports; a port picked by the OS for the
  // child service must stay fetchable for the health probe below.
  return reserveFetchablePort(createServer);
}

async function waitForHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.status === 200) return await response.json();
      lastError = new Error(`unexpected status ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error(`service never answered /health on port ${port}: ${lastError}`);
}

test("a symlinked absolute entry path still starts the HTTP service", async (t) => {
  const sandbox = mkdtempSync(path.join(tmpdir(), "panoon-main-guard-"));
  try {
    const linkedDirectory = path.join(sandbox, "service-runtime-link");
    try {
      symlinkSync(serviceDirectory, linkedDirectory, "dir");
    } catch (error) {
      // Creating a directory symlink needs Windows Developer Mode (or an elevated
      // shell) on win32. That is a host capability, not a service regression, so
      // report an explicit skip instead of a red test.
      if (["EPERM", "EACCES", "ENOTSUP", "EINVAL", "UNKNOWN"].includes(error?.code)) {
        t.skip(`symlink creation is not permitted on this host (${error.code}); enable Developer Mode or run with symlink privileges to exercise the symlinked-entry guard`);
        return;
      }
      throw error;
    }
    const port = await reserveFreePort();
    const child = spawn(process.execPath, [path.join(linkedDirectory, "server.js")], {
      env: { ...process.env, PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    try {
      const health = await waitForHealth(port, 10_000);
      assert.equal(health.ok, true, "the symlinked entry must serve /health");
    } catch (error) {
      throw new Error(`${error.message} (child stderr: ${stderr.trim() || "<empty>"})`);
    } finally {
      child.kill("SIGTERM");
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("a port another program holds ends startup with a report instead of a crash", async () => {
  const sandbox = mkdtempSync(path.join(tmpdir(), "panoon-port-held-"));
  const holder = createNetServer();
  await new Promise((resolvePromise, reject) => { holder.once("error", reject); holder.listen(0, "0.0.0.0", resolvePromise); });
  const port = holder.address().port;
  const reportPath = path.join(sandbox, "startup.json");
  try {
    const child = spawn(process.execPath, [serverPath], {
      env: { ...process.env, PORT: String(port), PANOON_STARTUP_ERROR_FILE: reportPath, PANOON_LAN_DISCOVERY: "0" },
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const code = await new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`the service kept running on a held port (stderr: ${stderr.trim() || "<empty>"})`));
      }, 30_000);
      child.once("error", reject);
      child.once("close", (value) => { clearTimeout(timer); resolvePromise(value); });
    });
    assert.equal(code, 1, `stderr: ${stderr.trim() || "<empty>"}`);
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(report.code, "EADDRINUSE");
    assert.equal(report.port, port);
    assert.doesNotMatch(stderr, /未捕获异常|incidentId=/, "a held port must not be reported as a crash");
  } finally {
    await new Promise((resolvePromise) => holder.close(resolvePromise));
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("importing the server module never starts a listener", async () => {
  const script = `await import(${JSON.stringify(pathToFileURL(serverPath).href)});\nconsole.log("import-ok");\n`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const result = await new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolvePromise({ timedOut: true, code: null });
    }, 5_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolvePromise({ timedOut: false, code });
    });
  });
  assert.equal(result.timedOut, false, "importing server.js must not keep the process alive (no listener handle)");
  assert.equal(result.code, 0, `importing server.js must exit 0 (stderr: ${stderr.trim() || "<empty>"})`);
  assert.match(stdout, /import-ok/);
});
