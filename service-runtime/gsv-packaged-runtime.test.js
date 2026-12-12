import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { findAreaBaselineSpec } from "../scripts/benchmarks/area-baseline-areas.mjs";

test("桌面打包资源包含完整依赖并能运行采集规划 Worker", async () => {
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
    // The runtime imports the SDK toolkits from sdk/node/ and the GSV collector from
    // plugins/panoone.gsv, shipped beside it.
    if (!target.startsWith("service-runtime/") && !target.startsWith("sdk/node/") && !target.startsWith("plugins/panoone.gsv")) continue;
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
  const { normalizeAreaJobRequest } = await import(pathToFileURL(join(runtime, "area/gsv-collector.js")));
  const { prepareAreaProbePlan } = await import(pathToFileURL(join(staged, "plugins/panoone.gsv/collector/probe-plan.mjs")));
  const request = normalizeAreaJobRequest({ collectionMode: "sample", collectionPlannerVersion: "gsv-collection-units-v2", samplingIntervalMeters: 100,
    boundsCoordinates: findAreaBaselineSpec("melbourne-small").boundsCoordinates });
  const plan = await prepareAreaProbePlan(request);
  assert.ok(plan.points.length > 0);
  assert.equal(plan.collectionPlanFingerprint, request.collectionPlanFingerprint);
});
