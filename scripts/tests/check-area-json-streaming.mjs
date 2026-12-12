import assert from "node:assert/strict";
import { constants as bufferConstants } from "node:buffer";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, createWriteStream, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import JsonlStringer from "../../service-runtime/node_modules/stream-json/jsonl/Stringer.js";
import { createAreaJobJournalWriter, loadAreaJobJournal } from "../../service-runtime/area/journal.js";
import { writeAreaJobOutputs, writeAreaJobOutputsSafely } from "../../service-runtime/area/outputs.js";
import { persistAreaJobQueueState } from "../../service-runtime/area/queue.js";
import { jsonArrayValues, jsonLineValues, readJsonFile, writeJsonFile } from "../../service-runtime/util/json-streams.js";
import { createServer } from "../../service-runtime/server.js";
import { listenOnFetchablePort } from "../../service-runtime/listen-support.mjs";

const { values } = parseArgs({ options: { source: { type: "string" }, python: { type: "string" }, large: { type: "boolean" } } });
assert.ok(values.source, "需要提供真实 Google 采集目录。");
const source = resolve(values.source);
const root = resolve(".integration", "metadata-streaming", randomUUID());
mkdirSync(root, { recursive: true });
const queue = await readJsonFile(join(source, "queue.json"));
const saved = queue.jobs.find((item) => item.snapshot.state === "completed" && item.snapshot.progress.uniquePanoIds > 0);
assert.ok(saved, "来源目录需要包含已经完成的真实采集任务。");
const originalPath = join(source, `area-metadata-${saved.jobId}.json`);
const original = await readJsonFile(originalPath);
const sourceJournal = join(source, ".panoon-area", `${saved.jobId}.ndjson`);
const entries = [];
for await (const entry of jsonLineValues(sourceJournal)) entries.push(entry.value);
assert.equal(entries[0].type, "header");
const job = { ...structuredClone(saved), request: { ...saved.request, outputDir: root }, result: original,
  journalPath: join(root, ".panoon-area", `${saved.jobId}.ndjson`) };
const writer = await createAreaJobJournalWriter(job.journalPath, job.request);
for (const entry of entries.slice(1, 101)) writer.append(entry);
assert.equal(writer.flush(), true);
const prefixBytes = writer.committedBytes;
for (const entry of entries.slice(101)) writer.append(entry);
assert.equal(writer.flush(), true);
const loaded = await loadAreaJobJournal(job.journalPath, job.request);
assert.equal(loaded.successResults.length, original.successResults.length);
assert.equal(loaded.completedProbeKeys.size, original.checkedLocations);
job.snapshot.result = { ...job.snapshot.result, ...await writeAreaJobOutputs(job), journalBytes: writer.committedBytes };
const written = await readJsonFile(job.snapshot.result.outputPath);
assert.deepEqual(written.successResults, original.successResults);
assert.deepEqual(written.uniquePanoIds, original.uniquePanoIds);
assert.equal(statSync(job.snapshot.result.outputPath).size > 0, true);
await assert.rejects(loadAreaJobJournal(join(root, "missing.ndjson"), null, { required: true }), /缺失/);
const damaged = join(root, "damaged.ndjson");
writeFileSync(damaged, JSON.stringify(entries[0]) + "\n" + JSON.stringify(entries[1]).slice(0, -5));
await assert.rejects(loadAreaJobJournal(damaged));
const blocker = join(root, "ordinary-file");
writeFileSync(blocker, "文件访问验证");
const failed = await writeAreaJobOutputsSafely({ ...job, request: { ...job.request, outputDir: join(blocker, "output") } });
assert.ok(failed.outputError);
assert.deepEqual((await readJsonFile(job.snapshot.result.outputPath)).successResults, original.successResults);

async function startService(current) {
  const stateFile = join(root, "queue.json");
  persistAreaJobQueueState(stateFile, new Map([[current.jobId, current]]), [], "");
  const server = createServer({ areaJobStateFile: stateFile });
  const port = await listenOnFetchablePort(server);
  return { url: `http://127.0.0.1:${port}`, server, async close() {
    await server.shutdownAreaJobs();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  } };
}

let service = await startService(job);
try {
  const response = await fetch(`${service.url}/v1/area/jobs/${job.jobId}/result`);
  assert.equal(response.status, 200);
  const received = await response.json();
  assert.deepEqual(received.successResults, original.successResults);
  assert.equal(received.executionId, job.snapshot.executionId);
  assert.equal(received.revision, job.snapshot.terminalRevision ?? job.snapshot.revision);
  const preview = await (await fetch(`${service.url}/v1/area/jobs/${job.jobId}/result?view=preview`)).json();
  assert.equal(preview.successCount, original.successResults.length);
  const refused = await fetch(`${service.url}/v1/area/jobs/${job.jobId}/journal?executionId=${randomUUID()}`);
  assert.equal(refused.status, 409);
  if (values.python) {
    await new Promise((resolve, reject) => {
      const child = spawn(values.python, ["scripts/tests/check_google_storage.py", "--url", service.url,
        "--job-id", job.jobId, "--directory", join(root, "python"), "--original", originalPath,
        "--prefix-bytes", String(prefixBytes)], { windowsHide: true, stdio: "inherit" });
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`Python 验证退出：${code}`)));
    });
  }
} finally { await service.close(); }
console.log(JSON.stringify({ stage: "functional", records: original.successResults.length,
  probes: loaded.completedProbeKeys.size, directory: root }));

if (values.large) {
  const limit = bufferConstants.MAX_STRING_LENGTH;
  const recordCharacters = original.successResults.reduce((sum, row) => sum + JSON.stringify(row).length + 1, 0);
  const copies = Math.ceil((limit + 16 * 1024 * 1024) / recordCharacters);
  const count = copies * original.successResults.length;
  const expectedHash = createHash("sha256");
  function* repeatedRecords() {
    for (let iteration = 0; iteration < copies; iteration += 1) {
      for (const row of original.successResults) {
        expectedHash.update(JSON.stringify(row));
        yield row;
      }
    }
  }
  const capacityPath = join(root, "large-result.json");
  let lastReport = 0;
  await writeJsonFile(capacityPath, { ...original, successResults: Readable.from(repeatedRecords()) }, (bytes) => {
    if (Date.now() - lastReport > 15_000) { lastReport = Date.now(); console.log(JSON.stringify({ stage: "large-write", bytes })); }
  });
  assert.ok(statSync(capacityPath).size > limit);
  const checksum = createHash("sha256");
  let actualCount = 0;
  for await (const row of jsonArrayValues(capacityPath, "successResults")) {
    checksum.update(JSON.stringify(row));
    actualCount += 1;
  }
  assert.equal(actualCount, count);
  const expectedDigest = expectedHash.digest("hex");
  assert.equal(checksum.digest("hex"), expectedDigest);
  const largeJournal = join(root, "large-journal.ndjson");
  const journalCharacters = entries.slice(1).reduce((sum, row) => sum + JSON.stringify(row).length + 1, 0);
  const journalCopies = Math.ceil((limit + 16 * 1024 * 1024) / journalCharacters);
  await pipeline(Readable.from((function* () {
    yield entries[0];
    for (let iteration = 0; iteration < journalCopies; iteration += 1) yield* entries.slice(1);
  })()), new JsonlStringer(), createWriteStream(largeJournal, { flush: true }));
  appendFileSync(largeJournal, "\n", { flush: true });
  assert.ok(statSync(largeJournal).size > limit);
  const restored = await loadAreaJobJournal(largeJournal, job.request);
  assert.equal(restored.successResults.length, loaded.successResults.length);
  assert.deepEqual(restored.completedProbeKeys, loaded.completedProbeKeys);
  job.snapshot.result.outputPath = capacityPath;
  job.snapshot.result.previewPath = null;
  service = await startService(job);
  const httpPath = join(root, "large-http.json");
  try {
    const response = await fetch(`${service.url}/v1/area/jobs/${job.jobId}/result`);
    assert.equal(response.status, 200);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(httpPath, { flush: true }));
  } finally { await service.close(); }
  let transferredCount = 0;
  const transferredHash = createHash("sha256");
  for await (const row of jsonArrayValues(httpPath, "successResults")) {
    assert.ok(row.panoId);
    transferredHash.update(JSON.stringify(row));
    transferredCount += 1;
  }
  assert.equal(transferredCount, count);
  assert.equal(transferredHash.digest("hex"), expectedDigest);
  const report = { originalRecords: original.successResults.length, repeatedRecords: count,
    jsonBytes: statSync(capacityPath).size, journalBytes: statSync(largeJournal).size,
    httpBytes: statSync(httpPath).size, restoredRecords: restored.successResults.length,
    restoredProbes: restored.completedProbeKeys.size, maxStringLength: limit, rss: process.memoryUsage().rss };
  await writeJsonFile(join(root, "verification.json"), report);
  console.log(JSON.stringify({ stage: "large-completed", ...report, directory: root }));
}
