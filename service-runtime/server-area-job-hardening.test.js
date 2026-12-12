import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { createAreaJobJournalWriter, createServer } from "./server.js";
import { listenOnFetchablePort } from "./listen-support.mjs";

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const testRoot = join(fixtureDir, "..", ".integration", "area-hardening", randomUUID());
mkdirSync(testRoot, { recursive: true });
const areaJobBoundsCoordinates = [
  { lat: -37.8136, lng: 145.0406 },
  { lat: -37.8136, lng: 145 },
  { lat: -37.84, lng: 145 },
  { lat: -37.84, lng: 145.0406 },
];

// A regular file can never be used as a directory, so naming a directory below
// it reproduces the "output volume disappeared / is not writable" failure mode
// without depending on OS-specific permission handling.
function writeBlockerFile(root) {
  const blocker = join(root, "unmounted-volume");
  writeFileSync(blocker, "the volume this path pointed at is gone", "utf8");
  return blocker;
}

async function withAreaServer(options, run) {
  const server = createServer({ areaJobStateFile: join(testRoot, `${randomUUID()}.json`), ...options });
  const port = await listenOnFetchablePort(server);
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await server.shutdownAreaJobs();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function createAreaJob(baseUrl, body) {
  const response = await fetch(`${baseUrl}/v1/area/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      boundsCoordinates: areaJobBoundsCoordinates,
      crawlingDistanceMeters: 463,
      seedPoints: [{ lat: -37.83, lng: 145.02 }],
      options: { outdoorOnly: true, searchType: "METADATA_GRID" },
      filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
      ...body,
    }),
  });
  assert.equal(response.status, 202);
  return response.json();
}

async function waitForTerminalAreaJob(baseUrl, jobId) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const response = await fetch(`${baseUrl}/v1/area/jobs/${jobId}`);
    assert.equal(response.status, 200);
    const snapshot = await response.json();
    if (["completed", "cancelled", "failed"].includes(snapshot.state)) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`area job ${jobId} never reached a terminal state`);
}

describe("area job journal writer hardening", () => {
  it("never throws for an uncreatable path and exposes the first failure", async () => {
    const root = mkdtempSync(join(testRoot, "journal-"));
    try {
      const blocker = writeBlockerFile(root);
      const journalPath = join(blocker, "output", ".panoon-area", "area_job.ndjson");
      const journal = await createAreaJobJournalWriter(journalPath);
      assert.equal(journal.failed, false);
      assert.equal(journal.error(), null);
      assert.doesNotThrow(() => {
        for (let index = 0; index < 150; index += 1) journal.append({ type: "probe", key: `probe-${index}` });
      });
      assert.equal(journal.failed, true);
      const failure = journal.error();
      assert.ok(failure, "the writer must expose the first write failure");
      assert.ok(typeof failure.message === "string" && failure.message.length > 0);
      assert.ok(typeof failure.code === "string" && failure.code.length > 0);
      // Later writes and flushes stay silent and keep the first failure.
      assert.doesNotThrow(() => journal.flush());
      assert.doesNotThrow(() => journal.append({ type: "result", item: { panoId: "pano-after-failure" } }));
      assert.equal(journal.failed, true);
      assert.strictEqual(journal.error(), failure);
      assert.equal(existsSync(journalPath), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still writes a header and entries for a writable path", async () => {
    const root = mkdtempSync(join(testRoot, "journal-ok-"));
    try {
      const journalPath = join(root, "output", ".panoon-area", "area_job.ndjson");
      const journal = await createAreaJobJournalWriter(journalPath);
      assert.equal(journal.append({ type: "result", item: { panoId: "pano-1" } }), true);
      assert.equal(journal.flush(), true);
      assert.equal(journal.failed, false);
      const records = readFileSync(journalPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(records[0].type, "header");
      assert.equal(records[1].type, "result");
      assert.equal(records[1].item.panoId, "pano-1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("area job execution failure containment", () => {
  it("fails a job with a readable error when its output directory is unwritable and keeps serving", async () => {
    const root = mkdtempSync(join(testRoot, "output-failure-"));
    const blocker = writeBlockerFile(root);
    const unreachableOutputDir = join(blocker, "google");
    try {
      await withAreaServer({
        googleMapsKey: "",
        areaMetadataConcurrency: 1,
        areaMetadataInitialConcurrency: 1,
        areaMetadataSchedulerMode: "fixed-concurrency",
      }, async (baseUrl) => {
        const created = await createAreaJob(baseUrl, { outputDir: unreachableOutputDir });
        const final = await waitForTerminalAreaJob(baseUrl, created.jobId);
        assert.equal(final.state, "failed");
        assert.equal(final.stage, "failed");
        assert.equal(final.execution.exitCode, 0);
        assert.equal(final.scheduler.state, "failed");
        assert.ok(
          final.recentErrors.some((message) => message.includes("输出文件访问失败")),
          `recentErrors should explain the output directory failure: ${JSON.stringify(final.recentErrors)}`,
        );
        assert.equal(final.scheduler.activeConcurrency, 0);

        // The process (and its cancel/health endpoints) must still be alive.
        const health = await fetch(`${baseUrl}/health`);
        assert.equal(health.status, 200);
        const cancel = await fetch(`${baseUrl}/v1/area/jobs/${created.jobId}/cancel`, { method: "POST" });
        assert.equal(cancel.status, 202);

        // The queue must continue with the next job after the failed one.
        const next = await createAreaJob(baseUrl, { outputDir: join(root, "next-output") });
        const nextFinal = await waitForTerminalAreaJob(baseUrl, next.jobId);
        assert.equal(nextFinal.state, "failed");
        assert.ok(existsSync(nextFinal.result.outputPath));
        assert.match(readFileSync(nextFinal.result.outputPath, "utf8"), /GOOGLE_MAPS_API_KEY/);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

});

describe("process-level error guards", () => {
  for (const mode of ["exception", "rejection"]) it(`真实文件读取异常终止进程：${mode}`, async () => {
    const child = spawn(process.execPath, [join(fixtureDir, "test-support", "process-error.mjs"), mode, join(testRoot, "missing.json")], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const exitCode = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve("timeout");
      }, 15_000);
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(exitCode, 1);
    assert.match(stderr, /ENOENT/);
    assert.match(stderr, mode === "exception" ? /未捕获异常/ : /未处理的 Promise 拒绝/);
    assert.match(stderr, /process-error\.mjs/);
  });
});
