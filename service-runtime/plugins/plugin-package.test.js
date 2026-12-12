import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { currentPlatform, packageFiles, PluginPackageError, readPluginPackage, referencedPaths, sha256 } from "./plugin-package.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FAKE_DIR = join(ROOT, "scripts", "fixtures", "plugins", "fake-source");

function copy(t) {
  const dir = mkdtempSync(join(tmpdir(), "panoone-package-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(FAKE_DIR, dir, { recursive: true });
  return dir;
}

function editManifest(dir, change) {
  const path = join(dir, "plugin.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  change(manifest);
  writeFileSync(path, JSON.stringify(manifest, null, 2));
}

async function problemsOf(dir, options) {
  try {
    await readPluginPackage(dir, options);
  } catch (error) {
    assert.ok(error instanceof PluginPackageError, error.stack);
    return error.problems.map(({ code, path }) => (path ? `${code} ${path}` : code));
  }
  return [];
}

test("fake-source verifies, and its package hash is the SHA-256 of plugin.json", async () => {
  const pkg = await readPluginPackage(FAKE_DIR);
  assert.equal(pkg.manifest.id, "test.fake-source");
  assert.equal(pkg.packageHash, sha256(readFileSync(join(FAKE_DIR, "plugin.json"))));
  assert.equal(pkg.signed, false);
  assert.deepEqual(pkg.warnings, []);
});

test("fake-source's plugin.json lists its current files", async () => {
  const manifest = JSON.parse(readFileSync(join(FAKE_DIR, "plugin.json"), "utf8"));
  assert.deepEqual(manifest.files, await packageFiles(FAKE_DIR), "run node scripts/plugins/update-files.mjs scripts/fixtures/plugins/fake-source");
  execFileSync(process.execPath, [join(ROOT, "scripts", "plugins", "update-files.mjs"), FAKE_DIR, "--check"]);
});

test("a changed, missing or unlisted file fails verification, with every problem reported", async (t) => {
  const dir = copy(t);
  writeFileSync(join(dir, "records.mjs"), "export {};\n");
  unlinkSync(join(dir, "agent", "SKILL.md"));
  writeFileSync(join(dir, "extra.js"), "console.log('not listed');\n");
  assert.deepEqual((await problemsOf(dir)).sort(), ["file_hash records.mjs", "file_missing agent/SKILL.md", "file_undeclared extra.js"]);
});

test("a manifest that refers to a file it does not list fails verification", async (t) => {
  const dir = copy(t);
  editManifest(dir, (manifest) => {
    manifest.contributes.tools = "contributes/more-tools.json";
    manifest.runtime.entry = "src/main.mjs";
  });
  assert.deepEqual((await problemsOf(dir)).sort(), ["reference_unlisted contributes/more-tools.json", "reference_unlisted src/main.mjs"]);
});

test("plugin.json may not list itself, and the signature file is not a package file", async (t) => {
  const dir = copy(t);
  writeFileSync(join(dir, "plugin.json.minisig"), "untrusted comment: test\n");
  assert.equal((await readPluginPackage(dir)).signed, true);
  editManifest(dir, (manifest) => {
    manifest.files["plugin.json"] = "0".repeat(64);
  });
  assert.deepEqual(await problemsOf(dir), ["file_reserved plugin.json"]);
});

test("legacyProvider is accepted from bundled plugins only", async (t) => {
  const dir = copy(t);
  editManifest(dir, (manifest) => {
    manifest.contributes.sources[0].legacyProvider = "fake";
  });
  assert.deepEqual(await problemsOf(dir), ["legacy_provider contributes.sources[0].legacyProvider"]);
  assert.deepEqual(await problemsOf(dir, { bundled: true }), []);
});

test("a manifest that does not match the schema, or is not JSON, is refused", async (t) => {
  const dir = copy(t);
  editManifest(dir, (manifest) => {
    manifest.id = "Not An Id";
    delete manifest.engines;
  });
  const problems = await problemsOf(dir);
  assert.ok(problems.includes("manifest_schema /id"), problems.join(", "));
  assert.ok(problems.includes("manifest_schema /"), problems.join(", "));
  writeFileSync(join(dir, "plugin.json"), "{ nope");
  assert.deepEqual(await problemsOf(dir), ["manifest_json"]);
  rmSync(join(dir, "plugin.json"));
  assert.deepEqual(await problemsOf(dir), ["manifest_missing"]);
});

test("onStartup activation is a warning", async (t) => {
  const dir = copy(t);
  editManifest(dir, (manifest) => {
    manifest.activation.push("onStartup");
  });
  assert.deepEqual((await readPluginPackage(dir)).warnings.map((warning) => warning.code), ["startup_activation"]);
});

test("links inside a package are refused", async (t) => {
  const dir = copy(t);
  try {
    symlinkSync(join(dir, "main.mjs"), join(dir, "link.mjs"), "file");
  } catch (error) {
    t.skip(`cannot create links here (${error.code})`);
    return;
  }
  assert.deepEqual(await problemsOf(dir), ["symlink link.mjs"]);
});

test("referencedPaths covers the runtime, contribution files, source files and folders", () => {
  const refs = referencedPaths({
    runtime: { type: "python", entry: "src/main.py", lock: "requirements.lock", wheels: "wheels/" },
    contributes: {
      sources: [{ namespace: "x", fields: "schemas/fields.json", settings: "schemas/settings.json" }],
      tools: "agent/tools.json",
      skills: ["agent/SKILL.md", { name: "inline" }],
      i18n: "i18n/",
    },
  });
  assert.deepEqual(refs.map(({ path, kind }) => `${kind} ${path}`), [
    "file src/main.py", "file requirements.lock", "dir wheels", "file schemas/settings.json", "file schemas/fields.json",
    "file agent/tools.json", "file agent/SKILL.md", "dir i18n",
  ]);
});

test("currentPlatform names platforms as manifests do", () => {
  assert.equal(currentPlatform("win32", "x64"), "win32-x64");
  assert.equal(currentPlatform("darwin", "arm64"), "darwin-arm64");
});
