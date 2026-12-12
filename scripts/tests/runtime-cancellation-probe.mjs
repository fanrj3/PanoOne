import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { createRuntimeLogger } from "../../service-runtime/observability/logger.js";

const root = resolve(process.argv[2]);
const logger = createRuntimeLogger({ root }); await logger.ready;
const environment = logger.childEnvironment();
const child = spawn(process.execPath, ["scripts/tests/runtime-lock-probe.mjs", root, "hold"], {
  windowsHide: true, stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, ...environment } });
const exited = new Promise((done, reject) => { child.once("error", reject); child.once("close", done); });
const lines = createInterface({ input: child.stdout });
const timer = setTimeout(() => { child.kill("SIGKILL"); throw new Error("子进程取消验证超过三十秒"); }, 30000);
try {
  const line = await Promise.race([new Promise((done) => lines.once("line", done)), exited.then(() => { throw new Error("子进程提前退出"); })]);
  assert.equal(JSON.parse(line).acquired, true);
  assert.equal(child.kill("SIGKILL"), true); await exited;
  await logger.markChildStopped(environment.PANOON_LOG_PROCESS_ID, child.pid, "cancelled");
  const state = JSON.parse(await readFile(join(root, "runs", logger.identity.runId, "processes", environment.PANOON_LOG_PROCESS_ID, "process.json"), "utf8"));
  assert.equal(state.state, "closed"); assert.equal(state.outcome, "cancelled"); assert.ok(state.unconfirmedRange);
  await logger.close();
  const reader = createRuntimeLogger({ root }); await reader.ready;
  assert.equal((await reader.listDiagnosticsReports()).total, 0);
  await reader.close();
  process.stdout.write(JSON.stringify({ cancelled: true, incidentCount: 0 }) + "\n");
} finally { clearTimeout(timer); lines.close(); if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; } }
