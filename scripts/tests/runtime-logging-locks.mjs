import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile, readdir, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline";

const root = resolve(`.integration/runtime-logging/locks-${randomUUID()}`);
await mkdir(root, { recursive: true });
const suffix = process.platform === "win32" ? ".exe" : "";
const targets = [
  { name: "node", command: process.execPath, args: (directory, hold) => ["scripts/tests/runtime-lock-probe.mjs", directory, hold ? "hold" : "check"] },
  { name: "python", command: process.env.PANOON_MAPILLARY_PYTHON ?? resolve(".build-tools/mapillary-env", process.platform === "win32" ? "Scripts/python.exe" : "bin/python"), args: (directory, hold) => ["scripts/tests/runtime_lock_probe.py", directory, hold ? "hold" : "check"] },
  { name: "rust", command: resolve(`src-tauri/target/debug/examples/runtime_logging_probe${suffix}`), args: (directory, hold) => [hold ? "lock-hold" : "lock-check", directory] },
];
const records = [];
for (const owner of targets) {
  const directory = join(root, owner.name);
  await mkdir(directory);
  const child = spawn(owner.command, owner.args(directory, true), { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((done, reject) => { child.once("error", reject); child.once("close", done); });
  const lines = createInterface({ input: child.stdout });
  const errors = []; child.stderr.on("data", (value) => errors.push(value));
  const timer = setTimeout(() => child.kill("SIGKILL"), 90000);
  try {
    const first = await Promise.race([new Promise((done) => lines.once("line", done)), exited.then(() => { throw new Error(Buffer.concat(errors).toString("utf8") || "持有锁的进程提前退出"); })]);
    assert.equal(JSON.parse(first).acquired, true);
    for (const contender of targets) {
      const check = spawn(contender.command, contender.args(directory, false), { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      const output = [], error = []; check.stdout.on("data", (value) => output.push(value)); check.stderr.on("data", (value) => error.push(value));
      assert.equal(await new Promise((done, reject) => { check.once("error", reject); check.once("close", done); }), 0, Buffer.concat(error).toString("utf8"));
      assert.equal(JSON.parse(Buffer.concat(output).toString("utf8")).acquired, false);
      records.push({ owner: owner.name, contender: contender.name, whileRunning: "locked" });
    }
    for (const name of await readdir(join(directory, "incidents"))) if (name.endsWith(".json")) {
      const incident = JSON.parse(await readFile(join(directory, "incidents", name), "utf8"));
      assert.notEqual(incident.originalError?.code, "PROCESS_ABNORMAL_EXIT", "正在执行的进程被登记为异常结束");
    }
    child.kill("SIGKILL"); await exited;
    for (const contender of targets) {
      const check = spawn(contender.command, contender.args(directory, false), { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      const output = [], error = []; check.stdout.on("data", (value) => output.push(value)); check.stderr.on("data", (value) => error.push(value));
      assert.equal(await new Promise((done, reject) => { check.once("error", reject); check.once("close", done); }), 0, Buffer.concat(error).toString("utf8"));
      assert.equal(JSON.parse(Buffer.concat(output).toString("utf8")).acquired, true);
      records.push({ owner: owner.name, contender: contender.name, afterTermination: "released" });
    }
  } finally { clearTimeout(timer); lines.close(); if (child.exitCode === null) { child.kill("SIGKILL"); await exited; } }
}
await writeFile(join(root, "verification.json"), JSON.stringify({ completed: true, platform: process.platform, records }, null, 2));
process.stdout.write(JSON.stringify({ directory: root, checks: records.length }) + "\n");
