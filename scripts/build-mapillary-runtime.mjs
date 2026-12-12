import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

const root = resolve(import.meta.dirname, "..");
const python = process.env.PANOON_MAPILLARY_PYTHON || (process.platform === "win32" ? "python" : "python3");
const rustc = spawnSync("rustc", ["-vV"], { encoding: "utf8" });
if (rustc.status !== 0) throw new Error(`无法确定 Rust 编译目标：${rustc.stderr || rustc.error}`);
const host = rustc.stdout.match(/^host:\s+(.+)$/m)?.[1]?.trim();
const target = process.env.TAURI_ENV_TARGET_TRIPLE || host;
if (!target || target !== host) throw new Error("Mapillary 运行程序需要在目标系统上构建。");
const binaryDir = join(root, "src-tauri", "binaries");
const outputDir = join(root, "build", "mapillary-onedir");
const pythonPrefix = spawnSync(python, ["-c", "import sys; print(sys.base_prefix)"], { encoding: "utf8" });
if (pythonPrefix.status !== 0) throw new Error(`无法读取 Python 环境：${pythonPrefix.stderr || pythonPrefix.error}`);
const dependencyCheck = spawnSync(python, ["-c", "import mapbox_vector_tile, mercantile, shapely, streetlevel.streetview.depth, ijson.backends.yajl2_c, jsonschema"], { encoding: "utf8" });
if (dependencyCheck.status !== 0) {
  throw new Error(`Mapillary runtime dependencies are missing. Run `
    + "`python3 -m pip install -r mapillary-runtime/requirements.txt`. "
    + `${dependencyCheck.stderr || dependencyCheck.error || "unknown import error"}`);
}
const libraryDir = join(pythonPrefix.stdout.trim(), "Library", "bin");
const buildEnvironment = { ...process.env };
const binaryOptions = [];
if (process.platform === "win32" && existsSync(libraryDir)) {
  buildEnvironment.PATH = `${libraryDir};${process.env.PATH || ""}`;
  const ffi = join(libraryDir, "ffi.dll");
  if (existsSync(ffi)) binaryOptions.push("--add-binary", `${ffi};.`);
}
// PyInstaller's sklearn hook can miss the compiled utility extension when the
// package is installed from a framework Python. Add the exact extension from
// the active environment explicitly so the frozen runtime can import it.
const cyutility = spawnSync(python, ["-c", "import sklearn._cyutility; print(sklearn._cyutility.__file__)"], { encoding: "utf8" });
if (cyutility.status !== 0) throw new Error(`无法定位 sklearn._cyutility：${cyutility.stderr || cyutility.error}`);
const cyutilityPath = cyutility.stdout.trim();
if (!cyutilityPath || !existsSync(cyutilityPath)) throw new Error(`sklearn._cyutility 不存在：${cyutilityPath}`);
binaryOptions.push("--add-binary", `${cyutilityPath}${process.platform === "win32" ? ";" : ":"}sklearn`);
const partitioner = spawnSync(python, ["-c", "import pathlib, sklearn; root=pathlib.Path(sklearn.__file__).parent; print(next(root.joinpath('tree').glob('_partitioner*.so'), ''))"], { encoding: "utf8" });
if (partitioner.status !== 0) throw new Error(`无法定位 sklearn.tree._partitioner：${partitioner.stderr || partitioner.error}`);
const partitionerPath = partitioner.stdout.trim();
if (partitionerPath && existsSync(partitionerPath)) {
  binaryOptions.push("--add-binary", `${partitionerPath}${process.platform === "win32" ? ";" : ":"}sklearn/tree`);
}
// PyInstaller follows every bytecode-level import, including the ones guarded
// inside functions or try/except blocks that never run here. sklearn alone pulls
// pandas (function-local import in _column_transformer) and torch (optional
// array-API support); torch then drags transformers, datasets and pyarrow.
// None of that is reachable from fetch.py's own work — depth decoding only needs
// streetlevel's protobuf parser, and sklearn here is limited to cluster/neighbors —
// but it adds ~500 MB to the bundled runtime. Exclude them explicitly; the
// excludes are verified by the release checklist against a real depth decode.
const excludedModules = ["torch", "transformers", "datasets", "pyarrow", "pandas"];
const excludeOptions = excludedModules.flatMap((name) => ["--exclude-module", name]);
const metadataOptions = ["requests", "jsonschema", "packaging", "ijson", "mercantile", "mapbox-vector-tile", "shapely", "pyshp", "scikit-learn", "numpy", "filelock", "streetlevel"]
  .flatMap((name) => ["--recursive-copy-metadata", name]);
const dataSeparator = process.platform === "win32" ? ";" : ":";
const sourceOptions = readdirSync(join(root, "mapillary-runtime"))
  .filter((name) => name.endsWith(".py") || name === "requirements.txt")
  .flatMap((name) => ["--add-data", `${join(root, "mapillary-runtime", name)}${dataSeparator}runtime-source/mapillary-runtime`]);
sourceOptions.push("--add-data", `${join(root, "service-runtime", "observability", "runtime-event.schema.json")}${dataSeparator}runtime-source/service-runtime/observability`);
sourceOptions.push("--add-data", `${join(root, "plugins", "panoone.ops-core")}${dataSeparator}runtime-source/plugins/panoone.ops-core`);
for (const plugin of ["panoone.gsv", "panoone.mapillary"]) {
  sourceOptions.push("--add-data", `${join(root, "plugins", plugin, "plugin.json")}${dataSeparator}runtime-source/plugins/${plugin}`);
}
for (const name of ["flow-3.json", "workflow-1.json", "record-1.json"]) {
  sourceOptions.push("--add-data", `${join(root, "schemas", name)}${dataSeparator}runtime-source/schemas`);
}
const result = spawnSync(python, ["-m", "PyInstaller", "--noconfirm", "--onedir", "--name", "panoon-mapillary",
  ...binaryOptions,
  ...sourceOptions,
  ...excludeOptions,
  ...metadataOptions,
  "--hidden-import", "panoon_sdk",
  "--hidden-import", "mapbox_vector_tile", "--hidden-import", "mapbox_vector_tile.decoder",
  "--hidden-import", "mapbox_vector_tile.encoder", "--hidden-import", "sklearn._cyutility",
  "--hidden-import", "sklearn.externals.array_api_compat.numpy.fft",
  "--hidden-import", "streetlevel.streetview.depth",
  "--collect-all", "mapbox_vector_tile", "--collect-all", "shapely",
  "--collect-all", "pyexiv2",
  "--collect-all", "ijson",
  "--collect-all", "jsonschema", "--collect-all", "jsonschema_specifications",
  "--collect-all", "packaging", "--copy-metadata", "packaging",
  "--add-data", `${join(root, "service-runtime", "observability", "runtime-event.schema.json")}${process.platform === "win32" ? ";" : ":"}.`,
  "--distpath", outputDir, "--workpath", join(root, "build", "mapillary-work-onedir"),
  "--specpath", join(root, "build"), join(root, "mapillary-runtime", "fetch.py")], { cwd: root, stdio: "inherit", env: buildEnvironment });
if (result.status !== 0) throw new Error(`Mapillary 运行程序构建失败：${result.error || result.status}`);
const extension = process.platform === "win32" ? ".exe" : "";
mkdirSync(binaryDir, { recursive: true });
// Ship the PyInstaller onedir layout instead of a onefile executable. The
// onefile bootloader extracts hundreds of libraries into a temp directory on
// every launch, which takes 10s+ on macOS and made project open, revision
// switching and download preparation feel frozen. onedir starts in well under
// a second after the OS has warmed the files once.
const runtimeTarget = join(binaryDir, "panoon-mapillary-runtime");
rmSync(runtimeTarget, { recursive: true, force: true });
cpSync(join(outputDir, "panoon-mapillary"), runtimeTarget, { recursive: true });
rmSync(join(binaryDir, `panoon-mapillary-${target}${extension}`), { force: true });
const runtimeExecutable = join(runtimeTarget, `panoon-mapillary${extension}`);
if (!existsSync(runtimeExecutable)) throw new Error(`Mapillary onedir 可执行文件不存在：${runtimeExecutable}`);
console.log(JSON.stringify({ target, runtime: runtimeTarget, executable: runtimeExecutable }));
