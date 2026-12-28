import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  checkServiceLayoutImports, checkServiceRuntimeResourceImports, dockerServiceFiles, linuxServiceTrees,
  serviceRuntimeResources, stageServiceRuntimeResources, treeResolver,
} from "../lib/service-runtime-resources.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../..");

test("desktop and Linux packages include Mapillary and core metadata operations", () => {
  for (const entries of [serviceRuntimeResources(repoRoot), linuxServiceTrees(repoRoot)]) {
    assert.deepEqual(entries.map(({ target }) => target).filter(target => target.startsWith("plugins/")).sort(),
      ["plugins/panoone.mapillary", "plugins/panoone.ops-core"]);
  }
});

test("Tauri resources cover every relative service module import", () => {
  assert.ok(checkServiceRuntimeResourceImports(repoRoot) > 0);
});

// The schemas the desktop bundle ships; the service also reads some by computed name.
const desktopSchemas = () => serviceRuntimeResources(repoRoot, "linux")
  .map(({ target }) => target).filter(target => target.startsWith("schemas/")).sort();

test("the Docker service loads without a bundled GSV plugin", () => {
  const files = dockerServiceFiles(repoRoot);
  assert.ok(![...files.keys()].some(target => target.startsWith("plugins/panoone.gsv/")));
  assert.ok(checkServiceLayoutImports(target => files.get(target), "The Docker image") > 0);
  assert.deepEqual([...files.keys()].filter(target => target.startsWith("schemas/")).sort(), desktopSchemas());
  assert.ok(![...files.keys()].some(target => /\.test\.js$/.test(target)), "the image leaves the tests out");
});

test("the Linux package ships every service module without bundled GSV", () => {
  const trees = linuxServiceTrees(repoRoot);
  assert.ok(checkServiceLayoutImports(treeResolver(trees), "The Linux package") > 0);
  assert.deepEqual(trees.map(({ target }) => target).filter(target => target.startsWith("schemas/")).sort(), desktopSchemas());
});

test("Tauri's isolated service reports credentials and enables core metadata operations on first start", { timeout: 60_000 }, () => {
  // An OS temporary directory prevents missing dependencies from resolving
  // against the checkout's node_modules and hiding an incomplete bundle.
  const scratch = mkdtempSync(path.join(tmpdir(), "panoone-service-bundle-"));
  try {
    const runtime = stageServiceRuntimeResources(repoRoot, scratch);
    const check = path.join(import.meta.dirname, "packaged-service.mjs");
    const env = { ...process.env, NODE_PATH: "", PANOON_DIAGNOSTICS_DIR: path.join(scratch, "diagnostics"),
      MAPILLARY_ACCESS_TOKEN: "packaged-mapillary-fixture", PANOONE_DESKTOP_CREDENTIAL_BROKER: "",
      PANOONE_KERNEL_DIR: "", PANOONE_PLUGINS_DIR: "", PANOONE_BUNDLED_PLUGINS_DIR: "" };
    const run = () => execFileSync(process.env.PANOON_TEST_NODE_BIN || process.execPath, [check], {
      cwd: scratch, encoding: "utf8", timeout: 30_000, windowsHide: true, stdio: "pipe", env,
    });
    assert.match(run(), /packaged credentials and core operations ok/);
    // Prove the smoke test really exercises the package, not source fallback.
    rmSync(path.join(runtime, "kernel-api", "credentials.js"));
    assert.throws(run, error => error.stderr?.includes("ERR_MODULE_NOT_FOUND") && error.stderr.includes("credentials.js"));
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
