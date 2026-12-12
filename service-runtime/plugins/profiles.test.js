import assert from "node:assert/strict";
import test from "node:test";

import { applyProfiles, parseProfile, ProfileError } from "./profiles.js";

const BUILT_IN = `
# built-in profile "standard"
- insert:
  - id: mapillary
    plugin: panoone.mapillary
    version: ^1.0.0
    config: { pageSize: 100, imageSize: "1024" }
  - id: ops-core
    plugin: panoone.ops-core
    version: ^1.0.0
`;

const USER = `
- id: mapillary
  config: { imageSize: "2048", pageSize: null }
- insert:
  - id: gsv
    plugin: panoone.gsv
    version: ^1.0.0
- remove: ops-core
`;

test("layers apply in order: insert, override by id with merged config, remove", () => {
  const { entries, warnings } = applyProfiles([
    { source: "built-in", ops: parseProfile(BUILT_IN, { source: "built-in" }) },
    { source: "user", ops: parseProfile(USER, { source: "user" }) },
  ]);
  assert.deepEqual(entries, [
    { id: "mapillary", plugin: "panoone.mapillary", version: "^1.0.0", config: { imageSize: "2048" }, disabled: false, from: "user" },
    { id: "gsv", plugin: "panoone.gsv", version: "^1.0.0", config: {}, disabled: false, from: "user" },
  ]);
  assert.deepEqual(warnings, []);
});

test("project pins set versions, and command-line flags come last", () => {
  const { entries, warnings } = applyProfiles([
    { source: "built-in", ops: parseProfile(BUILT_IN) },
    { source: "project", pins: { "panoone.mapillary": "1.2.3", "panoone.baidu": "0.1.0" } },
    { source: "flags", ops: [{ id: "ops-core", disabled: true }, { id: "mapillary", config: null }] },
  ]);
  assert.deepEqual(entries.map(({ id, version, config, disabled }) => ({ id, version, config, disabled })), [
    { id: "mapillary", version: "1.2.3", config: {}, disabled: false },
    { id: "ops-core", version: "^1.0.0", config: {}, disabled: true },
  ]);
  assert.deepEqual(warnings, ["project: pin for panoone.baidu, which no profile entry uses"]);
});

test("overriding or removing an entry that is gone is a warning, so a user overlay survives profile changes", () => {
  const { entries, warnings } = applyProfiles([
    { source: "built-in", ops: parseProfile(BUILT_IN) },
    { source: "user", ops: parseProfile("- id: retired\n  disabled: true\n- remove: [gone]\n") },
  ]);
  assert.equal(entries.length, 2);
  assert.deepEqual(warnings, ["user operation 1: no entry retired to override", "user operation 2: nothing to remove for gone"]);
});

test("an empty document is an empty profile; JSON is YAML too", () => {
  assert.deepEqual(parseProfile(""), []);
  assert.deepEqual(parseProfile('[{"remove": "x"}]'), [{ remove: "x" }]);
});

test("malformed profiles are refused with where the problem is", () => {
  const cases = [
    ["- insert: x", /user operation 1: insert takes a list of entries/],
    ["- insert:\n  - { id: a, plugin: Not-An-Id }", /invalid plugin id/],
    ["- insert:\n  - { id: a, plugin: p.a, secret: 1 }", /unknown keys secret/],
    ["- id: a\n  plugin: p.b", /an override can change config, disabled and version, not plugin/],
    ["- id: a\n  disabled: yes", /disabled must be true or false/],
    ["- frobnicate: a", /insert, remove, or an override/],
    ["a: [", /not valid YAML/],
    ["{ a: 1 }", /a profile is a list of operations/],
  ];
  for (const [text, message] of cases) {
    assert.throws(() => parseProfile(text, { source: "user" }), (error) => error instanceof ProfileError && message.test(error.message), text);
  }
});

test("inserting an existing id or using one plugin in two entries is an error", () => {
  const twice = parseProfile("- insert:\n  - { id: a, plugin: p.a }\n- insert:\n  - { id: a, plugin: p.b }\n");
  assert.throws(() => applyProfiles([{ source: "x", ops: twice }]), /entry a already exists/);
  const shared = parseProfile("- insert:\n  - { id: a, plugin: p.a }\n  - { id: b, plugin: p.a }\n");
  assert.throws(() => applyProfiles([{ source: "x", ops: shared }]), /entries a and b both use p.a/);
});
