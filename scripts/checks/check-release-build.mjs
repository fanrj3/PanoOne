import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const repoRoot = process.cwd();

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, relativePath), "utf8"));
}

function sha256(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function artifact(relativePath) {
  const absolutePath = path.join(repoRoot, relativePath);
  assert(fs.existsSync(absolutePath), `Missing release artifact: ${relativePath}`);
  const info = fs.statSync(absolutePath);
  assert(info.isFile(), `Release artifact is not a file: ${relativePath}`);
  assert(info.size > 0, `Release artifact is empty: ${relativePath}`);
  return {
    path: relativePath,
    sizeBytes: info.size,
    sha256: sha256(absolutePath),
  };
}

function readIcoEntries(filePath) {
  const data = fs.readFileSync(filePath);
  assert(data.length >= 6, `${filePath} is too small to be an ICO`);
  assert(data.readUInt16LE(0) === 0, `${filePath} has an invalid ICO reserved field`);
  assert(data.readUInt16LE(2) === 1, `${filePath} is not an ICO image`);
  const count = data.readUInt16LE(4);
  assert(count > 0, `${filePath} has no ICO entries`);
  assert(data.length >= 6 + count * 16, `${filePath} has a truncated ICO directory`);
  return Array.from({ length: count }, (_, index) => {
    const offset = 6 + index * 16;
    const width = data[offset] === 0 ? 256 : data[offset];
    const height = data[offset + 1] === 0 ? 256 : data[offset + 1];
    const bitDepth = data.readUInt16LE(offset + 6);
    const bytes = data.readUInt32LE(offset + 8);
    return { width, height, bitDepth, bytes };
  });
}

function hasIcoSize(entries, size) {
  return entries.some((entry) => entry.width === size && entry.height === size);
}

function collectFiles(root) {
  if (!fs.existsSync(root)) return [];
  const entries = fs.readdirSync(root, { withFileTypes: true });
  return entries.flatMap((entry) => {
    const absolutePath = path.join(root, entry.name);
    if (entry.isDirectory()) return collectFiles(absolutePath);
    return [absolutePath];
  });
}

const packageJson = readJson("package.json");
const version = packageJson.version;
const productName = readJson("src-tauri/tauri.conf.json").productName;
assert(typeof productName === "string" && productName.trim(), "Tauri productName is required");
const exe = artifact("src-tauri/target/release/panoon.exe");
// Windows releases ship the NSIS installer only (tauri.windows.conf.json).
const nsis = artifact(`src-tauri/target/release/bundle/nsis/${productName}_${version}_x64-setup.exe`);
const releaseIcon = artifact("src-tauri/icons/icon.ico");
const nsisScript = fs.readFileSync(path.join(repoRoot, "src-tauri/target/release/nsis/x64/installer.nsi"), "utf8");
for (const target of [
  "python-runtime/mapillary-runtime/fetch.py", "mapillary-runtime/fetch.py",
  "plugins/panoone.ops-core/plugin.json", "plugins/panoone.ops-core/main.py",
  "python-runtime/plugins/panoone.ops-core/plugin.json", "python-runtime/plugins/panoone.ops-core/main.py",
]) {
  assert(nsisScript.includes(`/oname=${target.replaceAll("/", "\\")}"`), `Missing NSIS file: ${target}`);
}

assert(fs.existsSync(path.join(repoRoot, "dist", "index.html")), "Frontend dist/index.html is missing");
assert(exe.sizeBytes > 5_000_000, "Release exe is unexpectedly small");
assert(nsis.sizeBytes > 5_000_000, "NSIS bundle is unexpectedly small");

const iconEntries = readIcoEntries(path.join(repoRoot, releaseIcon.path));
const ico = fs.readFileSync(path.join(repoRoot, releaseIcon.path));
const binary = fs.readFileSync(path.join(repoRoot, exe.path));
for (const [index, entry] of iconEntries.entries()) {
  const start = ico.readUInt32LE(6 + index * 16 + 12);
  assert(binary.includes(ico.subarray(start, start + entry.bytes)), `Missing embedded ${entry.width}px icon`);
}
for (const size of [16, 32, 48, 64, 128, 256]) {
  assert(hasIcoSize(iconEntries, size), `Release resource icon should include ${size}x${size}`);
}

const bundleFiles = collectFiles(path.join(repoRoot, "src-tauri", "target", "release", "bundle"));
const forbidden = bundleFiles
  .map((file) => path.relative(repoRoot, file))
  .filter((file) => /\.(env|log)$/i.test(file) || /secret|license-key|google.*key/i.test(file));
assert(forbidden.length === 0, `Release bundle contains suspicious files: ${forbidden.join(", ")}`);

const report = {
  version,
  artifacts: [exe, nsis, releaseIcon],
  releaseIconEntries: iconEntries,
};

console.log(`release build ok: ${JSON.stringify(report)}`);
