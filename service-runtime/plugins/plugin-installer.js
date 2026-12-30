// Installing community plugins (design §15.2, §16.2).
//
// An install has two steps. `request(source)` gets the package (a
// `.panoplugin` file, or the asset of a GitHub release), unpacks it into a
// staging directory, verifies it, and returns a pending install with its
// install warning. Nothing is installed until `accept(installId)`, which a
// person does: the Kernel API lets only principals with the `approve` scope
// accept, so an agent's request waits (§11.4). Accepting moves the package to
// `packages/<id>/<version>/` and records its SHA-256, the source and the
// publisher key in `installed.json`; the resolver checks every activation
// against that hash.
//
// Publisher signatures: a package may carry `plugin.json.minisig`, a minisign
// signature of plugin.json by the key in its `publisherKey`. Because
// plugin.json lists every file's hash, it covers the whole package. The key is
// trusted on first use and remembered per plugin ID; a later version signed by
// another key, or unsigned after being signed, gets a stronger warning.
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

import semver from "semver";

import { createCollectionNetwork } from "../network-proxy.js";
import { MinisignError, verifyMinisign } from "./minisign.js";
import { extractPanoplugin, PanopluginError } from "./panoplugin.js";
import { currentPlatform, MANIFEST_FILE, PluginPackageError, readPluginPackage, sha256File, SIGNATURE_FILE } from "./plugin-package.js";
import { compatibilityProblems } from "./resolver.js";
import { KERNEL_VERSION, PLUGIN_API_VERSION } from "./versions.js";

export const INSTALL_LIMITS = Object.freeze({ packageBytes: 512 * 1024 ** 2, pendingMs: 60 * 60_000 });
const USER_AGENT = "PanoOne-plugin-installer";
const RETRY_DELAYS = [350, 1000];
const TRANSIENT_STATUS = new Set([408, 500, 502, 503, 504]);

function networkError(error, host) {
  // A redirect may include a signed URL. Report only the host and a diagnostic code.
  const code = error?.cause?.code ?? error?.code;
  const diagnostic = typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : "";
  return new InstallError(`could not reach ${host}${diagnostic}`, "github_unreachable", 502);
}

const GITHUB_SOURCE = /^github:([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})(?:@([A-Za-z0-9._\/+-]{1,200}))?$/;

export class InstallError extends Error {
  constructor(message, code, status = 400, problems = undefined) {
    super(message);
    this.name = "InstallError";
    this.code = code;
    this.status = status;
    if (problems) this.problems = problems;
  }
}

/** The user's plugin directory: `PANOONE_PLUGINS_DIR`, or the platform default. */
export function defaultPluginsDir(env = process.env, platform = process.platform) {
  if (env.PANOONE_PLUGINS_DIR) return env.PANOONE_PLUGINS_DIR;
  if (platform === "win32") return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "PanoOne", "plugins");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "PanoOne", "plugins");
  return join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "panoone", "plugins");
}

/** `github:<owner>/<repo>[@<tag>]`, or an absolute path to a `.panoplugin` file. */
export function parseSource(source) {
  const text = String(source ?? "").trim();
  const github = GITHUB_SOURCE.exec(text);
  if (github) return { kind: "github", owner: github[1], repo: github[2], tag: github[3] ?? null };
  if (text.startsWith("github:")) throw new InstallError("a GitHub source is github:<owner>/<repo> or github:<owner>/<repo>@<tag>", "invalid_source");
  if (!text || !isAbsolute(text)) throw new InstallError("the source must be github:<owner>/<repo>[@<tag>] or an absolute path to a .panoplugin file", "invalid_source");
  return { kind: "file", path: text };
}

/** The permissions the install warning lists, with the high-risk ones marked (§15.3). */
export function permissionSummary(permissions = {}) {
  const items = [];
  const network = permissions.network;
  if (network?.mode === "gateway") items.push({ permission: "network.hosts", value: [...(network.hosts ?? [])], highRisk: false });
  if (network?.mode === "direct") items.push({ permission: "network.direct", value: [...(network.hosts ?? [])], highRisk: true });
  if (permissions.secrets?.inject?.length) items.push({ permission: "secrets.inject", value: [...permissions.secrets.inject], highRisk: false });
  if (permissions.secrets?.read?.length) items.push({ permission: "secrets.read", value: permissions.secrets.read.map((item) => ({ ...item })), highRisk: true });
  items.push({ permission: "filesystem", value: permissions.filesystem ?? "scoped", highRisk: permissions.filesystem === "read-any" });
  if (permissions.exec?.native) items.push({ permission: "exec.native", value: true, highRisk: true });
  return items;
}

const itemKey = (value) => (typeof value === "object" ? JSON.stringify(value) : String(value));

/** What a new version adds or widens compared with an installed one. */
export function permissionChanges(before, after) {
  const previous = new Map(before.map((item) => [item.permission, item]));
  const changes = [];
  for (const item of after) {
    const old = previous.get(item.permission);
    if (item.permission === "filesystem") {
      if (item.value !== (old?.value ?? "scoped")) changes.push({ permission: "filesystem", from: old?.value ?? "scoped", to: item.value });
    } else if (!old) {
      changes.push({ permission: item.permission, added: Array.isArray(item.value) ? item.value : [item.value] });
    } else if (Array.isArray(item.value)) {
      const known = new Set(old.value.map(itemKey));
      const added = item.value.filter((value) => !known.has(itemKey(value)));
      if (added.length) changes.push({ permission: item.permission, added });
    }
  }
  return changes;
}

function parseChecksum(text) {
  const match = /^\s*([0-9a-fA-F]{64})\b/.exec(String(text));
  if (!match) throw new InstallError("the .sha256 file does not start with a SHA-256", "checksum_invalid", 502);
  return match[1].toLowerCase();
}

export class PluginInstaller extends EventEmitter {
  #dir;
  #options;
  #fetch;
  #now;
  #pending = new Map();
  #registry = { version: 1, plugins: {}, publisherKeys: {}, disabled: {}, removedBundled: {} };
  #ready = null;
  #saving = Promise.resolve();

  /**
   * @param options.dir The plugin directory (`defaultPluginsDir()`).
   * @param options.kernelVersion, options.pluginApiVersion, options.platform What packages must fit.
   * @param options.githubApi The GitHub API origin (tests use a fixture server).
   * @param options.allowHttp Accept http URLs (tests only).
   */
  constructor({ dir, kernelVersion = KERNEL_VERSION, pluginApiVersion = PLUGIN_API_VERSION, platform = currentPlatform(), githubApi = "https://api.github.com", allowHttp = false, fetch, now = Date.now, limits = {} }) {
    super();
    this.#dir = dir;
    this.#options = { kernelVersion, pluginApiVersion, platform, githubApi: githubApi.replace(/\/+$/, ""), allowHttp, limits: { ...INSTALL_LIMITS, ...limits } };
    this.#fetch = fetch;
    this.#now = now;
  }

  get dir() {
    return this.#dir;
  }

  packageDir(id, version) {
    return join(this.#dir, "packages", id, version);
  }

  /** Installed plugin versions, from installed.json. `disabled` is per plugin, so every version of it carries the same value. */
  async list() {
    await this.#init();
    return Object.entries(this.#registry.plugins).flatMap(([id, versions]) =>
      Object.entries(versions).map(([version, record]) => ({ id, version, ...structuredClone(record), disabled: this.#registry.disabled[id] === true })),
    ).sort((a, b) => a.id.localeCompare(b.id) || semver.compare(a.version, b.version));
  }

  async bundledState() {
    await this.#init();
    return {
      disabled: new Set(Object.keys(this.#registry.disabled).filter((id) => this.#registry.disabled[id] === true)),
      removed: new Set(Object.keys(this.#registry.removedBundled).filter((id) => this.#registry.removedBundled[id] === true)),
    };
  }

  /**
   * Records that an installed plugin is disabled or enabled again. It is kept
   * per plugin, across versions and restarts; the plugin service reads it into
   * the profile (design §7.5).
   */
  async setDisabled(id, disabled, { bundled = false } = {}) {
    await this.#init();
    if (!bundled && !Object.hasOwn(this.#registry.plugins, id)) throw new InstallError(`${id} is not installed`, "not_installed", 404);
    if (disabled) this.#registry.disabled[id] = true;
    else delete this.#registry.disabled[id];
    await this.#save();
    this.emit("install", { type: disabled ? "plugin.disabled" : "plugin.enabled", plugin: { id } });
    return { id, disabled: Boolean(disabled) };
  }

  /** `Map<"id@version", sha256>` for the resolver. */
  async pinnedHashes() {
    return new Map((await this.list()).map((record) => [`${record.id}@${record.version}`, record.packageHash]));
  }

  /** Every installed package, verified (`readPluginPackage` results); problems are reported, not thrown. */
  async packages() {
    const packages = [];
    const problems = [];
    for (const record of await this.list()) {
      try {
        packages.push(await readPluginPackage(this.packageDir(record.id, record.version)));
      } catch (error) {
        problems.push({ id: record.id, version: record.version, code: "plugin_modified", detail: error.message });
      }
    }
    return { packages, problems };
  }

  async pendingInstalls({ state } = {}) {
    await this.#init();
    for (const install of this.#pending.values()) this.#expire(install);
    return [...this.#pending.values()].filter((install) => !state || install.state === state).map((install) => this.#view(install));
  }

  async get(installId) {
    await this.#init();
    const install = this.#pending.get(installId);
    if (!install) return null;
    this.#expire(install);
    return this.#view(install);
  }

  /**
   * Prepares an install and returns it pending, with its warning.
   * @param origin `{ kind, label }` of the principal that asked.
   */
  async request(source, origin = { kind: "unknown", label: "unknown" }, { proxyUrl } = {}) {
    await this.#init();
    const parsed = parseSource(source);
    const id = randomUUID();
    const staging = join(this.#dir, "staging", id);
    await mkdir(staging, { recursive: true });
    try {
      const fetched = parsed.kind === "github" ? await this.#fromGithub(parsed, staging, proxyUrl) : await this.#fromFile(parsed);
      const archiveHash = await sha256File(fetched.file);
      if (fetched.expectedHash && fetched.expectedHash !== archiveHash) {
        throw new InstallError(`the package's SHA-256 is ${archiveHash}, but its .sha256 file says ${fetched.expectedHash}`, "checksum_mismatch", 422);
      }
      const packageDir = join(staging, "package");
      try {
        await extractPanoplugin(fetched.file, packageDir, { maxBytes: this.#options.limits.packageBytes });
      } catch (error) {
        if (error instanceof PanopluginError) throw new InstallError(`the package cannot be unpacked: ${error.message}`, "package_invalid", 422, [{ code: error.code, path: error.path }]);
        throw error;
      }
      let pkg;
      try {
        pkg = await readPluginPackage(packageDir);
      } catch (error) {
        if (error instanceof PluginPackageError) throw new InstallError(error.message, "package_invalid", 422, error.problems);
        throw error;
      }
      const { manifest } = pkg;
      if (fetched.assetName && !fetched.assetName.startsWith(`${manifest.id}-${manifest.version}-`)) {
        throw new InstallError(`the release asset ${fetched.assetName} holds ${manifest.id} ${manifest.version}`, "asset_mismatch", 422);
      }
      const incompatible = compatibilityProblems(manifest, this.#options);
      if (incompatible.length) throw new InstallError(`${manifest.id} ${manifest.version} does not fit this PanoOne`, "incompatible", 422, incompatible);
      const signature = await this.#verifySignature(pkg);
      const installed = this.#registry.plugins[manifest.id]?.[manifest.version];
      if (installed) {
        const same = installed.packageHash === pkg.packageHash;
        throw new InstallError(
          same ? `${manifest.id} ${manifest.version} is already installed` : `${manifest.id} ${manifest.version} is installed with different contents; uninstall it first`,
          same ? "already_installed" : "version_conflict",
          409,
        );
      }
      const now = this.#now();
      const install = {
        id,
        state: "pending",
        staging,
        plugin: { id: manifest.id, version: manifest.version, displayName: manifest.displayName, publisher: manifest.publisher },
        packageHash: pkg.packageHash,
        archiveHash,
        source: fetched.source,
        signature,
        origin: { kind: String(origin.kind ?? "unknown"), label: String(origin.label ?? origin.kind ?? "unknown").slice(0, 200) },
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + this.#options.limits.pendingMs).toISOString(),
        warning: this.#warning(manifest, fetched.source, pkg.packageHash, signature),
      };
      this.#pending.set(id, install);
      this.emit("install", { type: "install.requested", install: this.#view(install) });
      return this.#view(install);
    } catch (error) {
      await rm(staging, { recursive: true, force: true, maxRetries: 3 });
      throw error;
    }
  }

  /** Installs a pending install. Only call it for a person who accepted the warning. */
  async accept(installId, { decidedBy = "unknown" } = {}) {
    const install = await this.#pendingInstall(installId);
    install.state = "installing";
    try {
      const target = this.packageDir(install.plugin.id, install.plugin.version);
      if (await stat(target).then(() => true, () => false)) {
        throw new InstallError(`${install.plugin.id} ${install.plugin.version} was installed meanwhile`, "version_conflict", 409);
      }
      const staged = join(install.staging, "package");
      const pkg = await readPluginPackage(staged).catch((error) => {
        throw new InstallError(`the staged package changed: ${error.message}`, "staging_modified", 409);
      });
      if (pkg.packageHash !== install.packageHash) throw new InstallError("the staged package changed after its warning was shown", "staging_modified", 409);
      await mkdir(dirname(target), { recursive: true });
      await rename(staged, target);
      const { id, version } = install.plugin;
      const record = {
        packageHash: install.packageHash,
        archiveHash: install.archiveHash,
        source: install.source,
        publisherKey: install.signature?.fingerprint ?? null,
        // Kept so an update's warning can show what it adds (§15.3).
        permissions: install.warning.permissions,
        installedAt: new Date(this.#now()).toISOString(),
        acceptedBy: decidedBy,
      };
      this.#registry.plugins[id] = { ...this.#registry.plugins[id], [version]: record };
      if (install.signature) this.#registry.publisherKeys[id] = { fingerprint: install.signature.fingerprint, publicKey: install.signature.publicKey, version };
      await this.#save();
      Object.assign(install, { state: "installed", decidedBy, decidedAt: record.installedAt });
      return this.#view(install);
    } catch (error) {
      Object.assign(install, { state: "failed", error: { code: error.code ?? "install_failed", message: error.message } });
      throw error;
    } finally {
      await rm(install.staging, { recursive: true, force: true, maxRetries: 3 });
      this.emit("install", { type: "install.resolved", install: this.#view(install) });
    }
  }

  async reject(installId, { decidedBy = "unknown" } = {}) {
    const install = await this.#pendingInstall(installId);
    Object.assign(install, { state: "rejected", decidedBy, decidedAt: new Date(this.#now()).toISOString() });
    await rm(install.staging, { recursive: true, force: true, maxRetries: 3 });
    this.emit("install", { type: "install.resolved", install: this.#view(install) });
    return this.#view(install);
  }

  /** Removes one version, or every version of a plugin. The remembered publisher key stays. */
  async uninstall(id, version = null, { bundledVersion = null } = {}) {
    await this.#init();
    const versions = Object.hasOwn(this.#registry.plugins, id) ? this.#registry.plugins[id] : {};
    const removing = version ? Object.keys(versions).filter((each) => each === version) : Object.keys(versions);
    const removeBundled = bundledVersion !== null && (!version || version === bundledVersion && removing.length === 0);
    if (!removing.length && !removeBundled) {
      throw new InstallError(`${id}${version ? ` ${version}` : ""} is not installed`, "not_installed", 404);
    }
    for (const each of removing) {
      await rm(this.packageDir(id, each), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      delete versions[each];
    }
    if (!Object.keys(versions).length) {
      delete this.#registry.plugins[id];
      delete this.#registry.disabled[id];
    }
    if (removeBundled) this.#registry.removedBundled[id] = true;
    await this.#save();
    const removed = [...new Set(removeBundled ? [...removing, bundledVersion] : removing)];
    this.emit("install", { type: "plugin.uninstalled", plugin: { id, versions: removed } });
    return { id, removed };
  }

  async #init() {
    this.#ready ??= (async () => {
      await mkdir(this.#dir, { recursive: true });
      // Pending installs do not survive a restart.
      await rm(join(this.#dir, "staging"), { recursive: true, force: true, maxRetries: 3 });
      const text = await readFile(join(this.#dir, "installed.json"), "utf8").catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (text) {
        const registry = JSON.parse(text);
        if (registry.version !== 1) throw new InstallError(`installed.json has version ${registry.version}`, "registry_version", 500);
        this.#registry = { version: 1, plugins: registry.plugins ?? {}, publisherKeys: registry.publisherKeys ?? {},
          disabled: registry.disabled ?? {}, removedBundled: registry.removedBundled ?? {} };
      }
    })();
    return this.#ready;
  }

  async #save() {
    const write = async () => {
      const file = join(this.#dir, "installed.json");
      await writeFile(`${file}.tmp`, `${JSON.stringify(this.#registry, null, 2)}\n`);
      await rename(`${file}.tmp`, file);
    };
    this.#saving = this.#saving.then(write, write);
    return this.#saving;
  }

  async #pendingInstall(installId) {
    await this.#init();
    const install = this.#pending.get(installId);
    if (!install) throw new InstallError(`no install ${installId}`, "not_found", 404);
    this.#expire(install);
    if (install.state !== "pending") throw new InstallError(`install ${installId} is ${install.state}`, "not_pending", 409);
    return install;
  }

  #expire(install) {
    if (install.state === "pending" && Date.parse(install.expiresAt) <= this.#now()) {
      install.state = "expired";
      rm(install.staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      this.emit("install", { type: "install.resolved", install: this.#view(install) });
    }
  }

  #view({ staging, ...install }) {
    const view = structuredClone(install);
    view.status = install.state === "pending" ? "confirmation_required" : install.state;
    view.summary = `Install ${install.plugin.id} ${install.plugin.version} from ${install.source.kind === "github" ? `github:${install.source.repository}@${install.source.tag}` : install.source.path}`;
    return view;
  }

  async #verifySignature(pkg) {
    const { manifest, dir } = pkg;
    if (!pkg.signed && !manifest.publisherKey) return null;
    if (!manifest.publisherKey) throw new InstallError(`${SIGNATURE_FILE} is present, but plugin.json has no publisherKey to check it with`, "signature_key_missing", 422);
    if (!pkg.signed) throw new InstallError(`plugin.json declares a publisherKey, but ${SIGNATURE_FILE} is missing`, "signature_missing", 422);
    try {
      const [message, signature] = await Promise.all([readFile(join(dir, MANIFEST_FILE)), readFile(join(dir, SIGNATURE_FILE), "utf8")]);
      const result = verifyMinisign(message, signature, manifest.publisherKey);
      return { fingerprint: result.fingerprint, publicKey: manifest.publisherKey, trustedComment: result.trustedComment };
    } catch (error) {
      if (error instanceof MinisignError) throw new InstallError(`the publisher signature does not verify: ${error.message}`, "signature_invalid", 422);
      throw error;
    }
  }

  #warning(manifest, source, packageHash, signature) {
    const permissions = permissionSummary(manifest.permissions);
    const installed = Object.keys(this.#registry.plugins[manifest.id] ?? {}).sort(semver.rcompare)[0] ?? null;
    const remembered = this.#registry.publisherKeys[manifest.id] ?? null;
    const notices = [{ code: "not_reviewed", message: "PanoOne has not reviewed this plugin. Install it only if you trust its publisher." }];
    const high = permissions.filter((item) => item.highRisk).map((item) => item.permission);
    if (high.length) notices.push({ code: "high_risk", permissions: high, message: `High-risk permissions: ${high.join(", ")}.` });
    let update = null;
    if (installed) {
      const previous = this.#registry.plugins[manifest.id][installed];
      update = { from: installed, direction: semver.gt(manifest.version, installed) ? "upgrade" : "downgrade", permissionChanges: [] };
      const previousManifest = previous.permissions ?? null;
      if (previousManifest) update.permissionChanges = permissionChanges(previousManifest, permissions);
      if (update.permissionChanges.length) notices.push({ code: "permissions_added", message: `This version adds or widens permissions: ${update.permissionChanges.map((change) => change.permission).join(", ")}.` });
    }
    let level = "standard";
    if (remembered && signature && remembered.fingerprint !== signature.fingerprint) {
      level = "strong";
      notices.push({ code: "key_changed", from: remembered.fingerprint, to: signature.fingerprint, message: `This version is signed by key ${signature.fingerprint}, but version ${remembered.version} was signed by ${remembered.fingerprint}.` });
    } else if (remembered && !signature) {
      level = "strong";
      notices.push({ code: "signature_removed", from: remembered.fingerprint, message: `This version is not signed, but version ${remembered.version} was signed by ${remembered.fingerprint}.` });
    } else if (!signature) {
      notices.push({ code: "unsigned", message: "The package has no publisher signature." });
    }
    return {
      level,
      plugin: { id: manifest.id, version: manifest.version, displayName: manifest.displayName, publisher: manifest.publisher, license: manifest.license },
      source,
      packageHash,
      permissions,
      terms: (manifest.contributes?.sources ?? []).map((item) => ({ namespace: item.namespace, url: item.terms?.url ?? null, attribution: item.terms?.attribution ?? null })),
      publisherKey: signature ? { fingerprint: signature.fingerprint, known: remembered?.fingerprint === signature.fingerprint } : null,
      reviewed: false,
      update,
      notices,
    };
  }

  async #fromFile({ path }) {
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) throw new InstallError(`${path} is not a file`, "source_missing", 404);
    if (info.size > this.#options.limits.packageBytes) throw new InstallError(`${path} is larger than ${this.#options.limits.packageBytes} bytes`, "too_large", 413);
    const checksum = await readFile(`${path}.sha256`, "utf8").catch(() => null);
    return {
      file: path,
      expectedHash: checksum === null ? null : parseChecksum(checksum),
      source: { kind: "file", path, checksumFile: checksum !== null },
    };
  }

  async #fromGithub(parsed, staging, proxyUrl) {
    // Scope network settings to this install, even when two clients download concurrently.
    let network;
    try {
      if (!this.#fetch) network = createCollectionNetwork(proxyUrl);
    } catch {
      throw new InstallError("Invalid network proxy configuration", "invalid_proxy", 400);
    }
    try {
      return await this.#release(this.#fetch ?? network.fetch, parsed, staging);
    } finally {
      await network?.destroy();
    }
  }

  async #release(fetch, { owner, repo, tag }, staging) {
    const releases = `${this.#options.githubApi}/repos/${owner}/${repo}/releases`;
    const url = `${releases}/${tag ? `tags/${encodeURIComponent(tag)}` : "latest"}`;
    const metadata = await this.#read(fetch, url, {
      accept: "application/vnd.github+json",
      consume: response => this.#text(response, 1024 * 1024),
    });
    let release;
    try {
      release = JSON.parse(metadata);
    } catch {
      throw new InstallError("GitHub did not return release metadata", "github_failed", 502);
    }
    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const named = (suffix) => assets.filter((asset) => typeof asset?.name === "string" && asset.name.endsWith(suffix));
    let candidates = named(`-${this.#options.platform}.panoplugin`);
    if (!candidates.length) candidates = named("-any.panoplugin");
    if (!candidates.length) throw new InstallError(`${owner}/${repo} ${release?.tag_name ?? tag ?? "latest"} has no .panoplugin for ${this.#options.platform} or any platform`, "asset_missing", 404);
    if (candidates.length > 1) throw new InstallError(`${owner}/${repo} ${release.tag_name} has several packages for ${this.#options.platform}: ${candidates.map((asset) => asset.name).join(", ")}`, "asset_ambiguous", 422);
    const [asset] = candidates;
    const checksumAsset = assets.find((other) => other?.name === `${asset.name}.sha256`);
    if (!checksumAsset) throw new InstallError(`${asset.name} has no ${asset.name}.sha256 in the release`, "checksum_missing", 422);
    const file = join(staging, "package.panoplugin");
    // Use the same release asset via GitHub's binary API if the regular download route fails.
    const apiUrl = item => Number.isSafeInteger(item.id) && item.id > 0 ? `${releases}/assets/${item.id}` : undefined;
    await this.#read(fetch, asset.browser_download_url, {
      alternate: apiUrl(asset), timeoutMs: 10 * 60_000,
      consume: response => this.#download(response, file),
    });
    const expectedHash = parseChecksum(await this.#read(fetch, checksumAsset.browser_download_url, {
      alternate: apiUrl(checksumAsset), consume: response => this.#text(response, 4096),
    }));
    return {
      file,
      expectedHash,
      assetName: asset.name,
      source: {
        kind: "github",
        repository: `${owner}/${repo}`,
        url: `https://github.com/${owner}/${repo}`,
        tag: String(release.tag_name ?? tag ?? ""),
        releaseDate: release.published_at ?? null,
        releaseUrl: release.html_url ?? null,
        asset: asset.name,
      },
    };
  }

  #checkUrl(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new InstallError("Invalid GitHub download URL", "github_failed", 502);
    }
    if (parsed.protocol !== "https:" && !(this.#options.allowHttp && parsed.protocol === "http:")) {
      throw new InstallError("GitHub downloads require HTTPS", "insecure_url", 502);
    }
    return parsed.href;
  }

  // Retry individual GETs, including interrupted bodies, within the original deadline.
  // Never repeat installation, approval, or package verification.
  async #read(fetch, url, { alternate, accept = "application/octet-stream", timeoutMs = 60_000, consume }) {
    const signal = AbortSignal.timeout(timeoutMs);
    for (let attempt = 0; ; attempt++) {
      const target = this.#checkUrl(attempt === 1 && alternate ? alternate : url);
      const host = new URL(target).host;
      let response;
      try {
        signal.throwIfAborted();
        response = await fetch(target, {
          headers: { "user-agent": USER_AGENT, accept, "x-github-api-version": "2022-11-28" },
          redirect: "follow", signal,
        });
        if (response.url) this.#checkUrl(response.url);
        if (response.ok) {
          if (!response.body) throw new InstallError(`${host} returned an empty response`, "github_failed", 502);
          return await consume(response);
        }
        if (response.status === 404) throw new InstallError(`${host} release or asset not found`, "release_not_found", 404);
        if (response.status === 403 || response.status === 429) {
          throw new InstallError(`${host} answered ${response.status}`, "github_rate_limited", 502);
        }
        if (!TRANSIENT_STATUS.has(response.status) || attempt >= RETRY_DELAYS.length) {
          throw new InstallError(`${host} answered ${response.status}`, "github_failed", 502);
        }
      } catch (error) {
        if (error instanceof InstallError) throw error;
        // Preserve local filesystem errors. Only transport failures warrant a new download.
        if (response && (error?.path || error?.syscall === "write")) throw error;
        const code = error?.cause?.code ?? error?.code;
        if (signal.aborted || attempt >= RETRY_DELAYS.length || /CERT|TLS|SSL|INVALID_URL/.test(code ?? "")) {
          throw networkError(error, host);
        }
      } finally {
        if (response?.body && !response.bodyUsed) await response.body.cancel().catch(() => {});
      }
      await delay(RETRY_DELAYS[attempt], undefined, { signal }).catch(error => { throw networkError(error, host); });
    }
  }

  async #text(response, limit) {
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw new InstallError(`GitHub response exceeds ${limit} bytes`, "too_large", 502);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  async #download(response, file) {
    const limit = this.#options.limits.packageBytes;
    if (Number(response.headers.get("content-length")) > limit) throw new InstallError(`the package is larger than ${limit} bytes`, "too_large", 413);
    let size = 0;
    const counter = new Transform({
      transform(chunk, _encoding, done) {
        size += chunk.length;
        if (size > limit) return done(new InstallError(`the package is larger than ${limit} bytes`, "too_large", 413));
        return done(null, chunk);
      },
    });
    const input = Readable.fromWeb(response.body);
    try {
      await pipeline(input, counter, createWriteStream(file, { flags: "wx" }));
    } catch (error) {
      // Never append a second response to an interrupted archive.
      if (error?.code !== "EEXIST") await rm(file, { force: true });
      throw error;
    }
  }
}

/** The SHA-256 of a byte buffer (tests and the packaging script). */
export const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");
