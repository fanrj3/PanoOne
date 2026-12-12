import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { WRITE_ACK_TIMEOUT_MS } from "../../service-runtime/observability/budget.js";

const { values } = parseArgs({ options: {
  baseline: { type: "string" },
  fixed: { type: "string", default: "src-tauri/target/debug/panoon-maintenance.exe" },
  probe: { type: "string", default: "src-tauri/target/debug/examples/runtime_logging_probe.exe" },
} });
assert.equal(process.platform, "win32", "安装维护检查需要 Windows");
const fixed = resolve(values.fixed);
const probe = resolve(values.probe);
const baseline = values.baseline ? resolve(values.baseline) : null;
for (const path of [fixed, probe, baseline].filter(Boolean)) assert.ok(existsSync(path), `程序不存在：${path}`);
const root = resolve(`.integration/runtime-logging/clock-${randomUUID()}`);
await mkdir(root, { recursive: true });
const verification = { completed: false, directory: root, timestamp: new Date().toISOString(), commands: [] };

function start(command, args, directory) {
  const environment = { ...process.env, PANOON_DIAGNOSTICS_DIR: directory,
    PANOON_RUNTIME_STATE_DIR: join(root, "runtime-state"),
    PANOON_LOG_RUN_ID: randomUUID(), PANOON_LOG_PROCESS_ID: randomUUID() };
  delete environment.PANOON_LOG_PARENT_PROCESS_ID;
  const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: environment });
  const stdout = [], stderr = [];
  child.stdout.on("data", (data) => stdout.push(data));
  child.stderr.on("data", (data) => stderr.push(data));
  const started = Date.now();
  const timeout = setTimeout(() => child.kill("SIGKILL"), WRITE_ACK_TIMEOUT_MS * 3);
  const completed = new Promise((done, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode, signal) => {
      clearTimeout(timeout);
      const result = { command, args, exitCode, signal, durationMs: Date.now() - started,
        stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") };
      verification.commands.push(result);
      done(result);
    });
  });
  return { child, completed, stderr };
}

async function succeed(command, args, directory) {
  const result = await start(command, args, directory).completed;
  assert.equal(result.exitCode, 0, `${basename(command)} 执行失败：${result.stderr}`);
  assert.equal(result.signal, null);
  return result;
}

async function retentionFiles(directory) {
  const paths = [];
  for (const run of await readdir(join(directory, "runs"), { withFileTypes: true })) {
    if (!run.isDirectory()) continue;
    const runDirectory = join(directory, "runs", run.name);
    paths.push(join(runDirectory, "run.json"));
    for (const process of await readdir(join(runDirectory, "processes"), { withFileTypes: true })) {
      if (!process.isDirectory()) continue;
      const processDirectory = join(runDirectory, "processes", process.name);
      for (const file of await readdir(processDirectory)) {
        if (file === "events.jsonl" || /^events\.jsonl\.[1-7]$/.test(file)) paths.push(join(processDirectory, file));
      }
    }
  }
  for (const file of await readdir(join(directory, "reports"))) {
    if (file.endsWith(".json")) paths.push(join(directory, "reports", file));
  }
  return paths;
}

async function seed(directory) {
  await mkdir(directory, { recursive: true });
  const result = await succeed(probe, ["normal", directory], directory);
  const receipt = JSON.parse(result.stdout);
  const report = JSON.parse(await readFile(receipt.path, "utf8"));
  assert.ok(report.bundle.events.some((event) => event.event === "operation.started"));
  return receipt;
}

async function setTimes(paths, timestamp) {
  const records = [];
  for (const path of paths) {
    const bytes = await readFile(path);
    await utimes(path, timestamp, timestamp);
    records.push({ path, bytes: bytes.length, modifiedAt: (await stat(path)).mtime.toISOString(),
      sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  return records;
}

try {
  if (baseline) {
    const directory = join(root, "baseline-diagnostics");
    await seed(directory);
    verification.baselineFiles = await setTimes(await retentionFiles(directory), new Date(Date.now() + 48 * 3600_000));
    const installation = join(root, "baseline-installation");
    const result = await start(baseline, ["--install-dir", installation, "prepare"], directory).completed;
    assert.equal(result.exitCode, 74, `原始维护程序未产生预期错误：${result.stderr}`);
    assert.match(result.stderr, /LOG_WRITE_FAILED: second time provided was later than self/);
    verification.baseline = { exitCode: result.exitCode, reproduced: true };
    const cleanDirectory = join(root, "baseline-clean-diagnostics");
    const cleanInstallation = join(root, "baseline-clean-installation");
    for (const action of ["prepare", "check", "finish"]) {
      await succeed(baseline, ["--install-dir", cleanInstallation, action], cleanDirectory);
      if (action === "prepare") assert.ok(existsSync(join(cleanInstallation, ".panoon-maintenance")), "原始程序没有保存维护标记");
      if (action === "finish") assert.equal(existsSync(cleanInstallation), false, "原始程序没有清理空的安装目录");
    }
    verification.baseline.cleanDirectoryActions = ["prepare", "check", "finish"];
  }

  const directory = join(root, "fixed-diagnostics");
  const futureReceipt = await seed(directory);
  const futurePaths = await retentionFiles(directory);
  const oldReceipt = await seed(directory);
  const oldPaths = (await retentionFiles(directory)).filter((path) => !futurePaths.includes(path));
  assert.ok(oldPaths.some((path) => basename(path) === "run.json"));
  assert.ok(oldPaths.includes(oldReceipt.path));
  verification.futureFiles = await setTimes(futurePaths, new Date(Date.now() + 48 * 3600_000));
  verification.expiredFiles = await setTimes(oldPaths, new Date(Date.now() - 365 * 24 * 3600_000));

  const installation = join(root, "fixed-installation");
  for (const action of ["prepare", "check", "finish"]) {
    await succeed(fixed, ["--install-dir", installation, action], directory);
    if (action === "prepare") assert.ok(existsSync(join(installation, ".panoon-maintenance")), "维护标记没有保存");
    if (action === "finish") assert.equal(existsSync(installation), false, "维护结束后空的安装目录仍然存在");
  }
  verification.maintenanceActions = ["prepare", "check", "finish"];

  const maintenanceStarted = Date.now();
  const running = start(probe, ["maintenance-contention", directory], directory);
  try {
    const deadline = Date.now() + WRITE_ACK_TIMEOUT_MS + 15000;
    for (;;) {
      assert.equal(running.child.exitCode, null, `日志检查进程提前结束：${Buffer.concat(running.stderr).toString("utf8")}`);
      assert.ok(Date.now() < deadline, "后台日志清理没有在允许时间内完成");
      const statePath = join(directory, "maintenance.json");
      if (existsSync(statePath)) {
        const state = JSON.parse(await readFile(statePath, "utf8"));
        const progressPath = join(directory, "progress-rust.json");
        const progress = existsSync(progressPath) ? JSON.parse(await readFile(progressPath, "utf8")) : null;
        if (state.completedAtMillis >= maintenanceStarted && progress?.count > 0) {
          verification.retention = state;
          verification.progress = progress;
          break;
        }
      }
      await delay(100);
    }
    for (const path of oldPaths) assert.equal(existsSync(path), false, `过期文件仍然存在：${path}`);
    for (const record of verification.futureFiles) {
      const bytes = await readFile(record.path);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), record.sha256, `未来时间文件内容发生变化：${record.path}`);
      assert.ok((await stat(record.path)).mtimeMs > Date.now(), `未来时间文件被改写：${record.path}`);
    }
    assert.ok(existsSync(futureReceipt.path));
    await writeFile(join(directory, "contention-stop"), "");
    const result = await running.completed;
    assert.equal(result.exitCode, 0, result.stderr);
    const receipt = JSON.parse(result.stdout);
    const report = JSON.parse(await readFile(receipt.path, "utf8"));
    assert.ok(report.bundle.events.some((event) => event.event === "telemetry.summary"
      && event.data.summary.groups.some((group) => group.action === "contention-rust" && group.count > 0)));
    assert.equal(report.bundle.events.some((event) => event.level === "fatal"), false);
    verification.report = { path: receipt.path, events: report.bundle.events.length };
  } finally {
    if (running.child.exitCode === null) running.child.kill("SIGKILL");
    await running.completed;
  }
  verification.completed = true;
} finally {
  await writeFile(join(root, "verification.json"), JSON.stringify(verification, null, 2));
  process.stdout.write(JSON.stringify({ directory: root, completed: verification.completed }) + "\n");
}
