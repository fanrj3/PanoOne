// Run on the signing machine at the exact commit used for the two CI artifacts.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { verifyMinisign } from "../../service-runtime/plugins/minisign.js";
import { generateUpdater } from "./github-updater.mjs";

const repo = resolve(import.meta.dirname, "../..");
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const sha256 = data => createHash("sha256").update(data).digest("hex");

function main() {
  if (process.argv.length !== 3) throw new Error("Usage: node scripts/release/sign-candidates.mjs <release-directory>");
  const root = resolve(process.argv[2]);
  const head = git("rev-parse", "HEAD");
  const { version } = readJson(join(repo, "package.json"));
  const base = readJson(join(repo, "src-tauri/tauri.conf.json"));
  if (git("status", "--porcelain") || !/^\d+\.\d+\.\d+$/.test(version) || base.version !== version) {
    throw new Error("Sign from a clean, version-aligned release checkout");
  }
  const keyPath = process.env.PANOON_SIGNING_PRIVATE_KEY_PATH
    || resolve(repo, "../PanoOn-builds/signing/panoon.key");
  const key = os => readJson(join(repo, `src-tauri/tauri.${os}.conf.json`)).plugins?.updater?.pubkey ?? base.plugins.updater.pubkey;
  const windowsKey = key("windows");
  const macKey = key("macos");
  const macDir = join(root, "darwin-aarch64");
  const dmgs = readdirSync(macDir).filter(name => name === `PanoOne_${version}_aarch64.dmg`);
  if (dmgs.length !== 1) throw new Error("Expected an Apple silicon PanoOne disk image");
  const builds = [
    ["windows-x86_64", [`PanoOne_${version}_x64-setup.exe`], windowsKey],
    ["darwin-aarch64", ["PanoOne.app.tar.gz", dmgs[0]], macKey],
  ];
  const checked = builds.map(([platform, files, publicKey]) => {
    const dir = join(root, platform);
    const manifestPath = join(dir, "manifest.json");
    if (!lstatSync(dir).isDirectory() || !lstatSync(manifestPath).isFile()) throw new Error("Unexpected artifact layout");
    const manifest = readJson(manifestPath);
    if (manifest.platform !== platform || manifest.version !== version || manifest.tag !== `v${version}`
        || manifest.gitDirty !== false || manifest.sourceCommit !== head
        || !/^[0-9a-f]{7,40}$/.test(manifest.commit) || !head.startsWith(manifest.commit)) {
      throw new Error(`Unexpected build identity for ${platform}`);
    }
    const records = files.map(file => {
      const path = join(dir, file);
      const record = manifest.artifacts.find(entry => entry.file === file);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size < 1_000_000 || stat.size !== record?.sizeBytes || sha256(readFileSync(path)) !== record.sha256) {
        throw new Error(`Candidate mismatch: ${file}`);
      }
      return record;
    });
    return { dir, manifestPath, manifest, publicKey, records };
  });
  const checksums = [];
  for (const { dir, manifestPath, manifest, publicKey, records } of checked) {
    const artifacts = [];
    for (const record of records) {
      const path = join(dir, record.file);
      execFileSync(process.execPath, [join(repo, "node_modules/@tauri-apps/cli/tauri.js"), "signer", "sign",
        "--private-key-path", keyPath, path], {
        cwd: repo,
        env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.PANOON_SIGNING_PRIVATE_KEY_PASSWORD ?? "" },
        stdio: ["ignore", "ignore", "inherit"],
      });
      const sig = readFileSync(path + ".sig");
      const data = readFileSync(path);
      if (sha256(data) !== record.sha256) throw new Error("Candidate changed while signing");
      const verified = verifyMinisign(data, Buffer.from(sig.toString().trim(), "base64").toString(), Buffer.from(publicKey, "base64").toString());
      console.log(`Verified ${record.file} with ${verified.fingerprint}`);
      artifacts.push(record, { file: record.file + ".sig", sizeBytes: sig.length, sha256: sha256(sig) });
    }
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, artifacts }, null, 2) + "\n");
    for (const { file, sha256: digest } of artifacts) checksums.push(`${digest}  ${file}`);
  }
  generateUpdater(root, { version, head, windowsKey, macKey });
  checksums.push(sha256(readFileSync(join(root, "latest.json"))) + "  latest.json");
  writeFileSync(join(root, "SHA256SUMS.txt"), checksums.join("\n") + "\n");
}

main();
