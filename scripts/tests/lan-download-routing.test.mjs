import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
const serviceUrl = "http://127.0.0.1:9876";
class KernelApiError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const config = {
  provider: "google", sourceSizeMode: "manual", namingTemplate: "{source_id}.jpg",
  workspaceRoot: "", network: { mode: "auto", url: "" }, mapillary: { accessToken: "" },
};

function sourceFunction(path, name) {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let result;
  const visit = node => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) result = node.getText(source);
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(result, "Missing production function " + name);
  return result.replace(/^export /, "");
}
function sourceConstant(path, name) {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const statement = source.statements.find((node) => ts.isVariableStatement(node)
    && node.declarationList.declarations.some((declaration) => declaration.name.getText(source) === name));
  assert.ok(statement, "Missing production constant " + name);
  return statement.getText(source).replace(/^export /, "");
}
const runnerPath = "src/views/sessionDownloadRunner.ts";
const acquisitionSource = sourceFunction("src/lib/acquisitionSettings.ts", "acquisitionSettings");
const namingSource = ["isMapillaryAcquisitionNamingTemplate", "supportsMapillaryAutomaticWorkers"]
  .map((name) => sourceFunction("src/lib/profiles.ts", name)).join("\n");
// Checkouts with core.autocrlf have CRLF sources.
const pluginSource = readFileSync("src/lib/sourcePlugins.ts", "utf8").replace(/^import.*\r?\n/gm, "").replace(/^export /gm, "");
const runnerSource = ts.transpileModule([pluginSource, acquisitionSource,
  sourceFunction("src/views/sessionDownloadSnapshot.ts", "isQueuedSessionDownload"),
  sourceFunction(runnerPath, "createSessionDownloadRunner")].join("\n"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;

function fixture(sharing, setupOverrides = {}, configOverrides = {}, workspaceOverrides = {}, depthDecoderAvailable = true, sourceAvailable = true) {
  const settings = { ...config, ...configOverrides };
  const calls = [];
  const prepared = { id: "download_test", name: "Test download", inputPath: "test-input.txt", outputDir: "test-output", state: "prepared" };
  const workspace = { provider: settings.provider, revision: "revision_test", manifest: { id: "project-1" },
    summary: { count: 0, missingCoordinates: 0 }, download: prepared, ...workspaceOverrides };
  const snapshot = { id: "local_test", state: "running", total: 10, completed: 0 };
  const invoke = async (command, args) => {
    calls.push([command, args]);
    if (command === "get_node_runtime_status") return { controllerRunning: true, lanSharingEnabled: sharing };
    if (command === "resolve_network_proxy") return { proxyUrl: null };
    if (command === "get_job_snapshot") return snapshot;
    if (["start_download", "resume_download", "retry_failed"].includes(command)) return "local_test";
    if (command === "create_session_distributed_download") return "dist_test";
    throw new Error("Unexpected invocation " + command);
  };
  const context = {
    KernelApiError,
    invoke, isTauri: () => true, isRemoteControllerUrl: url => Boolean(url && !url.includes("127.0.0.1")),
    normalizeControllerUrl: url => url.trim(), validPairingCode: value => /^[A-Za-z0-9_-]{4,64}$/.test(value), resolveNetworkProxy: async () => null,
    downloadConfigForProvider: config => config, profileSettingsFromConfig: config => config,
    localizedText: value => value ?? "",
    defaultProfileSettings: { namingTemplate: "{lat},{lon}_{year}-{month}_{panoid}_d{heading}_z{zoom}.jpg" },
    kernelApi: {
      sources: async () => sourceAvailable ? [
        { namespace: "mapillary", capabilities: { assets: ["image"] } },
        { namespace: "gsv", capabilities: { assets: ["image", "depth/gsv"] } },
      ] : [],
      postprocessors: async () => depthDecoderAvailable ? [{ pluginId: "panoone.gsv-depth", name: "decode" }] : [],
      async acquisition(port, id) {
        calls.push(["get-acquisition", { port, id }]);
        throw new KernelApiError("task_not_found");
      },
      async startAcquisition(port, projectId, body) {
        calls.push(["start-acquisition", { port, projectId, body }]);
        return { ...snapshot, id: prepared.id };
      },
    },
    adaptSessionDownloadSnapshot: task => ({ progress: task, publishedSnapshot: task }),
    pairLanController: async (...args) => {
      calls.push(["pairLanController", args]);
      return { ok: true, serverUrl: args[1] || serviceUrl, controllerId: "controller-test", controllerName: "Test controller", diagnostics: [] };
    },
  };
  const createSessionDownloadRunner = new Function("context", "with (context) {\n" + runnerSource + "\nreturn createSessionDownloadRunner;\n}")(context);
  const runner = createSessionDownloadRunner({
    activeProfileId: "test", config: settings, text: (zh, en) => en || zh,
    downloadMode: setupOverrides.downloadMode ?? "local", downloadName: "Test", downloadNodeCount: 4, downloadServer: serviceUrl,
    workerControllerUrl: setupOverrides.workerControllerUrl ?? "", workerPairingCode: setupOverrides.workerPairingCode ?? "", workerNodeName: setupOverrides.workerNodeName ?? "", workerJoinCommand: "", workerOutputDir: "",
    workersSetup: { controllerPort: 9876, pairedControllers: [], maxWorkers: 8, pairingCode: "123456", ...setupOverrides },
    workspaceRef: { current: workspace }, workerLockedRef: { current: false },
    onBeforeFetch: async () => calls.push(["ensure-controller"]),
    request: async (action, args) => { calls.push([action, args]); return workspace; },
    onNavigate() {}, onSetWorkersSetup() {}, adoptWorkspace() {}, assertMetadataUnlocked() {},
    setActiveDownload(value) { calls.push(["active-download", value]); },
    setDownloadProgress() {}, setDownloadNotice() {}, setDownloadName() {},
    setWorkerControllerUrl() {}, setWorkerPairingCode() {}, setWorkerJoinCommand() {}, setError() {},
  });
  return { runner, calls, invoke, prepared, snapshot };
}

test("new automatic Mapillary project downloads enter the controller queue even before LAN sharing opens", async () => {
  for (const sharing of [false, true]) {
    const current = fixture(sharing, {}, { provider: "mapillary" });
    await current.runner.launchDownload();
    assert.ok(!current.calls.some(([command]) => ["get_node_runtime_status", "start_download", "start-acquisition"].includes(command)));
    const launch = current.calls.find(([command]) => command === "create_session_distributed_download");
    assert.equal(launch[1].serverUrl, serviceUrl);
    assert.equal(launch[1].nodeCount, 4);
    assert.equal(current.calls.find(([command]) => command === "session_prepare_download")[1].mode, "distributed");
    assert.equal(current.calls.find(([command]) => command === "active-download")[1].mode, "distributed");
    assert.ok(current.calls.findIndex(([command]) => command === "ensure-controller") < current.calls.indexOf(launch));
  }
});

test("a new standalone GSV image project uses Kernel acquisition", async () => {
  const current = fixture(false);
  await current.runner.launchDownload();
  assert.equal(current.calls.some(([command]) => command === "create_session_distributed_download"), false);
  assert.equal(current.calls.find(([command]) => command === "session_prepare_download")[1].mode, "local");
  assert.equal(current.calls.find(([command]) => command === "start-acquisition")[1].body.execution.mode, "local");
  assert.equal(current.calls.find(([command]) => command === "active-download")[1].engine, "acquisition");
});

test("local GSV projects send each depth output choice to Kernel", async () => {
  for (const [saveDepthMaps, saveDepthMapMetadata] of [[true, false], [false, true], [true, true]]) {
    const current = fixture(false, {}, { saveDepthMaps, saveDepthMapMetadata });
    await current.runner.launchDownload();
    const { body } = current.calls.find(([command]) => command === "start-acquisition")[1];
    assert.deepEqual(body.assets, [{ kind: "image" }, { kind: "depth/gsv" }]);
    assert.equal(body.acquireSettings.saveDepthMaps, saveDepthMaps);
    assert.equal(body.acquireSettings.saveDepthMapMetadata, saveDepthMapMetadata);
  }
});

test("saved GSV projects forward automatic workers for preset filenames", async () => {
  for (const saveDepthMaps of [false, true]) {
    const current = fixture(false, {}, { autoWorkers: true, workers: 1, saveDepthMaps });
    await current.runner.launchDownload();
    const { acquireSettings } = current.calls.find(([command]) => command === "start-acquisition")[1].body;
    assert.equal(acquireSettings.autoWorkers, true);
    assert.equal(acquireSettings.workers, 1);
  }
  const customName = fixture(false, {}, { autoWorkers: true, namingTemplate: "survey/{source_id}.jpg" });
  await customName.runner.launchDownload();
  assert.equal(customName.calls.find(([command]) => command === "start-acquisition")[1].body.acquireSettings.namingTemplate, "survey/{source_id}.jpg");
  assert.ok(!customName.calls.some(([command]) => command === "start_download"));
});

test("new GSV projects omit depth while the decoder is disabled", async () => {
  const current = fixture(false, {}, { saveDepthMaps: true }, {}, false);
  await current.runner.launchDownload();
  const { body } = current.calls.find(([command]) => command === "start-acquisition")[1];
  assert.deepEqual(body.assets, [{ kind: "image" }]);
  assert.equal(body.acquireSettings.saveDepthMaps, false);
});

test("a disabled source cannot prepare a local, LAN or explicit acquisition download", async () => {
  for (const [sharing, execution] of [[false, undefined], [true, undefined], [false, "p4"]]) {
    const current = fixture(sharing, {}, {}, {}, true, false);
    await assert.rejects(current.runner.launchDownload(undefined, undefined, execution), /source is unavailable/i);
    assert.ok(!current.calls.some(([command]) => command === "session_prepare_download"));
  }
});

test("saved GSV projects forward automatic source sizing to Kernel", async () => {
  for (const [resizeWidth, resizeHeight] of [[undefined, undefined], [600, undefined], [600, 300]]) {
    const current = fixture(false, {}, { sourceSizeMode: "auto", resizeWidth, resizeHeight, namingTemplate: "{panoid}_z{zoom}.jpg" });
    await current.runner.launchDownload();
    const { acquireSettings } = current.calls.find(([command]) => command === "start-acquisition")[1].body;
    assert.equal(acquireSettings.sourceSizeMode, "auto");
    assert.equal(acquireSettings.resizeWidth, resizeWidth ?? 0);
    assert.equal(acquireSettings.resizeHeight, resizeHeight ?? 0);
  }
});

test("GSV project downloads stay on Kernel with an open LAN room, an unknown room state or any template", async () => {
  for (const [sharing, settings, execution] of [
    [true, {}, undefined], [undefined, {}, undefined],
    [false, { sourceSizeMode: "auto", namingTemplate: "custom.jpg" }, undefined], [true, {}, "p4"],
  ]) {
    const current = fixture(sharing, {}, settings);
    await current.runner.launchDownload(undefined, undefined, execution);
    assert.equal(current.calls.some(([command]) => ["get_node_runtime_status", "start_download", "create_session_distributed_download"].includes(command)), false);
    assert.equal(current.calls.find(([command]) => command === "session_prepare_download")[1].mode, "local");
    assert.equal(current.calls.find(([command]) => command === "start-acquisition")[1].body.execution.mode, execution ?? "local");
    const record = current.calls.find(([command]) => command === "session_record_download")[1];
    assert.deepEqual([record.mode, record.engine, record.acquisitionExecution], ["local", "acquisition", execution ?? "local"]);
  }
});

test("GSV project downloads cannot run on another controller", async () => {
  const worker = fixture(false, { downloadMode: "worker", workerControllerUrl: "http://192.168.1.20:8787", workerPairingCode: "abcd1234" });
  await assert.rejects(worker.runner.launchDownload(), /Start this download on the controller computer/);
  const remote = fixture(false);
  await assert.rejects(remote.runner.launchDownload({
    ...remote.prepared, provider: "google", mode: "distributed", serverUrl: "http://192.168.1.20:8787", jobId: "remote_job", state: "failed",
  }), /Start this download on the controller computer/);
  for (const current of [worker, remote]) {
    assert.ok(!current.calls.some(([command]) => ["session_prepare_download", "start-acquisition", "create_session_distributed_download"].includes(command)));
  }
});

test("a GSV project record the legacy engine started resumes as a Kernel task in its folder", async () => {
  for (const mode of ["local", "distributed"]) {
    const current = fixture(true);
    const resume = {
      ...current.prepared, provider: "google", mode, serverUrl: mode === "distributed" ? serviceUrl : undefined,
      jobId: "original_legacy", state: "failed", revision: "revision_test",
      config: { ...config, namingTemplate: "{panoid}.jpg", overwrite: true },
    };
    await current.runner.launchDownload(resume);
    assert.ok(!current.calls.some(([command]) => ["get_node_runtime_status", "session_prepare_download", "resume_download", "retry_failed",
      "create_session_distributed_download"].includes(command)), mode);
    assert.equal(current.calls.find(([command]) => command === "get-acquisition")[1].id, "download_test");
    const { body } = current.calls.find(([command]) => command === "start-acquisition")[1];
    assert.deepEqual([body.taskId, body.output.directory, body.output.overwrite], ["download_test", "test-output", false]);
    assert.deepEqual([body.acquireSettings.namingTemplate, body.execution.mode], ["{panoid}.jpg", "local"]);
    const record = current.calls.find(([command]) => command === "session_record_download")[1];
    assert.deepEqual([record.downloadId, record.mode, record.engine, record.acquisitionExecution], ["download_test", "local", "acquisition", "local"]);
  }
  const retry = fixture(false);
  await assert.rejects(retry.runner.launchDownload({
    ...retry.prepared, provider: "google", mode: "local", jobId: "original_legacy", state: "failed",
  }, ["tile_error"]), /retry all failed/);
  assert.ok(!retry.calls.some(([command]) => ["retry_failed", "start-acquisition"].includes(command)));
});

test("automatic Mapillary downloads pass the project's image settings to the controller", async () => {
  const namingTemplate = "影像/{provider}/{year}/{source_id}.jpeg";
  const network = { mode: "manual", url: "http://example.invalid" };
  const current = fixture(false, {}, { provider: "mapillary", sourceSizeMode: "auto", resizeWidth: 700,
    resizeHeight: 350, namingTemplate, network, mapillary: { accessToken: "", imageSize: "2048" } });
  await current.runner.launchDownload();
  const { config: submitted } = current.calls.find(([command]) => command === "create_session_distributed_download")[1];
  assert.deepEqual([submitted.sourceSizeMode, submitted.resizeWidth, submitted.resizeHeight], ["auto", 700, 350]);
  assert.equal(submitted.namingTemplate, namingTemplate);
  assert.equal(submitted.mapillary.imageSize, "2048");
  assert.deepEqual(submitted.network, network);
});

test("explicit local Mapillary downloads use local acquisition with either LAN state", async () => {
  for (const sharing of [false, true]) {
    const namingTemplate = "影像/{provider}/{year}/{source_id}.jpeg";
    const network = { mode: "direct", url: "" };
    const current = fixture(sharing, {}, { provider: "mapillary", namingTemplate, network, autoWorkers: true,
      mapillary: { accessToken: "", imageSize: "2048" } });
    await current.runner.launchDownload(undefined, undefined, "local");
    assert.ok(!current.calls.some(([command]) => command === "create_session_distributed_download"));
    const { body } = current.calls.find(([command]) => command === "start-acquisition")[1];
    assert.deepEqual(body.execution.mode, "local");
    assert.deepEqual(body.execution.network, network);
    assert.equal(body.acquireSettings.namingTemplate, namingTemplate);
    assert.equal(body.acquireSettings.autoWorkers, true);
  }
});

test("opening a LAN room does not move a local Mapillary resume or retry away from its checkpoint", async () => {
  for (const retryCategories of [undefined, ["tile_error"]]) {
    const current = fixture(true);
    const resume = { ...current.prepared, provider: "mapillary", mode: "local", jobId: "original_local", state: "failed" };
    await current.runner.launchDownload(resume, retryCategories);
    assert.equal(current.calls.some(([command]) => command === "get_node_runtime_status"), false);
    assert.equal(current.calls.some(([command]) => command === "create_session_distributed_download"), false);
    const expected = retryCategories ? "retry_failed" : "resume_download";
    assert.equal(current.calls.find(([command]) => command === expected)[1].jobId, "original_local");
  }
});

test("saved controller reconnects through its stored address instead of UDP discovery", async () => {
  const current = fixture(false, {
    workerPairingCode: "946880",
    pairedControllers: [{ url: "http://172.16.79.49:8787", controllerId: "controller-test", pairingCode: "946880", nodeName: "Saved Worker", maxWorkers: 8, proxyPort: null }],
  });
  await current.runner.rememberWorkerController();
  const call = current.calls.find(([command]) => command === "pairLanController");
  assert.equal(call[1][1], "http://172.16.79.49:8787");
  assert.equal(call[1][2], "controller-test");
});

const controllerLaunchSource = ts.transpileModule(
  namingSource + "\n" + pluginSource + "\n" + acquisitionSource + "\n" + sourceConstant("src/controllers/downloadController.ts", "STANDALONE_ID_LIMIT") + "\n" + ["localLanSharingEnabled", "supportsStandaloneAcquisition", "standaloneAcquisitionRequest", "normalizeStandaloneAcquisition",
    "shouldContinueDownloadPolling", "executeDownloadLaunch", "setJobPaused", "cancelJob", "markSnapshotCancelling"]
    .map((name) => sourceFunction("src/controllers/downloadController.ts", name)).join("\n"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
).outputText;

function externalDownloadFixture(sharing, options = {}) {
  const current = fixture(sharing);
  const settings = options.config ?? config;
  const task = { id: "kernel-task", state: "queued", outputDir: settings.outputDir, progress: { total: 2, completed: 0 } };
  let snapshot = null;
  const calls = current.calls;
  const context = {
    config: settings, serviceUrl, controllerPort: 9876, taskName: "External input", language: "en", isTauri: () => !options.browser,
    localizedText: value => value ?? "",
    async invoke(command, args) {
      if (command !== "inspect_download_config") return current.invoke(command, args);
      calls.push([command, args]);
      return { parseResult: { panoids: options.ids ?? ["123", "18446744073709551615"] },
        preflight: { canStart: true, normalizedWorkers: 2, normalizedJpegQuality: 80, normalizedTimeoutSecs: 20, ...options.preflight },
        standaloneOutputAbsolute: true, standaloneOutputAvailable: options.outputAvailable ?? true,
        legacyIndexSpec: options.legacyIndexSpec };
    },
    ensureLocalController: async () => calls.push(["ensure-controller"]),
    defaultProfileSettings: { metadataRetries: 6, namingTemplate: "{source_id}.jpg" },
    kernelApi: {
      async autoRemoteTransfers() { return { destination: options.autoRemote ? { host: "nas", remoteRoot: "/photos", cacheRoot: "cache" } : null }; },
      async findStandaloneAcquisition(port, body) { calls.push(["find-acquisition", { port, body }]); return options.previous ?? null; },
      async sources() {
        if (options.disabled) return [];
        const sources = options.sources ?? [{ namespace: "mapillary" }, { namespace: "gsv" }];
        return sources.map((source) => ({
          ...source,
          capabilities: { assets: ["image"], ids: { lookup: source.namespace === "mapillary" }, ...source.capabilities },
        }));
      },
      async postprocessors() { return options.postprocessors ?? []; },
      async credentialStatus() {
        calls.push(["credential-status"]);
        return options.credential ?? "present";
      },
      async startStandaloneAcquisition(port, body) {
        calls.push(["start-acquisition", { port, body }]);
        if (options.startError) throw options.startError;
        return task;
      },
      async controlAcquisition(port, id, action, categories) {
        calls.push(["control-acquisition", { port, id, action, categories }]);
        return { ...task, state: { resume: "queued", retry: "queued", pause: "paused", cancel: "cancelled" }[action] };
      },
    },
    createRunProfileSnapshot: () => ({ name: "test" }),
    resolveNetworkProxy: async () => null,
    distributedTargetRef: { current: null },
    setDistributedTarget(value) { current.calls.push(["target", value]); },
    acquisitionTarget: options.target ?? null, activeJobId: options.target?.id,
    setAcquisitionTarget(value) { context.acquisitionTarget = value; },
    setRunProfiles() {}, setActiveJobId(value) { context.activeJobId = value; },
    publishJobSnapshot(value) { snapshot = value; }, onStarted() {},
    jobControlRevision: { current: 0 }, runtimeStore: { getSnapshot: () => snapshot },
    requestTauriDistributedJobSnapshot: async () => current.snapshot,
  };
  // Execute the actual controller launch functions with native/process effects
  // replaced; this covers the non-project entry point without a browser fixture.
  const actions = new Function("context", "with (context) {\n" + controllerLaunchSource
    + "\nreturn { launch: executeDownloadLaunch, pause: setJobPaused, cancel: cancelJob };\n}")(context);
  return { ...current, ...actions, task, getSnapshot: () => snapshot };
}

const mapillaryConfig = {
  ...config, provider: "mapillary", metadataRetries: 6, outputDir: "D:/fixture/mapillary",
  mapillary: { accessToken: "", imageSize: "256", bbox: null },
};

test("external-input Mapillary downloads use the same room and configured port", async () => {
  const current = externalDownloadFixture(true, { config: mapillaryConfig });
  await current.launch("start", "start_download", { config: mapillaryConfig });
  assert.deepEqual(current.calls.find(([command]) => command === "get_node_runtime_status")[1], { controllerPort: 9876 });
  assert.equal(current.calls.find(([command]) => command === "create_session_distributed_download")[1].serverUrl, serviceUrl);
  assert.equal(current.calls.some(([command]) => command === "start_download"), false);
});

test("AutoRemote routes new external Mapillary downloads through the local controller with LAN sharing off", async () => {
  const current = externalDownloadFixture(false, { config: mapillaryConfig, autoRemote: true });
  await current.launch("start", "start_download", { config: mapillaryConfig });
  assert.equal(current.calls.find(([command]) => command === "create_session_distributed_download")[1].serverUrl, serviceUrl);
  assert.equal(current.calls.some(([command]) => command === "start_download"), false);
});

test("external-input resumes and retries preserve local ownership while sharing is open", async () => {
  for (const command of ["resume_download", "retry_failed"]) {
    const current = externalDownloadFixture(true, { config: mapillaryConfig });
    await current.launch(command === "retry_failed" ? "retry" : "resume", command, { config: mapillaryConfig, jobId: "existing_local" });
    assert.equal(current.calls.some(([name]) => name === "get_node_runtime_status"), false);
    assert.equal(current.calls.some(([name]) => name === "create_session_distributed_download"), false);
    assert.equal(current.calls.find(([name]) => name === command)[1].jobId, "existing_local");
  }
});

test("standalone Mapillary custom naming keeps its relative path and has a legacy fallback for ambiguous templates", async () => {
  for (const [namingTemplate, useKernel] of [
    ["影像/{provider}/{year}/{source_id}.jpeg", true],
    ["street-{panoid}_z{zoom}", true],
    ["all-images.jpg", false],
    ["{heading}{source_id}.jpg", false],
    ["{source_id}_{camera}.jpg", false],
  ]) {
    const settings = { ...mapillaryConfig, namingTemplate };
    const current = externalDownloadFixture(false, { config: settings });
    await current.launch("start", "start_download", { config: settings });
    if (useKernel) assert.equal(current.calls.find(([name]) => name === "start-acquisition")[1].body.acquireSettings.namingTemplate, namingTemplate);
    else assert.ok(current.calls.some(([name]) => name === "start_download"));
  }
});

test("standalone GSV downloads use the declared ID capability without a credential", async () => {
  const ids = ["PvLFlhzF74MxJiSBxPUXKA"];
  const sources = [{ namespace: "gsv", capabilities: { acquire: { idsWithoutLookup: true } } }];
  const settings = { ...config, outputDir: "D:/test/gsv", sourceSizeMode: "auto", resizeWidth: 1024, resizeHeight: 512, zoom: 3, writeXmp360: true };
  const current = externalDownloadFixture(false, { config: settings, ids, sources, credential: "absent" });
  await current.launch("start", "start_download", { config: settings });
  const { body } = current.calls.find(([name]) => name === "start-acquisition")[1];
  assert.deepEqual(body.ids, ids);
  assert.equal(body.namespace, "gsv");
  assert.equal(body.acquireSettings.sourceSizeMode, "auto");
  assert.equal(body.acquireSettings.zoom, 3);
  assert.equal(body.acquireSettings.panoramaMetadata.xmp360, true);
  assert.ok(!current.calls.some(([name]) => name === "credential-status"));
  // GSV has no legacy fallback: without the plugin's ID capability the download does not start.
  const unavailable = externalDownloadFixture(false, { config: settings, ids });
  await assert.rejects(unavailable.launch("start", "start_download", { config: settings }), /source is unavailable/i);
  assert.ok(!unavailable.calls.some(([name]) => ["start_download", "start-acquisition"].includes(name)));
});

test("compatible standalone Mapillary IDs use native parsing and Kernel task controls", async () => {
  const current = externalDownloadFixture(false, { config: mapillaryConfig });
  await current.launch("start", "start_download", { config: mapillaryConfig });
  const { port, body } = current.calls.find(([name]) => name === "start-acquisition")[1];
  assert.equal(port, 9876);
  assert.deepEqual(body.ids, ["123", "18446744073709551615"]);
  assert.match(body.taskId, /^[a-f0-9]{32}$/);
  assert.equal(current.getSnapshot().id, current.task.id);
  await current.pause(true);
  assert.equal(current.getSnapshot().state, "paused");
  await current.pause(false);
  await current.cancel();
  assert.equal(current.getSnapshot().state, "cancelled");
  await current.launch("retry", "retry_failed", { config: mapillaryConfig, jobId: current.task.id, retryCategories: ["no_metadata"] });
  assert.deepEqual(current.calls.filter(([name]) => name === "control-acquisition").map(([, args]) => args),
    ["pause", "resume", "cancel", "retry"].map((action) => ({ port, id: current.task.id, action, categories: action === "retry" ? ["no_metadata"] : undefined })));
  assert.equal(current.calls.some(([name]) => ["start_download", "retry_failed"].includes(name)), false);
});

test("standalone Mapillary automatic sizing forwards the requested output bounds to Kernel", async () => {
  for (const [width, height] of [[700, 350], [700, undefined], [undefined, 350]]) {
    const settings = { ...mapillaryConfig, sourceSizeMode: "auto", resizeWidth: width, resizeHeight: height };
    const current = externalDownloadFixture(false, { config: settings });
    await current.launch("start", "start_download", { config: settings });
    const { sourceSizeMode, resizeWidth, resizeHeight } = current.calls.find(([name]) => name === "start-acquisition")[1].body.acquireSettings;
    assert.deepEqual({ sourceSizeMode, resizeWidth, resizeHeight }, {
      sourceSizeMode: "auto", resizeWidth: width ?? 0, resizeHeight: height ?? 0,
    });
  }
});

test("standalone Mapillary downloads pass custom metadata attempts, including zero", async () => {
  for (const metadataRetries of [0, 2]) {
    const config = { ...mapillaryConfig, metadataRetries };
    const current = externalDownloadFixture(false, { config });
    await current.launch("start", "start_download", { config });
    const { acquireSettings } = current.calls.find(([name]) => name === "start-acquisition")[1].body;
    assert.equal(acquireSettings.metadataRetries, metadataRetries);
  }
});

test("standalone Mapillary downloads carry automatic workers for a preset filename", async () => {
  for (const [namingTemplate, usesKernel] of [["{source_id}.jpg", true], ["survey/{source_id}.jpg", false]]) {
    const config = { ...mapillaryConfig, autoWorkers: true, namingTemplate };
    const current = externalDownloadFixture(false, { config });
    await current.launch("start", "start_download", { config });
    const start = current.calls.find(([command]) => command === "start-acquisition");
    assert.equal(start?.[1].body.acquireSettings.autoWorkers, usesKernel ? true : undefined);
    assert.equal(current.calls.some(([command]) => command === "start_download"), !usesKernel);
  }
});

test("a standalone acquisition can reattach or resume from its populated output directory", async () => {
  const progress = { total: 2, completed: 2, success: 1, failed: 1, noMetadata: 1 };
  for (const state of ["paused", "running", "completed_with_errors"]) {
    const previous = { id: "kernel-task", state, outputDir: mapillaryConfig.outputDir, progress,
      result: { manifestPath: "manifest.csv", failedListPath: "missing.txt", failedRetryPath: "retry.json" } };
    const current = externalDownloadFixture(false, { config: mapillaryConfig, outputAvailable: false, previous });
    const resume = state === "paused";
    await current.launch(resume ? "resume" : "start", resume ? "resume_download" : "start_download", { config: mapillaryConfig });
    assert.equal(current.getSnapshot().id, previous.id);
    assert.equal(current.calls.some(([name]) => name === "control-acquisition"), resume);
    assert.equal(current.calls.some(([name]) => ["start_download", "resume_download", "start-acquisition"].includes(name)), false);
    if (state === "completed_with_errors") {
      assert.equal(current.getSnapshot().state, "completed");
      assert.deepEqual([current.getSnapshot().noMetadata, current.getSnapshot().failed], [1, 0]);
      assert.equal(current.getSnapshot().failedRetryPath, "retry.json");
    }
  }
});

test("an existing standalone acquisition with explicit direct mode can reattach", async () => {
  const config = { ...mapillaryConfig, network: { mode: "direct", url: "" } };
  const previous = { id: "kernel-task", state: "running", outputDir: config.outputDir, progress: { total: 2, completed: 0 } };
  const current = externalDownloadFixture(false, { config, previous });
  await current.launch("start", "start_download", { config });
  assert.equal(current.getSnapshot().id, previous.id);
  assert.ok(!current.calls.some(([name]) => ["start_download", "start-acquisition"].includes(name)));
});

test("standalone Mapillary downloads pass explicit network settings to Kernel", async () => {
  for (const network of [{ mode: "direct" }, { mode: "manual", url: "http://127.0.0.1:8080" }]) {
    const config = { ...mapillaryConfig, network };
    const current = externalDownloadFixture(false, { config });
    await current.launch("start", "start_download", { config });
    assert.deepEqual(current.calls.find(([name]) => name === "start-acquisition")[1].body.execution.network, network);
    assert.ok(!current.calls.some(([name]) => name === "start_download"));
  }
});

test("LAN, existing legacy outputs and unsupported settings keep their original download paths", async () => {
  const lan = externalDownloadFixture(true, { config: mapillaryConfig });
  await lan.launch("start", "start_download", { config: mapillaryConfig });
  assert.ok(lan.calls.some(([name]) => name === "create_session_distributed_download"));
  assert.ok(!lan.calls.some(([name]) => name === "find-acquisition"));
  for (const options of [
    { outputAvailable: false }, { credential: "absent" }, { preflight: { resumableCheckpoint: { jobId: "legacy" } } },
    { config: { ...mapillaryConfig, mapillary: { ...mapillaryConfig.mapillary, metadataFile: "saved.json" } } },
  ]) {
    const settings = options.config ?? mapillaryConfig;
    const current = externalDownloadFixture(false, { config: settings, ...options });
    await current.launch("start", "start_download", { config: settings });
    assert.ok(current.calls.some(([name]) => name === "start_download"));
    assert.ok(!current.calls.some(([name]) => name === "start-acquisition"));
  }
});

test("a disabled source cannot start an external input download locally or through LAN", async () => {
  for (const sharing of [false, true]) {
    const current = externalDownloadFixture(sharing, { config: mapillaryConfig, disabled: true });
    await assert.rejects(current.launch("start", "start_download", { config: mapillaryConfig }), /source is unavailable/i);
    assert.ok(!current.calls.some(([name]) => ["start_download", "create_session_distributed_download", "start-acquisition"].includes(name)));
  }
});

test("a new Mapillary ID task can reuse a compatible legacy index while a saved legacy job resumes in place", async () => {
  const legacyIndexSpec = "sha256:" + "d".repeat(64);
  const config = mapillaryConfig;
  const current = externalDownloadFixture(false, { config, outputAvailable: false, legacyIndexSpec });
  await current.launch("start", "start_download", { config });
  assert.equal(current.calls.find(([name]) => name === "start-acquisition")[1].body.output.legacyIndexSpec, legacyIndexSpec);
  const saved = externalDownloadFixture(false, {
    config, outputAvailable: false, legacyIndexSpec, preflight: { resumableCheckpoint: { jobId: "old-local" } },
  });
  await saved.launch("resume", "resume_download", { config, jobId: "old-local" });
  assert.equal(saved.calls.find(([name]) => name === "resume_download")[1].jobId, "old-local");
  assert.ok(!saved.calls.some(([name]) => name === "start-acquisition"));
});

test("an uncertain Kernel submission does not trigger a duplicate legacy download", async () => {
  const current = externalDownloadFixture(false, { config: mapillaryConfig, startError: new Error("response lost") });
  await assert.rejects(current.launch("start", "start_download", { config: mapillaryConfig }), /response lost/);
  assert.ok(!current.calls.some(([name]) => name === "start_download"));
});

const gsvSources = [{ namespace: "gsv", capabilities: { acquire: { idsWithoutLookup: true } } }];
const gsvConfig = { ...config, outputDir: "D:/fixture/gsv", zoom: 3 };

test("standalone GSV downloads always use Kernel acquisition, with depth, any template and legacy folders", async () => {
  const many = Array.from({ length: 501 }, (_, index) => `pano${String(index).padStart(18, "0")}`);
  for (const [settings, options] of [
    [{ ...gsvConfig, saveDepthMaps: true, saveDepthMapMetadata: false }, {
      sources: [{ namespace: "gsv", capabilities: { assets: ["image", "depth/gsv"], acquire: { idsWithoutLookup: true } } }],
      postprocessors: [{ pluginId: "panoone.gsv-depth", name: "decode" }],
    }],
    [{ ...gsvConfig, namingTemplate: "{year}/{lat}_{panoid}.jpg" }, {}],
    [gsvConfig, { outputAvailable: false, preflight: { resumableCheckpoint: { jobId: "legacy" } } }],
    [gsvConfig, { ids: many }],
  ]) {
    const current = externalDownloadFixture(false, { config: settings, sources: gsvSources, ...options });
    await current.launch("start", "start_download", { config: settings });
    const { body } = current.calls.find(([name]) => name === "start-acquisition")[1];
    assert.equal(body.namespace, "gsv");
    assert.equal(body.acquireSettings.namingTemplate, settings.namingTemplate);
    assert.ok(!current.calls.some(([name]) => name === "start_download"));
    if (settings.saveDepthMaps) {
      assert.deepEqual(body.assets, [{ kind: "image" }, { kind: "depth/gsv" }]);
      assert.deepEqual([body.acquireSettings.saveDepthMaps, body.acquireSettings.saveDepthMapMetadata], [true, false]);
    } else {
      assert.deepEqual(body.assets, [{ kind: "image" }]);
      assert.ok(!("saveDepthMaps" in body.acquireSettings));
    }
    if (options.ids) assert.equal(body.ids.length, 501);
  }
});

test("resuming or retrying a GSV download the legacy engine started submits a Kernel task", async () => {
  for (const command of ["resume_download", "retry_failed"]) {
    const current = externalDownloadFixture(false, {
      config: gsvConfig, sources: gsvSources, outputAvailable: false, preflight: { resumableCheckpoint: { jobId: "old-local" } },
    });
    await current.launch(command === "retry_failed" ? "retry" : "resume", command, { config: gsvConfig, jobId: "old-local" });
    assert.ok(current.calls.some(([name]) => name === "start-acquisition"), command);
    assert.ok(!current.calls.some(([name]) => ["start_download", "resume_download", "retry_failed"].includes(name)), command);
  }
});

test("standalone GSV downloads stay on Kernel with an open LAN room and refuse worker mode and the browser page", async () => {
  const lan = externalDownloadFixture(true, { config: gsvConfig, sources: gsvSources });
  await lan.launch("start", "start_download", { config: gsvConfig });
  const controller = externalDownloadFixture(false, { config: gsvConfig, sources: gsvSources });
  await controller.launch("start", "start_download", { config: gsvConfig }, { name: "Room task" });
  for (const current of [lan, controller]) {
    assert.ok(current.calls.some(([name]) => name === "start-acquisition"));
    assert.ok(!current.calls.some(([name]) => ["get_node_runtime_status", "create_session_distributed_download", "start_download"].includes(name)));
  }
  const worker = externalDownloadFixture(false, { config: gsvConfig, sources: gsvSources });
  await assert.rejects(worker.launch("start", "start_download", { config: gsvConfig },
    { serverUrl: "http://192.168.1.20:8787", pairingCode: "abcd1234" }), /Start this download on the controller computer/);
  const browser = externalDownloadFixture(false, { config: gsvConfig, sources: gsvSources, browser: true });
  await assert.rejects(browser.launch("start", "start_download", { config: gsvConfig }), /Start this download in the desktop app/);
  for (const current of [worker, browser]) {
    assert.ok(!current.calls.some(([name]) => ["inspect_download_config", "start-acquisition", "start_download",
      "create_session_distributed_download"].includes(name)));
  }
});

test("a GSV download Kernel cannot take says why instead of falling back", async () => {
  const tooMany = Array.from({ length: 20001 }, (_, index) => `pano${String(index).padStart(18, "0")}`);
  const limit = externalDownloadFixture(false, { config: gsvConfig, sources: gsvSources, ids: tooMany });
  await assert.rejects(limit.launch("start", "start_download", { config: gsvConfig }), /up to 20,000 IDs/);
  const blocked = externalDownloadFixture(false, {
    config: gsvConfig, sources: gsvSources, preflight: { canStart: false, warnings: ["output folder is a file"] },
  });
  await assert.rejects(blocked.launch("start", "start_download", { config: gsvConfig }), /output folder is a file/);
  for (const current of [limit, blocked]) {
    assert.ok(!current.calls.some(([name]) => ["start_download", "start-acquisition"].includes(name)));
  }
});
