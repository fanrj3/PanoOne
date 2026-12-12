import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createKernelService } from "../kernel-api/kernel-api.js";
import { listenOnFetchablePort } from "../listen-support.mjs";
import { createServer } from "../server.js";
import { MAX_STANDALONE_IDS, createProjectAcquisitionManager } from "./project-acquisition.js";

async function verifyProjectAcquisition(useRemote) {
  const directory = await mkdtemp(join(tmpdir(), "panoone-project-acquisition-"));
  const workspaceDir = join(directory, "project");
  const outputDir = join(directory, "output");
  const recordPath = join(workspaceDir, "images.json");
  await mkdir(workspaceDir);
  await writeFile(recordPath, JSON.stringify([{ id: "record-1" }, { id: "record-2" }]));
  const imageBytes = Buffer.from("fixture panorama");
  const imageName = "images/first.jpg";
  let releaseSecond;
  const secondReady = new Promise((resolve) => { releaseSecond = resolve; });
  const kernel = createKernelService({ configDir: join(directory, "config") });
  const metadata = {
    submit(action, params) {
      assert.equal(action, "session_inspect");
      assert.deepEqual(params, { workspaceDir, revision: "raw", acquisitionInputOnly: true });
      return { jobId: "inspection" };
    },
    async result() {
      return { manifest: { id: "project-1" }, workspaceDir, revision: "rev-1",
        provider: "test", files: { json: recordPath } };
    },
  };
  const plugins = {
    async resolveAcquisition(namespace, selection) {
      assert.equal(namespace, "test");
      assert.deepEqual(selection.assets, [{ kind: "image" }]);
      return { source: { namespace, legacyProvider: "test", allowedHosts: ["assets.test"] },
        templates: [{ asset: { kind: "image" }, fetch: { strategy: "single" } }] };
    },
  };
  const cache = join(directory, "cache");
  const images = useRemote ? cache : outputDir;
  const receipts = [];
  const autoRemote = useRemote ? {
    bind: async () => ({ cache, host: "nas", root: "/photos/part" }),
    enqueue: (binding, file) => { receipts.push({ binding, file }); },
    verified: () => false,
  } : undefined;
  const acquisitions = createProjectAcquisitionManager({
    autoRemote,
    metadata, plugins, workerBinary: () => "worker",
    execute: async ({ input }) => {
      assert.deepEqual(input.allowedHosts, ["assets.test"]);
      if (input.recordKey === "test:record-2") {
        await secondReady;
        return { outcome: "success", manifestRow: { status: "exists", record_key: input.recordKey } };
      }
      assert.equal(input.recordKey, "test:record-1");
      await mkdir(join(input.outputDir, "images"), { recursive: true });
      await writeFile(join(input.outputDir, imageName), imageBytes);
      return { outcome: "success",
        manifestRow: { status: "success", record_key: input.recordKey, filename: imageName },
        artifacts: [{ relativePath: imageName, byteCount: imageBytes.length }],
      };
    },
  });
  const server = createServer({ kernel, acquisitionManager: acquisitions,
    areaJobStateFile: join(directory, "area.json"), distributedStateFile: join(directory, "distributed.json") });
  try {
    const port = await listenOnFetchablePort(server);
    const call = (path, options) => fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { authorization: `Bearer ${kernel.tokens.cli}`, "content-type": "application/json" },
      ...options,
    });
    const body = { taskId: "0123456789abcdef0123456789abcdef", workspaceDir, revision: "raw",
      assets: [{ kind: "image" }], output: { directory: outputDir }, execution: { mode: "local" } };
    const submit = (input) => call("/v2/projects/project-1/acquisitions", { method: "POST", body: JSON.stringify(input) });
    const response = await submit(body);
    assert.equal(response.status, 202);
    const { id } = await response.json();
    assert.equal(id, body.taskId);
    assert.equal((await (await submit(body)).json()).id, id);
    assert.equal((await submit({ ...body, output: { directory: join(directory, "other") } })).status, 409);
    let task;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      task = await (await call(`/v2/tasks/${id}`)).json();
      if (task.progress.completed === 1) break;
      await sleep(20);
    }
    assert.equal(task.state, "running", JSON.stringify(task));
    assert.equal(task.progress.previewImagePath, join(images, imageName));
    assert.equal(task.progress.bytesWritten, imageBytes.length);
    assert.equal(task.progress.bytesPerSecond, imageBytes.length / 5);

    releaseSecond();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      task = await (await call(`/v2/tasks/${id}`)).json();
      if (!["queued", "running"].includes(task.state)) break;
      await sleep(20);
    }
    assert.equal(task.state, "completed", JSON.stringify(task));
    assert.equal(task.progress.previewImagePath, join(images, imageName));
    assert.equal(task.progress.bytesWritten, imageBytes.length);
    assert.equal(task.progress.bytesPerSecond, 0);
    assert.equal(task.result.revision, "rev-1");
    assert.equal(task.progress.completed, 2);
    assert.deepEqual([task.progress.success, task.progress.exists, task.progress.failed], [1, 1, 0]);
    assert.equal(task.result.outputDir, outputDir);
    assert.equal(task.result.manifestPath, join(outputDir, "download_manifest.csv"));
    if (useRemote) {
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0].binding.cache, cache);
      assert.equal(receipts[0].file.relativePath, imageName);
      assert.equal(receipts[0].file.sha256, createHash("sha256").update(imageBytes).digest("hex"));
    }
    assert.match(await readFile(task.result.manifestPath, "utf8"), /,test:record-1,/);
    const listed = await (await call("/v2/tasks")).json();
    assert.equal(listed.tasks[0].id, id);
  } finally {
    releaseSecond();
    await acquisitions.shutdown();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await server.shutdownAreaJobs();
    await server.shutdownPlugins();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

test("submits a local acquisition for a saved revision and exposes its completed manifest", () => verifyProjectAcquisition(false));
test("AutoRemote queues project images in the cache and publishes the manifest in the project", () => verifyProjectAcquisition(true));

test("resumes a persisted task at the pinned revision and skips settled records", async () => {
  const directory = await mkdtemp(join(tmpdir(), "panoone-acquisition-resume-"));
  const workspaceDir = join(directory, "project");
  const recordsPath = join(workspaceDir, "images.json");
  await mkdir(workspaceDir);
  await writeFile(recordsPath, JSON.stringify([{ id: "one" }, { id: "two" }]));
  const inspected = [];
  let resolutions = 0;
  const configuration = {
    stateFile: join(directory, "tasks.json"),
    workerBinary: () => "worker",
    metadata: {
      submit(_action, { revision }) {
        inspected.push(revision);
        return { jobId: "inspection" };
      },
      async result() {
        return { manifest: { id: "project-1" }, workspaceDir, revision: "revision-1",
          provider: "test", files: { json: recordsPath } };
      },
    },
    plugins: {
      async resolveAcquisition() {
        resolutions += 1;
        return { source: { namespace: "test", allowedHosts: [] },
          templates: [{ asset: { kind: "image" }, fetch: { strategy: "single" } }] };
      },
    },
  };
  const complete = (input) => ({ outcome: "success", manifestRow: { status: "success", record_key: input.recordKey } });
  let secondStarted;
  const started = new Promise((resolve) => { secondStarted = resolve; });
  let manager = createProjectAcquisitionManager({
    ...configuration,
    async execute({ input, signal }) {
      if (input.record.id === "one") return complete(input);
      secondStarted();
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  try {
    const { id } = manager.submit("project-1", { workspaceDir, revision: "raw",
      assets: [{ kind: "image" }], output: { directory: join(directory, "output") } });
    await started;
    const paused = await manager.pause(id);
    assert.equal(paused.state, "paused");
    assert.equal(paused.progress.completed, 1);
    await manager.shutdown();
    const resumed = [];
    manager = createProjectAcquisitionManager({
      ...configuration,
      async execute({ input }) {
        resumed.push(input.record.id);
        return complete(input);
      },
    });
    assert.equal(manager.inspect(id).state, "paused");
    manager.resume(id);
    let task;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      task = manager.inspect(id);
      if (!["queued", "running"].includes(task.state)) break;
      await sleep(20);
    }
    assert.equal(task.state, "completed", JSON.stringify(task));
    assert.deepEqual(inspected, ["raw", "revision-1"]);
    assert.equal(resolutions, 1);
    assert.deepEqual(resumed, ["two"]);
    const csv = await readFile(task.result.manifestPath, "utf8");
    assert.match(csv, /test:one[^\n]*\n[^\n]*test:two/);
  } finally {
    await manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("finds a paused standalone task after restart and reuses its lookup and settled output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "panoone-standalone-resume-"));
  const outputDir = join(directory, "output");
  const source = { namespace: "test", sha256: "fixture-source", allowedHosts: [] };
  const network = { mode: "manual", url: "http://127.0.0.1:8080" };
  const lookups = [];
  const transfers = [];
  const settings = {
    stateFile: join(directory, "tasks.json"), workerBinary: () => "worker",
    plugins: {
      async lookup(namespace, ids, { onSource, onRecords, network: lookupNetwork }) {
        lookups.push(ids);
        assert.equal(namespace, source.namespace);
        assert.deepEqual(lookupNetwork, network);
        onSource({ identity: source });
        onRecords({ records: ids.map((id) => ({ id })) });
        return { missing: [] };
      },
      async resolveAcquisition() {
        return { source, templates: [{ asset: { kind: "image" }, fetch: { strategy: "single" } }] };
      },
    },
  };
  const body = {
    namespace: source.namespace, ids: ["1", "2", "1"], assets: [{ kind: "image" }],
    output: { directory: outputDir }, execution: { network },
  };
  const complete = ({ recordKey }) => ({ outcome: "success", manifestRow: { status: "success", record_key: recordKey } });
  let secondStarted;
  const started = new Promise((resolve) => { secondStarted = resolve; });
  let manager = createProjectAcquisitionManager({
    ...settings,
    async execute({ input, signal }) {
      transfers.push(input.record.id);
      if (input.record.id === "1") return complete(input);
      secondStarted();
      return sleep(30_000, undefined, { signal });
    },
  });
  try {
    const { id } = manager.submitIds(body);
    await started;
    assert.equal((await manager.pause(id)).progress.completed, 1);
    await manager.shutdown();
    manager = createProjectAcquisitionManager({
      ...settings,
      async execute({ input }) {
        assert.deepEqual(input.network, network);
        transfers.push(input.record.id);
        return complete(input);
      },
    });
    const saved = manager.findIds({ ...body, ids: ["1", "2"] });
    assert.deepEqual([saved.id, saved.state, saved.progress.completed], [id, "paused", 1]);
    assert.equal(manager.findIds({ ...body, acquireSettings: { metadataRetries: 6 } }).id, id);
    assert.equal(manager.findIds({ ...body, acquireSettings: { metadataRetries: 2 } }), null);
    manager.resume(id);
    let task;
    for (let attempt = 0; attempt < 100; attempt++) {
      task = manager.inspect(id);
      if (!["queued", "running"].includes(task.state)) break;
      await sleep(20);
    }
    assert.equal(task.state, "completed", JSON.stringify(task));
    assert.deepEqual(lookups, [["1", "2"]]);
    assert.deepEqual(transfers, ["1", "2", "2"]);
    assert.match(await readFile(task.result.manifestPath, "utf8"), /test:1[^\n]*\n[^\n]*test:2/);
    // The finished task leaves the 0.6.6 run summary beside its manifest.
    const summary = JSON.parse(await readFile(join(outputDir, "download_run_summary.json"), "utf8"));
    assert.deepEqual([summary.schemaVersion, summary.taskId, summary.type, summary.state, summary.input.sourceCount],
      [2, id, "image-download", "completed", 2]);
    assert.deepEqual(summary.counts, { total: 2, completed: 2, success: 2, existing: 0, failed: 0, noMetadata: 0,
      noStreetview: 0, unfinished: 0, bytesWritten: 0 });
    assert.deepEqual(summary.outputs, { manifestCsv: task.result.manifestPath,
      runSummaryJson: join(outputDir, "download_run_summary.json"), failedList: null, failedRetryJson: null });
    assert.equal(summary.finishedAtMillis, task.finishedAtMillis);
  } finally {
    await manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("standalone migration uses the legacy index before looking up the remaining IDs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "panoone-legacy-index-acquisition-"));
  const legacyManifest = join(directory, "download_manifest.csv");
  await writeFile(legacyManifest, "original legacy manifest\n");
  const filename = "existing.jpg";
  const original = Buffer.from("indexed image");
  const spec = "sha256:" + "a".repeat(64);
  const body = {
    namespace: "test", ids: ["1", "2"], assets: [{ kind: "image" }],
    output: { directory, legacyIndexSpec: spec },
  };
  const requests = [];
  let failTransfer = true;
  const options = {
    stateFile: join(directory, "tasks.json"),
    workerBinary: () => "worker",
    async importImages({ input }) {
      requests.push(["index", input.ids]);
      assert.equal(input.specHash, spec);
      await writeFile(join(input.outputDir, filename), original);
      const row = { source_id: "1", panoid: "1", provider: "test", status: "exists", filename };
      return [{ row, sha256: createHash("sha256").update(original).digest("hex") }];
    },
    plugins: {
      async lookup(_, ids, { onRecords }) {
        requests.push(["lookup", ids]);
        onRecords({ records: ids.map((id) => ({ id })) });
        return { missing: [] };
      },
      async resolveAcquisition() {
        return { source: { namespace: "test" }, templates: [{ asset: { kind: "image" }, fetch: { strategy: "single" } }] };
      },
    },
    async execute({ input }) {
      requests.push(["transfer", input.record.id]);
      return {
        outcome: failTransfer ? "failed" : "success",
        manifestRow: { source_id: input.record.id, status: failTransfer ? "failed" : "success", record_key: input.recordKey },
      };
    },
  };
  let manager = createProjectAcquisitionManager(options);
  const waitForTask = async (id) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const task = manager.inspect(id);
      if (!["queued", "running"].includes(task.state)) return task;
      await sleep(20);
    }
    assert.fail("the migrated task did not finish");
  };
  try {
    const { id, outputDir } = manager.submitIds(body);
    assert.equal(outputDir, join(directory, `Acquisition-${id}`));
    const first = await waitForTask(id);
    assert.equal(first.state, "completed_with_errors", JSON.stringify(first));
    assert.deepEqual([first.progress.total, first.progress.exists, first.progress.failed], [2, 1, 1]);
    assert.deepEqual(requests, [["index", ["1", "2"]], ["lookup", ["2"]], ["transfer", "2"]]);
    assert.equal(first.result.manifestPath, join(outputDir, "download_manifest.csv"));
    assert.match(await readFile(first.result.manifestPath, "utf8"), /,exists,[^\n]*existing\.jpg/);
    assert.equal(await readFile(legacyManifest, "utf8"), "original legacy manifest\n");
    await manager.shutdown();
    failTransfer = false;
    manager = createProjectAcquisitionManager(options);
    assert.equal(manager.findIds(body).id, id);
    assert.equal(manager.findIds({ ...body, output: { directory } }), null);
    manager.retry(id);
    const retried = await waitForTask(id);
    assert.equal(retried.state, "completed", JSON.stringify(retried));
    assert.deepEqual([retried.progress.total, retried.progress.exists, retried.progress.success], [2, 1, 1]);
    assert.deepEqual(requests.slice(3), [["transfer", "2"]]);
  } finally {
    await manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a prepared local project download reuses finished indexes for the pinned revision", async () => {
  const directory = await mkdtemp(join(tmpdir(), "panoone-project-index-"));
  const downloads = join(directory, "downloads");
  const legacy = join(downloads, "legacy");
  const other = join(downloads, "other-revision");
  const output = join(downloads, "new");
  const taskId = "01".repeat(16);
  for (const path of [legacy, other, output]) await mkdir(path, { recursive: true });
  const recordsFile = join(directory, "images.json");
  await writeFile(recordsFile, JSON.stringify([{ id: "1" }, { id: "2" }]));
  const settings = { imageSize: "256", namingTemplate: "{source_id}.jpg", autoWorkers: true, workers: 32 };
  const original = Buffer.from("indexed image");
  const calls = [];
  const manager = createProjectAcquisitionManager({
    workerBinary: () => "worker",
    metadata: {
      submit: () => ({ jobId: "inspect" }),
      async result() {
        const downloads = [
          { provider: "mapillary", revision: "raw-1", mode: "local", state: "completed", outputDir: legacy },
          { provider: "mapillary", revision: "raw-2", mode: "local", state: "completed", outputDir: other },
          { id: taskId, engine: "acquisition", provider: "mapillary", outputDir: output, revision: "raw-1" },
        ];
        return { manifest: { id: "project-1", downloads }, workspaceDir: directory, revision: "raw-1",
          provider: "mapillary", files: { json: recordsFile } };
      },
    },
    plugins: {
      async resolveAcquisition() {
        return { source: { namespace: "mapillary", legacyProvider: "mapillary" },
          templates: [{ asset: { kind: "image" }, fetch: { strategy: "single" } }] };
      },
    },
    async importImages({ input }) {
      calls.push(["read", input.sourceDir]);
      assert.deepEqual(input.settings, settings);
      assert.deepEqual(input.ids, ["1", "2"]);
      await writeFile(join(input.outputDir, "1.jpg"), original);
      return [{ row: { source_id: "1", status: "exists", filename: "1.jpg" },
        sha256: createHash("sha256").update(original).digest("hex") }];
    },
    async execute({ input }) {
      assert.equal(input.settings.workers, 6);
      calls.push(["transfer", input.record.id]);
      return { outcome: "success", manifestRow: { status: "success", record_key: input.recordKey } };
    },
  });
  try {
    const { id } = manager.submit("project-1", { taskId, workspaceDir: directory, revision: "raw-1", assets: [{ kind: "image" }],
      acquireSettings: settings, output: { directory: output } });
    let task;
    for (let attempt = 0; attempt < 100; attempt++) {
      task = manager.inspect(id);
      if (!["queued", "running"].includes(task.state)) break;
      await sleep(20);
    }
    assert.equal(task.state, "completed", JSON.stringify(task));
    assert.deepEqual([task.progress.total, task.progress.exists, task.progress.success], [2, 1, 1]);
    assert.deepEqual(calls, [["read", legacy], ["transfer", "2"]]);
    assert.match(await readFile(task.result.manifestPath, "utf8"), /,exists,[^\n]*1\.jpg/);
  } finally {
    await manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a standalone task takes up to MAX_STANDALONE_IDS IDs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "panoone-standalone-limit-"));
  const manager = createProjectAcquisitionManager({ plugins: {}, workerBinary: () => "worker" });
  try {
    const body = (count) => ({
      namespace: "gsv", assets: [{ kind: "image" }], output: { directory },
      ids: Array.from({ length: count }, (_, index) => `pano${String(index).padStart(18, "0")}`),
    });
    assert.equal(MAX_STANDALONE_IDS, 20000);
    assert.equal(manager.findIds(body(501)), null);
    assert.equal(manager.findIds(body(MAX_STANDALONE_IDS)), null);
    assert.throws(() => manager.findIds(body(MAX_STANDALONE_IDS + 1)), { code: "invalid_ids" });
  } finally {
    await manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});
