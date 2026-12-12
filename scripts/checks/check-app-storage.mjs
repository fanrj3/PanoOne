import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const repoRoot = process.cwd();
const integrationRoot = path.join(repoRoot, ".integration");
const configuredTemporary = process.env.TEMP ? path.resolve(process.env.TEMP) : "";
const temporaryRoot = configuredTemporary.startsWith(`${integrationRoot}${path.sep}`)
  ? configuredTemporary : path.join(integrationRoot, "checks", "app-storage");
await mkdir(temporaryRoot, { recursive: true });
Object.assign(process.env, { TEMP: temporaryRoot, TMP: temporaryRoot, TMPDIR: temporaryRoot });
if (typeof sessionStorage === "undefined") {
  const child = spawnSync(process.execPath, ["--experimental-webstorage", fileURLToPath(import.meta.url)], {
    cwd: repoRoot, env: process.env, windowsHide: true, stdio: "inherit",
  });
  if (child.error) throw child.error;
  assert.equal(child.signal, null, "存储检查进程异常终止");
  process.exit(child.status ?? 1);
}

const output = await mkdtemp(path.join(temporaryRoot, "panoon-app-storage-"));
const modulePath = path.join(output, "app-storage.mjs");
await build({
  entryPoints: [path.join(repoRoot, "src/lib/appStorage.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: modulePath,
});
const {
  createAppPersistenceCoordinator, defaultConfig, readAppStartupState,
  migrateLocalControllerPairingCode,
  recentTaskPersistenceUrgency, RECENT_TASK_PERSISTENCE_MAX_MS,
  RECENT_TASK_PERSISTENCE_QUIET_MS, storageKeys, toStoredConfig, writeChangedStorage,
} = await import(pathToFileURL(modulePath).href);

const checks = [];
function readState(values = {}) {
  sessionStorage.clear();
  for (const [key, value] of Object.entries(values)) sessionStorage.setItem(key, value);
  return readAppStartupState({
    defaultNodeName: "存储验证节点", serviceUrl: "http://127.0.0.1:8787", storage: sessionStorage,
  });
}
function entries(state) {
  return [
    [storageKeys.config, toStoredConfig(state.config)],
    [storageKeys.profiles, state.savedProfiles],
    [storageKeys.recentTasks, state.recentTasks],
    [storageKeys.areaCalibration, state.areaCalibrationSamples],
    [storageKeys.workerSetup, state.workerSetup],
  ];
}
function readRecentTasks() {
  return JSON.parse(sessionStorage.getItem(storageKeys.recentTasks));
}
function check(name, run) {
  run();
  checks.push(name);
}

check("主控名称按 Unicode 字符保存，不截断 emoji", () => {
  const name = "🗺".repeat(80);
  const state = readState({ [storageKeys.workerSetup]: JSON.stringify({ controllerName: name, pairedControllers: [{
    url: "http://192.0.2.1:8787", controllerName: name, pairingCode: "123456", nodeName: "Worker", maxWorkers: 1,
  }] }) });
  assert.equal(state.workerSetup.controllerName, name);
  assert.equal(state.workerSetup.pairedControllers[0].controllerName, name);
});

const initial = readState();
check("新配置及规范存储重复写入检查", () => {
  assert.equal(initial.activeProfileId, "balanced");
  assert.match(initial.workerSetup.pairingCode, /^\d{6}$/, "New controllers use six-digit numeric codes");
  assert.equal(initial.workerSetup.controllerName, "PanoOne Controller");
  assert.equal(initial.config.zoom, 3);
  assert.equal(initial.config.resizeWidth, null);
  assert.equal(initial.config.resizeHeight, null);
  assert.equal(initial.config.jpegQuality, 80);
  assert.equal(initial.config.workers, 16);
  assert.equal(initial.config.autoWorkers, false);
  assert.equal(initial.config.lockAspectRatio, true);
  assert.equal(initial.config.saveDepthMaps, false);
  assert.equal(initial.config.saveDepthMapMetadata, false);
  const baseline = { ...initial.storageBaseline };
  assert.equal(writeChangedStorage(entries(initial), baseline, sessionStorage), 5);
  assert.equal(writeChangedStorage(entries(initial), baseline, sessionStorage), 0);
  for (const [key, value] of entries(initial)) {
    assert.deepEqual(JSON.parse(sessionStorage.getItem(key)), JSON.parse(JSON.stringify(value)));
  }
});
check("六位配对码保留前导零并跳过有偏随机字节", () => {
  const descriptor = Object.getOwnPropertyDescriptor(crypto, "getRandomValues");
  let draws = 0;
  Object.defineProperty(crypto, "getRandomValues", {
    configurable: true,
    value: (bytes) => {
      bytes.fill(255);
      draws += 1;
      if (draws > 1) bytes.set([250, 0, 1, 2, 3, 4, 5]);
      return bytes;
    },
  });
  try {
    assert.equal(readState().workerSetup.pairingCode, "012345");
    assert.equal(draws, 2);
  } finally {
    if (descriptor) Object.defineProperty(crypto, "getRandomValues", descriptor);
    else delete crypto.getRandomValues;
  }
});

const oldProfile = {
  zoom: 3, resizeWidth: 3500, resizeHeight: 1900, jpegQuality: 95,
  workers: 16, autoWorkers: false, metadataRetries: 6, tileRetries: 4,
  requestTimeoutSecs: 20, saveDepthMaps: true, overwrite: false, namingTemplate: "{panoid}.jpg",
};
const legacyTask = {
  id: "legacy-record", kind: "image", title: "存储验证", state: "completed",
  startedAtMillis: 100, updatedAtMillis: 200, outputPath: "D:/datasets", progress: 100,
  metrics: [{ label: "Images", value: "12" }],
  profile: { id: "custom", name: "旧配置", description: "", kind: "custom", settings: oldProfile },
};
const calibration = {
  schemaVersion: 1, strategy: "fast-geophoto", areaKm2: 2, probeCount: 100,
  checkedLocations: 90, uniquePanoIds: 12, errorCount: 2, durationMillis: 1000,
  requestsPerSecond: 90, completed: true, createdAtMillis: 500,
};
const restored = readState({
  [storageKeys.config]: JSON.stringify({
    ...oldProfile, zoom: 99, workers: "invalid", outputDir: "D:/datasets",
    providerDownloadSettings: { google: { profileId: "custom", settings: oldProfile } },
  }),
  [storageKeys.profiles]: JSON.stringify([{
    schemaVersion: 1, id: "Field Work", name: "Field Work", description: "导入配置",
    kind: "imported", locked: true, settings: oldProfile, createdAtMillis: 10, updatedAtMillis: 20,
  }]),
  [storageKeys.recentTasks]: JSON.stringify([legacyTask, null]),
  [storageKeys.areaCalibration]: JSON.stringify([calibration, { ...calibration, requestsPerSecond: 0 }]),
  [storageKeys.workerSetup]: JSON.stringify({
    nodeMode: "hybrid", controllerUrl: "http://127.0.0.1:9000", controllerPort: 9000,
    pairingCode: "PAIR-STORAGE-CHECK", nodeName: "storage-check", maxWorkers: 200,
    proxyPort: 7717, storageMode: "upload-back", outputDir: "D:/worker-output",
    pairedControllers: [{ url: "http://192.168.1.20:8787", pairingCode: "QWER2345", controllerId: "stable-controller", controllerName: "研究主控", nodeName: "Worker", maxWorkers: 4, proxyPort: null }],
  }),
});
check("旧配置与历史任务保持参数并补充新字段", () => {
  assert.equal(restored.config.outputDir, "D:/datasets");
  assert.equal(restored.config.zoom, 5);
  assert.equal(restored.config.workers, defaultConfig.workers);
  assert.deepEqual(restored.config.inputPaths, []);
  assert.equal(restored.config.inlinePanoids, "");
  assert.equal(restored.config.saveDepthMapMetadata, true);
  assert.equal(restored.config.lockAspectRatio, false);
  assert.equal(restored.config.providerDownloadSettings.google.settings.saveDepthMapMetadata, true);
  assert.equal(restored.config.providerDownloadSettings.google.settings.lockAspectRatio, false);
  assert.equal(restored.savedProfiles[0].id, "field-work");
  assert.equal(restored.savedProfiles[0].locked, false);
  assert.equal(restored.recentTasks.length, 1);
  assert.equal(restored.recentTasks[0].profile.settings.saveDepthMapMetadata, true);
  assert.equal(restored.recentTasks[0].profile.settings.lockAspectRatio, false);
  assert.equal(restored.recentTasks[0].profile.settings.resizeWidth, 3500);
  assert.equal(restored.recentTasks[0].profile.settings.resizeHeight, 1900);
  assert.equal(restored.areaCalibrationSamples.length, 1);
  assert.equal(restored.workerSetup.nodeMode, "controller");
  assert.equal(restored.workerSetup.maxWorkers, 128);
  assert.equal(restored.workerSetup.proxyPort, 7717);
  assert.equal(restored.workerSetup.controllerPort, 9000);
  assert.equal(restored.workerSetup.outputDir, "");
  assert.equal(restored.workerSetup.pairingCode, "PAIR-STORAGE-CHECK", "Existing controller codes must not rotate during startup");
  assert.equal(restored.workerSetup.controllerName, "PanoOne Controller", "legacy settings acquire the product default name");
  assert.equal(restored.workerSetup.pairedControllers[0].controllerId, "stable-controller");
  assert.equal(restored.workerSetup.pairedControllers[0].controllerName, "研究主控");
  const baseline = { ...restored.storageBaseline };
  assert.equal(writeChangedStorage(entries(restored), baseline, sessionStorage), 5);
  assert.equal(writeChangedStorage(entries(restored), baseline, sessionStorage), 0);
});
check("本机主控仅在启动前迁移旧配对码", () => {
  const pending = migrateLocalControllerPairingCode(restored.workerSetup, false);
  assert.equal(pending.changed, true);
  assert.match(pending.workerSetup.pairingCode, /^\d{6}$/);
  assert.equal(pending.previousPairingCode, "PAIR-STORAGE-CHECK");
  const running = migrateLocalControllerPairingCode(restored.workerSetup, true);
  assert.equal(running.changed, false);
  assert.equal(running.workerSetup.pairingCode, "PAIR-STORAGE-CHECK");
  const remote = migrateLocalControllerPairingCode({ ...restored.workerSetup, nodeMode: "worker" }, false);
  assert.equal(remote.changed, false);
  assert.equal(remote.workerSetup.pairingCode, "PAIR-STORAGE-CHECK");
  assert.equal(pending.workerSetup.pairedControllers[0].pairingCode, "QWER2345", "saved remote codes must stay compatible");
  const modern = migrateLocalControllerPairingCode({ ...restored.workerSetup, pairingCode: "004271" }, false);
  assert.equal(modern.changed, false);
  assert.equal(modern.workerSetup.pairingCode, "004271");
});
const returning = readState(Object.fromEntries(entries(restored).map(([key, value]) => [key, JSON.stringify(value)])));
check("再次启动保持规范记录", () => {
  assert.equal(writeChangedStorage(entries(returning), { ...returning.storageBaseline }, sessionStorage), 0);
  assert.deepEqual(returning.config, restored.config);
  assert.deepEqual(returning.recentTasks, restored.recentTasks);
});
const invalid = readState({
  [storageKeys.config]: JSON.stringify({ outputDir: 42, namingTemplate: null }),
  [storageKeys.profiles]: "{}",
  [storageKeys.recentTasks]: "not-json",
  [storageKeys.areaCalibration]: '"invalid"',
  [storageKeys.workerSetup]: "null",
});
check("损坏的存储记录获得完整默认值", () => {
  assert.equal(invalid.config.outputDir, "");
  assert.equal(invalid.config.namingTemplate, defaultConfig.namingTemplate);
  assert.deepEqual(invalid.savedProfiles, []);
  assert.deepEqual(invalid.recentTasks, []);
  assert.deepEqual(invalid.areaCalibrationSamples, []);
  assert.equal(invalid.workerSetup.nodeName, "存储验证节点");
  assert.equal(invalid.workerSetup.storageMode, "upload-back");
  const baseline = { ...invalid.storageBaseline };
  assert.equal(writeChangedStorage(entries(invalid), baseline, sessionStorage), 5);
  assert.equal(writeChangedStorage(entries(invalid), baseline, sessionStorage), 0);
});
const workspace = readState({
  [storageKeys.config]: JSON.stringify({ workspaceRoot: "D:/datasets", workspaceName: "Beijing/street" }),
});
check("工作区路径保存并恢复", () => {
  assert.equal(workspace.config.outputDir, "D:/datasets/Beijing-street/images");
  assert.equal(toStoredConfig(workspace.config).workspaceName, "Beijing/street");
});

const task = {
  schemaVersion: 2, id: "storage-timing-check", kind: "image", stateKey: "running",
  startedAtMillis: 1000, updatedAtMillis: 1000, outputPath: "D:/datasets", manifestPath: null,
  progress: 0, statistics: { total: 100, success: 0, failed: 0, bytesWritten: 0 },
};
const tasks = [task];
const metricTasks = [{ ...task, progress: 1, statistics: { ...task.statistics, success: 1 } }];
check("任务统计变化与持久状态变化分类", () => {
  assert.equal(recentTaskPersistenceUrgency(undefined, tasks), "immediate");
  assert.equal(recentTaskPersistenceUrgency(tasks, tasks), "none");
  assert.equal(recentTaskPersistenceUrgency(tasks, metricTasks), "deferred");
  for (const update of [
    { stateKey: "completed" }, { outputPath: "D:/other" }, { manifestPath: "D:/manifest.csv" },
    { startedAtMillis: 2000 }, { id: "another-task" }, { profile: restored.recentTasks[0].profile },
  ]) assert.equal(recentTaskPersistenceUrgency(tasks, [{ ...task, ...update }]), "immediate");
});

const languageKey = "panoon.language.v1";
const snapshot = {
  config: restored.config, savedProfiles: restored.savedProfiles, language: "en", recentTasks: tasks,
  workerSetup: restored.workerSetup, areaCalibrationSamples: restored.areaCalibrationSamples,
};
sessionStorage.clear();
const baseline = Object.fromEntries([
  ...entries({ ...restored, recentTasks: tasks }),
  [languageKey, "en"],
].map(([key, value]) => [key, JSON.stringify(value)]));
for (const [key, value] of Object.entries(baseline)) sessionStorage.setItem(key, value);
// 直接使用 Node 的原生计时器和 Web Storage。
const coordinator = createAppPersistenceCoordinator({
  baseline: { ...baseline }, languageKey, storage: sessionStorage,
  clock: { setTimeout, clearTimeout },
});
try {
  check("规范配置同步及重复同步没有写入", () => {
    assert.deepEqual(coordinator.persist(snapshot), {
      submittedImmediateEntries: 5, immediateWrites: 0, recentTaskWrites: 0, urgency: "immediate",
    });
    assert.deepEqual(coordinator.persist(snapshot), {
      submittedImmediateEntries: 0, immediateWrites: 0, recentTaskWrites: 0, urgency: "none",
    });
    const changed = coordinator.persist({ ...snapshot, language: "zh" });
    assert.equal(changed.submittedImmediateEntries, 1);
    assert.equal(changed.immediateWrites, 1);
    assert.equal(sessionStorage.getItem(languageKey), '"zh"');
  });
  check("只改主控名称也会持久化，且保留配对身份", () => {
    const named = { ...snapshot, workerSetup: { ...snapshot.workerSetup, controllerName: "研究室主控" }, language: "zh" };
    assert.equal(coordinator.persist(named).immediateWrites, 1);
    const saved = JSON.parse(sessionStorage.getItem(storageKeys.workerSetup));
    assert.equal(saved.controllerName, "研究室主控");
    assert.equal(saved.pairingCode, snapshot.workerSetup.pairingCode);
    assert.equal(coordinator.persist(named).immediateWrites, 0);
  });

  const quietStarted = Date.now();
  assert.deepEqual(coordinator.persistRecentTasks(metricTasks), { recentTaskWrites: 0, urgency: "deferred" });
  assert.deepEqual(readRecentTasks(), tasks);
  await delay(RECENT_TASK_PERSISTENCE_QUIET_MS + 150);
  assert.deepEqual(readRecentTasks(), metricTasks);
  const quietElapsedMillis = Date.now() - quietStarted;
  checks.push("真实计时器在静默等待后保存任务进度");

  const lifecycle = new EventTarget();
  const detach = coordinator.attachLifecycle(lifecycle);
  for (const [index, event] of ["pagehide", "beforeunload"].entries()) {
    const update = [{ ...task, progress: index + 2 }];
    coordinator.persistRecentTasks(update);
    lifecycle.dispatchEvent(new Event(event));
    assert.deepEqual(readRecentTasks(), update);
  }
  const detachedTasks = [{ ...task, progress: 4 }];
  coordinator.persistRecentTasks(detachedTasks);
  detach();
  assert.deepEqual(readRecentTasks(), detachedTasks);
  const pendingAfterDetach = [{ ...task, progress: 5 }];
  coordinator.persistRecentTasks(pendingAfterDetach);
  lifecycle.dispatchEvent(new Event("pagehide"));
  assert.deepEqual(readRecentTasks(), detachedTasks);
  assert.equal(coordinator.flush(), 1);
  assert.deepEqual(readRecentTasks(), pendingAfterDetach);
  checks.push("原生 EventTarget 的生命周期事件和移除监听验证通过");

  const maxStarted = Date.now();
  let count = 0;
  while (Date.now() - maxStarted < RECENT_TASK_PERSISTENCE_MAX_MS + 500) {
    count += 1;
    coordinator.persistRecentTasks([{
      ...task, progress: count, updatedAtMillis: Date.now(),
      statistics: { ...task.statistics, success: count },
    }]);
    await delay(200);
  }
  const sustained = readRecentTasks();
  assert.ok(sustained[0].statistics.success > 0);
  assert.ok(sustained[0].statistics.success < count);
  const terminal = [{ ...task, stateKey: "completed", progress: 100 }];
  assert.deepEqual(coordinator.persistRecentTasks(terminal), { recentTaskWrites: 1, urgency: "immediate" });
  assert.deepEqual(readRecentTasks(), terminal);
  assert.equal(coordinator.flush(), 0);
  checks.push("持续真实进度更新触发最大等待时间，完成状态立即保存");

  const packageJson = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(packageJson.scripts["test:app-storage"], "node scripts/checks/check-app-storage.mjs");
  const report = {
    status: "passed", checks, storage: "Node native sessionStorage",
    lifecycle: "Node native EventTarget", timers: "Node native timers",
    quietElapsedMillis, maxElapsedMillis: Date.now() - maxStarted,
    sustainedUpdates: count, checkpointProgress: sustained[0].statistics.success,
    completedAt: new Date().toISOString(),
  };
  await writeFile(path.join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({ ...report, reportPath: path.join(output, "report.json") }, null, 2));
} finally {
  coordinator.dispose();
  sessionStorage.clear();
}
