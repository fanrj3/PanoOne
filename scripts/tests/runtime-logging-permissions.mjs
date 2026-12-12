import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline";

if (process.platform !== "win32") throw new Error("当前验证使用 Windows 目录权限");
const root = resolve(`.integration/runtime-logging/permissions-${randomUUID()}`);
await mkdir(root, { recursive: true });
const python = process.env.PANOON_MAPILLARY_PYTHON ?? resolve(".build-tools/mapillary-env/Scripts/python.exe");
const probe = resolve("src-tauri/target/debug/examples/runtime_logging_probe.exe");
async function execute(command, args) {
  const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
  const stdout = [], stderr = []; child.stdout.on("data", (value) => stdout.push(value)); child.stderr.on("data", (value) => stderr.push(value));
  const code = await new Promise((done, reject) => { child.once("error", reject); child.once("close", done); });
  return { code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") };
}
const permissions = async (directory, action) => {
  const result = await execute(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", resolve("scripts/tests/runtime-directory-access.ps1"), "-Directory", directory, "-Action", action]);
  assert.equal(result.code, 0, result.stderr);
};
const targets = [
  { name: "node", command: process.execPath, args: (directory) => ["scripts/tests/runtime-lock-probe.mjs", directory, "permissions"] },
  { name: "python", command: python, args: (directory) => ["scripts/tests/runtime_lock_probe.py", directory, "permissions"] },
  { name: "rust", command: probe, args: (directory) => ["permissions", directory] },
];
const records = [];
for (const target of targets) {
  const directory = join(root, target.name); await mkdir(directory);
  const child = spawn(target.command, target.args(directory), { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
  const exited = new Promise((done, reject) => { child.once("error", reject); child.once("close", done); });
  const lines = createInterface({ input: child.stdout });
  const errors = []; child.stderr.on("data", (value) => errors.push(value));
  const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
  try {
    const ready = await Promise.race([new Promise((done) => lines.once("line", done)), exited.then(() => { throw new Error(Buffer.concat(errors).toString("utf8") || "写入进程提前退出"); })]);
    assert.equal(JSON.parse(ready).ready, true);
    await permissions(directory, "deny-write"); child.stdin.end("write\n");
    const code = await exited;
    assert.equal(code, 74, Buffer.concat(errors).toString("utf8"));
    assert.match(Buffer.concat(errors).toString("utf8"), /LOG_WRITE_FAILED/);
    records.push({ runtime: target.name, exitCode: code });
  } finally {
    clearTimeout(timer); if (child.exitCode === null) { child.kill("SIGKILL"); await exited; }
    lines.close(); await permissions(directory, "restore");
    await writeFile(join(root, `${target.name}.stderr.log`), Buffer.concat(errors));
  }
  const recovery = await execute(probe, ["normal", directory]); assert.equal(recovery.code, 0, recovery.stderr);
  const schema = await execute(python, ["scripts/tests/verify_runtime_logging.py", directory]); assert.equal(schema.code, 0, schema.stderr);
}
await writeFile(join(root, "verification.json"), JSON.stringify({ completed: true, records }, null, 2));
process.stdout.write(JSON.stringify({ directory: root, checks: records.length }) + "\n");
