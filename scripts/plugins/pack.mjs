#!/usr/bin/env node
// Packs a plugin directory into the files a GitHub release carries (design
// §16.2): `<id>-<version>-<platform>.panoplugin` and its `.sha256`.
//
//   node scripts/plugins/pack.mjs <package dir> [--out <dir>] [--platform <platform>]
//
// The package must verify first: run update-files.mjs after changing it, and
// sign plugin.json (minisign -Sm plugin.json) after that, if you sign. The
// platform is `any` for packages that run anywhere; a package built for
// several platforms is packed once per platform with --platform.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { writePanoplugin } from "../../service-runtime/plugins/panoplugin.js";
import { PluginPackageError, readPluginPackage, sha256 } from "../../service-runtime/plugins/plugin-package.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: "string" }, platform: { type: "string" } } });
if (positionals.length !== 1) {
  console.error("usage: pack.mjs <package dir> [--out <dir>] [--platform <platform>]");
  process.exit(2);
}

const dir = resolve(positionals[0]);
let pkg;
try {
  pkg = await readPluginPackage(dir);
} catch (error) {
  if (!(error instanceof PluginPackageError)) throw error;
  console.error(error.message);
  for (const problem of error.problems) console.error(`  ${problem.code} ${problem.path ?? ""} ${problem.detail ?? ""}`);
  process.exit(1);
}
const { manifest } = pkg;
const platforms = manifest.platforms;
const platform = values.platform ?? (platforms.includes("any") ? "any" : platforms.length === 1 ? platforms[0] : null);
if (!platform || (platform !== "any" && !platforms.includes(platform)) || (platform === "any" && !platforms.includes("any"))) {
  console.error(`choose --platform from: ${platforms.join(", ")}`);
  process.exit(2);
}

const out = resolve(values.out ?? ".");
mkdirSync(out, { recursive: true });
const file = join(out, `${manifest.id}-${manifest.version}-${platform}.panoplugin`);
rmSync(file, { force: true });
await writePanoplugin(dir, file);
const hash = sha256(readFileSync(file));
writeFileSync(`${file}.sha256`, `${hash}  ${basename(file)}\n`);
console.log(`${file}\n${hash}${pkg.signed ? "" : "\n(not signed)"}`);
