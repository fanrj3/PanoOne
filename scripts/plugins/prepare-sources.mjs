import { cpSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const ids = ["panoone.gsv","panoone.mapillary","panoone.gsv-depth","panoone.ops-core","panoone.autoremote"];
for (const id of ids) {
  const source = join(root, "extensions", id, "plugin");
  const file = join(source, "plugin.json");
  if (!existsSync(file)) throw new Error("Missing " + id + ". Run git submodule update --init --recursive");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  if (manifest.id !== id) throw new Error("Unexpected plugin: " + manifest.id);
  const target = join(root, "plugins", id);
  // Only replace generated trees, never a developer's checkout.
  if (existsSync(join(target, ".git"))) throw new Error("Found a Git checkout at " + target);
  if (existsSync(target) && readdirSync(target).length) {
    if (!existsSync(join(target, "plugin.json"))) throw new Error("Unexpected directory: " + target);
    rmSync(target, { recursive: true });
  }
  cpSync(source, target, { recursive: true, filter: path => !path.includes("__pycache__") });
}
