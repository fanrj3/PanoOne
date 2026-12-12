import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { WRITE_ACK_TIMEOUT_MS } from "../../service-runtime/observability/budget.js";
import { dataEngineArgs, interpreterPath, withoutPythonOverrides } from "../../service-runtime/python-runtime.js";

const root = resolve(`.integration/runtime-logging/packaged-${randomUUID()}`);
// The bundled CPython that the app ships (scripts/python-runtime/build.mjs).
const runtime = resolve("src-tauri/binaries/python-runtime");
const executable = interpreterPath(runtime);
const args = dataEngineArgs(join(runtime, "mapillary-runtime", "fetch.py"));
await mkdir(root, { recursive: true });
for (const [mode, request, expected] of [["normal", { action: "operations", provider: "google" }, 0],
  ["error", { action: "session_open", workspaceDir: join(root, "missing-project") }, 1]]) {
  const directory = join(root, mode);
  const child = spawn(executable, args, { windowsHide: true, env: { ...withoutPythonOverrides(process.env), PANOON_DIAGNOSTICS_DIR: directory, PYTHONIOENCODING: "utf-8" }, stdio: ["pipe", "pipe", "pipe"] });
  const stdout = [], stderr = [];
  child.stdout.on("data", (value) => stdout.push(value)); child.stderr.on("data", (value) => stderr.push(value));
  child.stdin.end(JSON.stringify(request));
  const timer = setTimeout(() => child.kill("SIGKILL"), WRITE_ACK_TIMEOUT_MS * 3);
  const code = await new Promise((done, reject) => { child.once("error", reject); child.once("close", done); });
  clearTimeout(timer);
  await writeFile(join(root, `${mode}.stdout.log`), Buffer.concat(stdout));
  await writeFile(join(root, `${mode}.stderr.log`), Buffer.concat(stderr));
  assert.equal(code, expected, Buffer.concat(stderr).toString("utf8"));
  if (mode === "normal") for (const line of Buffer.concat(stdout).toString("utf8").trim().split("\n")) assert.ok(JSON.parse(line));
  else {
    const names = (await readdir(join(directory, "reports"))).filter((name) => name.endsWith(".json"));
    assert.ok(names.length);
    const report = JSON.parse(await readFile(join(directory, "reports", names[0]), "utf8"));
    assert.equal(report.bundle.schemaVersion, 2);
    assert.ok(report.bundle.events.some((event) => event.error?.name === "ValueError" && event.error.message.includes("项目文件夹不存在")));
  }
}
process.stdout.write(JSON.stringify({ executable, directory: root }) + "\n");
