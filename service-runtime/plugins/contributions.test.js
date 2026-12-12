import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ActivationScope, CONTRIBUTION_POINTS, ContributionError, ContributionRegistry, readDeclaredContributions } from "./contributions.js";

test("entries register and release, with change events", () => {
  const registry = new ContributionRegistry();
  const events = [];
  registry.on("changed", (event) => events.push(`${event.action} ${event.point} ${event.name}`));
  const release = registry.register("tools", "p.a", { name: "a.search" });
  assert.equal(registry.get("tools", "a.search").pluginId, "p.a");
  release();
  release();
  assert.equal(registry.get("tools", "a.search"), null);
  assert.deepEqual(events, ["added tools a.search", "removed tools a.search"]);
});

test("global names conflict across plugins; per-plugin names do not", () => {
  const registry = new ContributionRegistry();
  registry.register("tools", "p.a", { name: "shared" });
  assert.throws(() => registry.register("tools", "p.b", { name: "shared" }), (error) => error instanceof ContributionError && error.code === "contribution_conflict" && error.owner === "p.a");
  registry.register("settings", "p.a", { id: "general" });
  registry.register("settings", "p.b", { id: "general" });
  assert.deepEqual(registry.snapshot(), ["settings|p.a|general|declared", "settings|p.b|general|declared", "tools|p.a|shared|declared"]);
});

test("unknown points and unnamed global entries are refused", () => {
  const registry = new ContributionRegistry();
  assert.throws(() => registry.register("widgets", "p.a", {}), (error) => error.code === "unknown_point");
  assert.throws(() => registry.register("sources", "p.a", { name: "x" }), (error) => error.code === "invalid_entry");
  assert.equal(CONTRIBUTION_POINTS.length, 15);
});

test("a scope releases newest first, child scopes included, and keeps going past failures", async () => {
  const order = [];
  const scope = new ActivationScope("root");
  scope.add(() => order.push("first"));
  const child = scope.child("child");
  child.add(() => order.push("child"));
  scope.add(() => {
    throw new Error("boom");
  });
  const early = scope.add(() => order.push("released early"));
  scope.add(async () => order.push("last"));
  await early();
  const errors = await scope.dispose();
  assert.deepEqual(order, ["released early", "last", "child", "first"]);
  assert.deepEqual(errors.map((error) => error.message), ["boom"]);
  assert.deepEqual(await scope.dispose(), []);
  assert.throws(() => scope.add(() => {}), (error) => error.code === "scope_disposed");
});

test("declared contributions come inline, from JSON files holding one entry or a list, and as documents", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "panoone-contributions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "tools.json"), JSON.stringify([{ name: "a" }, { name: "b" }]));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ id: "main" }));
  writeFileSync(join(dir, "broken.json"), "{ nope");
  const pkg = (contributes) => ({ dir, manifest: { id: "p.a", contributes } });
  const declared = await readDeclaredContributions(pkg({ tools: "tools.json", settings: ["settings.json", { id: "inline" }], skills: ["SKILL.md"], i18n: "i18n/" }));
  assert.deepEqual(declared, [
    { point: "tools", entry: { name: "a" } },
    { point: "tools", entry: { name: "b" } },
    { point: "settings", entry: { id: "main" } },
    { point: "settings", entry: { id: "inline" } },
    { point: "skills", entry: { path: "SKILL.md" } },
    { point: "i18n", entry: { path: "i18n/" } },
  ]);
  await assert.rejects(readDeclaredContributions(pkg({ tools: "broken.json" })), (error) => error.code === "contribution_json" && error.path === "broken.json");
});
