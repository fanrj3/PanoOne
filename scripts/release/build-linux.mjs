import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { collectRuntimeSymbols } from "./collect-runtime-symbols.mjs";
import { linuxServiceTrees } from "../lib/service-runtime-resources.mjs";
import { prepareRuntimeDependencies } from "../prepare-runtime-dependencies.mjs";

if (process.platform !== "linux") throw new Error("release:linux must run on Linux or WSL");

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const version = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;
const targetRoot = process.env.PANOON_CARGO_TARGET_DIR || path.join(repoRoot, ".build-tools", `panoon-target-${version}`);
const targetTriple = "x86_64-unknown-linux-gnu";
const targetGlibcVersion = process.env.PANOON_LINUX_GLIBC_VERSION || "2.31";
const zigTarget = `${targetTriple}.${targetGlibcVersion}`;
const releaseRoot = process.env.PANOON_RELEASE_DIR
  || path.resolve(repoRoot, "..", "PanoOn-builds", "releases", `v${version}`);
const linuxRoot = path.join(releaseRoot, "linux-x86_64");

function commandOutput(command, args) {
  const result = spawnSync(command, args, { cwd: repoRoot, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

function commandStatus(command, args) {
  const result = spawnSync(command, args, { cwd: repoRoot, encoding: "utf8" });
  if (result.status === null || result.status > 1) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.status;
}

function releaseIdentity() {
  const hasUnstagedChanges = commandStatus("git", ["diff", "--quiet", "--exit-code"]) === 1;
  const hasStagedChanges = commandStatus("git", ["diff", "--cached", "--quiet", "--exit-code"]) === 1;
  const untracked = commandOutput("git", ["ls-files", "--others", "--exclude-standard"]);
  if (hasUnstagedChanges || hasStagedChanges || untracked) {
    const status = commandOutput("git", ["status", "--porcelain", "--untracked-files=all"]);
    throw new Error(`Release builds require a clean working tree:\n${status}`);
  }
  const commit = commandOutput("git", ["rev-parse", "--short", "HEAD"]);
  const tags = commandOutput("git", ["tag", "--points-at", "HEAD"]).split(/\r?\n/).filter(Boolean);
  const expectedTag = `v${version}`;
  if (!tags.includes(expectedTag)) {
    throw new Error(`Release commit ${commit} must be tagged ${expectedTag} before building`);
  }
  return { commit, buildId: `${version}-${commit}`, gitDirty: false, tag: expectedTag };
}

function sha256(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function compareDottedVersions(left, right) {
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = (leftParts[index] || 0) - (rightParts[index] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function requiredGlibcVersion(filePath) {
  const symbols = commandOutput("readelf", ["-W", "--version-info", "--dyn-syms", filePath]);
  const versions = [...symbols.matchAll(/GLIBC_(\d+(?:\.\d+)+)/g)]
    .map((match) => match[1])
    .sort(compareDottedVersions);
  if (versions.length === 0) throw new Error(`No GLIBC symbol requirements found in ${filePath}`);
  return versions.at(-1);
}

function builtBinaryPath(name) {
  const candidates = [
    path.join(targetRoot, targetTriple, "release", name),
    path.join(targetRoot, zigTarget, "release", name),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error(`Built Linux binary is missing: ${candidates.join(" or ")}`);
  return found;
}

function collectArtifacts(root, prefix = "") {
  return fs.readdirSync(root, { withFileTypes: true })
    .flatMap((entry) => {
      const absolute = path.join(root, entry.name);
      const relative = path.posix.join(prefix, entry.name);
      return entry.isDirectory() ? collectArtifacts(absolute, relative) : [{
        file: relative,
        sizeBytes: fs.statSync(absolute).size,
        sha256: sha256(absolute),
      }];
    })
    .sort((left, right) => left.file.localeCompare(right.file));
}

const identity = releaseIdentity();
prepareRuntimeDependencies(repoRoot);

if (process.env.PANOON_SKIP_FRONTEND_BUILD !== "1") {
  const frontend = spawnSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "inherit" });
  if (frontend.status !== 0) {
    throw new Error(`Frontend bundle build failed with status ${frontend.status}.`);
  }
}
const distIndex = path.join(repoRoot, "dist", "index.html");
if (!fs.existsSync(distIndex)) {
  throw new Error("Frontend bundle is missing: dist/index.html must exist before the headless build (the web GUI embeds it).");
}
if (fs.readFileSync(distIndex, "utf8").includes("PanoOn web bundle was not built")) {
  throw new Error("dist/index.html is still the placeholder — run `npm run build` with the real frontend first.");
}

const built = spawnSync("cargo", [
  "zigbuild", "--release", "--manifest-path", path.join(repoRoot, "src-tauri", "Cargo.toml"),
  "--no-default-features", "--bin", "panoon", "--bin", "panoon-tui", "--bin", "panoon-worker",
  "--target", zigTarget,
], {
  cwd: repoRoot,
  env: { ...process.env, CARGO_TARGET_DIR: targetRoot, PANOON_BUILD_ID: identity.buildId },
  stdio: "inherit",
});
if (built.status !== 0) {
  const detail = built.error ? `: ${built.error.message}` : "";
  throw new Error(`Linux CLI build failed with status ${built.status}${detail}. Install cargo-zigbuild and Zig first.`);
}

fs.rmSync(linuxRoot, { recursive: true, force: true });
fs.mkdirSync(linuxRoot, { recursive: true });
const artifacts = [];
collectRuntimeSymbols(repoRoot, identity.buildId, path.dirname(builtBinaryPath("panoon")), process.platform, ["panoon", "panoon-tui", "panoon-worker"]);
for (const name of ["panoon", "panoon-tui", "panoon-worker"]) {
  const source = builtBinaryPath(name);
  const destination = path.join(linuxRoot, name);
  fs.copyFileSync(source, destination);
  fs.chmodSync(destination, 0o755);
  const requiredGlibc = requiredGlibcVersion(destination);
  if (compareDottedVersions(requiredGlibc, targetGlibcVersion) > 0) {
    throw new Error(`${name} requires GLIBC_${requiredGlibc}, above the release ceiling ${targetGlibcVersion}`);
  }
  artifacts.push({
    file: name,
    sizeBytes: fs.statSync(destination).size,
    sha256: sha256(destination),
    requiredGlibc,
  });
}
// The service and what it loads beside it, at the desktop bundle's paths: the Node SDK toolkits,
// the bundled panoone.gsv plugin, whose GSV collector area jobs use, and the contract schemas.
const serviceArtifacts = [];
for (const tree of linuxServiceTrees(repoRoot)) {
  const destination = path.join(linuxRoot, tree.target);
  fs.cpSync(tree.source, destination, { recursive: true, ...(tree.filter ? { filter: tree.filter } : {}) });
  const prefix = path.posix.relative("service-runtime", tree.target);
  serviceArtifacts.push(...(fs.statSync(destination).isDirectory() ? collectArtifacts(destination, prefix)
    : [{ file: prefix, sizeBytes: fs.statSync(destination).size, sha256: sha256(destination) }]));
}
const mcpRoot = path.join(linuxRoot, "mcp");
fs.cpSync(path.join(repoRoot, "mcp"), mcpRoot, { recursive: true });
const mcpArtifacts = collectArtifacts(mcpRoot);
releaseIdentity();
fs.writeFileSync(path.join(linuxRoot, "manifest.json"), `${JSON.stringify({
  version,
  ...identity,
  targetTriple,
  targetGlibcVersion,
  createdAt: new Date().toISOString(),
  artifacts,
  serviceArtifacts,
  mcpArtifacts,
}, null, 2)}\n`, "utf8");

console.log(JSON.stringify({
  version,
  ...identity,
  targetTriple,
  targetGlibcVersion,
  targetRoot,
  linuxRoot,
  artifacts,
  serviceArtifacts,
}, null, 2));
