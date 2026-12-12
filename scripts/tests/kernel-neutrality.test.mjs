// The kernel neutrality gate (design §20.6): what it scans, what it allows,
// and how it keeps the code map's destinations when it regenerates the map.
// The last tests run the command on a throwaway git repository.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { classify, findMatches, parseCodeMap, readCompatModule, renderCodeMap, runGate } from "../checks/lib/kernel-neutrality.mjs";

const gate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../checks/check-kernel-neutrality.mjs");

test("the gate scans kernel source and shipped files, not tests, bundles or other folders", () => {
  for (const [file, kind] of [
    ["service-runtime/area/runner.js", "code"],
    ["kernel-service/area/runner.js", "code"],
    ["mapillary-runtime/fetch.py", "code"],
    ["data-engine/sessions.py", "code"],
    ["src-tauri/src/core/mapillary.rs", "code"],
    ["src/views/DownloadView.tsx", "code"],
    ["mcp/src/tools/area.mjs", "code"],
    ["service-runtime/compat/legacy-sources.js", "compat"],
    ["src-tauri/src/compat/legacy_sources.rs", "compat"],
    ["src/i18n/locales/en.json", "shipped"],
    ["src-tauri/permissions/application.toml", "shipped"],
    ["mcp/skills/panoon/SKILL.md", "shipped"],
    ["src/styles.css", "shipped"],
    ["src-tauri/gen/schemas/acl-manifests.json", "generated"],
    ["service-runtime/area/runner.test.js", null],
    ["mcp/test/plugin-tools.test.mjs", null],
    ["src-tauri/src/core/download/indexed_tests.rs", null],
    ["src-tauri/src/core/test_support.rs", null],
    ["service-runtime/test-support/fixtures.js", null],
    ["mcp/src/server.bundle.mjs", null],
    ["mcp/vendor/sdk.mjs", null],
    ["scripts/checks/check-i18n.mjs", null],
    ["docs/architecture/all-in-plugin.md", null],
    ["src/views/PluginsView.css", null],
    ["src-tauri/build.rs", null],
  ]) assert.equal(classify(file), kind, file);
});

test("matches are counted by line, in any case; declared stored keys are allowed by exact name only", () => {
  assert.deepEqual(findMatches("const a = 1;\n"), { lines: 0, terms: [] });
  assert.deepEqual(findMatches("fetchMapillary(GSV)\n// google and Google\r\npano_id\n"), { lines: 3, terms: ["google", "gsv", "mapillary", "pano_id"] });
  assert.deepEqual(findMatches('doc.panoId = record["panoId"];', ["panoId"]), { lines: 0, terms: [] });
  assert.deepEqual(findMatches("const panoIds = [];", ["panoId"]), { lines: 1, terms: ["panoid"] });
  assert.deepEqual(findMatches("const panoid = 1;", ["panoId"]), { lines: 1, terms: ["panoid"] });
});

test("a compatibility module's expiry and stored keys are read in JS, Python and Rust", () => {
  assert.deepEqual(readCompatModule('export const EXPIRES = "0.9.0";\nexport const STORED_KEYS = ["panoId", "provider"] as const;'), { expires: "0.9.0", storedKeys: ["panoId", "provider"] });
  assert.deepEqual(readCompatModule("EXPIRES = '0.9.0'\nSTORED_KEYS = ('panoId',)\n"), { expires: "0.9.0", storedKeys: ["panoId"] });
  assert.deepEqual(readCompatModule('pub const EXPIRES: &str = "1.0.0";\npub const STORED_KEYS: &[&str] = &["panoId"];'), { expires: "1.0.0", storedKeys: ["panoId"] });
  assert.deepEqual(readCompatModule("// nothing declared"), { expires: null, storedKeys: [] });
});

test("the regenerated map keeps destinations and notes, lists new files as Unassigned and drops the rest", () => {
  const old = [
    "# map",
    "",
    "Generated on 2026-11-18 from a scan.",
    "",
    "| Area | Files | To plugins (whole or split) | Kernel |",
    "| --- | --- | --- | --- |",
    "| `src` | 2 | 1 | 1 |",
    "",
    "## `src`",
    "",
    "| File | Destination | Notes |",
    "| --- | --- | --- |",
    "| `src/a.ts` | Kernel UI: remove source branches | Labels from `/v2/sources` |",
    "| `src/gone.ts` | panoone.gsv |  |",
    "",
    "## Shipped non-code files",
    "",
    "| File | Destination | Notes |",
    "| --- | --- | --- |",
    "| `src/styles.css` | Kernel UI: remove source branches | `panoid` class names |",
  ].join("\n");
  const { date, rows } = parseCodeMap(old);
  assert.equal(date, "2026-11-18");
  assert.deepEqual(rows.get("src/a.ts"), { destination: "Kernel UI: remove source branches", notes: "Labels from `/v2/sources`" });
  assert.deepEqual(rows.get("src/gone.ts"), { destination: "panoone.gsv", notes: "" });
  assert.equal(rows.has("src"), false, "the summary table is not a file row");

  const match = (file, kind) => ({ file, kind, lines: 1, terms: ["gsv"] });
  const text = renderCodeMap({
    date: "2026-11-21",
    scanned: { code: ["src/a.ts", "src/new.ts", "src-tauri/src/x.rs"], compat: [], shipped: ["src/styles.css"], generated: [] },
    matches: [match("src-tauri/src/x.rs", "code"), match("src/a.ts", "code"), match("src/new.ts", "code"), match("src/styles.css", "shipped")],
    rows,
  });
  assert.match(text, /^Generated on 2026-11-21 by /m);
  assert.match(text, /3 kernel source files: Rust, TypeScript, JavaScript and Python\nunder `src-tauri\/src\/` and `src\/`,/);
  assert.match(text, /\| Area \| Files \| To plugins \(whole or split\) \| Kernel \| Unassigned \|/);
  assert.match(text, /\| `src` \| 2 \| 0 \| 1 \| 1 \|/);
  assert.match(text, /\| \*\*Total\*\* \| \*\*3\*\* \| \*\*0\*\* \| \*\*1\*\* \| \*\*2\*\* \|/);
  assert.ok(text.indexOf("## `src-tauri`") < text.indexOf("## `src`"), "areas are ordered as paths are");
  assert.match(text, /\| `src\/a.ts` \| Kernel UI: remove source branches \| Labels from `\/v2\/sources` \|/);
  assert.match(text, /\| `src\/new.ts` \| Unassigned \|  \|/);
  assert.match(text, /\| `src\/styles.css` \| Kernel UI: remove source branches \| `panoid` class names \|/);
  assert.doesNotMatch(text, /gone\.ts/);
  assert.deepEqual([...parseCodeMap(text).rows.keys()], ["src-tauri/src/x.rs", "src/a.ts", "src/new.ts", "src/styles.css"]);
});

function repository(t, files) {
  const root = mkdtempSync(path.join(tmpdir(), "panoone-neutrality-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  const write = (entries) => {
    for (const [file, text] of Object.entries(entries)) {
      if (text === null) { rmSync(path.join(root, file), { force: true }); continue; }
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
  };
  write(files);
  const run = (...args) => spawnSync(process.execPath, [gate, "--root", root, "--map", "docs/map.md", ...args], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
  return { root, write, run, map: () => readFileSync(path.join(root, "docs/map.md"), "utf8") };
}

test("report mode exits 0 and says what changed; --write regenerates the map; --blocking fails on matches", (t) => {
  const repo = repository(t, {
    "package.json": JSON.stringify({ version: "0.7.0" }),
    ".gitignore": "ignored/\n",
    "service-runtime/area/streetview.js": "export const host = 'streetview';\n",
    "service-runtime/area/clean.js": "export const x = 1;\n",
    "service-runtime/area/streetview.test.js": "// gsv\n",
    "src/ignored/gsv.ts": "",
    "ignored/service-runtime/gsv.js": "gsv\n",
    "scripts/gsv.mjs": "gsv\n",
    "src/i18n/locales/en.json": '{ "source": "Mapillary" }\n',
  });

  let result = repo.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Scanned 2 kernel source files and 1 shipped non-code files\./);
  assert.match(result.stdout, /New since the code map \(2\); each needs a destination:\n  service-runtime\/area\/streetview\.js: streetview on 1 line\n  src\/i18n\/locales\/en\.json: mapillary on 1 line/);
  assert.match(result.stdout, /docs\/map\.md is out of date/);
  assert.match(result.stdout, /Blocking mode \(M5\) would fail on 2 files\./);

  assert.equal(repo.run("--write").status, 0);
  assert.match(repo.map(), /\| `service-runtime\/area\/streetview\.js` \| Unassigned \|  \|/);
  // A person gives it a destination; regenerating keeps it.
  writeFileSync(path.join(repo.root, "docs/map.md"), repo.map().replace("| `service-runtime/area/streetview.js` | Unassigned |  |", "| `service-runtime/area/streetview.js` | panoone.gsv | Street View endpoints |"));
  result = repo.run();
  assert.match(result.stdout, /docs\/map\.md lists the right files, but its summary or layout is stale/);
  assert.match(result.stdout, /Destinations of the source files: 1 to plugins, 0 stay in the kernel, 0 unassigned\./);
  assert.match(result.stdout, /Listed in the map without a destination \(1\):\n  src\/i18n\/locales\/en\.json/);
  assert.equal(repo.run("--write").status, 0);
  assert.match(repo.run().stdout, /docs\/map\.md is current\./);
  assert.match(repo.map(), /\| `service-runtime\/area\/streetview\.js` \| panoone\.gsv \| Street View endpoints \|/);

  repo.write({ "service-runtime/area/streetview.js": null, "src/views/Gsv.tsx": "export const Gsv = 1;\n" });
  result = repo.run("--write");
  assert.match(result.stdout, /No longer naming a source, or gone \(1\); they leave the map when it is written:\n  service-runtime\/area\/streetview\.js/);
  assert.match(result.stdout, /Wrote docs\/map\.md\./);
  assert.doesNotMatch(repo.map(), /streetview\.js/);
  assert.match(repo.map(), /\| `src\/views\/Gsv\.tsx` \| Unassigned \|  \|/);

  assert.equal(repo.run("--blocking").status, 1);
  const json = JSON.parse(repo.run("--json").stdout);
  assert.deepEqual(json.failures.map((failure) => failure.file), ["src/i18n/locales/en.json", "src/views/Gsv.tsx"]);
  assert.equal(json.map.current, true);
});

test("compatibility modules are allowed until they expire, and their stored keys are allowed everywhere", (t) => {
  const repo = repository(t, {
    "package.json": JSON.stringify({ version: "0.7.0" }),
    "service-runtime/compat/legacy-sources.js": 'export const EXPIRES = "0.9.0";\nexport const STORED_KEYS = ["panoId"];\nexport const NAMESPACES = { google: "gsv" };\n',
    "mapillary-runtime/compat/legacy_sources.py": "NAMESPACES = {'google': 'gsv'}\n",
    "mapillary-runtime/metadata_groups.py": "def relation(doc):\n    return doc['panoId']\n",
    "src-tauri/gen/schemas/acl-manifests.json": '{ "load_mapillary_token": {} }\n',
  });
  const json = JSON.parse(repo.run("--json").stdout);
  assert.deepEqual(json.storedKeys, ["panoId"]);
  assert.deepEqual(json.compat.map((module) => [module.file, module.expires, module.problems]), [
    ["mapillary-runtime/compat/legacy_sources.py", null, ["declares no EXPIRES version"]],
    ["service-runtime/compat/legacy-sources.js", "0.9.0", []],
  ]);
  assert.deepEqual(json.matches.map((entry) => [entry.file, entry.destination]), [
    ["mapillary-runtime/compat/legacy_sources.py", "Kernel compat module"],
    ["service-runtime/compat/legacy-sources.js", "Kernel compat module"],
    ["src-tauri/gen/schemas/acl-manifests.json", "Generated"],
  ]);
  assert.deepEqual(json.failures, [{ file: "mapillary-runtime/compat/legacy_sources.py", reason: "declares no EXPIRES version" }]);

  repo.write({ "package.json": JSON.stringify({ version: "0.9.0" }), "mapillary-runtime/compat/legacy_sources.py": "EXPIRES = '1.0.0'\n" });
  const expired = runGate({ root: repo.root, mapFile: path.join(repo.root, "docs/map.md") });
  assert.deepEqual(expired.failures, [{ file: "service-runtime/compat/legacy-sources.js", reason: "expired at 0.9.0 (the app is 0.9.0)" }]);
  assert.match(repo.run().stdout, /Compatibility modules:\n  mapillary-runtime\/compat\/legacy_sources\.py: expires 1\.0\.0, no stored keys\n  service-runtime\/compat\/legacy-sources\.js: expires 0\.9\.0, stored keys panoId; expired at 0\.9\.0 \(the app is 0\.9\.0\)/);
});
