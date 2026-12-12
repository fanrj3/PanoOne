import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquisitionOutputFiles, automaticAcquisitionWorkers, executeAcquisitionLease, reusableAcquisitionOutput, writeAcquisitionManifest } from "./acquisition-execution.js";
import { parseCsvManifest } from "./artifacts.js";

const source = { namespace: "test", legacyProvider: "test", allowedHosts: ["assets.test"], expiringUrls: true };
const template = { expiry: { refresh: true, maxRefreshes: 1 } };
const imagePlan = { asset: { kind: "image/equirect" }, output: { template: "settings.namingTemplate" } };

test("automatic acquisition worker counts match the desktop policy at every boundary", () => {
  const sizes = [0, 24, 25, 199, 200, 999, 1000, 4999, 5000];
  assert.deepEqual(sizes.map(automaticAcquisitionWorkers), [6, 6, 12, 12, 20, 20, 32, 32, 48]);
});

test("variant directories with preset names can publish in parallel", async () => {
  const plan = JSON.parse(readFileSync(new URL("../../plugins/panoone.mapillary/image-plan.json", import.meta.url), "utf8"));
  const records = ["1", "2", "3"].map((id) => ({ key: `test:${id}`, record: { id } }));
  const settings = { workers: 2, imageSubdir: "images/mapillary" };
  const peak = async (template, overrides = {}) => {
    let active = 0;
    let concurrent = 0;
    await executeAcquisitionLease({
      source, template, records, settings: { ...settings, ...overrides },
      async execute() {
        active++;
        concurrent = Math.max(concurrent, active);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        return { outcome: "success" };
      },
    });
    return concurrent;
  };
  assert.equal(await peak(plan, { namingTemplate: "{source_id}.jpg" }), 2);
  assert.equal(await peak(plan, { namingTemplate: "{panoid}_z{zoom}.jpg" }), 2);
  assert.equal(await peak(plan, { imageSubdir: "images/../mapillary" }), 1);
  assert.equal(await peak(plan, { namingTemplate: "survey/{source_id}.jpg" }), 1);
  assert.equal(await peak({ ...plan, output: { ...plan.output, prefix: "{record.directory}/" } }), 1);
});

test("local image acquisition honors the worker limit and keeps result order", async () => {
  const records = ["one", "two", "three"].map((id) => ({ key: `test:${id}`, record: { id } }));
  const settings = { workers: 2, namingTemplate: "{source_id}.jpg" };
  const first = Promise.withResolvers();
  const started = [];
  const settled = [];
  const run = executeAcquisitionLease({
    source, template: imagePlan, records, settings,
    async execute({ input }) {
      started.push(input.record.id);
      if (input.record.id === "one") await first.promise;
      return { outcome: "success" };
    },
    onSettled({ record }) {
      settled.push(record.id);
      if (record.id === "three") first.resolve();
    },
  });
  assert.deepEqual(started, ["one", "two"]);
  assert.deepEqual((await run).map(({ record }) => record.id), ["one", "two", "three"]);
  assert.deepEqual(settled, ["two", "three", "one"]);

  started.length = 0;
  await executeAcquisitionLease({
    source, template: imagePlan, records, settings: { ...settings, namingTemplate: "same.jpg" },
    execute: async ({ input }) => {
      started.push(input.record.id);
      return { outcome: "success" };
    },
    onSettled({ record }) {
      assert.equal(started.at(-1), record.id);
    },
  });
});

test("local controller post-processing requires both per-record consent and disjoint names for concurrency", async () => {
  const records = ["one", "two"].map((id) => ({ key: `test:${id}`, record: { id } }));
  const template = { ...imagePlan, asset: { kind: "depth/test" }, fetch: { strategy: "multi" },
    postprocess: [{ op: "invoke", where: "controller", postprocessor: "test.depth:decode" }] };
  for (const [parallelByRecord, namingTemplate, expected] of [
    [true, "{source_id}.jpg", 2],
    [false, "{source_id}.jpg", 1],
    [true, "same.jpg", 1],
  ]) {
    let active = 0;
    let peak = 0;
    await executeAcquisitionLease({
      source, template, records, settings: { workers: 2, namingTemplate },
      plugins: { postprocessorParallelByRecord: () => parallelByRecord },
      async execute() {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        return { outcome: "success" };
      },
    });
    assert.equal(peak, expected);
  }
});

test("local acquisition cancels active workers and waits for them before failing", async () => {
  const records = ["one", "two", "three"].map((id) => ({ key: `test:${id}`, record: { id } }));
  const settings = { workers: 2, namingTemplate: "{source_id}.jpg" };
  const problem = new Error("worker failed");
  const second = Promise.withResolvers();
  const finished = [];
  await assert.rejects(executeAcquisitionLease({
    source, template: imagePlan, records, settings,
    async execute({ input, signal }) {
      if (input.record.id === "one") {
        await second.promise;
        throw problem;
      }
      assert.equal(input.record.id, "two");
      await new Promise((resolve) => {
        signal.addEventListener("abort", () => setImmediate(resolve), { once: true });
        second.resolve();
      });
      finished.push(input.record.id);
      throw signal.reason;
    },
  }), (error) => error === problem);
  assert.deepEqual(finished, ["two"]);
});

test("refreshes only expired records and resumes their original variants once", async () => {
  const records = ["first", "second", "third"].map((id) => ({
    key: `test:${id}`,
    record: { id, url: "old" },
  }));
  const calls = [];
  const network = { mode: "manual", url: "http://127.0.0.1:8080" };
  const outcomes = await executeAcquisitionLease({
    source,
    template,
    records, network,
    execute: async ({ input }) => {
      assert.equal(input.network, network);
      calls.push([input.record.id, input.record.url, input.resumeVariant]);
      if (input.record.id === "first" || input.resumeVariant) return { outcome: "success" };
      return { outcome: "expired", manifestRow: {}, vars: { variant: "full" } };
    },
    plugins: {
      async refreshAcquisition(identity, keys, options) {
        assert.equal(identity, source);
        assert.equal(options.network, network);
        assert.deepEqual(keys, ["test:second", "test:third"]);
        return {
          records: [{ key: "test:second", fields: { url: "new", id: "wrong" } }],
          failed: [{ key: "test:third", reason: "not_found" }],
        };
      },
    },
  });
  assert.deepEqual(calls, [
    ["first", "old", undefined], ["second", "old", undefined],
    ["third", "old", undefined], ["second", "new", "full"],
  ]);
  assert.deepEqual(outcomes.map(({ result }) => result.outcome), ["success", "success", "failed"]);
  assert.equal(outcomes[1].record.id, "second");
  assert.equal(records[1].record.url, "old");
});

test("refreshed local downloads honor the worker limit and keep result order", async () => {
  const records = ["1", "2", "3", "4"].map((id) => ({ key: `test:${id}`, record: { id } }));
  const fetched = [];
  let active = 0;
  let peak = 0;
  const outcomes = await executeAcquisitionLease({
    source, template: { ...imagePlan, ...template }, records,
    settings: { workers: 2, namingTemplate: "{source_id}.jpg" },
    async execute({ input }) {
      if (!input.resumeVariant) return { outcome: "expired", vars: { variant: "full" }, manifestRow: {} };
      assert.equal(input.record.url, "fresh");
      active++;
      peak = Math.max(peak, active);
      fetched.push(input.record.id);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      return { outcome: "success" };
    },
    plugins: {
      async refreshAcquisition(_source, keys) {
        assert.deepEqual(keys, records.map(({ key }) => key));
        return { records: keys.slice(1).reverse().map((key) => ({ key, fields: { url: "fresh" } })) };
      },
    },
  });
  assert.equal(peak, 2);
  assert.deepEqual(fetched, ["2", "3", "4"]);
  assert.deepEqual(outcomes.map(({ record, result }) => [record.id, result.outcome]), [
    ["1", "failed"], ["2", "success"], ["3", "success"], ["4", "success"],
  ]);
});

test("writes the plan's missing credential failure when the gateway has no token", async () => {
  const manifestRow = { status: "failed", kernel_category: "auth", error: "token required" };
  const [entry] = await executeAcquisitionLease({
    source,
    template,
    records: [{ key: "test:one", record: { id: "one" } }],
    execute: async () => ({ outcome: "expired", noCredentialManifest: manifestRow }),
    plugins: {
      async refreshAcquisition() {
        throw Object.assign(new Error("credential missing"), { data: { code: "credential_missing" } });
      },
    },
  });
  assert.equal(entry.result.outcome, "failed");
  assert.equal(entry.result.manifestRow, manifestRow);
});

test("writes transfer rows in stable CSV order and atomically replaces the previous manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "panoone-acquisition-manifest-"));
  try {
    const failure = { status: "failed", error: 'unexpected "tile",\nrequest', kernel_category: "network" };
    const path = await writeAcquisitionManifest(root, [{ result: { manifestRow: failure } }]);
    const csv = await readFile(path, "utf8");
    assert.match(csv, /^provider,source_id,captured_at,image_type,sequence_id,metadata_path,schemaVersion,/);
    assert.match(csv.split("\n")[0], /,source,record_key,asset_kind,kernel_category$/);
    assert.equal(parseCsvManifest(csv)[0].error, failure.error);
    const success = { status: "success", filename: "photo.jpg", record_key: "test:photo" };
    await writeAcquisitionManifest(root, [{ result: { manifestRow: success } }]);
    const rows = parseCsvManifest(await readFile(path, "utf8"));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "success");
    assert.equal(rows[0].record_key, "test:photo");
    assert.deepEqual(await readdir(root), ["download_manifest.csv"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("finishes controller post-processing before checkpointing the manifest row", async () => {
  const directory = await mkdtemp(join(tmpdir(), "panoone-controller-postprocess-"));
  try {
    const root = await realpath(directory);
    await writeFile(join(root, "record.depth.raw"), "raw");
    const [entry] = await executeAcquisitionLease({
      source, template, outputDir: root, settings: { saveDepthMaps: true },
      records: [{ key: "test:one", record: { id: "one" } }],
      execute: async () => ({
        outcome: "success", manifestRow: { depthMapStatus: "pending", filename: "record.depth.raw" },
        outputFilename: "record.jpg", controllerPostprocessors: ["test.depth:decode"],
        artifacts: [{ relativePath: "record.depth.raw" }],
      }),
      plugins: {
        async runPostprocessor(name, files, params) {
          assert.equal(name, "test.depth:decode");
          assert.deepEqual(files, [join(root, "record.depth.raw")]);
          assert.equal(params.outputFilename, "record.jpg");
          await writeFile(join(root, "record.depthmap.png"), "decoded");
          return { files: ["record.depthmap.png"],
            metadata: { depthMapStatus: "saved", depthMapPath: "record.depthmap.png", filename: "wrong" } };
        },
      },
      onSettled({ result }) {
        assert.equal(result.manifestRow.depthMapStatus, "saved");
      },
    });
    assert.deepEqual(entry.result.postprocessFiles, ["record.depthmap.png"]);
    assert.equal(entry.result.manifestRow.filename, "record.depth.raw");
    assert.deepEqual((await readdir(root)).filter((name) => name.startsWith("record.")), ["record.depthmap.png"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("validates checkpointed output contents and respects the overwrite setting", async () => {
  const directory = await mkdtemp(join(tmpdir(), "panoone-checkpoint-files-"));
  try {
    const path = join(directory, "image.jpg");
    await writeFile(path, "original image");
    const files = await acquisitionOutputFiles({ outcome: "success", artifacts: [{ relativePath: "image.jpg" }] }, directory);
    assert.equal(await reusableAcquisitionOutput(files, directory, false), true);
    await writeFile(path, "modified image");
    await assert.rejects(reusableAcquisitionOutput(files, directory, false), { code: "acquisition_output_changed" });
    assert.equal(await readFile(path, "utf8"), "modified image");
    assert.equal(await reusableAcquisitionOutput(files, directory, true), false);
    await rm(path);
    assert.equal(await reusableAcquisitionOutput(files, directory, false), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a standalone manifest keeps the rows of other records from an earlier download", async () => {
  const root = await mkdtemp(join(tmpdir(), "panoone-acquisition-retained-"));
  try {
    // A legacy manifest has fewer columns; its rows for records outside the task stay.
    await writeFile(join(root, "download_manifest.csv"),
      "\uFEFFschemaVersion,panoid,status,filename,error\n1,kept,success,kept.jpg,\n1,redo,failed,,\"tile, timeout\"\n");
    const redo = { provider: "google", panoid: "redo", status: "success", filename: "redo.jpg", record_key: "gsv:redo" };
    const path = await writeAcquisitionManifest(root, [{ result: { manifestRow: redo } }], { retainOtherRecords: true });
    const rows = parseCsvManifest(await readFile(path, "utf8"));
    assert.deepEqual(rows.map(({ panoid, status, filename }) => [panoid, status, filename]),
      [["kept", "success", "kept.jpg"], ["redo", "success", "redo.jpg"]]);
    assert.equal(rows[0].schemaVersion, "1");
    await writeAcquisitionManifest(root, [{ result: { manifestRow: redo } }]);
    assert.deepEqual(parseCsvManifest(await readFile(path, "utf8")).map(({ panoid }) => panoid), ["redo"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a rerun keeps success for images an earlier download saved", async () => {
  const root = await mkdtemp(join(tmpdir(), "panoone-acquisition-rerun-"));
  try {
    await writeFile(join(root, "download_manifest.csv"),
      "schemaVersion,panoid,status,filename,error\n1,saved,success,saved.jpg,\n1,again,failed,,timeout\n");
    const exists = (panoid) => ({ result: { outcome: "exists", manifestRow: {
      provider: "google", panoid, status: "exists", filename: `${panoid}.jpg`, record_key: `gsv:${panoid}`, asset_kind: "image" } } });
    const path = await writeAcquisitionManifest(root, [exists("saved"), exists("again"), exists("copied")], { retainOtherRecords: true });
    // Only a record the earlier manifest listed as downloaded keeps success.
    assert.deepEqual(parseCsvManifest(await readFile(path, "utf8")).map(({ panoid, status }) => [panoid, status]),
      [["saved", "success"], ["again", "exists"], ["copied", "exists"]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
