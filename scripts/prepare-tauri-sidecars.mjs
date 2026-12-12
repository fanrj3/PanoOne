import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import process from "node:process";
import { prepareRuntimeDependencies } from "./prepare-runtime-dependencies.mjs";
import { validateBundledNodeRuntime } from "./lib/bundled-node.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
// Tauri sets TAURI_ENV_PLATFORM before running its development server hook.
const devWorker = process.argv.includes("--dev-worker");
if (devWorker && !process.env.TAURI_ENV_PLATFORM) process.exit(0);
if (!devWorker) {
  prepareRuntimeDependencies(repoRoot);
  const runtimeBundleTest = spawnSync(process.execPath, ["--test", join(repoRoot, "scripts/tests/service-runtime-bundle.test.mjs")], {
    cwd: repoRoot, stdio: "inherit", windowsHide: true,
  });
  if (runtimeBundleTest.error || runtimeBundleTest.status !== 0) {
    throw new Error("The service-runtime resource bundle failed its isolated import test.");
  }
}
const tauriRoot = join(repoRoot, "src-tauri");
const rustc = spawnSync("rustc", ["-vV"], { encoding: "utf8" });
if (rustc.status !== 0) throw new Error(`rustc -vV failed: ${rustc.stderr || rustc.error}`);
const host = rustc.stdout.match(/^host:\s+(.+)$/m)?.[1]?.trim();
const target = process.env.TAURI_ENV_TARGET_TRIPLE?.trim() || host;
if (!target) throw new Error("Could not determine the Rust target triple.");

const cargoArgs = [
  "build",
  "--release",
  "--manifest-path",
  join(tauriRoot, "Cargo.toml"),
  "--no-default-features",
  "--bin",
  "panoon-worker",
];
if (devWorker) cargoArgs.push("--target-dir", join(tauriRoot, "target"));
else cargoArgs.push("--bin", "panoon-maintenance");
if (target !== host) cargoArgs.push("--target", target);
const built = spawnSync("cargo", cargoArgs, { cwd: repoRoot, stdio: "inherit" });
if (built.status !== 0) throw new Error(`panoon-worker release build failed with status ${built.status}.`);

const extension = process.platform === "win32" ? ".exe" : "";
const releaseDir = target === host
  ? join(tauriRoot, "target", "release")
  : join(tauriRoot, "target", target, "release");
const binariesDir = join(tauriRoot, "binaries");
mkdirSync(binariesDir, { recursive: true });
const workerSource = join(releaseDir, `panoon-worker${extension}`);
const workerTarget = join(binariesDir, `panoon-worker-${target}${extension}`);
if (devWorker) {
  // Tauri stages this sidecar beside the desktop executable when it builds.
  if (!existsSync(workerTarget) || !readFileSync(workerSource).equals(readFileSync(workerTarget))) {
    copyFileSync(workerSource, workerTarget);
  }
  process.exit(0);
}
// The data engine ships on the bundled CPython (design §7.3, K3), built from
// scripts/python-runtime/lock.json into binaries/python-runtime. pip runs the
// bundled interpreter, so it is built on the platform it is for.
// build-mapillary-runtime.mjs still builds the PyInstaller-frozen data engine
// for size comparisons; the app no longer ships it.
if (target !== host) throw new Error(`The bundled CPython is built on the machine it ships for (${host}), not for ${target}.`);
const pythonRuntime = spawnSync(process.execPath, [join(repoRoot, "scripts", "python-runtime", "build.mjs")], { cwd: repoRoot, stdio: "inherit" });
if (pythonRuntime.status !== 0) throw new Error("内置 Python 运行时构建失败。");

// NSIS deduplicates by input path. Keep the plugin's copy separate so that
// python-runtime/mapillary-runtime/fetch.py also reaches the data engine.
const collector = join(binariesDir, "collector-runtime");
rmSync(collector, { recursive: true, force: true });
cpSync(join(binariesDir, "python-runtime", "mapillary-runtime"), collector, { recursive: true });

const nodeTarget = join(binariesDir, `panoon-service-runtime-${target}${extension}`);
copyFileSync(workerSource, workerTarget);
copyFileSync(join(releaseDir, `panoon-maintenance${extension}`), join(binariesDir, `panoon-maintenance-${target}${extension}`));
copyFileSync(join(releaseDir, `panoon-maintenance${extension}`), join(binariesDir, `panoon-maintenance${extension}`));

function bundledNodeRuntime() {
  const configured = process.env.PANOON_NODE_RUNTIME?.trim();
  if (configured) return configured;
  const runtimeRoot = join(tauriRoot, ".node-runtime");
  if (!existsSync(runtimeRoot)) return "";
  const arch = target.includes("aarch64") ? "arm64" : target.includes("x86_64") ? "x64" : process.arch;
  const platform = target.includes("apple") ? "darwin" : target.includes("windows") ? "win" : "linux";
  const suffix = `${platform}-${arch}`;
  const directory = readdirSync(runtimeRoot, { withFileTypes: true })
    .find((entry) => entry.isDirectory() && entry.name.endsWith(suffix));
  if (!directory) return "";
  return platform === "win" ? join(runtimeRoot, directory.name, "node.exe") : join(runtimeRoot, directory.name, "bin", "node");
}

const nodeSource = bundledNodeRuntime() || process.execPath;
if (!existsSync(nodeSource)) throw new Error(`Node runtime was not found: ${nodeSource}`);
const nodeVersion = validateBundledNodeRuntime(nodeSource);
const nodeSmoke = spawnSync(nodeSource, ["-e", "process.stdout.write(process.version)"], {
  cwd: repoRoot,
  encoding: "utf8",
  windowsHide: true,
  timeout: 15_000,
});
if (nodeSmoke.error || nodeSmoke.status !== 0) {
  throw new Error(
    `The bundled Node.js runtime failed its startup smoke test (${nodeSource}): `
    + `${nodeSmoke.error?.message ?? nodeSmoke.stderr ?? nodeSmoke.status}`,
  );
}
// Homebrew and other package managers may expose a tiny launcher that depends on
// a separately installed libnode. Shipping it as a Tauri sidecar makes the
// controller exit immediately on a clean machine. Require a real bundled Node
// binary unless the caller explicitly supplied PANOON_NODE_RUNTIME.
if (process.platform === "darwin" && !process.env.PANOON_NODE_RUNTIME && statSync(nodeSource).size < 1_000_000) {
  throw new Error(
    `The selected Node runtime is not self-contained (${nodeSource}). `
    + "Provide src-tauri/.node-runtime/node-<version>-darwin-<arch>/bin/node "
    + "or set PANOON_NODE_RUNTIME to an official self-contained Node binary.",
  );
}
copyFileSync(nodeSource, nodeTarget);
if (process.platform !== "win32") {
  chmodSync(workerTarget, 0o755);
  chmodSync(nodeTarget, 0o755);
}

console.log(JSON.stringify({
  target,
  worker: basename(workerTarget),
  serviceRuntime: basename(nodeTarget),
  nodeSource,
  nodeVersion,
}));
