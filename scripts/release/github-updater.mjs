import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { verifyMinisign } from "../../service-runtime/plugins/minisign.js";

const readJson = file => JSON.parse(readFileSync(file, "utf8"));

function verifiedFile(dir, artifacts, file) {
  const record = artifacts.find(item => item.file === file);
  const bytes = readFileSync(join(dir, file));
  if (!bytes.length || record?.sizeBytes !== bytes.length || record.sha256 !== createHash("sha256").update(bytes).digest("hex")) {
    throw new Error(`Release artifact does not match manifest: ${file}`);
  }
  return bytes;
}

export function generateUpdater(root, { version, head, windowsKey, macKey }) {
  // Both Mac architectures produce the same asset name. Never advertise one
  // architecture's archive as an update for the other.
  const mac = ["darwin-aarch64", "darwin-x86_64"].filter(platform => existsSync(join(root, platform)));
  if (mac.length !== 1) throw new Error("Expected exactly one macOS build");
  const platforms = {};
  for (const [platform, asset, key] of [
    ["windows-x86_64", `PanoOne_${version}_x64-setup.exe`, windowsKey],
    [mac[0], "PanoOne.app.tar.gz", macKey],
  ]) {
    const dir = join(root, platform);
    const manifest = readJson(join(dir, "manifest.json"));
    // Git's unambiguous short SHA length can differ across build machines.
    if (manifest.platform !== platform || manifest.version !== version || manifest.tag !== `v${version}`
        || manifest.gitDirty !== false || !/^[0-9a-f]{4,40}$/.test(manifest.commit) || !head.startsWith(manifest.commit)) {
      throw new Error(`Expected a clean ${platform} build of v${version} from ${head}`);
    }
    const bytes = verifiedFile(dir, manifest.artifacts, asset);
    const signature = verifiedFile(dir, manifest.artifacts, `${asset}.sig`).toString("utf8").trim();
    verifyMinisign(bytes, Buffer.from(signature, "base64").toString(), Buffer.from(key, "base64").toString());
    platforms[platform] = {
      signature,
      url: `https://github.com/fanrj3/PanoOne/releases/download/v${version}/${asset}`,
    };
  }
  const latest = { version, notes: `PanoOne ${version}`, pub_date: new Date().toISOString(), platforms };
  writeFileSync(join(root, "latest.json"), `${JSON.stringify(latest, null, 2)}\n`);
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error("Usage: node scripts/release/github-updater.mjs <release-root>");
  const repo = resolve(import.meta.dirname, "../..");
  const base = readJson(join(repo, "src-tauri/tauri.conf.json"));
  const platformKey = os => readJson(join(repo, `src-tauri/tauri.${os}.conf.json`)).plugins?.updater?.pubkey ?? base.plugins.updater.pubkey;
  const { version } = readJson(join(repo, "package.json"));
  if (version !== base.version) throw new Error("Tauri version does not match package.json");
  generateUpdater(resolve(process.argv[2]), {
    version,
    head: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(),
    windowsKey: platformKey("windows"),
    macKey: platformKey("macos"),
  });
}
