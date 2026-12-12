// Builds the bundled CPython runtime that replaces the PyInstaller-frozen data
// engine (design §7.3, K3): the pinned python-build-standalone interpreter,
// the data engine's packages installed from the wheels pinned in lock.json,
// and the data engine's sources beside it, all precompiled. The app ships the
// result as the `python-runtime` resource:
//
//   python/                     the interpreter: python.exe, or bin/python3
//   mapillary-runtime/          the data engine, run as `<python> -B -s -u mapillary-runtime/fetch.py`
//   service-runtime/observability/runtime-event.schema.json   read by fetch.py
//   runtime.json                what was built
//
// Downloads are cached in .build-tools/python-runtime/ and checked against the
// lock's size and SHA-256 before use. Nothing is fetched beyond the lock's
// URLs, and pip runs with --no-index --no-deps on the verified files.
//
//   node scripts/python-runtime/build.mjs [--out <dir>] [--offline]
//
// --out defaults to src-tauri/binaries/python-runtime. --offline fails rather
// than download a file that is not cached. The target is this machine: pip
// runs the bundled interpreter, so the runtime is built on the system it is
// for, as the PyInstaller build was.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const lock = JSON.parse(readFileSync(path.join(root, "scripts/python-runtime/lock.json"), "utf8"));

/** The lock's name for this machine, or null when the app does not ship there. */
export function hostTarget(platform = process.platform, arch = process.arch) {
  return { "win32-x64": "win32-x64", "darwin-arm64": "darwin-arm64", "linux-x64": "linux-x64" }[`${platform}-${arch}`] ?? null;
}

/** Where the interpreter is inside a runtime directory. */
export function interpreterPath(runtimeDir, platform = process.platform) {
  return platform === "win32" ? path.join(runtimeDir, "python", "python.exe") : path.join(runtimeDir, "python", "bin", "python3");
}

/** The files a target installs, in order: wheels, then source releases built with the build-only packages. */
export function planInstall(packages, target) {
  const wheels = packages.filter((entry) => entry.wheels?.[target]).map((entry) => ({ name: entry.name, version: entry.version, buildOnly: !!entry.buildOnly, ...entry.wheels[target] }));
  const sdists = packages.filter((entry) => entry.sdist && entry.targets?.includes(target)).map((entry) => ({ name: entry.name, version: entry.version, ...entry.sdist }));
  return { wheels, sdists, buildOnly: wheels.filter((wheel) => wheel.buildOnly).map((wheel) => wheel.name) };
}

async function sha256(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

/** A cached copy of `entry` that matches its size and SHA-256, downloading it when needed. */
async function fetchVerified(entry, dir, { offline }) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, entry.file);
  if (existsSync(file) && statSync(file).size === entry.size && await sha256(file) === entry.sha256) return file;
  if (offline) throw new Error(`${entry.file} is not cached in ${dir}, and --offline was given`);
  const response = await fetch(entry.url, { redirect: "follow" });
  if (!response.ok || !response.body) throw new Error(`Downloading ${entry.url} failed: HTTP ${response.status}`);
  const partial = `${file}.partial`;
  await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
  const size = statSync(partial).size;
  const digest = await sha256(partial);
  if (size !== entry.size || digest !== entry.sha256) {
    rmSync(partial, { force: true });
    throw new Error(`${entry.file} does not match the lock: ${size} bytes, sha256 ${digest}; expected ${entry.size} bytes, sha256 ${entry.sha256}`);
  }
  renameSync(partial, file);
  return file;
}

/** The environment for the bundled interpreter and pip: nothing inherited that redirects Python or pip. */
export function cleanEnvironment(environment = process.env) {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => !/^(PYTHON|PIP_|VIRTUAL_ENV$|CONDA_)/i.test(key)));
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true, env: cleanEnvironment(), maxBuffer: 1 << 26, ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${path.basename(command)} ${args.slice(0, 4).join(" ")} … failed (${result.error?.message ?? `exit ${result.status}`}):\n${(result.stderr || result.stdout || "").trim().slice(-4000)}`);
  }
  return result.stdout;
}

function tarCommand() {
  // Git for Windows puts GNU tar first on PATH, which reads "C:\…" as a remote host.
  const windowsTar = process.env.SystemRoot && path.join(process.env.SystemRoot, "System32", "tar.exe");
  return windowsTar && existsSync(windowsTar) ? windowsTar : "tar";
}

/** Standard-library parts the data engine never loads: tests, IDLE, Tk and the turtle demos. */
export function prunablePaths(pythonDir, platform = process.platform) {
  const lib = platform === "win32" ? path.join(pythonDir, "Lib") : path.join(pythonDir, "lib", "python3.12");
  const paths = ["test", "idlelib", "tkinter", "turtledemo", "turtle.py"].map((name) => path.join(lib, name));
  if (platform === "win32") {
    paths.push(path.join(pythonDir, "tcl"), ...["_tkinter.pyd", "tcl86t.dll", "tk86t.dll"].map((name) => path.join(pythonDir, "DLLs", name)));
  } else {
    paths.push(path.join(pythonDir, "lib", "tcl8.6"), path.join(pythonDir, "lib", "tk8.6"), path.join(pythonDir, "lib", "itcl4.2.4"), path.join(pythonDir, "lib", "thread2.8.9"));
    const dynload = path.join(lib, "lib-dynload");
    if (existsSync(dynload)) paths.push(...readdirSync(dynload).filter((name) => name.startsWith("_tkinter")).map((name) => path.join(dynload, name)));
  }
  return paths;
}

/** The install names in `otool -L` output (the first line names the file itself). */
export function parseOtoolLibraries(output) {
  return output.split(/\r?\n/).slice(1).map((line) => line.trim().replace(/\s+\(compatibility version .*\)$/, "")).filter(Boolean);
}

/** Install names a clean macOS has: the system's libraries and the ones the runtime finds relative to itself. */
export function isSelfContainedLibrary(name) {
  return !name.startsWith("/") || name.startsWith("/usr/lib/") || name.startsWith("/System/Library/");
}

function machOFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...machOFiles(full));
    else if (entry.isFile() && /\.(so|dylib)$/.test(entry.name)) files.push(full);
  }
  return files;
}

/**
 * Copies the libraries that extension modules load from outside the runtime
 * (pyexiv2's exiv2 links Homebrew's inih) next to the module that loads them
 * and points the module at the copy, as PyInstaller's collection did. Each
 * changed file is signed again ad hoc, because Apple silicon refuses to load
 * a library whose signature no longer matches.
 */
function localizeExternalLibraries(stage) {
  const changed = new Set();
  const queue = machOFiles(stage);
  const seen = new Set(queue);
  while (queue.length) {
    const file = queue.shift();
    const own = run("otool", ["-D", file]).split(/\r?\n/).slice(1).map((line) => line.trim()).filter(Boolean);
    for (const library of parseOtoolLibraries(run("otool", ["-L", file]))) {
      if (isSelfContainedLibrary(library) || own.includes(library)) continue;
      if (!existsSync(library)) throw new Error(`${path.relative(stage, file)} loads ${library}, which is not on this machine to bundle`);
      const copy = path.join(path.dirname(file), path.basename(library));
      if (!existsSync(copy)) {
        cpSync(realpathSync(library), copy);
        chmodSync(copy, 0o755);
        run("install_name_tool", ["-id", `@loader_path/${path.basename(library)}`, copy]);
        changed.add(copy);
        if (!seen.has(copy)) {
          seen.add(copy);
          queue.push(copy);
        }
      }
      // @loader_path/<name> is shorter than any absolute path, so it always fits the load command.
      run("install_name_tool", ["-change", library, `@loader_path/${path.basename(library)}`, file]);
      changed.add(file);
    }
  }
  for (const file of changed) run("codesign", ["--force", "--sign", "-", file]);
  return [...changed].map((file) => path.relative(stage, file).replaceAll("\\", "/")).sort();
}

// Test suites of the large scientific packages; nothing imports them at run time.
const PACKAGE_TESTS = ["numpy", "scipy", "sklearn", "shapely", "pyproj", "pandas"];

function sitePackages(pythonDir, platform = process.platform) {
  return platform === "win32" ? path.join(pythonDir, "Lib", "site-packages") : path.join(pythonDir, "lib", "python3.12", "site-packages");
}

function testDirectories(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(dir, entry.name);
    if (entry.name === "tests") found.push(full);
    else found.push(...testDirectories(full));
  }
  return found;
}

function treeSize(dir) {
  let files = 0;
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const inner = treeSize(full);
      files += inner.files;
      bytes += inner.bytes;
    } else if (entry.isFile()) {
      files += 1;
      bytes += statSync(full).size;
    }
  }
  return { files, bytes };
}

export async function buildRuntime({ out = path.join(root, "src-tauri/binaries/python-runtime"), offline = false, log = console.error } = {}) {
  const target = hostTarget();
  if (!target) throw new Error(`The bundled CPython is built for win32-x64, darwin-arm64 and linux-x64, not ${process.platform}-${process.arch}`);
  const asset = lock.cpython?.assets?.[target];
  if (!asset) throw new Error(`lock.json pins no CPython for ${target}`);
  const cache = path.join(root, ".build-tools/python-runtime");
  const stage = path.join(root, "build", `python-runtime-${target}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  log(`CPython ${lock.cpython.version} (${lock.cpython.source} ${lock.cpython.release}) for ${target}`);
  const archive = await fetchVerified(asset, path.join(cache, "cpython"), { offline });
  run(tarCommand(), ["-xzf", archive, "-C", stage]);
  const python = interpreterPath(stage);
  if (!existsSync(python)) throw new Error(`The CPython archive has no interpreter at ${python}`);
  const pythonDir = path.join(stage, "python");

  const plan = planInstall(lock.packages, target);
  log(`Installing ${plan.wheels.length} wheels and ${plan.sdists.length} source releases`);
  const wheelFiles = [];
  for (const wheel of plan.wheels) wheelFiles.push(await fetchVerified(wheel, path.join(cache, "wheels"), { offline }));
  const sdistFiles = [];
  for (const sdist of plan.sdists) sdistFiles.push(await fetchVerified(sdist, path.join(cache, "sdists"), { offline }));
  const pip = ["-B", "-s", "-m", "pip", "--disable-pip-version-check", "--no-input"];
  if (spawnSync(python, [...pip, "--version"], { windowsHide: true, env: cleanEnvironment() }).status !== 0) run(python, ["-B", "-s", "-m", "ensurepip", "--default-pip"]);
  run(python, [...pip, "install", "--no-index", "--no-deps", "--no-compile", "--no-warn-script-location", ...wheelFiles]);
  if (sdistFiles.length) run(python, [...pip, "install", "--no-index", "--no-deps", "--no-build-isolation", "--no-compile", "--no-warn-script-location", ...sdistFiles]);
  if (plan.buildOnly.length) run(python, [...pip, "uninstall", "--yes", ...plan.buildOnly]);

  const pruned = [...prunablePaths(pythonDir), ...PACKAGE_TESTS.map((name) => path.join(sitePackages(pythonDir), name)).filter(existsSync).flatMap(testDirectories)]
    .filter(existsSync);
  for (const item of pruned) rmSync(item, { recursive: true, force: true });
  const localized = process.platform === "darwin" ? localizeExternalLibraries(stage) : [];

  mkdirSync(path.join(stage, "mapillary-runtime"), { recursive: true });
  for (const name of readdirSync(path.join(root, "mapillary-runtime"))) {
    if (name.endsWith(".py") || name === "requirements.txt") cpSync(path.join(root, "mapillary-runtime", name), path.join(stage, "mapillary-runtime", name));
  }
  cpSync(path.join(root, "plugins/panoone.ops-core"), path.join(stage, "plugins/panoone.ops-core"), { recursive: true });
  for (const plugin of ["panoone.gsv", "panoone.mapillary"]) {
    const bundled = path.join(stage, "plugins", plugin);
    mkdirSync(bundled, { recursive: true });
    cpSync(path.join(root, "plugins", plugin, "plugin.json"), path.join(bundled, "plugin.json"));
  }
  mkdirSync(path.join(stage, "schemas"), { recursive: true });
  for (const name of ["flow-3.json", "workflow-1.json", "record-1.json"]) {
    cpSync(path.join(root, "schemas", name), path.join(stage, "schemas", name));
  }
  const schema = path.join("service-runtime", "observability", "runtime-event.schema.json");
  mkdirSync(path.dirname(path.join(stage, schema)), { recursive: true });
  cpSync(path.join(root, schema), path.join(stage, schema));

  // Bytecode that does not depend on file times, so copying the runtime into
  // an installer keeps it valid and the app never writes beside it.
  log("Precompiling");
  const lib = process.platform === "win32" ? path.join(pythonDir, "Lib") : path.join(pythonDir, "lib", "python3.12");
  run(python, ["-s", "-m", "compileall", "-q", "-j", "0", "--invalidation-mode", "unchecked-hash", lib, path.join(stage, "mapillary-runtime")]);

  log("Checking the data engine's imports");
  const check = JSON.parse(run(python, ["-B", "-s", "-u", path.join(stage, "mapillary-runtime", "extension_packages.py"), "--check-runtime"], { cwd: stage }).trim().split(/\r?\n/).at(-1));
  if (!check.valid || path.resolve(check.python) !== path.resolve(python)) throw new Error(`The runtime check did not run on the bundled interpreter: ${JSON.stringify(check)}`);
  // The native packages the check above does not import itself.
  run(python, ["-B", "-s", "-c", "import ijson.backends.yajl2_c, pyexiv2, pyproj, PIL.Image, scipy.spatial"], { cwd: stage });

  const size = treeSize(stage);
  const summary = {
    target,
    cpython: { version: lock.cpython.version, release: lock.cpython.release, source: lock.cpython.source },
    packages: [...plan.wheels.filter((wheel) => !wheel.buildOnly), ...plan.sdists].map(({ name, version }) => ({ name, version })).sort((a, b) => a.name.localeCompare(b.name)),
    pruned: pruned.map((item) => path.relative(stage, item).replaceAll("\\", "/")),
    localizedLibraries: localized,
    files: size.files + 1,
    bytes: size.bytes,
  };
  writeFileSync(path.join(stage, "runtime.json"), `${JSON.stringify(summary, null, 2)}\n`);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(path.dirname(out), { recursive: true });
  renameSync(stage, out);
  return { out, python: interpreterPath(out), ...summary };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf("--out");
  const result = await buildRuntime({ out: outIndex >= 0 ? path.resolve(args[outIndex + 1]) : undefined, offline: args.includes("--offline") });
  console.log(JSON.stringify({ target: result.target, out: result.out, python: result.python, cpython: result.cpython.version, packages: result.packages.length, files: result.files, bytes: result.bytes }));
}
