import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeResolvedPlan, integratedWorkerBinaryCandidates, resolveIntegratedWorkerBinary, withPlanWorker } from "./worker-process.js";

test("installed controller resolves externalBin beside the desktop, without MCP environment overrides", () => {
  const root = mkdtempSync(join(tmpdir(), "panoon-worker-layout-"));
  const runtime = join(root, "service-runtime");
  const worker = join(root, "panoon-worker.exe");
  const layout = { platform: "win32", repoRoot: root, serviceRuntimeDir: runtime, execPath: join(root, "panoon-service-runtime.exe") };
  mkdirSync(runtime);
  writeFileSync(worker, "fixture");
  try {
    assert.equal(resolveIntegratedWorkerBinary("", layout), worker);
    const override = join(root, "custom-worker.exe");
    writeFileSync(override, "fixture");
    assert.equal(resolveIntegratedWorkerBinary(override, layout), override);
    assert.equal(resolveIntegratedWorkerBinary(join(root, "missing.exe"), layout), worker);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("packaged runtime sibling is found even when scripts live in a resources directory", () => {
  const root = mkdtempSync(join(tmpdir(), "panoon-worker-resources-"));
  const worker = join(root, "panoon-worker");
  const layout = { platform: "linux", repoRoot: join(root, "resources"), serviceRuntimeDir: join(root, "resources", "service-runtime"), execPath: join(root, "panoon-service-runtime") };
  writeFileSync(worker, "fixture");
  try {
    assert.equal(resolveIntegratedWorkerBinary("", layout), worker);
    rmSync(worker);
    mkdirSync(worker);
    assert.throws(() => resolveIntegratedWorkerBinary("", layout), /Worker runtime is unavailable/);
    const candidates = integratedWorkerBinaryCandidates(layout);
    assert.equal(new Set(candidates).size, candidates.length);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a local Worker handles multiple plan requests before the controller aborts it", {
  skip: !process.env.PANOONE_PLAN_TEST_WORKER && "Use a locally built panoon-worker",
  timeout: 30_000,
}, async () => {
  const worker = process.env.PANOONE_PLAN_TEST_WORKER;
  const plan = readFileSync(new URL("../../plugins/panoone.mapillary/image-plan.json", import.meta.url), "utf8");
  const outputDir = mkdtempSync(join(tmpdir(), "panoon-worker-stream-"));
  const controller = new AbortController();
  const cancelled = new Error("test cancelled transfer stream");
  try {
    await assert.rejects(withPlanWorker(worker, controller.signal, async (execute) => {
      assert.notEqual(execute, executeResolvedPlan);
      for (const id of ["10", "20"]) {
        const result = await execute({ input: {
          plan, source: "mapillary", recordKey: `mapillary:${id}`, record: { id }, settings: {},
          network: { mode: "direct" }, allowedHosts: ["*.fbcdn.net"], outputDir,
          requestTimeoutSecs: 2, maxResponseBytes: 1024,
        } });
        assert.equal(result.outcome, "failed");
        assert.equal(result.manifestRow.source_id, id);
      }
      controller.abort(cancelled);
      await execute({ input: {} });
    }), (error) => error === cancelled);
  } finally {
    rmSync(outputDir, { recursive: true, force: true });
  }
});
