import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..", "..");
const includeRustCache = process.argv.includes("--rust");
const removed = [];

function resolveInsideRepo(...segments) {
  const target = path.resolve(repoRoot, ...segments);
  const relative = path.relative(repoRoot, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Refusing to clean unsafe path: ${target}`);
  }
  return target;
}

function resolveDirectoryInsideRepo(...segments) {
  const target = path.resolve(repoRoot, ...segments);
  const relative = path.relative(repoRoot, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Refusing to scan unsafe path: ${target}`);
  }
  return target;
}

function removeGeneratedPath(...segments) {
  const target = resolveInsideRepo(...segments);
  if (!fs.existsSync(target)) return;
  fs.rmSync(target, { recursive: true, force: true });
  removed.push(path.relative(repoRoot, target));
}

function removeMatchingFiles(directorySegments, predicate) {
  const directory = resolveDirectoryInsideRepo(...directorySegments);
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isFile() && predicate(entry.name)) {
      removeGeneratedPath(...directorySegments, entry.name);
    }
  }
}

removeMatchingFiles([], (name) => /^\.codex-.*\.log$/i.test(name));
removeMatchingFiles(["service-runtime"], (name) => name.endsWith(".log"));
removeGeneratedPath("dist");
removeGeneratedPath("benchmark-results");
removeMatchingFiles(["src-tauri", "binaries"], (name) => name !== ".gitkeep");

if (includeRustCache) {
  removeGeneratedPath("src-tauri", "target");
}

console.log(JSON.stringify({
  rustCache: includeRustCache,
  removed,
}, null, 2));
