import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { compose } from "node:stream";
import { createRequire } from "node:module";
import { createRuntimeLogger } from "../../service-runtime/observability/logger.js";
import { defaultSettings } from "../../service-runtime/observability/settings.js";

const require = createRequire(new URL("../../service-runtime/package.json", import.meta.url));
const Parser = require("stream-json/Parser.js");
const Pick = require("stream-json/filters/Pick.js");
const StreamValues = require("stream-json/streamers/StreamValues.js");
const StreamArray = require("stream-json/streamers/StreamArray.js");

const root = resolve(`.integration/runtime-logging/capacity-${randomUUID()}`);
await mkdir(root, { recursive: true });
await writeFile(join(root, "settings.json"), JSON.stringify({ ...defaultSettings, level: "debug", debugExpiresAtMillis: Date.now() + 1800000 }));
const logger = createRuntimeLogger({ root });
await logger.ready;
const initialMemory = process.memoryUsage();
const started = performance.now();
for (let count = 0; count < 9000; count += 1) {
  await logger.recordEvent("info", "operation.progress", "报告容量检查", { count, summary: "x".repeat(7900) });
}
await logger.flushLogs();
const afterWritingMemory = process.memoryUsage();
const peakBeforeReportBytes = process.resourceUsage().maxRSS * 1024;
const reportStarted = performance.now();
const report = await logger.createDiagnosticsReport({ scope: "run" });
const reportDurationMs = performance.now() - reportStarted;
const afterReportMemory = process.memoryUsage();
const reportAdditionalPeakBytes = Math.max(0, process.resourceUsage().maxRSS * 1024 - peakBeforeReportBytes);
await logger.close();
const peakRssBytes = process.resourceUsage().maxRSS * 1024;
const bytes = (await stat(report.path)).size;
assert.ok(bytes <= 8 * 1024 * 1024, `报告超过 8 MiB：${bytes}`);
const metadata = compose(createReadStream(report.path), new Parser(), new Pick({ filter: "bundle.collection" }), new StreamValues());
let collection;
for await (const entry of metadata) { assert.equal(collection, undefined); collection = entry.value; }
assert.equal(collection.completeForRequestedScope, false);
assert.ok(collection.omissions.some((item) => item.reason === "sizeLimit"));
let eventCount = 0;
const events = compose(createReadStream(report.path), new Parser(), new Pick({ filter: "bundle.events" }), new StreamArray());
for await (const { value: event } of events) { assert.equal(logger.validate(event), true); eventCount += 1; }
assert.ok(eventCount > 0 && eventCount < 9001);
const result = { directory: root, bytes, eventCount, peakRssBytes, memoryBudgetBytes: 128 * 1024 * 1024,
  initialMemory, afterWritingMemory, afterReportMemory,
  peakBeforeReportBytes, reportAdditionalPeakBytes, reportMemoryBudgetBytes: 32 * 1024 * 1024,
  reportDurationMs, durationMs: performance.now() - started };
await writeFile(join(root, "verification.json"), JSON.stringify(result, null, 2));
process.stdout.write(JSON.stringify(result) + "\n");
assert.ok(peakRssBytes <= result.memoryBudgetBytes, `日志与报告进程超过 128 MiB：${peakRssBytes}`);
assert.ok(reportAdditionalPeakBytes <= result.reportMemoryBudgetBytes, `报告新增峰值内存超过 32 MiB：${reportAdditionalPeakBytes}`);
