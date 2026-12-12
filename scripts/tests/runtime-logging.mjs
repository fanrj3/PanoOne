import { spawn } from "node:child_process";
import { mkdir, writeFile, readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { WRITE_ACK_TIMEOUT_MS } from "../../service-runtime/observability/budget.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const output = join(root, ".integration/runtime-logging", `verification-${randomUUID()}`);
await mkdir(output, { recursive: true });
const suffix = process.platform === "win32" ? ".exe" : "";
const localCargo = join(root, ".build-tools/cargo/bin", `cargo${suffix}`);
const cargo = process.env.PANOON_TEST_CARGO ?? (existsSync(localCargo) ? localCargo : "cargo");
const localPython = join(root, ".build-tools/mapillary-env", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const python = process.env.PANOON_MAPILLARY_PYTHON ?? (existsSync(localPython) ? localPython : process.platform === "win32" ? "python" : "python3");
const environment = { ...process.env, PYTHONIOENCODING: "utf-8" };
if (existsSync(localCargo)) {
  environment.CARGO_HOME = join(root, ".build-tools/cargo");
  environment.RUSTUP_HOME = join(root, ".build-tools/rustup");
  environment.PATH = `${join(root, ".build-tools/cargo/bin")}${process.platform === "win32" ? ";" : ":"}${environment.PATH}`;
}
const records = [];
let completed = false;
async function run(name, command, args, expected = 0, extra = {}) {
  const started = performance.now();
  const child = spawn(command, args, { cwd: root, env: { ...environment, ...extra }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const stdout = [], stderr = [];
  child.stdout.on("data", (value) => stdout.push(value));
  child.stderr.on("data", (value) => stderr.push(value));
  const code = await new Promise((done, reject) => { child.once("error", reject); child.once("close", done); });
  const result = { name, command, args, exitCode: code, expected, durationMs: performance.now() - started };
  records.push(result);
  await writeFile(join(output, `${name}.stdout.log`), Buffer.concat(stdout));
  await writeFile(join(output, `${name}.stderr.log`), Buffer.concat(stderr));
  assert.equal(code, expected, `${name} 执行失败：${Buffer.concat([...stdout, ...stderr]).toString("utf8").slice(-8000)}`);
  process.stdout.write(`${name}: passed (${Math.round(result.durationMs)} ms)\n`);
}

try {
  const maintenanceArgs = process.platform === "win32" ? ["--bin", "panoon-maintenance"] : [];
  await run("rust-build", cargo, ["build", "--manifest-path", "src-tauri/Cargo.toml", "--no-default-features", "--bin", "panoon-tui", "--bin", "panoon-worker", ...maintenanceArgs, "--example", "runtime_logging_probe"]);
  if (process.platform === "win32") await run("logging-clock", process.execPath, ["scripts/tests/runtime-logging-clock.mjs"]);
  await run("cross-runtime-locks", process.execPath, ["scripts/tests/runtime-logging-locks.mjs"], 0, { PANOON_MAPILLARY_PYTHON: python });
  await run("logging-contention", process.execPath, ["scripts/tests/runtime-logging-contention.mjs"], 0, { PANOON_MAPILLARY_PYTHON: python });
  if (process.platform === "win32") await run("directory-write-permissions", process.execPath, ["scripts/tests/runtime-logging-permissions.mjs"], 0, { PANOON_MAPILLARY_PYTHON: python });
  await run("node-files", process.execPath, ["--test", "service-runtime/observability/runtime-logging.test.js"]);
  await run("node-snapshot-contention", process.execPath, ["--test", "--test-name-pattern=实际写入文件锁占用十二秒", "service-runtime/pr5-regressions.test.js"]);
  await run("node-worker-threads", process.execPath, ["scripts/tests/runtime-thread-probe.mjs", join(output, "node-threads")]);
  await run("node-cancellation", process.execPath, ["scripts/tests/runtime-cancellation-probe.mjs", join(output, "node-cancellation")]);
  const obstruction = join(output, "node-write-obstruction");
  await run("node-write-obstruction", process.execPath, ["scripts/tests/runtime-lock-probe.mjs", obstruction, "obstruction"], 74);
  const obstructionIncidents = (await readdir(join(obstruction, "incidents"))).filter((name) => name.endsWith(".json"));
  assert.equal(obstructionIncidents.length, 1, "一次日志故障应当保留一份原始错误记录");
  await run("schema-node-write-obstruction", python, ["scripts/tests/verify_runtime_logging.py", obstruction]);
  const pressure = join(output, "node-queue-pressure");
  await run("node-queue-pressure", process.execPath, ["scripts/tests/runtime-lock-probe.mjs", pressure, "pressure"], 74);
  const pressureIncidents = (await readdir(join(pressure, "incidents"))).filter((name) => name.endsWith(".json"));
  assert.equal(pressureIncidents.length, 1);
  const pressureIncident = JSON.parse(await readFile(join(pressure, "incidents", pressureIncidents[0]), "utf8"));
  assert.equal(pressureIncident.originalError.details.systemCode, "LOG_BACKPRESSURE_TIMEOUT");
  const pressureRun = (await readdir(join(pressure, "runs")))[0];
  const pressureProcess = (await readdir(join(pressure, "runs", pressureRun, "processes")))[0];
  const pressureState = JSON.parse(await readFile(join(pressure, "runs", pressureRun, "processes", pressureProcess, "process.json"), "utf8"));
  assert.equal(pressureState.unconfirmedRange.sequenceKind, "writerSequence");
  assert.equal(pressureState.unconfirmedRange.lastAcceptedSequence, null);
  await run("schema-node-queue-pressure", python, ["scripts/tests/verify_runtime_logging.py", pressure]);
  await run("http-authentication", process.execPath, ["scripts/tests/runtime-logging-http.mjs", join(output, "http")]);
  const probe = join(root, "src-tauri/target/debug/examples", `runtime_logging_probe${suffix}`);
  for (const [mode, expected] of [["normal", 0], ["snapshot-contention", 0], ["error", 0], ["legacy", 0], ["caught-panic", 0], ["panic", 101], ["rotate", 0]]) {
    const directory = join(output, `rust-${mode}`);
    await run(`rust-${mode}`, probe, [mode, directory], expected);
    if (mode === "panic") await run("rust-panic-recovery", probe, ["normal", directory]);
    if (mode !== "legacy") await run(`schema-rust-${mode}`, python, ["scripts/tests/verify_runtime_logging.py", directory]);
  }
  const killedRoot = join(output, "rust-terminated");
  const waiting = spawn(probe, ["wait", killedRoot], { cwd: root, env: environment, windowsHide: true, stdio: "ignore" });
  const waitingExit = new Promise((done, reject) => { waiting.once("error", reject); waiting.once("close", done); });
  const readyDeadline = Date.now() + WRITE_ACK_TIMEOUT_MS + 15000;
  while (!existsSync(join(killedRoot, "probe-ready.json")) && Date.now() < readyDeadline) await delay(20);
  assert.ok(existsSync(join(killedRoot, "probe-ready.json")), "进程尚未完成日志初始化");
  assert.equal(waiting.exitCode, null, "等待检查进程提前退出");
  waiting.kill("SIGKILL");
  await waitingExit;
  await run("rust-termination-recovery", probe, ["normal", killedRoot]);
  await run("schema-rust-termination", python, ["scripts/tests/verify_runtime_logging.py", killedRoot]);
  const incidents = await readdir(join(killedRoot, "incidents"));
  assert.ok(incidents.some((name) => name.endsWith(".json")), "强制结束后没有生成 incident");
  await run("worker-remote", process.execPath, ["scripts/tests/runtime-logging-worker.mjs", join(output, "remote")]);
  for (const [mode, expected] of [["normal", 0], ["snapshot-contention", 0], ["error", 0], ["fatal", 1], ["thread", 1], ["rotate", 0]]) {
    const directory = join(output, `python-${mode}`);
    await run(`python-${mode}`, python, ["scripts/tests/runtime_logging_probe.py", mode, directory], expected);
    await run(`schema-python-${mode}`, python, ["scripts/tests/verify_runtime_logging.py", directory]);
  }
  const cli = join(root, "src-tauri/target/debug", `panoon-tui${suffix}`);
  await run("cli-status", cli, ["diagnostics", "status"], 0, { PANOON_DIAGNOSTICS_DIR: join(output, "cli") });
  await run("cli-list", cli, ["diagnostics", "list"], 0, { PANOON_DIAGNOSTICS_DIR: join(output, "cli") });
  await run("mcp-current-node", process.execPath, ["scripts/tests/runtime-logging-mcp.mjs", process.execPath, "mcp/panoon-mcp.mjs"]);
  const node18 = join(root, ".integration/runtime-logging/node18/node_modules/node/bin/node.exe");
  if (existsSync(node18)) await run("mcp-node18", process.execPath, ["scripts/tests/runtime-logging-mcp.mjs", node18, "mcp/panoon-mcp.mjs"]);
  completed = true;
} finally {
  const result = { completed, generatedAt: new Date().toISOString(), environment: { node: process.version, platform: process.platform, arch: process.arch, python, cargo }, records };
  await writeFile(join(output, "verification.json"), JSON.stringify(result, null, 2));
  process.stdout.write(`检查记录：${output}\n`);
}
