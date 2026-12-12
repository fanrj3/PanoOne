import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { packageFiles, readPluginPackage } from "../../service-runtime/plugins/plugin-package.js";

if (process.argv.length !== 3) throw new Error("Usage: node scripts/plugins/pack-release.mjs <plugin repository>");
const repo = resolve(process.argv[2]);
const root = resolve(import.meta.dirname, "../..");
const source = join(repo, "plugin");
const { manifest } = await readPluginPackage(source, { bundled: true });
const stage = mkdtempSync(join(tmpdir(), "panoone-package-"));
try {
  cpSync(source, stage, { recursive: true });
  // Only the application can opt into compatibility with pre-plugin projects.
  for (const item of manifest.contributes.sources ?? []) delete item.legacyProvider;
  if (manifest.runtime.type === "node") {
    const sdk = join(root, "sdk/node/src");
    if (manifest.id === "panoone.autoremote") {
      cpSync(join(sdk, "index.mjs"), join(stage, "sdk/index.mjs"));
    } else {
      cpSync(sdk, join(stage, "sdk"), { recursive: true });
    }
    for (const name of Object.keys(manifest.files).filter(name => name.endsWith(".mjs"))) {
      const file = join(stage, name);
      const prefix = relative(dirname(file), join(stage, "sdk")).replaceAll("\\", "/");
      const portable = prefix.startsWith(".") ? prefix : "./" + prefix;
      const text = readFileSync(file, "utf8");
      const next = text.replace(/"(?:\.\.\/)+sdk\/node\/src\//g, '"' + portable + "/");
      if (text !== next) writeFileSync(file, next);
    }
  } else if (manifest.id !== "panoone.ops-core") {
    cpSync(join(root, "sdk/python/src/panoone_sdk"), join(stage, "panoone_sdk"), {
      recursive: true, filter: name => !name.includes("__pycache__") && !name.endsWith(".pyc"),
    });
  }
  manifest.files = await packageFiles(stage);
  writeFileSync(join(stage, "plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
  execFileSync(process.execPath, [join(import.meta.dirname, "pack.mjs"), stage, "--out", join(repo, "dist")], { stdio: "inherit" });
} finally {
  rmSync(stage, { recursive: true, force: true });
}
