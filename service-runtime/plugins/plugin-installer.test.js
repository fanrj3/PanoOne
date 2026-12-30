// Installing community plugins from files and GitHub releases (design §15.2, §16.2).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildPackage, createSigner } from "../../scripts/fixtures/plugins/install-fixtures.mjs";
import { parseSource, PluginInstaller } from "./plugin-installer.js";
import { currentPlatform, sha256 } from "./plugin-package.js";

const temp = (t, prefix = "panoone-install-") => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const code = (expected) => (error) => {
  assert.equal(error.code, expected, error.message);
  return true;
};
const ORIGIN = { kind: "cli", label: "panoone-tui" };

test("sources are github:<owner>/<repo>[@tag] or an absolute file path", () => {
  assert.deepEqual(parseSource("github:some-owner/plugin.repo"), { kind: "github", owner: "some-owner", repo: "plugin.repo", tag: null });
  assert.deepEqual(parseSource("github:o/r@v1.2.0"), { kind: "github", owner: "o", repo: "r", tag: "v1.2.0" });
  assert.equal(parseSource(join(tmpdir(), "x.panoplugin")).kind, "file");
  for (const bad of ["github:o", "github:o/r/extra", "github:../r", "relative.panoplugin", ""]) assert.throws(() => parseSource(bad), code("invalid_source"));
});

test("a file install waits for acceptance, then is installed, pinned and listed", async (t) => {
  const root = temp(t);
  const { file, packageHash } = await buildPackage(root, { checksum: true });
  const installer = new PluginInstaller({ dir: join(root, "plugins") });
  const events = [];
  installer.on("install", (event) => events.push(event.type));

  const pending = await installer.request(file, ORIGIN);
  assert.equal(pending.status, "confirmation_required");
  assert.deepEqual(pending.plugin, { id: "test.fake-source", version: "0.1.0", displayName: pending.plugin.displayName, publisher: "test" });
  assert.equal(pending.warning.level, "standard");
  assert.equal(pending.warning.reviewed, false);
  assert.deepEqual(pending.warning.notices.map((notice) => notice.code), ["not_reviewed", "unsigned"]);
  assert.deepEqual(pending.warning.permissions.map((item) => [item.permission, item.highRisk]), [["network.hosts", false], ["secrets.inject", false], ["filesystem", false]]);
  assert.deepEqual(pending.source, { kind: "file", path: file, checksumFile: true });
  assert.equal(pending.staging, undefined);
  assert.deepEqual(await installer.list(), []);

  const installed = await installer.accept(pending.id, { decidedBy: "cli" });
  assert.equal(installed.state, "installed");
  assert.ok(existsSync(join(root, "plugins", "packages", "test.fake-source", "0.1.0", "plugin.json")));
  assert.deepEqual((await installer.list()).map((record) => [record.id, record.version, record.packageHash]), [["test.fake-source", "0.1.0", packageHash]]);
  assert.deepEqual([...(await installer.pinnedHashes())], [["test.fake-source@0.1.0", packageHash]]);
  assert.equal((await installer.packages()).packages[0].packageHash, packageHash);
  assert.deepEqual(events, ["install.requested", "install.resolved"]);
  await assert.rejects(installer.accept(pending.id), code("not_pending"));
  await assert.rejects(installer.request(file, ORIGIN), code("already_installed"));

  // installed.json survives a restart; leftover staging does not.
  const restarted = new PluginInstaller({ dir: join(root, "plugins") });
  assert.equal((await restarted.list()).length, 1);
});

test("a rejected or expired install leaves nothing behind", async (t) => {
  const root = temp(t);
  const { file } = await buildPackage(root);
  let now = Date.parse("2026-11-20T00:00:00Z");
  const installer = new PluginInstaller({ dir: join(root, "plugins"), now: () => now });
  const rejected = await installer.request(file, ORIGIN);
  assert.equal((await installer.reject(rejected.id, { decidedBy: "desktop" })).state, "rejected");
  assert.ok(!existsSync(join(root, "plugins", "staging", rejected.id)));
  const expiring = await installer.request(file, ORIGIN);
  now += 61 * 60_000;
  assert.equal((await installer.get(expiring.id)).state, "expired");
  await assert.rejects(installer.accept(expiring.id), code("not_pending"));
  assert.deepEqual(await installer.list(), []);
});

test("bad packages are refused before any warning is shown", async (t) => {
  const root = temp(t);
  const plugins = join(root, "plugins");
  const installer = new PluginInstaller({ dir: plugins });
  const wrongSum = await buildPackage(root, { name: "sum.panoplugin", checksum: "0".repeat(64) });
  await assert.rejects(installer.request(wrongSum.file, ORIGIN), code("checksum_mismatch"));
  const extra = await buildPackage(root, { name: "extra.panoplugin", afterSign: (dir) => writeFileSync(join(dir, "payload.js"), "evil()") });
  await assert.rejects(installer.request(extra.file, ORIGIN), (error) => {
    assert.equal(error.code, "package_invalid");
    assert.deepEqual(error.problems.map((problem) => problem.code), ["file_undeclared"]);
    return true;
  });
  const future = await buildPackage(root, { name: "future.panoplugin", manifest: (m) => { m.engines.panoone = ">=9.0.0"; } });
  await assert.rejects(installer.request(future.file, ORIGIN), code("incompatible"));
  await assert.rejects(installer.request(join(root, "missing.panoplugin"), ORIGIN), code("source_missing"));
  writeFileSync(join(root, "junk.panoplugin"), "junk");
  await assert.rejects(installer.request(join(root, "junk.panoplugin"), ORIGIN), code("package_invalid"));
  assert.deepEqual(readdirSync(join(plugins, "staging")), []);
});

test("publisher keys are verified, remembered per plugin, and a change gets a stronger warning", async (t) => {
  const root = temp(t);
  const installer = new PluginInstaller({ dir: join(root, "plugins") });
  const signer = createSigner();
  const first = await buildPackage(root, { signer });
  const pending = await installer.request(first.file, ORIGIN);
  assert.deepEqual(pending.warning.publisherKey, { fingerprint: signer.fingerprint, known: false });
  assert.equal(pending.warning.level, "standard");
  await installer.accept(pending.id);

  const sameKey = await buildPackage(root, { signer, manifest: (m) => { m.version = "0.2.0"; m.permissions.network.hosts.push("api2.fake.test"); m.permissions.filesystem = "read-any"; } });
  const update = await installer.request(sameKey.file, ORIGIN);
  assert.deepEqual(update.warning.publisherKey, { fingerprint: signer.fingerprint, known: true });
  assert.deepEqual(update.warning.update.permissionChanges, [{ permission: "network.hosts", added: ["api2.fake.test"] }, { permission: "filesystem", from: "scoped", to: "read-any" }]);
  assert.deepEqual(update.warning.notices.map((notice) => notice.code), ["not_reviewed", "high_risk", "permissions_added"]);
  await installer.reject(update.id);

  const otherKey = await buildPackage(root, { signer: createSigner(), manifest: (m) => { m.version = "0.3.0"; } });
  const changed = await installer.request(otherKey.file, ORIGIN);
  assert.equal(changed.warning.level, "strong");
  assert.ok(changed.warning.notices.some((notice) => notice.code === "key_changed" && notice.from === signer.fingerprint));
  const unsigned = await buildPackage(root, { manifest: (m) => { m.version = "0.4.0"; } });
  const stripped = await installer.request(unsigned.file, ORIGIN);
  assert.equal(stripped.warning.level, "strong");
  assert.ok(stripped.warning.notices.some((notice) => notice.code === "signature_removed"));

  const tampered = await buildPackage(root, { signer, name: "tampered.panoplugin", manifest: (m) => { m.version = "0.5.0"; }, afterSign: async (dir) => {
    const path = join(dir, "plugin.json");
    writeFileSync(path, readFileSync(path, "utf8").replace('"0.5.0"', '"0.5.1"'));
  } });
  await assert.rejects(installer.request(tampered.file, ORIGIN), code("signature_invalid"));
  const keyOnly = await buildPackage(root, { name: "key-only.panoplugin", manifest: (m) => { m.version = "0.6.0"; m.publisherKey = signer.publicKey; } });
  await assert.rejects(installer.request(keyOnly.file, ORIGIN), code("signature_missing"));
});

test("a staged package changed after its warning was shown is not installed", async (t) => {
  const root = temp(t);
  const { file } = await buildPackage(root);
  const plugins = join(root, "plugins");
  const installer = new PluginInstaller({ dir: plugins });
  const pending = await installer.request(file, ORIGIN);
  const staged = join(plugins, "staging", pending.id, "package", "main.mjs");
  writeFileSync(staged, `${readFileSync(staged, "utf8")}\n// changed`);
  await assert.rejects(installer.accept(pending.id), code("staging_modified"));
  assert.deepEqual(await installer.list(), []);
});

test("uninstalling removes versions and keeps the remembered publisher key", async (t) => {
  const root = temp(t);
  const plugins = join(root, "plugins");
  const installer = new PluginInstaller({ dir: plugins });
  const signer = createSigner();
  for (const version of ["0.1.0", "0.2.0"]) {
    const { file } = await buildPackage(root, { signer, manifest: (m) => { m.version = version; } });
    await installer.accept((await installer.request(file, ORIGIN)).id);
  }
  assert.deepEqual(await installer.uninstall("test.fake-source", "0.1.0"), { id: "test.fake-source", removed: ["0.1.0"] });
  assert.ok(!existsSync(join(plugins, "packages", "test.fake-source", "0.1.0")));
  assert.deepEqual((await installer.list()).map((record) => record.version), ["0.2.0"]);
  await installer.uninstall("test.fake-source");
  assert.deepEqual(await installer.list(), []);
  await assert.rejects(installer.uninstall("test.fake-source"), code("not_installed"));
  const registry = JSON.parse(readFileSync(join(plugins, "installed.json"), "utf8"));
  assert.equal(registry.publisherKeys["test.fake-source"].fingerprint, signer.fingerprint);
});

/** A GitHub API stand-in: releases by tag, with assets served by the same server. */
async function githubFixture(t, releases) {
  const files = new Map();
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const release = /^\/repos\/owner\/repo\/releases\/(?:latest|tags\/(.+))$/.exec(url.pathname);
    if (release) {
      const tag = release[1] ? decodeURIComponent(release[1]) : Object.keys(releases).at(-1);
      const body = releases[tag];
      if (!body) return response.writeHead(404).end("{}");
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ tag_name: tag, published_at: "2026-11-01T00:00:00Z", html_url: `https://github.com/owner/repo/releases/tag/${tag}`, assets: body.map(({ name }) => ({ name, browser_download_url: `${origin}/download/${tag}/${name}` })) }));
    }
    const download = /^\/download\/([^/]+)\/(.+)$/.exec(url.pathname);
    const asset = download && releases[download[1]]?.find((item) => item.name === decodeURIComponent(download[2]));
    if (!asset) return response.writeHead(404).end();
    response.writeHead(200, { "content-type": "application/octet-stream" });
    return response.end(asset.body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, files };
}

test("a GitHub install picks this platform's asset, checks its .sha256 and records the release", async (t) => {
  const root = temp(t);
  const platform = currentPlatform();
  const any = await buildPackage(root, { name: "test.fake-source-0.1.0-any.panoplugin" });
  const native = await buildPackage(root, { name: `test.fake-source-0.1.0-${platform}.panoplugin`, manifest: (m) => { m.platforms = [platform]; } });
  const asset = (path) => ({ name: path.split(/[\\/]/).at(-1), body: readFileSync(path) });
  const sum = (path, value = sha256(readFileSync(path))) => ({ name: `${path.split(/[\\/]/).at(-1)}.sha256`, body: `${value}  x\n` });
  const { origin } = await githubFixture(t, {
    "v0.0.9": [asset(any.file)],
    "v0.0.8": [asset(any.file), sum(any.file, "f".repeat(64))],
    "v0.1.0": [asset(any.file), sum(any.file), asset(native.file), sum(native.file)],
  });
  const installer = new PluginInstaller({ dir: join(root, "plugins"), githubApi: origin, allowHttp: true });
  const pending = await installer.request("github:owner/repo", ORIGIN);
  assert.equal(pending.source.asset, `test.fake-source-0.1.0-${platform}.panoplugin`);
  assert.deepEqual({ ...pending.source, asset: undefined }, { kind: "github", repository: "owner/repo", url: "https://github.com/owner/repo", tag: "v0.1.0", releaseDate: "2026-11-01T00:00:00Z", releaseUrl: "https://github.com/owner/repo/releases/tag/v0.1.0", asset: undefined });
  assert.equal(pending.packageHash, native.packageHash);
  await installer.reject(pending.id);

  await assert.rejects(installer.request("github:owner/repo@v0.0.9", ORIGIN), code("checksum_missing"));
  await assert.rejects(installer.request("github:owner/repo@v0.0.8", ORIGIN), code("checksum_mismatch"));
  await assert.rejects(installer.request("github:owner/repo@v9", ORIGIN), code("release_not_found"));
  const strict = new PluginInstaller({ dir: join(root, "strict"), githubApi: origin });
  await assert.rejects(strict.request("github:owner/repo", ORIGIN), code("insecure_url"));
});

test("a broken archive stream and an unavailable checksum recover via the same release's asset IDs", async (t) => {
  const root = temp(t);
  const name = "test.fake-source-0.1.0-any.panoplugin";
  const pkg = await buildPackage(root, { name });
  const bytes = readFileSync(pkg.file);
  const api = "https://api.github.com/repos/owner/repo/releases/";
  const download = "https://github.com/owner/repo/releases/download/v0.1.0/";
  const assets = [name, name + ".sha256"].map((file, i) => ({ id: i + 42, name: file, browser_download_url: download + file }));
  const calls = [];
  const installer = new PluginInstaller({
    dir: join(root, "plugins"),
    async fetch(url, { headers }) {
      calls.push(url);
      if (url === api + "latest") {
        if (calls.length === 1) return new Response("", { status: 503 });
        return Response.json({ tag_name: "v0.1.0", assets });
      }
      assert.equal(headers.accept, "application/octet-stream");
      if (url === download + name) {
        let sent = false;
        return new Response(new ReadableStream({
          pull(controller) {
            if (sent) return controller.error(new TypeError("terminated"));
            controller.enqueue(bytes.subarray(0, 100));
            sent = true;
          },
        }));
      }
      if (url === download + name + ".sha256") throw new TypeError("fetch failed");
      if (url === api + "assets/42") return new Response(bytes);
      if (url === api + "assets/43") return new Response(sha256(bytes));
      assert.fail("unexpected download");
    },
  });
  const install = await installer.request("github:owner/repo", ORIGIN);
  assert.deepEqual(calls, [api + "latest", api + "latest", download + name, api + "assets/42", download + name + ".sha256", api + "assets/43"]);
  assert.equal(install.packageHash, pkg.packageHash);
  assert.equal(install.status, "confirmation_required");
  assert.equal((await installer.pendingInstalls()).length, 1);
  assert.deepEqual(await installer.list(), []);
  await installer.reject(install.id);
});

test("GitHub connection attempts are bounded, diagnostics are safe and failed installs leave no files", async (t) => {
  const dir = join(temp(t), "plugins");
  let attempts = 0;
  const installer = new PluginInstaller({ dir, fetch: async () => {
    attempts++;
    throw new TypeError("private.example/?signed=secret", { cause: { code: "ECONNRESET" } });
  } });
  await assert.rejects(installer.request("github:owner/repo", ORIGIN), error => {
    assert.equal(error.code, "github_unreachable");
    assert.match(error.message, /api.github.com.*ECONNRESET/);
    assert.doesNotMatch(error.message, /secret/);
    return true;
  });
  assert.equal(attempts, 3);
  assert.deepEqual(readdirSync(join(dir, "staging")), []);
  assert.deepEqual(await installer.pendingInstalls(), []);
});

test("a permanent response, rate limit, TLS failure or size limit does not retry", async (t) => {
  const root = temp(t);
  for (const [expected, result] of [
    ["release_not_found", () => new Response("", { status: 404 })],
    ["github_rate_limited", () => new Response("", { status: 429 })],
    ["github_failed", () => new Response("not JSON")],
    ["too_large", () => new Response(Buffer.alloc(1024 * 1024 + 1))],
    ["github_unreachable", () => { throw new TypeError("fetch failed", { cause: { code: "CERT_HAS_EXPIRED" } }); }],
  ]) {
    let attempts = 0;
    const installer = new PluginInstaller({ dir: join(root, expected), fetch: async () => { attempts++; return result(); } });
    await assert.rejects(installer.request("github:owner/repo", ORIGIN), code(expected));
    assert.equal(attempts, 1);
  }
});

test("an invalid GitHub proxy fails closed without affecting offline installation", async (t) => {
  const root = temp(t);
  const { file } = await buildPackage(root);
  const installer = new PluginInstaller({ dir: join(root, "plugins") });
  const invalid = { proxyUrl: "not-a-proxy" };
  await assert.rejects(installer.request("github:owner/repo", ORIGIN, invalid), code("invalid_proxy"));
  const install = await installer.request(file, ORIGIN, invalid);
  assert.equal(install.source.kind, "file");
  await installer.reject(install.id);
});

test("a GitHub asset must hold the plugin and version its name says", async (t) => {
  const root = temp(t);
  const pkg = await buildPackage(root, { name: "test.other-9.9.9-any.panoplugin" });
  const { origin } = await githubFixture(t, {
    v1: [{ name: "test.other-9.9.9-any.panoplugin", body: readFileSync(pkg.file) }, { name: "test.other-9.9.9-any.panoplugin.sha256", body: sha256(readFileSync(pkg.file)) }],
  });
  const installer = new PluginInstaller({ dir: join(root, "plugins"), githubApi: origin, allowHttp: true });
  await assert.rejects(installer.request("github:owner/repo", ORIGIN), code("asset_mismatch"));
});
