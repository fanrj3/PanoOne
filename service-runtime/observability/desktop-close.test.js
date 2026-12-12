import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createRuntimeLogger } from "./logger.js";
import { lockDirectory } from "./storage.js";

const rootFor = name => resolve(fileURLToPath(new URL("../../", import.meta.url)),
  ".integration/runtime-logging/node", `desktop-close-${name}-${randomUUID()}`);
const json = async path => JSON.parse(await readFile(path, "utf8"));
const records = async path => (await readFile(path, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));

async function within(promise, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

async function until(check, message) {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    assert(Date.now() < deadline, message);
    await delay(10);
  }
}

async function fixture(context, name) {
  const root = rootFor(name);
  const logger = createRuntimeLogger({ root });
  const releases = [];
  const loggers = [logger];
  context.after(async () => {
    for (const release of releases.splice(0)) await release();
    for (const instance of loggers) await instance.close({ deferReports: true });
  });
  await logger.ready;
  return { root, logger,
    async hold(name) { releases.push(await lockDirectory(join(root, name))); },
    async release() { for (const release of releases.splice(0)) await release(); },
    async restart() {
      const restored = createRuntimeLogger({ root }); loggers.push(restored);
      await restored.ready; return restored;
    } };
}

async function triggerFailure(logger, force = true) {
  const operationId = randomUUID();
  // A normal error event creates its real trigger, reference and pending
  // incident. No incident files or report receipts are invented by the test.
  const event = await logger.recordCritical("download.failed", "桌面关闭期间保留下载错误",
    new Error("preserve-desktop-close-cause"), "TEST_DESKTOP_CLOSE", {}, { operationId });
  if (force) {
    await logger.recordEvent("info", "operation.finished", "结束测试操作", { outcome: "failed" }, { operationId });
    await until(async () => (await logger.getLoggingStatus()).activeReports === 1,
      "The automatic incident archive did not start");
  }
  return event;
}

async function durableCloseEvidence(logger, trigger, original) {
  const events = await records(join(logger.directory, "events.jsonl"));
  assert(events.some(event => event.eventId === trigger.eventId), "The triggering event must be durable");
  const closed = events.findLast(event => event.event === "application.closed");
  assert(closed, "Normal close must be recorded even when its archive is deferred");
  const process = await json(join(logger.directory, "process.json"));
  assert.equal(process.state, "closed");
  assert(process.lastPersistedSequence >= closed.writerSequence);
  const run = await json(join(logger.root, "runs", logger.identity.runId, "run.json"));
  assert.equal(run.state, "closed");
  assert((await records(join(logger.directory, "emergency.jsonl"))).some(event => event.eventId === trigger.eventId));
  const incident = await json(join(logger.root, "incidents", `${trigger.error.incidentId}.json`));
  assert.equal(incident.incidentId, original.incidentId);
  assert.equal(incident.reportId, original.reportId);
  assert.equal(incident.triggerEvent.eventId, trigger.eventId);
  assert.equal(incident.originalError.errorId, trigger.error.errorId);
  assert.equal(incident.originalError.message, "preserve-desktop-close-cause");
  assert.equal(incident.state, "pending");
  assert.equal(incident.revision, 0);
  const reference = await json(join(logger.root, "error-refs", `${trigger.error.errorId}.json`));
  assert.deepEqual(reference, { incidentId: incident.incidentId, runId: incident.runId, errorId: trigger.error.errorId });
  await assert.rejects(readFile(join(logger.root, "reports", `${incident.reportId}.index`)), { code: "ENOENT" });
  return incident;
}

async function recoverSameArchive(fixture, trigger, original) {
  const restored = await fixture.restart();
  assert.notEqual(restored.identity.processInstanceId, fixture.logger.identity.processInstanceId);
  // A full close also waits for the archive already scheduled by recovery.
  await within(restored.close(), 5000, "Recovery must generate the deferred archive");
  const incident = await json(join(fixture.root, "incidents", `${original.incidentId}.json`));
  assert.equal(incident.incidentId, original.incidentId);
  assert.equal(incident.reportId, original.reportId);
  assert.equal(incident.state, "ready");
  assert.equal(incident.revision, 1);
  assert.equal(incident.archivedEventId, trigger.eventId);
  assert.equal(incident.exportError, null);
  const receipt = await json(join(fixture.root, "reports", `${original.reportId}.index`));
  assert.equal(receipt.reportId, original.reportId);
  assert.equal(receipt.incidentId, original.incidentId);
  const report = await json(await restored.getReportPath(original.reportId));
  assert.equal(report.bundle.report.reportId, original.reportId);
  assert.equal(report.bundle.report.incidentId, original.incidentId);
  assert(report.bundle.events.some(event => event.eventId === trigger.eventId && event.error.errorId === trigger.error.errorId));
  assert.equal((await readdir(join(fixture.root, "incidents"))).filter(name => name.endsWith(".json")).length, 1,
    "A clean deferred close must not invent an abnormal-exit incident on restart");
  assert.equal((await restored.listDiagnosticsReports()).total, 1);
}

for (const blocker of ["export-slots", "retention"]) {
  test(`desktop deferred close bypasses held ${blocker} and recovers the same archive after restart`, { timeout: 20000 }, async context => {
    const state = await fixture(context, blocker);
    if (blocker === "export-slots") {
      await state.hold("export-0.guard"); await state.hold("export-1.guard");
    } else await state.hold("retention.guard");
    const trigger = await triggerFailure(state.logger);
    if (blocker === "retention") {
      // Staging is created only after the report acquired its export slot and
      // incident lock, so this exercises cancellation of an active archive.
      await until(async () => (await readdir(join(state.root, "staging"))).length > 0,
        "The automatic archive did not reach its retention snapshot stage");
    }
    const original = await json(join(state.root, "incidents", `${trigger.error.incidentId}.json`));
    const started = performance.now();
    await within(state.logger.close({ deferReports: true }), 2500,
      "Desktop close must finish while archive locks remain held");
    const elapsed = performance.now() - started;
    context.diagnostic(`Deferred close with ${blocker} held: ${Math.round(elapsed)} ms`);
    await durableCloseEvidence(state.logger, trigger, original);
    await state.release();
    await recoverSameArchive(state, trigger, original);
  });
}

test("desktop deferred close preserves a queued archive before it ever acquires a slot", { timeout: 20000 }, async context => {
  const state = await fixture(context, "queued");
  const trigger = await triggerFailure(state.logger, false);
  const original = await json(join(state.root, "incidents", `${trigger.error.incidentId}.json`));
  const status = await state.logger.getLoggingStatus();
  assert.equal(status.activeReports, 0);
  assert.equal(status.queuedReports, 1);
  await within(state.logger.close({ deferReports: true }), 2500, "A queued report must not delay desktop close");
  await durableCloseEvidence(state.logger, trigger, original);
  await recoverSameArchive(state, trigger, original);
});

test("ordinary close still waits for the complete automatic archive", { timeout: 20000 }, async context => {
  const state = await fixture(context, "manual-full");
  await state.hold("retention.guard");
  const trigger = await triggerFailure(state.logger);
  const original = await json(join(state.root, "incidents", `${trigger.error.incidentId}.json`));
  let closed = false;
  const closing = state.logger.close().then(() => { closed = true; });
  await delay(150);
  assert.equal(closed, false, "Ordinary close must retain complete archive semantics");
  assert.equal((await json(join(state.logger.directory, "process.json"))).state, "running");
  await state.release();
  await within(closing, 5000, "Ordinary close must finish once the report lock is released");
  const incident = await json(join(state.root, "incidents", `${original.incidentId}.json`));
  assert.equal(incident.state, "ready");
  assert.equal(incident.reportId, original.reportId);
  const report = await json(await state.logger.getReportPath(original.reportId));
  assert.equal(report.bundle.report.trigger, "error");
  assert(report.bundle.events.some(event => event.eventId === trigger.eventId));
  assert.equal((await json(join(state.logger.directory, "process.json"))).state, "closed");
});

test("restart does not regenerate a report that retention removed", { timeout: 20000 }, async context => {
  const state = await fixture(context, "retention-removed");
  const trigger = await triggerFailure(state.logger);
  await within(state.logger.close(), 5000, "Ordinary close must finish the automatic archive");
  const archived = await json(join(state.root, "incidents", `${trigger.error.incidentId}.json`));
  assert.equal(archived.state, "ready");
  // Retention removes the oldest reports (capacity.js) and then their receipts (storage.js); the
  // incident stays until its run expires. Recovery used to generate such reports again on every
  // start, which retention removed again (F-057).
  const receipt = await json(join(state.root, "reports", `${archived.reportId}.index`));
  await unlink(join(state.root, "reports", receipt.filename));
  await unlink(join(state.root, "reports", `${archived.reportId}.index`));
  const restored = await state.restart();
  assert.equal((await restored.getLoggingStatus()).queuedReports + (await restored.getLoggingStatus()).activeReports, 0,
    "Recovery must not schedule the removed report");
  await within(restored.close(), 2500, "Close must not wait for a removed report");
  const incident = await json(join(state.root, "incidents", `${archived.incidentId}.json`));
  assert.equal(incident.state, "ready");
  assert.equal(incident.revision, archived.revision);
  await assert.rejects(readFile(join(state.root, "reports", `${archived.reportId}.index`)), { code: "ENOENT" });
});
