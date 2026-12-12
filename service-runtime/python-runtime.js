// The bundled CPython (design §7.3, K3). scripts/python-runtime/build.mjs
// builds it and the app ships it as the `python-runtime` resource: the
// interpreter, the data engine's packages, and the data engine's sources. The
// data engine runs on it, and Python plugins do when no other interpreter is
// configured (PANOONE_PYTHON).
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// service-runtime/.. is the app's resource directory when packaged.
const resources = fileURLToPath(new URL("../", import.meta.url));

/** Where Tauri puts the resource: beside the app on Windows and Linux, in Contents/Resources on macOS. */
export function runtimeCandidates({ execDir = dirname(process.execPath), resourceDir = resources } = {}) {
  return [
    join(execDir, "python-runtime"),
    join(execDir, "resources", "python-runtime"),
    join(execDir, "..", "Resources", "python-runtime"),
    join(resourceDir, "python-runtime"),
  ];
}

export function interpreterPath(runtime, platform = process.platform) {
  return platform === "win32" ? join(runtime, "python", "python.exe") : join(runtime, "python", "bin", "python3");
}

/** `{ runtime, python, script }` for the first complete runtime, or null. */
export function findBundledRuntime(options) {
  for (const runtime of runtimeCandidates(options)) {
    const python = interpreterPath(runtime);
    const script = join(runtime, "mapillary-runtime", "fetch.py");
    if (existsSync(python) && existsSync(script)) return { runtime, python, script };
  }
  return null;
}

/**
 * Arguments that run the data engine. `-B` keeps the interpreter from writing
 * bytecode into the installed app (the build precompiled everything) and `-s`
 * skips the user's site-packages.
 */
export function dataEngineArgs(script) {
  return ["-B", "-s", "-u", script];
}

/** The environment without PYTHONHOME and PYTHONPATH, which would point the bundled interpreter at another Python. */
export function withoutPythonOverrides(environment) {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => !/^PYTHON(HOME|PATH)$/i.test(key)));
}
