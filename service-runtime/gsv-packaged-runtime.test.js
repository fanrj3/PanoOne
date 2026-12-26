import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { findAreaBaselineSpec } from "../scripts/benchmarks/area-baseline-areas.mjs";

test("桌面资源无需内置 GSV 即可解析旧任务，预览时提示安装插件", async () => {
  const root = dirname(fileURLToPath(import.meta.url));
  const configPath = resolve(root, "../src-tauri/tauri.conf.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const platformResources = process.platform === "win32"
    ? JSON.parse(readFileSync(resolve(root, "../src-tauri/tauri.windows.conf.json"), "utf8")).bundle?.resources ?? {}
    : {};
  const scratch = join(root, ".integration/gsv-packaging");
  mkdirSync(scratch, { recursive: true });
  const staged = mkdtempSync(join(scratch, "runtime-"));
  for (const [source, target] of Object.entries({ ...config.bundle.resources, ...platformResources })) {
    assert.ok(!target.startsWith("plugins/panoone.gsv"));
    if (!target.startsWith("service-runtime/") && !target.startsWith("sdk/node/")) continue;
    const destination = join(staged, target);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(resolve(dirname(configPath), source), destination, { recursive: true });
  }
  const runtime = join(staged, "service-runtime");
  if (process.platform === "win32") assert.ok(existsSync(join(runtime, "observability/bin/panoon-maintenance.exe")));
  const checkDependencies = (packagePath, visited = new Set()) => {
    if (visited.has(packagePath)) return;
    visited.add(packagePath);
    const manifest = JSON.parse(readFileSync(packagePath, "utf8"));
    const require = createRequire(packagePath);
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      const dependencyManifest = require.resolve.paths(dependency)
        .map(directory => join(directory, dependency, "package.json")).find(path => existsSync(path));
      assert.ok(dependencyManifest?.startsWith(`${runtime}${sep}`), `${dependency}: ${dependencyManifest}`);
      checkDependencies(dependencyManifest, visited);
    }
  };
  checkDependencies(join(runtime, "package.json"));
  const { normalizeAreaJobRequest, previewGsvCollectionPlan } = await import(pathToFileURL(join(runtime, "area/gsv-collector.js")));
  const request = normalizeAreaJobRequest({ collectionMode: "sample", collectionPlannerVersion: "gsv-collection-units-v2", samplingIntervalMeters: 100,
    boundsCoordinates: findAreaBaselineSpec("melbourne-small").boundsCoordinates });
  assert.ok(request.collectionPlanFingerprint);
  await assert.rejects(previewGsvCollectionPlan(request), { code: "gsv_plugin_required", status: 409, message: /安装并启用/ });
});
