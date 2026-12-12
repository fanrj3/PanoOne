import fs from "node:fs";
import path from "node:path";

// The desktop crate used to be a single `lib.rs`, so contract checks read that
// one file to prove "the native command layer still contains X". Now that the
// command surface is split across `commands/*.rs`, `runtime/*.rs`, and
// `app_state.rs`, checks read every desktop module instead of one file, so
// moving code between command modules never breaks a contract check.
const ROOT_FILES = [
  "src-tauri/src/lib.rs",
  "src-tauri/src/app_state.rs",
];
const ROOT_DIRECTORIES = [
  "src-tauri/src/commands",
  "src-tauri/src/runtime",
];

function collectRustFiles(directory, files) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) collectRustFiles(fullPath, files);
    else if (entry.isFile() && entry.name.endsWith(".rs")) files.push(fullPath);
  }
}

export function desktopRustFiles(repoRoot) {
  const files = ROOT_FILES.map((relative) => path.join(repoRoot, relative));
  for (const directory of ROOT_DIRECTORIES) {
    collectRustFiles(path.join(repoRoot, directory), files);
  }
  return files.filter((file) => fs.existsSync(file));
}

export function readDesktopRustSource(repoRoot) {
  return desktopRustFiles(repoRoot)
    .map((file) => fs.readFileSync(file, "utf8"))
    .join("\n");
}
