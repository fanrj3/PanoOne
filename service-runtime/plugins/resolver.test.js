import assert from "node:assert/strict";
import test from "node:test";

import { resolvePlugins } from "./resolver.js";

function pkg(id, version = "1.0.0", extra = {}) {
  return {
    bundled: true,
    packageHash: `hash-${id}-${version}`,
    manifest: { id, version, engines: { panoone: ">=0.7.0-0 <2.0.0", pluginApi: "~0.1.0" }, platforms: ["any"], activation: [], ...extra },
  };
}

function packages(...list) {
  const map = new Map();
  for (const item of list) map.set(item.manifest.id, [...(map.get(item.manifest.id) ?? []), item]);
  return map;
}

const entry = (plugin, version = "*", extra = {}) => ({ id: plugin.split(".")[1], plugin, version, config: {}, disabled: false, ...extra });

function resolve(entries, installed, options = {}) {
  return resolvePlugins({ entries, packages: installed, kernelVersion: "0.7.0", pluginApiVersion: "0.1.0", platform: "win32-x64", ...options })
    .map(({ pluginId, status, pkg: chosen, problems }) => ({ pluginId, status, version: chosen?.manifest.version, problems: problems.map((problem) => problem.code) }));
}

test("the highest installed version in the entry's range is chosen", () => {
  const installed = packages(pkg("p.a", "1.0.0"), pkg("p.a", "1.4.0"), pkg("p.a", "2.0.0"));
  assert.deepEqual(resolve([entry("p.a", "^1.0.0")], installed), [{ pluginId: "p.a", status: "resolved", version: "1.4.0", problems: [] }]);
  assert.deepEqual(resolve([entry("p.a", "^3.0.0")], installed)[0].problems, ["version_unavailable"]);
});

test("disabled and missing entries are reported, not resolved", () => {
  assert.deepEqual(resolve([entry("p.a", "*", { disabled: true }), entry("p.b")], packages(pkg("p.a"))).map(({ status, problems }) => [status, problems]), [
    ["disabled", []],
    ["missing", ["not_installed"]],
  ]);
});

test("engine ranges, platforms and pinned hashes are checked", () => {
  const installed = packages(
    pkg("p.engine", "1.0.0", { engines: { panoone: ">=0.8.0", pluginApi: "^1.0.0" } }),
    pkg("p.mac", "1.0.0", { platforms: ["darwin-arm64"] }),
    { ...pkg("p.community"), bundled: false, packageHash: "changed" },
    { ...pkg("p.unpinned"), bundled: false },
  );
  const pinnedHashes = new Map([["p.community@1.0.0", "original"]]);
  assert.deepEqual(resolve([entry("p.engine"), entry("p.mac"), entry("p.community"), entry("p.unpinned")], installed, { pinnedHashes }).map(({ problems }) => problems), [
    ["engine_panoone", "engine_plugin_api"],
    ["platform"],
    ["integrity"],
    ["integrity"],
  ]);
});

test("a prerelease kernel satisfies ranges that admit prereleases", () => {
  assert.equal(resolve([entry("p.a")], packages(pkg("p.a")), { kernelVersion: "0.7.0-beta.1" })[0].status, "resolved");
});

test("required plugins must resolve at a matching version, through chains", () => {
  const installed = packages(
    pkg("p.base", "1.2.0"),
    pkg("p.mid", "1.0.0", { requires: { plugins: { "p.base": "^1.0.0" } } }),
    pkg("p.top", "1.0.0", { requires: { plugins: { "p.mid": "^1.0.0" } } }),
    pkg("p.old", "1.0.0", { requires: { plugins: { "p.base": "^2.0.0" } } }),
  );
  const all = [entry("p.base"), entry("p.mid"), entry("p.top"), entry("p.old")];
  assert.deepEqual(resolve(all, installed).map(({ status, problems }) => [status, problems]), [
    ["resolved", []], ["resolved", []], ["resolved", []], ["incompatible", ["dependency_version"]],
  ]);
  const withoutBase = [entry("p.base", "*", { disabled: true }), entry("p.mid"), entry("p.top")];
  assert.deepEqual(resolve(withoutBase, installed).map(({ problems }) => problems), [[], ["dependency_missing"], ["dependency_missing"]]);
});

test("required services must be provided by a resolved plugin", () => {
  const installed = packages(pkg("p.crs", "1.0.0", { provides: { services: ["crs.bd09"] } }), pkg("p.baidu", "1.0.0", { requires: { services: ["crs.bd09"] } }));
  assert.equal(resolve([entry("p.crs"), entry("p.baidu")], installed)[1].status, "resolved");
  assert.deepEqual(resolve([entry("p.crs", "*", { disabled: true }), entry("p.baidu")], installed)[1].problems, ["service_missing"]);
});

test("the first entry in the profile owns a namespace, and a later claimant gets it if the owner drops out", () => {
  const source = (namespace) => ({ contributes: { sources: [{ namespace }] } });
  const installed = packages(
    pkg("p.original", "1.0.0", { ...source("street"), requires: { plugins: { "p.helper": "*" } } }),
    pkg("p.fork", "1.0.0", source("street")),
    pkg("p.helper"),
  );
  assert.deepEqual(resolve([entry("p.original"), entry("p.fork"), entry("p.helper")], installed).map(({ status, problems }) => [status, problems]), [
    ["resolved", []], ["incompatible", ["namespace_conflict"]], ["resolved", []],
  ]);
  assert.deepEqual(resolve([entry("p.original"), entry("p.fork"), entry("p.helper", "*", { disabled: true })], installed).map(({ status, problems }) => [status, problems]), [
    ["incompatible", ["dependency_missing"]], ["resolved", []], ["disabled", []],
  ]);
});

test("checkEntry adds problems that need more than the manifest", () => {
  const results = resolve([entry("p.a")], packages(pkg("p.a")), { checkEntry: () => [{ code: "config_invalid" }] });
  assert.deepEqual(results[0], { pluginId: "p.a", status: "incompatible", version: "1.0.0", problems: ["config_invalid"] });
});
