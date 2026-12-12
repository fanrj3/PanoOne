import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile, appendFile, rename, unlink } from "node:fs/promises";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRuntimeLogger } from "../../service-runtime/observability/logger.js";
import { atomicJson, lockDirectory, captureSnapshot, copySnapshot } from "../../service-runtime/observability/storage.js";
import { defaultSettings } from "../../service-runtime/observability/settings.js";

const mode = process.argv[2];
const expectedVersion = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")).version;
if (mode === "node-writer") {
  const root = resolve(process.argv[3]);
  const logger = createRuntimeLogger({ root, component: "controller" });
  await logger.ready;
  const deadline = Date.now() + 60000;
  let count = 0;
  while (!existsSync(join(root, "contention-stop"))) {
    assert.ok(Date.now() < deadline, "并发日志检查超过允许时间");
    await logger.recordEvent("info", "operation.progress", "并发日志保存检查", { count: ++count, action: "contention-node" });
    await logger.flushLogs();
    await atomicJson(join(root, "progress-node.json"), { count, identity: logger.identity });
    await delay(80);
  }
  process.stdout.write(JSON.stringify(await logger.createDiagnosticsReport()) + "\n");
  await logger.close();
} else {
  const root = resolve(`.integration/runtime-logging/contention-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  await atomicJson(join(root, "settings.json"), { ...defaultSettings, level: "debug", debugExpiresAtMillis: Date.now() + 1800000 });
  const source = join(root, "snapshot-node.jsonl");
  const target = join(root, "snapshot-node-copy.jsonl");
  await writeFile(source, '{"count":1}\n');
  const snapshot = await captureSnapshot(source, target);
  await appendFile(source, '{"count":2}\n');
  await rename(source, `${source}.rotated`);
  await unlink(`${source}.rotated`);
  await copySnapshot(snapshot);
  assert.equal(await readFile(target, "utf8"), '{"count":1}\n');
  const release = await lockDirectory(join(root, "retention.guard"));
  let released = false;
  const suffix = process.platform === "win32" ? ".exe" : "";
  const python = process.env.PANOON_MAPILLARY_PYTHON ?? resolve(".build-tools/mapillary-env", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const commands = [
    ["node", process.execPath, ["scripts/tests/runtime-logging-contention.mjs", "node-writer", root]],
    ["python", python, ["scripts/tests/runtime_logging_probe.py", "maintenance-contention", root]],
    ["rust", resolve(`src-tauri/target/debug/examples/runtime_logging_probe${suffix}`), ["maintenance-contention", root]],
  ];
  const children = commands.map(([name, command, args]) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PANOON_LOG_RUN_ID: randomUUID(), PANOON_LOG_PROCESS_ID: randomUUID() } });
    const stdout = [], stderr = [];
    child.stdout.on("data", (data) => stdout.push(data)); child.stderr.on("data", (data) => stderr.push(data));
    const completed = new Promise((done, reject) => { child.once("error", reject); child.once("close", (code) => done(code)); });
    return { name, child, completed, stdout, stderr };
  });
  const progress = async (name) => JSON.parse(await readFile(join(root, `progress-${name}.json`), "utf8"));
  const assertRunning = () => {
    for (const item of children) assert.equal(item.child.exitCode, null, `${item.name} 提前结束：${Buffer.concat(item.stderr)}`);
  };
  try {
    const deadline = Date.now() + 20000;
    while (!children.every(({ name }) => existsSync(join(root, `progress-${name}.json`)))) {
      assertRunning(); assert.ok(Date.now() < deadline, "实际进程未完成日志初始化"); await delay(50);
    }
    let during = await Promise.all(children.map(({ name }) => progress(name)));
    const samples = [during.map((item) => item.count)];
    for (let sample = 0; sample < 3; sample += 1) {
      await delay(4000); assertRunning();
      const current = await Promise.all(children.map(({ name }) => progress(name)));
      for (let index = 0; index < children.length; index += 1) {
        assert.ok(current[index].count > during[index].count, `${children[index].name} 在文件锁占用期间停止保存日志`);
        assert.equal(current[index].identity.version, expectedVersion);
      }
      during = current;
      samples.push(during.map((item) => item.count));
    }
    await release(); released = true;
    const maintenanceDeadline = Date.now() + 15000;
    while (!existsSync(join(root, "maintenance.json"))) {
      assertRunning(); assert.ok(Date.now() < maintenanceDeadline, "文件锁释放后维护任务未完成"); await delay(100);
    }
    await writeFile(join(root, "contention-stop"), "");
    const records = [];
    for (const item of children) {
      const exitCode = await item.completed;
      assert.equal(exitCode, 0, Buffer.concat(item.stderr).toString("utf8"));
      const receipt = JSON.parse(Buffer.concat(item.stdout).toString("utf8"));
      const report = JSON.parse(await readFile(receipt.path, "utf8"));
      assert.ok(report.bundle.events.some((event) => event.data.action === `contention-${item.name}` && event.data.count >= during[records.length].count));
      assert.equal(report.bundle.events.some((event) => event.level === "fatal"), false);
      records.push({ runtime: item.name, exitCode, events: report.bundle.events.length, progressDuringContention: during[records.length].count });
    }
    await writeFile(join(root, "verification.json"), JSON.stringify({ completed: true, lockHeldSeconds: 12, samples, records }, null, 2));
    process.stdout.write(JSON.stringify({ directory: root, records }) + "\n");
  } finally {
    if (!released) await release();
    for (const item of children) if (item.child.exitCode === null) item.child.kill("SIGKILL");
    await Promise.all(children.map((item) => item.completed));
  }
}
