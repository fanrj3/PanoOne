import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const root = fileURLToPath(new URL("../../", import.meta.url));
const output = join(root, ".integration/runtime-logging", `final-${randomUUID()}`);
await mkdir(join(output, "temp"), { recursive: true });
const npm = process.env.npm_execpath ?? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
if (!existsSync(npm)) throw new Error("需要可执行 npm 的 Node.js 安装");
const environment = { ...process.env, CARGO_HOME: join(root, ".build-tools/cargo"), RUSTUP_HOME: join(root, ".build-tools/rustup"),
  PATH: `${join(root, ".build-tools/cargo/bin")}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`,
  PANOON_MAPILLARY_PYTHON: join(root, ".build-tools/mapillary-env", process.platform === "win32" ? "Scripts/python.exe" : "bin/python"),
  TEMP: join(output, "temp"), TMP: join(output, "temp"), CARGO_BUILD_JOBS: "1", RUST_TEST_THREADS: "1", PYTHONIOENCODING: "utf-8" };
environment.PANOON_TEST_PYTHON = environment.PANOON_MAPILLARY_PYTHON;
const records = [];
async function run(name, command, args, { cwd = root, timeout = 600000 } = {}) {
  const started = performance.now();
  const stdoutPath = join(output, `${name}.stdout.log`), stderrPath = join(output, `${name}.stderr.log`);
  const stdout = createWriteStream(stdoutPath), stderr = createWriteStream(stderrPath);
  const child = spawn(command, args, { cwd, env: { ...environment, PANOON_DIAGNOSTICS_DIR: join(output, name, "diagnostics"),
    PANOON_RUNTIME_STATE_DIR: join(output, name, "runtime"), PANOON_CLI_CONFIG: join(output, name, "cli.json"),
    PANOON_AREA_JOB_STATE_FILE: join(output, name, "area.json"), PANOON_DISTRIBUTED_STATE_FILE: join(output, name, "distributed.json") }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(stdout); child.stderr.pipe(stderr);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    else child.kill("SIGKILL");
  }, timeout);
  const code = await new Promise((done, reject) => { child.once("error", reject); child.once("close", done); });
  clearTimeout(timer);
  await Promise.all([new Promise((done) => stdout.closed ? done() : stdout.once("close", done)), new Promise((done) => stderr.closed ? done() : stderr.once("close", done))]);
  const result = { name, command, args, exitCode: code, timedOut, passed: code === 0 && !timedOut, durationMs: performance.now() - started, stdoutPath, stderrPath };
  records.push(result);
  await writeFile(join(output, "verification.json"), JSON.stringify({ completed: false, records }, null, 2));
  process.stdout.write(`${name}: ${result.passed ? "passed" : "failed"} (${Math.round(result.durationMs)} ms)\n`);
  return result;
}
const node = (name, args, options) => run(name, process.execPath, args, options);
const npmRun = (name, args, options) => node(name, [npm, ...args], options);

await npmRun("frontend", ["run", "build"]);
await npmRun("mcp-pack", ["pack", "--silent", "--pack-destination", join(root, ".integration/runtime-logging")], { cwd: join(root, "mcp") });
const install = join(output, "mcp-install");
await mkdir(install);
await npmRun("mcp-install", ["install", "--prefix", install, "--no-save", "--ignore-scripts", "--package-lock=false", join(root, ".integration/runtime-logging/panoon-mcp-0.2.24.tgz")]);
const mcp = join(install, "node_modules/panoon-mcp/panoon-mcp.mjs");
await node("mcp-node24", ["scripts/tests/runtime-logging-mcp.mjs", process.execPath, mcp]);
const node18 = join(root, ".integration/runtime-logging/node18/node_modules/node/bin/node.exe");
if (existsSync(node18)) await node("mcp-node18", ["scripts/tests/runtime-logging-mcp.mjs", node18, mcp]);
await node("python-build", ["scripts/build-mapillary-runtime.mjs"]);
await node("python-package", ["scripts/tests/runtime-logging-packaged.mjs"]);
for (let index = 1; index <= 3; index += 1) await node(`capacity-${index}`, ["scripts/tests/runtime-logging-capacity.mjs"]);
await npmRun("runtime-logging", ["run", "test:runtime-logging"]);
await npmRun("rust-cli", ["run", "test:cli"]);
await npmRun("rust-desktop", ["run", "test:rust"]);
await node("service-runtime", ["--test", "--test-concurrency=1"], { cwd: join(root, "service-runtime") });
const capacity = [];
for (const item of records.filter((item) => item.name.startsWith("capacity-") && item.passed)) capacity.push(JSON.parse(await readFile(item.stdoutPath, "utf8")));
const median = (values) => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
await writeFile(join(output, "verification.json"), JSON.stringify({ completed: true, passed: records.every((item) => item.passed),
  generatedAt: new Date().toISOString(), records, capacity, capacityMedians: capacity.length ? {
    reportDurationMs: median(capacity.map((item) => item.reportDurationMs)), reportAdditionalPeakBytes: median(capacity.map((item) => item.reportAdditionalPeakBytes)) } : null }, null, 2));
process.stdout.write(`检查记录：${output}\n`);
if (records.some((item) => !item.passed)) process.exitCode = 1;
