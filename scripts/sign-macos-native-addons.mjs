import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { spawnSync } from "node:child_process";
import process from "node:process";

if (process.platform !== "darwin") process.exit(0);

const repoRoot = process.cwd();
const identity = process.env.PANOON_MACOS_SIGNING_IDENTITY?.trim() || "-";

function filesUnder(directory, accept) {
  if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) return [];
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...filesUnder(absolute, accept));
    else if (entry.isFile() && accept(absolute)) files.push(absolute);
  }
  return files;
}

// Mach-O and universal binaries: the interpreter, its .so extension modules and .dylib libraries.
const MACH_O = new Set(["feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe"]);
function isMachO(file) {
  const descriptor = openSync(file, "r");
  try {
    const magic = Buffer.alloc(4);
    return readSync(descriptor, magic, 0, 4, 0) === 4 && MACH_O.has(magic.toString("hex"));
  } finally {
    closeSync(descriptor);
  }
}

function sign(file, extra = []) {
  const result = spawnSync("codesign", ["--force", "--sign", identity, "--options", "runtime", "--timestamp=none", ...extra, file], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    throw new Error(`Could not sign macOS binary ${relative(repoRoot, file)}: ${result.stderr || result.stdout || result.status}`);
  }
}

const addons = filesUnder(join(repoRoot, "service-runtime", "node_modules"), (file) => file.endsWith(".node"));
for (const addon of addons) sign(addon);

// The bundled CPython (scripts/python-runtime/build.mjs). Libraries first, then
// the interpreter, which runs with the hardened runtime and must load extension
// modules that an ad-hoc signature gives no team identity.
const pythonRuntime = join(repoRoot, "src-tauri", "binaries", "python-runtime");
const pythonBinaries = filesUnder(pythonRuntime, isMachO);
const interpreterDir = join(pythonRuntime, "python", "bin") + sep;
const executables = pythonBinaries.filter((file) => file.startsWith(interpreterDir));
for (const library of pythonBinaries.filter((file) => !executables.includes(file))) sign(library);
const entitlements = join(repoRoot, "src-tauri", "entitlements.python.plist");
for (const executable of executables) sign(executable, ["--entitlements", entitlements]);

console.log(JSON.stringify({
  signedNativeAddons: addons.map((addon) => relative(repoRoot, addon)),
  signedPythonRuntime: { libraries: pythonBinaries.length - executables.length, executables: executables.map((file) => relative(repoRoot, file)) },
  identity,
}));
