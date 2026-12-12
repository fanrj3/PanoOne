// Plugin lifecycle contract tests (design §7.4, §20.3), including success
// criterion S6: disabling then re-enabling a plugin leaves no stale
// contributions at any contribution point, without a restart.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CONTRIBUTION_POINTS } from "./contributions.js";
import { PluginHost } from "./plugin-host.js";
import { activationMatches, PluginManager } from "./plugin-manager.js";
import { packageFiles, readPluginPackage } from "./plugin-package.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FAKE_DIR = join(ROOT, "scripts", "fixtures", "plugins", "fake-source");
const FAKE = "test.fake-source";

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function setup(t, { timing, entry = {} } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "panoone-manager-"));
  const events = [];
  const host = new PluginHost({
    stateDir,
    kernelVersion: "0.7.0-test",
    log: (level, event, fields) => events.push({ level, event, ...fields }),
    timing: { initializeTimeoutMs: 5000, backoffBaseMs: 20, cancelWithinMs: 500, shutdownTimeoutMs: 1000, idleMs: 0, ...timing },
  });
  const manager = new PluginManager({ host, kernelVersion: "0.7.0-test", log: (level, event, fields) => events.push({ level, event, ...fields }) });
  const statuses = [];
  manager.on("status", (status) => statuses.push(status));
  t.after(async () => {
    await manager.shutdown();
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await manager.addPackage(await readPluginPackage(FAKE_DIR, { bundled: true }));
  const entries = [{ id: "fake", plugin: FAKE, version: "*", config: { answer: 42 }, disabled: false, ...entry }];
  await manager.setProfile(entries);
  return { host, manager, events, statuses, entries };
}

/** A copy of fake-source with a changed manifest. Its code cannot run (the SDK import is relative), so it is for resolution only. */
async function variant(t, change) {
  const dir = mkdtempSync(join(tmpdir(), "panoone-variant-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(FAKE_DIR, dir, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8"));
  change(manifest);
  manifest.files = await packageFiles(dir);
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest, null, 2));
  return readPluginPackage(dir, { bundled: true });
}

test("activation events match exactly or by pattern", () => {
  assert.equal(activationMatches("onSource:fake", "onSource:fake"), true);
  assert.equal(activationMatches("onSource:fake", "onSource:fake2"), false);
  assert.equal(activationMatches("onTool:fake.*", "onTool:fake.echo"), true);
  assert.equal(activationMatches("onTool:fake.*", "onTool:other.echo"), false);
  assert.equal(activationMatches("onTool:fake.*", "onCommand:fake.echo"), false);
  assert.equal(activationMatches("onStartup", "onStartup"), true);
  assert.equal(activationMatches("onTool:a+b.*", "onTool:aab.x"), false);
});

test("S6: disabling then re-enabling leaves no stale contributions, without a restart", async (t) => {
  const { host, manager } = await setup(t);
  const registry = manager.registry;

  // Declared contributions are listed before the plugin runs, at every contribution point.
  const declared = registry.snapshot();
  assert.deepEqual(new Set(declared.map((line) => line.split("|")[0])), new Set(CONTRIBUTION_POINTS));
  assert.equal(declared.length, 22);
  assert.equal(manager.status(FAKE).state, "resolved");
  assert.equal(host.state(FAKE), "stopped");

  // Starting it adds the contributions it registers at runtime.
  assert.deepEqual(await manager.activate("onTool:fake.echo"), [FAKE]);
  assert.equal(manager.status(FAKE).state, "active");
  const full = registry.snapshot();
  assert.deepEqual(full.filter((line) => !declared.includes(line)), ["tools|test.fake-source|fake.runtime|runtime"]);
  const pid = host.supervisor(FAKE).pid;

  const changes = [];
  registry.on("changed", (event) => changes.push(`${event.action} ${event.point}|${event.name}`));
  await manager.disable(FAKE);
  assert.deepEqual(registry.byPlugin(FAKE), []);
  assert.deepEqual(registry.snapshot(), []);
  assert.equal(manager.status(FAKE).state, "disabled");
  assert.equal(host.has(FAKE), false);
  assert.equal(alive(pid), false);
  assert.equal(changes.length, full.length);
  assert.ok(changes.every((change) => change.startsWith("removed ")));
  // Runtime registrations are newer, so they are released first.
  assert.equal(changes[0], "removed tools|fake.runtime");
  await assert.rejects(manager.call(FAKE, "source.parseIds", { namespace: "fake", text: "" }), (error) => error.category === "plugin_disabled" && error.data.code === "plugin_disabled");

  await manager.enable(FAKE);
  assert.deepEqual(registry.snapshot(), declared);
  await manager.activate("onSource:fake");
  assert.deepEqual(registry.snapshot(), full);
  assert.deepEqual(await manager.call(FAKE, "source.parseIds", { namespace: "fake", text: "fake-000001" }), { ids: ["fake-000001"], invalid: [] });
});

test("only plugins with a matching activation event start", async (t) => {
  const { host, manager } = await setup(t);
  assert.deepEqual(await manager.activate("onSource:mapillary"), []);
  assert.equal(host.state(FAKE), "stopped");
  assert.deepEqual(await manager.activate("onCommand:fake.env"), [FAKE]);
  assert.equal(host.state(FAKE), "ready");
});

test("an idle stop keeps the plugin's contributions, and a restart with the same set changes nothing", async (t) => {
  const { manager } = await setup(t, { timing: { idleMs: 150 } });
  await manager.activate("onSource:fake");
  const full = manager.registry.snapshot();
  const changes = [];
  manager.registry.on("changed", (event) => changes.push(event));
  await sleep(800);
  assert.equal(manager.status(FAKE).state, "stopped");
  assert.deepEqual(manager.registry.snapshot(), full);
  await manager.activate("onSource:fake");
  assert.equal(manager.status(FAKE).state, "active");
  assert.deepEqual(changes, []);
});

test("disabling with finish lets running calls end and refuses new ones", async (t) => {
  const { manager, statuses } = await setup(t);
  const running = manager.call(FAKE, "command.run", { id: "fake.sleep", arguments: { ms: 400 } });
  await sleep(150);
  const disabling = manager.disable(FAKE);
  await sleep(20);
  assert.equal(manager.status(FAKE).state, "draining");
  await assert.rejects(manager.call(FAKE, "source.parseIds", { namespace: "fake", text: "" }), (error) => error.category === "plugin_disabled" && error.data.code === "plugin_draining");
  assert.deepEqual(await running, { slept: 400 });
  await disabling;
  assert.equal(manager.status(FAKE).state, "disabled");
  assert.ok(statuses.some((status) => status.state === "draining"));
});

test("disabling with pause cancels running calls with plugin_disabled", async (t) => {
  const { manager } = await setup(t);
  const running = manager.call(FAKE, "command.run", { id: "fake.sleep", arguments: { ms: 10_000 } });
  await sleep(300);
  const started = Date.now();
  const outcome = assert.rejects(running, (error) => error.category === "plugin_disabled");
  await manager.disable(FAKE, { mode: "pause" });
  await outcome;
  assert.ok(Date.now() - started < 3000, `paused after ${Date.now() - started} ms`);
  assert.equal(manager.status(FAKE).state, "disabled");
});

test("configuration is checked against the settings schema, and credentials may not appear in it", async (t) => {
  const { manager } = await setup(t, { entry: { config: { answer: "forty-two", colour: "red", apiKey: "secret" } } });
  const status = manager.status(FAKE);
  assert.equal(status.state, "incompatible");
  assert.deepEqual(status.problems.map((problem) => problem.code).sort(), ["config_invalid", "config_invalid", "config_invalid", "secret_in_profile"]);
  assert.deepEqual(manager.registry.snapshot(), []);
  await assert.rejects(manager.call(FAKE, "source.parseIds", { namespace: "fake", text: "" }), (error) => error.category === "plugin_disabled" && error.data.code === "plugin_incompatible");
});

test("a configuration change restarts the plugin with the new configuration", async (t) => {
  const { manager, entries } = await setup(t);
  const before = await manager.call(FAKE, "command.run", { id: "fake.env", arguments: {} });
  assert.deepEqual(before.plugin.config, { answer: 42 });
  await manager.setProfile([{ ...entries[0], config: { answer: 7, pageSize: 10 } }]);
  const after = await manager.call(FAKE, "command.run", { id: "fake.env", arguments: {} });
  assert.deepEqual(after.plugin.config, { answer: 7, pageSize: 10 });
});

test("a plugin whose contributions collide with another's does not resolve, and nothing of it stays registered", async (t) => {
  const { manager, entries } = await setup(t);
  const copy = await variant(t, (manifest) => {
    manifest.id = "test.fake-copy";
    manifest.contributes.sources[0].namespace = "fake-copy";
  });
  await manager.addPackage(copy);
  const before = manager.registry.snapshot();
  await manager.setProfile([...entries, { id: "copy", plugin: "test.fake-copy", version: "*", config: {}, disabled: false }]);
  const status = manager.status("test.fake-copy");
  assert.equal(status.state, "incompatible");
  assert.equal(status.problems[0].code, "contribution_conflict");
  assert.deepEqual(manager.registry.snapshot(), before);
  assert.deepEqual(manager.registry.byPlugin("test.fake-copy"), []);
});

test("a plugin that requires a disabled plugin is deactivated with it and comes back when it is enabled", async (t) => {
  const { manager, entries } = await setup(t);
  const dependant = await variant(t, (manifest) => {
    manifest.id = "test.fake-dependant";
    manifest.requires = { plugins: { [FAKE]: "^0.1.0" } };
    manifest.contributes = { operations: [{ name: "dependant.op" }] };
  });
  await manager.addPackage(dependant);
  await manager.setProfile([...entries, { id: "dependant", plugin: "test.fake-dependant", version: "*", config: {}, disabled: false }]);
  assert.equal(manager.status("test.fake-dependant").state, "resolved");
  await manager.disable(FAKE);
  assert.equal(manager.status("test.fake-dependant").state, "incompatible");
  assert.deepEqual(manager.status("test.fake-dependant").problems.map((problem) => problem.code), ["dependency_missing"]);
  assert.equal(manager.registry.get("operations", "dependant.op"), null);
  await manager.enable(FAKE);
  assert.equal(manager.status("test.fake-dependant").state, "resolved");
  assert.equal(manager.registry.get("operations", "dependant.op").pluginId, "test.fake-dependant");
});

test("removing a plugin from the profile stops it and releases everything", async (t) => {
  const { host, manager } = await setup(t);
  await manager.activate("onSource:fake");
  const pid = host.supervisor(FAKE).pid;
  await manager.setProfile([]);
  assert.equal(manager.status(FAKE), null);
  assert.deepEqual(manager.registry.snapshot(), []);
  assert.equal(alive(pid), false);
});
