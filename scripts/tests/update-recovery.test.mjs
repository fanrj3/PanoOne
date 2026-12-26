import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const modelPath = path.resolve("src/models/updateSnapshot.ts");
const controllerPath = path.resolve("src/controllers/updateController.ts");
const transpile = (source, fileName) => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
  fileName,
}).outputText;
const asModuleUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
const modelUrl = asModuleUrl(transpile(fs.readFileSync(modelPath, "utf8"), modelPath));
const controllerCode = transpile(fs.readFileSync(controllerPath, "utf8"), controllerPath);
let fixtureId = 0;

async function harness(t, options = {}) {
  const key = `__panoone_update_test_${++fixtureId}`;
  const invocations = [];
  let checks = 0;
  let relaunches = 0;
  const fixture = {
    desktop: true,
    loadUpdater: async () => ({ check: async () => {
      checks += 1;
      return options.check?.();
    } }),
    loadInvoke: async () => ({ invoke: async (command) => {
      invocations.push(command);
      return options.invoke?.(command);
    } }),
    loadProcess: async () => ({ relaunch: async () => {
      relaunches += 1;
      return options.relaunch?.();
    } }),
  };
  globalThis[key] = fixture;
  t.after(() => { delete globalThis[key]; });
  // Stub only the platform/plugin module boundaries; execute the real controller.
  const code = `const fixture = globalThis[${JSON.stringify(key)}];\n` + controllerCode
    .replace('import { isTauri } from "@tauri-apps/api/core";', "const isTauri = () => fixture.desktop;")
    .replace('from "../models/updateSnapshot"', `from ${JSON.stringify(modelUrl)}`)
    .replaceAll('await import("@tauri-apps/plugin-updater")', "await fixture.loadUpdater()")
    .replaceAll('await import("../lib/invoke")', "await fixture.loadInvoke()")
    .replaceAll('await import("@tauri-apps/plugin-process")', "await fixture.loadProcess()");
  return { ...await import(asModuleUrl(code)), invocations, checks: () => checks, relaunches: () => relaunches };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("a failed fresh check cannot offer a stale update; a later successful check clears the failure", async (t) => {
  let attempt = 0;
  const app = await harness(t, { check: async () => {
    attempt += 1;
    if (attempt === 1) return { version: "9.9.9", downloadAndInstall: async () => {} };
    if (attempt === 2) throw new Error("network offline");
    return null;
  } });
  await app.checkForUpdates("manual");
  assert.equal(app.updateRuntimeStore.getSnapshot().version, "9.9.9");
  await app.checkForUpdates("manual");
  const failed = app.updateRuntimeStore.getSnapshot();
  assert.equal(failed.state, "error");
  assert.equal(failed.errorStage, "checking");
  assert.equal(failed.version, "");
  assert.match(failed.error, /network offline/);
  assert.ok(failed.checkedAtMillis > 0);
  assert.equal(await app.installAvailableUpdate(), false);
  assert.deepEqual(app.invocations, []);
  await app.checkForUpdates("manual");
  assert.equal(app.updateRuntimeStore.getSnapshot().state, "current");
  assert.equal(app.updateRuntimeStore.getSnapshot().errorStage, "");
  assert.equal(app.updateRuntimeStore.getSnapshot().error, "");
});

const noFeed = "Could not fetch a valid release JSON from the remote";

test("startup and manual checks treat an empty release channel as unpublished, then recover", async t => {
  let published = false;
  const app = await harness(t, {
    check: async () => {
      if (!published) throw noFeed;
      return { version: "0.7.1" };
    },
    invoke: async command => command === "github_has_no_stable_release",
  });
  for (const source of ["startup", "manual"]) {
    await app.checkForUpdates(source);
    const status = app.updateRuntimeStore.getSnapshot();
    assert.equal(status.state, "unpublished");
    assert.equal(status.error, "");
    assert.equal(status.errorStage, "");
    assert.equal(status.noticeDismissed, true);
    assert.ok(status.checkedAtMillis > 0);
    assert.equal(await app.installAvailableUpdate(), false);
  }
  published = true;
  await app.checkForUpdates("manual");
  assert.equal(app.updateRuntimeStore.getSnapshot().state, "available");
  assert.equal(app.invocations.length, 2);
});

test("a broken release or unreachable GitHub API keeps the updater error", async t => {
  for (const invoke of [async () => false, async () => { throw new Error("timeout"); }]) {
    const app = await harness(t, { check: async () => { throw noFeed; }, invoke });
    await app.checkForUpdates("manual");
    const status = app.updateRuntimeStore.getSnapshot();
    assert.equal(status.state, "error");
    assert.equal(status.error, noFeed);
    assert.equal(status.errorStage, "checking");
  }
});

test("concurrent update checks share one request", async (t) => {
  const check = deferred();
  const app = await harness(t, { check: () => check.promise });
  const first = app.checkForUpdates("manual");
  const second = app.checkForUpdates("manual");
  assert.equal(first, second);
  check.resolve(null);
  await first;
  assert.equal(app.checks(), 1);
});

test("download failure retains the candidate, ends maintenance, and supports a successful retry", async (t) => {
  let downloads = 0;
  const app = await harness(t, { check: async () => ({
    version: "9.9.9",
    downloadAndInstall: async (onEvent) => {
      downloads += 1;
      onEvent({ event: "Started", data: { contentLength: 10 } });
      if (downloads === 1) throw new Error("download interrupted");
      onEvent({ event: "Progress", data: { chunkLength: 10 } });
      onEvent({ event: "Finished" });
    },
  }) });
  await app.checkForUpdates("manual");
  assert.equal(await app.installAvailableUpdate(), false);
  assert.equal(app.updateRuntimeStore.getSnapshot().errorStage, "downloading");
  assert.equal(app.updateRuntimeStore.getSnapshot().version, "9.9.9");
  assert.deepEqual(app.invocations, ["begin_runtime_maintenance", "end_runtime_maintenance"]);
  assert.equal(app.relaunches(), 0);
  assert.equal(await app.installAvailableUpdate(), true);
  assert.equal(downloads, 2);
  assert.equal(app.relaunches(), 1);
  assert.equal(app.updateRuntimeStore.getSnapshot().errorStage, "");
  assert.equal(app.updateRuntimeStore.getSnapshot().phase, "installing");
});

test("failure after download completion is reported as installation failure", async (t) => {
  const app = await harness(t, { check: async () => ({
    version: "9.9.9",
    downloadAndInstall: async (onEvent) => {
      onEvent({ event: "Finished" });
      throw new Error("installer rejected the update");
    },
  }) });
  await app.checkForUpdates("manual");
  assert.equal(await app.installAvailableUpdate(), false);
  assert.equal(app.updateRuntimeStore.getSnapshot().errorStage, "installing");
  assert.match(app.updateRuntimeStore.getSnapshot().error, /installer rejected/);
  assert.deepEqual(app.invocations, ["begin_runtime_maintenance", "end_runtime_maintenance"]);
});

test("maintenance preparation failure does not download or relaunch", async (t) => {
  let downloads = 0;
  const app = await harness(t, {
    check: async () => ({ version: "9.9.9", downloadAndInstall: async () => { downloads += 1; } }),
    invoke: async (command) => { if (command === "begin_runtime_maintenance") throw new Error("service still running"); },
  });
  await app.checkForUpdates("manual");
  assert.equal(await app.installAvailableUpdate(), false);
  assert.equal(app.updateRuntimeStore.getSnapshot().errorStage, "installing");
  assert.equal(downloads, 0);
  assert.equal(app.relaunches(), 0);
  assert.deepEqual(app.invocations, ["begin_runtime_maintenance", "end_runtime_maintenance"]);
});

test("concurrent installation actions run once and update checks cannot erase an active install", async (t) => {
  const download = deferred();
  let downloads = 0;
  const app = await harness(t, { check: async () => ({
    version: "9.9.9",
    downloadAndInstall: async (onEvent) => {
      downloads += 1;
      await download.promise;
      onEvent({ event: "Finished" });
    },
  }) });
  await app.checkForUpdates("manual");
  const first = app.installAvailableUpdate();
  const second = app.installAvailableUpdate();
  assert.equal(first, second);
  const check = app.checkForUpdates("manual");
  assert.equal(app.updateRuntimeStore.getSnapshot().state, "installing");
  download.resolve();
  await Promise.all([first, second, check]);
  assert.equal(downloads, 1);
  assert.equal(app.checks(), 1);
  assert.equal(app.relaunches(), 1);
});
