#!/usr/bin/env node
// Rewrites the `files` map of plugin.json from the package directory's
// contents, so every shipped file is listed with its SHA-256 (design §7.1).
//
//   node scripts/plugins/update-files.mjs <package dir>... [--check]
//
// --check changes nothing and exits with 1 when a manifest is out of date.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { MANIFEST_FILE, packageFiles } from "../../service-runtime/plugins/plugin-package.js";

const args = process.argv.slice(2);
const check = args.includes("--check");
const dirs = args.filter((arg) => arg !== "--check");
if (!dirs.length) {
  console.error("usage: update-files.mjs <package dir>... [--check]");
  process.exit(2);
}

let stale = 0;
for (const dir of dirs) {
  const path = join(dir, MANIFEST_FILE);
  const text = readFileSync(path, "utf8");
  const manifest = JSON.parse(text);
  const files = await packageFiles(dir);
  const updated = `${JSON.stringify({ ...manifest, files }, null, 2)}\n`;
  if (updated === text) continue;
  stale += 1;
  if (check) console.error(`${path} does not list the package's files`);
  else {
    writeFileSync(path, updated);
    console.log(`updated ${path} (${Object.keys(files).length} files)`);
  }
}
process.exit(check && stale ? 1 : 0);
