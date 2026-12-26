import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSigner } from "../fixtures/plugins/install-fixtures.mjs";
import { generateUpdater } from "../release/github-updater.mjs";

const windows = "windows-x86_64";
const mac = "darwin-aarch64";
const exe = "PanoOne_1.2.3_x64-setup.exe";
const tar = "PanoOne.app.tar.gz";
const base64 = text => Buffer.from(text).toString("base64");

function release(t) {
  const root = mkdtempSync(join(tmpdir(), "panoone-updater-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const head = "0123456789abcdef".repeat(3).slice(0, 40);
  const keys = { [windows]: createSigner(), [mac]: createSigner() };
  const options = { version: "1.2.3", head, windowsKey: base64(keys[windows].publicKey), macKey: base64(keys[mac].publicKey) };
  function build(platform, overrides = {}) {
    const dir = join(root, platform);
    mkdirSync(dir, { recursive: true });
    const file = platform === windows ? exe : tar;
    const data = Buffer.from(platform);
    const signature = base64(keys[platform].sign(data));
    const artifacts = [[file, data], [file + ".sig", Buffer.from(signature)]].map(([file, bytes]) => {
      writeFileSync(join(dir, file), bytes);
      return { file, sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({
      platform, version: "1.2.3", tag: "v1.2.3", gitDirty: false,
      commit: head.slice(0, platform === windows ? 7 : 10), artifacts, ...overrides,
    }));
    return signature;
  }
  return { root, build, run: () => generateUpdater(root, options), options, latest: join(root, "latest.json") };
}

test("GitHub updater combines verified builds with different short SHA lengths and flat asset names", t => {
  const { build, run, latest } = release(t);
  const winSignature = build(windows);
  const macSignature = build(mac);
  run();
  const manifest = JSON.parse(readFileSync(latest, "utf8"));
  const base = "https://github.com/fanrj3/PanoOne/releases/download/v1.2.3/";
  assert.equal(manifest.version, "1.2.3");
  assert.deepEqual(manifest.platforms, {
    [windows]: { url: base + exe, signature: winSignature },
    [mac]: { url: base + tar, signature: macSignature },
  });
});

test("missing, mismatched or tampered builds cannot publish an incomplete feed", t => {
  const { root, build, run, latest, options } = release(t);
  build(windows);
  assert.throws(run, /exactly one macOS/);
  for (const change of [{ version: "1.2.2" }, { tag: "v1.2.4" }, { commit: "fffffff" }, { gitDirty: true }]) {
    build(mac, change);
    assert.throws(run, /Expected a clean/);
  }
  build(mac);
  writeFileSync(join(root, mac, tar), "modified");
  assert.throws(run, /does not match manifest/);
  build(mac);
  options.macKey = options.windowsKey;
  assert.throws(run, { code: "key_mismatch" });
  assert.equal(existsSync(latest), false);
});
