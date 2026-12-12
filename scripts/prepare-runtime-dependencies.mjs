import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { runNpm } from "./lib/run-npm.mjs";
import { prepareMcpDist } from "./prepare-mcp-dist.mjs";
import { buildGsvPluginVendor, buildServiceGeometry } from "./build-service-geometry.mjs";

export function prepareRuntimeDependencies(repoRoot) {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 24) throw new Error(`Desktop runtime preparation requires Node.js >=24; got ${process.version}.`);
  if (process.platform === "win32") {
    const result = spawnSync("cargo", ["build", "--release", "--manifest-path", resolve(repoRoot, "src-tauri/Cargo.toml"),
      "--no-default-features", "--bin", "panoon-maintenance"], { cwd: repoRoot, stdio: "inherit", windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error("Windows 诊断权限程序构建失败");
    for (const target of ["service-runtime/observability/bin", "mcp/vendor/runtime-logging/bin"]) {
      const directory = resolve(repoRoot, target);
      mkdirSync(directory, { recursive: true });
      copyFileSync(resolve(repoRoot, "src-tauri/target/release/panoon-maintenance.exe"), resolve(directory, "panoon-maintenance.exe"));
    }
  }
  for (const directory of ["service-runtime", "mcp"]) {
    runNpm(["ci", "--prefix", directory, "--install-links", "--ignore-scripts"], { cwd: repoRoot });
  }
  buildServiceGeometry(repoRoot);
  buildServiceGeometry(repoRoot, { check: true });
  // The GSV plugin ships its vendor module under its file hashes, so it is only checked here.
  buildGsvPluginVendor(repoRoot, { check: true });
  runNpm(["--prefix", "mcp", "run", "build"], { cwd: repoRoot });
  prepareMcpDist(repoRoot);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareRuntimeDependencies(resolve(fileURLToPath(new URL("../", import.meta.url))));
}
