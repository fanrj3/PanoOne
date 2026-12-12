import { join, resolve } from "node:path";
import { tryLockDirectory, atomicJson } from "../../service-runtime/observability/storage.js";
import { defaultSettings } from "../../service-runtime/observability/settings.js";
import { createRuntimeLogger } from "../../service-runtime/observability/logger.js";
import { rename, mkdir } from "node:fs/promises";

const root = resolve(process.argv[2]);
const mode = process.argv[3];
if (mode === "pressure") {
  await mkdir(root, { recursive: true });
  await atomicJson(join(root, "settings.json"), { ...defaultSettings, level: "debug", debugExpiresAtMillis: Date.now() + 1800000 });
}
const logger = ["hold", "permissions", "obstruction", "pressure"].includes(mode) ? createRuntimeLogger({ root }) : null;
if (logger) await logger.ready;
if (mode === "pressure") {
  const pending = [];
  for (let count = 0; count < 5000; count += 1) pending.push(logger.recordEvent("info", "operation.progress", "队列容量检查", { count, summary: "x".repeat(7900) }));
  await Promise.all(pending);
  throw new Error("超过队列容量后，记录器仍然接受全部事件");
}
if (mode === "obstruction") {
  await rename(join(logger.directory, "events.jsonl"), join(logger.directory, "events-held"));
  await mkdir(join(logger.directory, "events.jsonl"));
  await logger.recordEvent("info", "operation.started", "日志文件状态检查");
  await logger.flushLogs();
  throw new Error("日志文件位置已经成为目录，记录器仍然确认同步成功");
}
if (mode === "permissions") {
  process.stdout.write(JSON.stringify({ ready: true }) + "\n");
  await new Promise((done) => process.stdin.once("data", done));
  await logger.recordEvent("info", "operation.started", "目录写入权限检查"); await logger.flushLogs();
  throw new Error("目录禁止写入后，日志仍然确认保存成功");
}
const release = await tryLockDirectory(join(root, "probe.guard"));
process.stdout.write(JSON.stringify({ acquired: Boolean(release) }) + "\n");
if (release && mode === "hold") await new Promise(() => { setInterval(() => {}, 1000); });
if (release) await release();
if (logger) await logger.close();
