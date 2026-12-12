// The bundled CPython: build.mjs's install plan and helpers, and how the
// service finds the runtime the app ships (service-runtime/python-runtime.js).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanEnvironment, hostTarget, interpreterPath, isSelfContainedLibrary, parseOtoolLibraries, planInstall, prunablePaths } from "../python-runtime/build.mjs";
import { dataEngineArgs, findBundledRuntime, interpreterPath as serviceInterpreterPath, runtimeCandidates, withoutPythonOverrides } from "../../service-runtime/python-runtime.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const lock = JSON.parse(readFileSync(path.join(root, "scripts/python-runtime/lock.json"), "utf8"));

test("the app's platforms map to lock targets and nothing else does", () => {
  assert.equal(hostTarget("win32", "x64"), "win32-x64");
  assert.equal(hostTarget("darwin", "arm64"), "darwin-arm64");
  assert.equal(hostTarget("linux", "x64"), "linux-x64");
  assert.equal(hostTarget("darwin", "x64"), null);
  assert.equal(hostTarget("win32", "arm64"), null);
});

test("the build and the service agree on where the interpreter is", () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    assert.equal(interpreterPath("rt", platform), serviceInterpreterPath("rt", platform));
  }
  assert.equal(interpreterPath("rt", "win32"), path.join("rt", "python", "python.exe"));
  assert.equal(interpreterPath("rt", "linux"), path.join("rt", "python", "bin", "python3"));
});

test("every target installs one pinned file per package, and build-only packages are removed", () => {
  for (const target of ["win32-x64", "darwin-arm64", "linux-x64"]) {
    const plan = planInstall(lock.packages, target);
    const names = [...plan.wheels, ...plan.sdists].map((entry) => entry.name);
    assert.equal(new Set(names).size, names.length, `${target} installs a package twice`);
    for (const required of ["numpy", "scipy", "requests", "streetlevel", "pyexiv2", "shapely", "scikit-learn"]) {
      assert.ok(names.includes(required), `${target} is missing ${required}`);
    }
    assert.ok(!names.includes("torch"), "streetlevel is installed without its dependencies");
    assert.deepEqual(plan.buildOnly, plan.sdists.length ? ["setuptools"] : []);
    for (const entry of [...plan.wheels, ...plan.sdists]) assert.match(entry.sha256, /^[0-9a-f]{64}$/);
    assert.ok(plan.wheels.every((wheel) => wheel.file.endsWith(".whl")));
  }
  const fake = [
    { name: "a", version: "1", wheels: { "win32-x64": { file: "a.whl", sha256: "0" } } },
    { name: "b", version: "1", targets: ["linux-x64"], sdist: { file: "b.tar.gz" } },
    { name: "setuptools", version: "80", buildOnly: true, wheels: { "linux-x64": { file: "s.whl" } } },
  ];
  assert.deepEqual(planInstall(fake, "linux-x64"), {
    wheels: [{ name: "setuptools", version: "80", buildOnly: true, file: "s.whl" }],
    sdists: [{ name: "b", version: "1", file: "b.tar.gz" }],
    buildOnly: ["setuptools"],
  });
  assert.deepEqual(planInstall(fake, "darwin-arm64"), { wheels: [], sdists: [], buildOnly: [] });
});

test("pip and the interpreter inherit nothing that redirects Python", () => {
  const environment = cleanEnvironment({ PATH: "p", PYTHONHOME: "h", PYTHONPATH: "x", pythonstartup: "s", PIP_INDEX_URL: "i", VIRTUAL_ENV: "v", CONDA_PREFIX: "c", HOME: "u" });
  assert.deepEqual(environment, { PATH: "p", HOME: "u" });
  assert.deepEqual(withoutPythonOverrides({ PYTHONHOME: "h", pythonpath: "x", PYTHONIOENCODING: "utf-8", PATH: "p" }), { PYTHONIOENCODING: "utf-8", PATH: "p" });
  assert.deepEqual(dataEngineArgs("fetch.py"), ["-B", "-s", "-u", "fetch.py"]);
});

test("pruning keeps to the standard library's tests, IDLE and Tk", () => {
  const windows = prunablePaths("py", "win32").map((item) => item.replaceAll("\\", "/"));
  assert.ok(windows.includes("py/Lib/test") && windows.includes("py/Lib/tkinter") && windows.includes("py/DLLs/_tkinter.pyd"));
  const linux = prunablePaths("py", "linux").map((item) => item.replaceAll("\\", "/"));
  assert.ok(linux.includes("py/lib/python3.12/idlelib") && linux.includes("py/lib/tcl8.6"));
  assert.ok([...windows, ...linux].every((item) => !/site-packages|encodings|ensurepip|venv/.test(item)));
});

test("macOS libraries outside the system are found for bundling", () => {
  const output = [
    "/stage/pyexiv2/lib/libexiv2.28.dylib:",
    "\t/opt/homebrew/opt/inih/lib/libINIReader.0.dylib (compatibility version 0.0.0, current version 0.0.0)",
    "\t@rpath/libexiv2.28.dylib (compatibility version 28.0.0, current version 0.28.3)",
    "\t/usr/lib/libc++.1.dylib (compatibility version 1.0.0, current version 1700.255.0)",
    "\t/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation (compatibility version 150.0.0, current version 2420.0.0)",
    "",
  ].join("\n");
  const libraries = parseOtoolLibraries(output);
  assert.deepEqual(libraries, [
    "/opt/homebrew/opt/inih/lib/libINIReader.0.dylib",
    "@rpath/libexiv2.28.dylib",
    "/usr/lib/libc++.1.dylib",
    "/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation",
  ]);
  assert.deepEqual(libraries.filter((name) => !isSelfContainedLibrary(name)), ["/opt/homebrew/opt/inih/lib/libINIReader.0.dylib"]);
});

test("the service finds a complete runtime beside the app or in its resources", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "panoone-python-runtime-"));
  try {
    const execDir = path.join(scratch, "app");
    const resourceDir = path.join(scratch, "service-resources");
    assert.deepEqual(runtimeCandidates({ execDir, resourceDir }), [
      path.join(execDir, "python-runtime"),
      path.join(execDir, "resources", "python-runtime"),
      path.join(execDir, "..", "Resources", "python-runtime"),
      path.join(resourceDir, "python-runtime"),
    ]);
    assert.equal(findBundledRuntime({ execDir, resourceDir }), null);
    const runtime = path.join(resourceDir, "python-runtime");
    const python = serviceInterpreterPath(runtime);
    mkdirSync(path.dirname(python), { recursive: true });
    writeFileSync(python, "");
    assert.equal(findBundledRuntime({ execDir, resourceDir }), null, "an interpreter without the data engine is not a runtime");
    mkdirSync(path.join(runtime, "mapillary-runtime"));
    writeFileSync(path.join(runtime, "mapillary-runtime", "fetch.py"), "");
    assert.deepEqual(findBundledRuntime({ execDir, resourceDir }), { runtime, python, script: path.join(runtime, "mapillary-runtime", "fetch.py") });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
