// The plugin host inside the Kernel Service (design §7.3–§7.5, §16.2).
//
// PluginService puts the parts in this folder together for the running
// service: the egress gateway, the plugin host and the plugin manager, fed by
// the installer's installed.json and the user's profile overlay. The Kernel
// API reads plugin states and tools from it, and asks it to enable, disable
// and uninstall plugins.
//
// Profile layers, in order (design §7.5):
//
//   installed  one entry per installed plugin: id `<plugin id with dots as
//              underscores>`, version `*` (the newest installed version that
//              resolves), disabled when a person disabled it
//   settings   <config dir>/plugin-settings.json, edited in Preferences
//   user       <config dir>/profiles/user.yml, which only the user edits
//
// Bundled plugins add a built-in layer first once the first-party plugins
// move out of the kernel (M4, M5). An entry the user overlay inserts for an
// installed plugin replaces the installed layer's entry for it. A user overlay
// that cannot be read or applied is left out, with a warning.
//
// Packages are read and verified once per installed version. Reloads keep the
// packages already read, so installing one plugin does not restart the others.
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Ajv2020 from "ajv/dist/2020.js";
import { writeFile } from "atomically";

import { pluginAcquisitionSettings, resolvedAcquisitionSettings } from "../distributed/acquisition-settings.js";
import { CheckpointRouter } from "./checkpoints.js";
import { ContributionRegistry } from "./contributions.js";
import { EgressGateway } from "./egress-gateway.js";
import { PluginHost } from "./plugin-host.js";
import { InstallError, permissionSummary } from "./plugin-installer.js";
import { PluginManager } from "./plugin-manager.js";
import { readPluginPackage } from "./plugin-package.js";
import { PluginCallError } from "./ppp-connection.js";
import { applyProfiles, parseProfile } from "./profiles.js";
import { KERNEL_VERSION } from "./versions.js";

/** The profile entry id of an installed plugin: its ID with dots as underscores (`acme.baidu` → `acme_baidu`). */
export function installedEntryId(pluginId) {
  const id = String(pluginId).replace(/[^A-Za-z0-9_-]/g, "_");
  return (/^[a-z]/.test(id) ? id : `p_${id}`).slice(0, 64);
}

/** The user's profile overlay (design §7.5). */
export function userProfilePath(configDir) {
  return join(configDir, "profiles", "user.yml");
}

/** How `/v2/plugins/{id}/disable` treats running calls: let them finish, or cancel them. */
export const DRAIN_MODES = Object.freeze(["finish", "pause"]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export class PluginService extends EventEmitter {
  #installer;
  #configDir;
  #log;
  #env;
  #registry = new ContributionRegistry();
  #checkpoints = new CheckpointRouter();
  #gateway;
  #gatewayStarted = null;
  #host;
  #manager;
  #pinned = new Map();
  #loaded = new Map();
  #settingsValidators = new WeakMap();
  #packageProblems = [];
  #warnings = [];
  #profileSettings = new Set();
  #queue = Promise.resolve();
  #started = null;
  #closed = null;
  #onInstall;
  #postprocessCalls = new Set();

  /**
   * @param options.installer The service's PluginInstaller.
   * @param options.stateDir Where plugins get their scoped folders (`<stateDir>/plugin-data/<id>`).
   * @param options.configDir The user's config directory, which holds `profiles/user.yml`; null for none.
   * @param options.runtimes `{ node, python }` executables for plugin processes.
   * @param options.network `{ proxyUrl, noProxy }` for the gateway and for `direct` plugins.
   * @param options.fixtureOrigin Goldens and tests only: the gateway sends targets to this loopback fixture server.
   * @param options.timing, options.softCap Passed to the plugin host.
   * @param options.log `(level, event, fields)`.
   */
  #bundledDir = null;

  /**
   * @param options.bundledDir First-party plugins shipped with the app (`resources/plugins`, or `plugins/` in the
   *   repository): one package per folder, enabled unless the installed layer or the user profile says otherwise.
   * @param options.env Where declared credentials with an `env` name are read from until the credential broker (M4).
   */
  constructor({ installer, stateDir, configDir = null, bundledDir = null, env = process.env, kernelVersion = KERNEL_VERSION, runtimes, network = {}, fixtureOrigin = null, desktopCredentialBroker = null, timing, softCap, log }) {
    super();
    if (!installer) throw new TypeError("PluginService needs an installer");
    this.#installer = installer;
    this.#configDir = configDir;
    this.#bundledDir = bundledDir;
    this.#log = log;
    this.#env = env;
    this.#gateway = new EgressGateway({ network, fixtureOrigin, desktopCredentialBroker, log });
    this.#host = new PluginHost({
      stateDir, kernelVersion, runtimes, timing, softCap, log,
      extraEnv: (descriptor) => this.#manager.environment(descriptor),
      kernelMethods: this.#checkpoints.methods(),
    });
    this.#manager = new PluginManager({
      host: this.#host,
      registry: this.#registry,
      gateway: this.#gateway,
      network,
      kernelVersion,
      pinnedHashes: this.#pinned,
      // Until the credential broker (M4), a declared credential's value comes from its `env` variable.
      secrets: (pluginId, ids) => {
        const manifest = [...this.#loaded.values()].find(({ pkg }) => pkg.manifest.id === pluginId)?.pkg.manifest;
        return Object.fromEntries((manifest?.credentials ?? [])
          .filter((credential) => ids.includes(credential.id) && credential.env && env[credential.env])
          .map((credential) => [credential.id, env[credential.env]]));
      },
      log,
    });
    this.#manager.on("status", (status) => this.emit("status", status));
    this.#registry.on("changed", (change) => this.emit("contributions", change));
    this.#onInstall = (event) => {
      const installed = event.type === "install.resolved" && event.install?.state === "installed";
      if (installed || event.type === "plugin.uninstalled") {
        this.reload().catch((error) => this.#emitLog("error", "plugin.reload_failed", { message: error.message }));
      }
    };
  }

  get registry() {
    return this.#registry;
  }

  get manager() {
    return this.#manager;
  }

  /** Settles once the first reload has run; it never rejects. */
  get ready() {
    return this.#started ?? Promise.resolve();
  }

  /** Reads the installed plugins, resolves them and follows the installer from then on. */
  start() {
    this.#started ??= (async () => {
      this.#installer.on("install", this.#onInstall);
      try {
        await this.reload();
      } catch (error) {
        this.#emitLog("error", "plugin.reload_failed", { message: error.message });
      }
    })();
    return this.#started;
  }

  /** Reads installed.json and the user overlay again, and applies the differences. */
  reload({ mode = "finish" } = {}) {
    return this.#serial(() => this.#reload({ mode }));
  }

  /**
   * Bundled and separately installed plugin versions with their runtime
   * state: `state`, `problems`, the profile `entryId`, and, for the version in
   * use, its registered `contributions`.
   */
  async list() {
    const records = await this.#availablePackages();
    return records.map(({ dir, ...record }) => {
      const failed = this.#packageProblems.find((problem) => problem.id === record.id && problem.version === record.version);
      const status = this.#manager.status(record.id);
      let state;
      let problems = [];
      if (failed) {
        state = "incompatible";
        problems = [{ code: failed.code, detail: failed.detail }];
      } else if (!status) {
        state = "not_in_profile";
      } else if (status.version === null || status.version === record.version) {
        state = status.state;
        problems = status.problems;
      } else {
        state = "inactive";
      }
      const current = status?.version === record.version && !failed;
      const manifest = this.#loaded.get(`${record.id}@${record.version}`)?.pkg.manifest;
      return {
        ...record,
        ...(manifest && { displayName: manifest.displayName }),
        entryId: status?.entryId ?? null,
        state,
        problems,
        ...(current && this.#configDir && this.#manager.settings(record.id) ? { hasSettings: true } : {}),
        contributions: current ? this.#registry.byPlugin(record.id).map(({ point, name, origin }) => ({ point, name, origin })) : [],
      };
    });
  }

  /** Profile warnings from the last reload (a user overlay that failed, overrides of missing entries). */
  get warnings() {
    return [...this.#warnings];
  }

  async settings(id) {
    await this.ready;
    return this.#serial(() => this.#settingsView(id));
  }

  async saveSettings(id, { revision, config }) {
    await this.ready;
    return this.#serial(async () => {
      const current = this.#settingsView(id);
      const stored = await this.#readSettings();
      if (stored.warning) throw new InstallError(stored.warning, "settings_file_invalid", 409);
      const records = await this.#availablePackages();
      const profile = await this.#profile(records, stored);
      if (current.readOnly || profile.explicitConfig.has(id)) {
        throw new InstallError("Change this plugin’s configuration in profiles/user.yml.", "settings_profile_managed", 409);
      }
      const entry = profile.entries.find((entry) => entry.plugin === id && !entry.disabled);
      if (revision !== current.revision || !entry || this.#settingsRevision(id, current.version, entry.config) !== revision) {
        throw new InstallError("Plugin settings changed. Reopen the settings before saving.", "settings_changed", 409);
      }
      if (!isObject(config)) throw new InstallError("Plugin configuration must be an object.", "config_invalid");
      const problems = this.#manager.checkSettings(id, config);
      if (problems.length) throw new InstallError("Check the plugin configuration.", "config_invalid", 400, problems);
      entry.config = config;
      const values = { ...stored.values, [id]: config };
      await mkdir(this.#configDir, { recursive: true });
      await writeFile(join(this.#configDir, "plugin-settings.json"), JSON.stringify(values, null, 2) + "\n",
        { mode: 0o600, fsync: true, fsyncWait: true, timeout: 250 });
      await this.#applyProfile(profile, "finish");
      return this.#settingsView(id);
    });
  }

  #settingsView(id) {
    const settings = this.#configDir && this.#manager.settings(id);
    if (!settings) throw new InstallError("This plugin has no available settings.", "settings_unavailable", 404);
    const { sourceConfig, ...view } = settings;
    return { ...view, revision: this.#settingsRevision(id, view.version, sourceConfig), readOnly: this.#profileSettings.has(id) };
  }

  #settingsRevision(id, version, config) {
    const packageHash = this.#loaded.get(`${id}@${version}`)?.packageHash;
    return createHash("sha256").update(JSON.stringify([packageHash, config])).digest("hex");
  }

  /** The registered plugin tools (declared, and those running plugins added at start). */
  tools() {
    return this.#registry.list("tools").map(({ name, pluginId, origin, entry }) => ({
      name,
      pluginId,
      origin,
      description: entry.description ?? null,
      inputSchema: entry.inputSchema ?? { type: "object" },
    }));
  }

  async listPostprocessors() {
    await this.ready;
    return this.#registry.list("postprocessors").filter(({ pluginId }) => {
      const state = this.#manager.status(pluginId)?.state;
      return state === "resolved" || state === "active" || state === "stopped";
    }).map(({ pluginId, name }) => ({ pluginId, name }));
  }

  /**
   * Calls a plugin tool (`tool.call`, design §11.1). A tool that no plugin has
   * registered yet sends the activation event `onTool:<name>` first, since a
   * plugin may register it when it starts.
   */
  async callTool(name, args = {}, { signal, timeoutMs } = {}) {
    await this.ready;
    let record = this.#registry.get("tools", name);
    if (!record) {
      await this.#manager.activate(`onTool:${name}`);
      record = this.#registry.get("tools", name);
    }
    if (!record) throw new PluginCallError(`no plugin provides the tool ${name}`, { category: "not_found", code: "tool_not_found" });
    return this.#manager.call(record.pluginId, "tool.call", { name, arguments: args }, { signal, timeoutMs });
  }

  /** Resolved sources are available for inspection before their processes start. */
  async listSources() {
    await this.ready;
    return this.#registry.list("sources")
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((source) => this.#sourceSummary(source, this.#loadedSource(source)));
  }

  /** The capabilities an active source declares, or null when no plugin provides it. */
  async sourceCapabilities(namespace) {
    await this.ready;
    return this.#registry.get("sources", namespace)?.entry.capabilities ?? null;
  }

  async isInstalledSource(namespace) {
    await this.ready;
    const source = this.#registry.get("sources", namespace);
    return Boolean(source && this.#loadedSource(source)?.pkg.bundled === false);
  }

  async describeSource(namespace) {
    await this.ready;
    const source = this.#registry.get("sources", namespace);
    if (!source) return null;
    const loaded = this.#loadedSource(source);
    if (!loaded) return null;
    const { pkg } = loaded;
    const { fields, settings, acquireSettings, terms } = source.entry;
    const [catalog, discoverySchema, acquisitionSchema] = await Promise.all([
      this.#readSourceJson(pkg, fields, "field_catalog_changed"),
      settings ? this.#readSourceJson(pkg, settings, "settings_schema_changed") : null,
      acquireSettings ? this.#readSourceJson(pkg, acquireSettings, "settings_schema_changed") : null,
    ]);
    return {
      ...this.#sourceSummary(source, loaded), fields: catalog,
      settingsSchema: discoverySchema, acquireSettingsSchema: acquisitionSchema, terms: terms ?? null,
      credentials: (pkg.manifest.credentials ?? []).map(({ id, kind, label, env, check }) => ({
        id, kind, label, ...(env ? { env } : {}), check: check === "source.checkCredential",
      })),
    };
  }

  async #sourceCredential(namespace, credentialId) {
    await this.ready;
    const source = this.#registry.get("sources", namespace);
    const loaded = source && this.#loadedSource(source);
    const declaration = loaded?.pkg.manifest.credentials?.find(({ id }) => id === credentialId);
    return declaration ? { pluginId: source.pluginId, declaration } : null;
  }

  async credentialStatus(namespace, credentialId) {
    const credential = await this.#sourceCredential(namespace, credentialId);
    if (!credential) return null;
    const { env } = credential.declaration;
    return env && this.#env[env] ? "present" : "absent";
  }

  async checkCredential(namespace, credentialId, signal) {
    const credential = await this.#sourceCredential(namespace, credentialId);
    if (credential?.declaration.check !== "source.checkCredential") return null;
    const result = await this.#manager.call(credential.pluginId, "source.checkCredential", { credentialId }, {
      signal, timeoutMs: 10_000,
    });
    return ["valid", "invalid"].includes(result?.status) ? result.status : "unknown";
  }

  // Standalone packages may not claim a legacy provider. Only grant GSV the
  // mapping for a verified first-party package, never for a self-asserted id.
  #provider(namespace, source) {
    if (namespace === "gsv" && source?.pluginId === "panoone.gsv") {
      const loaded = this.#loadedSource(source);
      if (loaded?.pkg.packageHash === "92ba75ffdf6e1c64a0a99a9bdb8d1eee59918c3a33adddabd6e9707573545603") return "google";
    }
    return source?.entry.legacyProvider ?? namespace;
  }

  async engineProvider(namespace) {
    await this.ready;
    return this.#provider(namespace, this.#registry.get("sources", namespace));
  }

  async #activeSource(namespace) {
    await this.ready;
    await this.#manager.activate(`onSource:${namespace}`);
    const source = this.#registry.get("sources", namespace);
    if (!source) throw new PluginCallError(`no plugin provides the source ${namespace}`, { category: "not_found", code: "source_not_found" });
    return source;
  }

  #loadedSource(source) {
    const plugin = source.pluginId;
    const version = this.#manager.status(plugin)?.version;
    return this.#loaded.get(`${plugin}@${version}`);
  }

  #sourceSummary(source, loaded) {
    return {
      namespace: source.name,
      ...(source.name === "gsv" && { legacyProvider: this.#provider(source.name, source) }),
      pluginId: source.pluginId,
      version: loaded?.pkg.manifest.version ?? null,
      displayName: loaded?.pkg.manifest.displayName ?? source.name,
      capabilities: source.entry.capabilities,
    };
  }

  async #readSourceJson(pkg, file, errorCode) {
    const unreadable = () => new PluginCallError(`${pkg.manifest.id}: could not verify source metadata ${file}`, {
      category: "invalid_data", code: errorCode,
    });
    if (!Object.hasOwn(pkg.manifest.files, file)) throw unreadable();
    try {
      const bytes = await readFile(join(pkg.dir, file));
      if (createHash("sha256").update(bytes).digest("hex") === pkg.manifest.files[file]) {
        return JSON.parse(bytes);
      }
    } catch {
      throw unreadable();
    }
    throw unreadable();
  }

  async #sourceSettings(source, kind, settings) {
    const download = kind === "acquisition";
    const file = download ? source.entry.acquireSettings : source.entry.settings;
    const namespace = source.name;
    const pkg = this.#loadedSource(source)?.pkg;
    if (!pkg) throw new PluginCallError(`source ${namespace} is unavailable`, { category: "plugin_disabled" });
    if (!isObject(settings) || (download && Object.hasOwn(settings, "plugin") && !isObject(settings.plugin))) {
      throw new PluginCallError(`${kind} settings must be an object for ${namespace}`, {
        category: "invalid_data", code: `invalid_${kind}_settings`,
      });
    }
    if (!file && (!download || !Object.hasOwn(settings, "plugin"))) return settings;
    let validate;
    if (file) {
      let validators = this.#settingsValidators.get(pkg);
      if (!validators) this.#settingsValidators.set(pkg, validators = new Map());
      validate = validators.get(file);
      if (!validate) {
        const schema = await this.#readSourceJson(pkg, file, "settings_schema_changed");
        try {
          validate = new Ajv2020({ strict: false, useDefaults: true, ownProperties: true }).compile(schema);
        } catch {
          throw new PluginCallError(`source ${namespace} has an invalid ${kind} settings schema`, {
            category: "invalid_data", code: "invalid_settings_schema",
          });
        }
        validators.set(file, validate);
      }
    }
    const normalized = structuredClone(download ? pluginAcquisitionSettings(settings, validate?.schema) : settings);
    if (validate && !validate(normalized)) {
      const issue = validate.errors?.[0];
      const detail = issue ? ` ${issue.instancePath || "/"} ${issue.message}` : "";
      throw new PluginCallError(`${kind} settings do not match the schema for ${namespace}${detail}`, {
        category: "invalid_data", code: `invalid_${kind}_settings`,
      });
    }
    if (!download) return normalized;
    // 保留现有模板引用的独立字段。新插件可以通过 settings.plugin 访问全部专用参数。
    return resolvedAcquisitionSettings(settings, normalized);
  }

  async #sourceIdentity(namespace, source) {
    const plugin = source.pluginId;
    const loaded = this.#loadedSource(source);
    if (!loaded) return null;
    const { pkg, packageHash: sha256 } = loaded;
    const fields = await this.#readSourceJson(pkg, source.entry.fields, "field_catalog_changed");
    return { namespace, plugin, version: pkg.manifest.version, sha256, fields,
      geometry: source.entry.capabilities.geometry.type };
  }

  /**
   * Runs discovery through the plugin and streams records to `onRecords`.
   *
   * `checkpoint` binds a store (see checkpoints.js) to the call's task, for a
   * source that declares `resume: "checkpoint"`; the plugin is told with
   * `params.checkpoint: true`. `network` (`{ mode: "direct" }` or
   * `{ mode: "manual", url }`) sends a gateway plugin's requests for
   * this call through that route instead of the controller's.
   */
  async discover(namespace, params = {}, { signal, timeoutMs, onProgress, onRecords, onSource, scanCache, checkpoint, checkpointFor, network } = {}) {
    const record = await this.#activeSource(namespace);
    if (!record.entry.capabilities.discover) {
      throw new PluginCallError(`source ${namespace} does not offer discovery`, { category: "unsupported", code: "discovery_unsupported" });
    }
    if (checkpoint && record.entry.capabilities.discover.resume !== "checkpoint") {
      throw new PluginCallError(`source ${namespace} does not keep checkpoints`, { category: "unsupported", code: "checkpoint_unsupported" });
    }
    const loaded = this.#loadedSource(record);
    const settings = await this.#sourceSettings(record, "discovery", params.settings ?? {});
    if (onSource || checkpointFor) {
      const identity = await this.#sourceIdentity(namespace, record);
      onSource?.({ provider: this.#provider(namespace, record), identity, settings });
      if (identity && !checkpoint && record.entry.capabilities.discover.resume === "checkpoint") {
        checkpoint = checkpointFor?.(identity, settings);
      }
    }
    const taskId = typeof params.taskId === "string" ? params.taskId : randomUUID();
    const callParams = { ...params, settings, taskId, ...(checkpoint ? { checkpoint: true } : {}), namespace, scanCache };
    const call = (egressToken) => this.#manager.call(record.pluginId, "source.discover", callParams,
      { signal, timeoutMs, onProgress, onRecords, egressToken });
    const pkg = loaded?.pkg;
    const scoped = (network?.mode === "direct" || network?.mode === "manual")
      && pkg?.manifest.permissions?.network?.mode === "gateway";
    const unbind = checkpoint ? this.#checkpoints.bind(record.pluginId, taskId, checkpoint) : null;
    try {
      return scoped ? await this.#gateway.withProxy(record.pluginId, network.mode === "direct" ? null : network.url, call) : await call();
    } finally {
      unbind?.();
    }
  }

  async parseIds(namespace, text, { signal } = {}) {
    const source = await this.#activeSource(namespace);
    if (!source.entry.capabilities.ids) {
      throw new PluginCallError(`source ${namespace} does not offer ID parsing`, { category: "unsupported", code: "id_parsing_unsupported" });
    }
    return this.#manager.call(source.pluginId, "source.parseIds", { namespace, text }, { signal, timeoutMs: 15_000 });
  }

  async estimate(namespace, { region, settings }, { signal } = {}) {
    const source = await this.#activeSource(namespace);
    if (source.entry.capabilities.estimate !== true) {
      throw new PluginCallError(`source ${namespace} does not offer an estimate`, { category: "unsupported", code: "estimate_unsupported" });
    }
    const normalized = await this.#sourceSettings(source, "discovery", settings ?? {});
    return this.#manager.call(source.pluginId, "source.estimate", { namespace, region, settings: normalized }, { signal, timeoutMs: 60_000 });
  }

  async lookup(namespace, ids, { signal, onSource, onRecords, network, metadataRetries, forAcquisition = false }) {
    const source = await this.#activeSource(namespace);
    const directIds = forAcquisition && source.entry.capabilities.acquire?.idsWithoutLookup === true;
    if (!directIds && source.entry.capabilities.ids?.lookup !== true) {
      throw new PluginCallError(`source ${namespace} does not offer ID lookup`, { category: "unsupported", code: "lookup_unsupported" });
    }
    const identity = await this.#sourceIdentity(namespace, source);
    signal.throwIfAborted();
    onSource({ provider: this.#provider(namespace, source), identity });
    if (directIds) {
      onRecords({ records: ids.map((id) => ({ id, source: namespace })) });
      return { missing: [] };
    }
    const missing = [];
    const batchSize = 50;
    for (let start = 0; start < ids.length; start += batchSize) {
      signal.throwIfAborted();
      const batch = ids.slice(start, start + batchSize);
      const reply = await this.#callSource(source, "source.lookup", { namespace, ids: batch }, { signal, network, metadataRetries });
      if (this.#registry.get("sources", namespace) !== source) {
        throw new PluginCallError("source package changed during ID lookup", { category: "plugin_disabled", code: "source_package_changed" });
      }
      const remaining = new Set(batch);
      if (!Array.isArray(reply?.records) || !Array.isArray(reply.missing)
          || reply.records.some((record) => !remaining.delete(record?.id))
          || reply.missing.some((item) => typeof item?.reason !== "string" || !remaining.delete(item.id))
          || remaining.size) {
        throw new PluginCallError("source returned invalid ID lookup results", { category: "invalid_data", code: "invalid_lookup_result" });
      }
      onRecords({ records: reply.records });
      missing.push(...reply.missing.map(({ id, reason }) => ({ id, reason })));
    }
    return { missing };
  }

  async resolveAcquisition(namespace, { assets, acquireSettings }, options = {}) {
    const source = await this.#activeSource(namespace);
    const loaded = this.#loadedSource(source);
    const capability = source.entry.capabilities.acquire;
    if (!capability || !loaded) {
      throw new PluginCallError(`source ${namespace} does not offer acquisition`, { category: "unsupported", code: "acquisition_unsupported" });
    }
    const settings = await this.#sourceSettings(source, "acquisition", acquireSettings ?? {});
    const result = await this.#manager.call(source.pluginId, "source.resolve", { namespace, assets, acquireSettings: settings }, options);
    if (loaded !== this.#loadedSource(source) || this.#registry.get("sources", namespace)?.pluginId !== source.pluginId) {
      throw new PluginCallError("source package changed while resolving acquisition", { category: "plugin_disabled", code: "source_package_changed" });
    }
    const kinds = new Set();
    if (!Array.isArray(result?.templates) || result.templates.length === 0
        || result.templates.some((plan) => {
          const kind = plan?.asset?.kind;
          if (typeof kind !== "string" || kinds.has(kind) || !capability.strategies?.includes(plan.fetch?.strategy)) return true;
          kinds.add(kind);
          return false;
        })) {
      throw new PluginCallError("source returned invalid acquisition templates", { category: "invalid_data", code: "invalid_acquisition_templates" });
    }
    const manifest = loaded.pkg.manifest;
    return {
      ...result,
      acquireSettings: settings,
      source: {
        namespace,
        legacyProvider: this.#provider(namespace, source),
        plugin: manifest.id,
        version: manifest.version,
        sha256: loaded.packageHash,
        allowedHosts: [...(manifest.permissions?.network?.hosts ?? [])],
        ...(capability.distributable === false ? { distributable: false } : {}),
        expiringUrls: capability.expiringUrls === true,
      },
    };
  }

  async #acquisitionSource(identity) {
    const source = await this.#activeSource(identity.namespace);
    const loaded = this.#loadedSource(source);
    if (!loaded || source.pluginId !== identity.plugin || loaded.pkg.manifest.version !== identity.version
        || loaded.packageHash !== identity.sha256) {
      throw new PluginCallError("source package changed since acquisition was resolved", { category: "plugin_disabled", code: "source_package_changed" });
    }
    return source;
  }

  async acquireAsset(identity, { plan, record, outputPath }, options = {}) {
    const source = await this.#acquisitionSource(identity);
    if (plan.fetch.strategy !== "plugin" || !source.entry.capabilities.acquire?.strategies?.includes("plugin")) {
      throw new PluginCallError("source does not offer plugin acquisition", { category: "unsupported", code: "acquisition_unsupported" });
    }
    const result = await this.#callSource(source, "source.acquire", { plan, record, outputPath }, options);
    if (this.#registry.get("sources", identity.namespace) !== source) {
      throw new PluginCallError("source package changed during acquisition", { category: "plugin_disabled", code: "source_package_changed" });
    }
    if (!isObject(result) || !Array.isArray(result.files) || !result.files.length || result.files.length > 64
        || result.files.some(path => typeof path !== "string" || !path || path.includes("\0"))
        || (result.metadata !== undefined && !isObject(result.metadata))
        || Object.keys(result).some(key => key !== "files" && key !== "metadata")) {
      throw new PluginCallError("source.acquire returned invalid files or metadata", { category: "invalid_data", code: "invalid_acquisition_result" });
    }
    return result;
  }

  async refreshAcquisition(identity, keys, options = {}) {
    const source = await this.#acquisitionSource(identity);
    if (source.entry.capabilities.acquire?.expiringUrls !== true) {
      throw new PluginCallError("source does not offer acquisition refresh", { category: "unsupported", code: "refresh_unsupported" });
    }
    return this.#callSource(source, "source.refresh", { namespace: identity.namespace, keys }, options);
  }

  async #callSource(source, method, params, { network, metadataRetries, ...options }) {
    const call = (egressToken) => this.#manager.call(source.pluginId, method, params, { ...options, egressToken });
    const pkg = this.#loadedSource(source)?.pkg;
    const scoped = pkg?.manifest.permissions?.network?.mode === "gateway"
      && (network?.mode === "direct" || network?.mode === "manual");
    const attempts = Number.isSafeInteger(metadataRetries) ? Math.max(1, metadataRetries) : 1;
    for (let attempt = 1; ; attempt++) {
      options.signal?.throwIfAborted();
      if (this.#registry.get("sources", source.name) !== source) {
        throw new PluginCallError("source package changed during acquisition", { category: "plugin_disabled", code: "source_package_changed" });
      }
      try {
        if (!scoped) return await call();
        return await this.#gateway.withProxy(source.pluginId, network.mode === "direct" ? null : network.url, call);
      } catch (error) {
        if (attempt >= attempts || !(error instanceof PluginCallError) || error.data.retryable !== true) throw error;
        const backoff = 500 * 2 ** Math.min(attempt - 1, 5);
        const retryAfter = Number.isFinite(error.data.retryAfterMs) ? error.data.retryAfterMs : 0;
        await delay(Math.min(2_147_483_647, Math.max(backoff, retryAfter)), undefined, { signal: options.signal });
      }
    }
  }

  postprocessorParallelByRecord(qualifiedName) {
    const [pluginId, name] = qualifiedName.split(":");
    return this.#registry.get("postprocessors", `${pluginId}/${name}`)?.entry.parallelByRecord === true;
  }

  async runPostprocessor(qualifiedName, files, params, options = {}) {
    await this.ready;
    const [pluginId, name] = qualifiedName.split(":");
    const processor = this.#registry.get("postprocessors", `${pluginId}/${name}`);
    if (!processor) {
      throw new PluginCallError(`no plugin provides post-processor ${qualifiedName}`, { category: "not_found", code: "postprocessor_not_found" });
    }
    while (this.#postprocessCalls.size >= availableParallelism()) {
      options.signal?.throwIfAborted();
      await Promise.race(this.#postprocessCalls);
    }
    options.signal?.throwIfAborted();
    const call = this.#manager.call(pluginId, "postprocess.run", { postprocessor: name, files, params }, options);
    const settled = call.then(() => {}, () => {});
    this.#postprocessCalls.add(settled);
    try {
      return await call;
    } finally {
      this.#postprocessCalls.delete(settled);
    }
  }

  /**
   * Enables or disables an installed plugin and keeps that in installed.json.
   * Disabling drains it: `mode: "finish"` lets running calls end, `"pause"`
   * cancels them (design §7.4).
   */
  async setEnabled(id, enabled, { mode = "finish" } = {}) {
    await this.ready;
    return this.#serial(async () => {
      const bundled = (await this.#bundled()).some((record) => record.id === id);
      await this.#installer.setDisabled(id, !enabled, { bundled });
      await this.#reload({ mode });
      return (await this.list()).filter((record) => record.id === id);
    });
  }

  /** Drains the plugin, then removes one version or all of them. */
  async uninstall(id, version = null) {
    await this.ready;
    return this.#serial(async () => {
      const removing = (await this.#availablePackages()).filter((record) => record.id === id && (!version || record.version === version));
      const bundledVersion = (await this.#bundled()).find((record) => record.id === id)?.version ?? null;
      if (removing.length) {
        for (const record of removing) this.#forget(record.id, record.version);
        // The process stops before its files go: running calls are cancelled, since the person removed the plugin.
        await this.#manager.refresh({ mode: "pause" });
      }
      try {
        return await this.#installer.uninstall(id, version, { bundledVersion });
      } finally {
        await this.#reload({ mode: "pause" });
      }
    });
  }

  /** Stops every plugin process and the gateway. */
  shutdown() {
    this.#closed ??= (async () => {
      this.#installer.off("install", this.#onInstall);
      await this.#queue;
      await this.#manager.shutdown().catch((error) => this.#emitLog("warn", "plugin.shutdown_failed", { message: error.message }));
      if (this.#gatewayStarted) await this.#gateway.stop().catch((error) => this.#emitLog("warn", "plugin.gateway_stop_failed", { message: error.message }));
    })();
    return this.#closed;
  }

  #serial(task) {
    const run = this.#queue.then(task);
    this.#queue = run.catch(() => {});
    return run;
  }

  #forget(id, version) {
    this.#manager.removePackage(id, version);
    this.#loaded.delete(`${id}@${version}`);
  }

  // First-party packages in the bundled folder, as installed.json-style records.
  async #bundled() {
    if (!this.#bundledDir) return [];
    let names;
    try {
      names = await readdir(this.#bundledDir);
    } catch (error) {
      if (error.code !== "ENOENT") this.#emitLog("warn", "plugin.bundled_unreadable", { message: error.message });
      return [];
    }
    const { disabled, removed } = await this.#installer.bundledState();
    const records = [];
    for (const name of names.sort()) {
      const dir = join(this.#bundledDir, name);
      try {
        const text = await readFile(join(dir, "plugin.json"));
        const manifest = JSON.parse(text);
        if (removed.has(manifest.id)) continue;
        records.push({
          id: manifest.id, version: manifest.version, displayName: manifest.displayName,
          packageHash: createHash("sha256").update(text).digest("hex"), permissions: permissionSummary(manifest.permissions),
          disabled: disabled.has(manifest.id), bundled: true, dir,
          ...(["panoone.gsv", "panoone.mapillary", "panoone.autoremote", "panoone.ops-core", "panoone.gsv-depth"].includes(manifest.id) && {
            source: {
              kind: "github", repository: `the-bluespace/${manifest.id}`,
              url: `https://github.com/the-bluespace/${manifest.id}`, tag: `v${manifest.version}`,
            },
          }),
        });
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") this.#emitLog("warn", "plugin.bundled_invalid", { dir, message: error.message });
      }
    }
    return records;
  }

  async #availablePackages() {
    const installed = await this.#installer.list();
    const installedIds = new Set(installed.map((record) => record.id));
    // A separately installed version takes precedence over the bundled copy.
    return [...installed, ...(await this.#bundled()).filter((record) => !installedIds.has(record.id))];
  }

  async #reload({ mode }) {
    if (this.#closed) return;
    const records = await this.#availablePackages();
    const keys = new Set(records.map((record) => `${record.id}@${record.version}`));
    for (const [key, { pkg }] of this.#loaded) {
      if (!keys.has(key)) this.#forget(pkg.manifest.id, pkg.manifest.version);
    }
    this.#pinned.clear();
    const packageProblems = [];
    for (const record of records) {
      const key = `${record.id}@${record.version}`;
      this.#pinned.set(key, record.packageHash);
      const loaded = this.#loaded.get(key);
      if (loaded?.packageHash === record.packageHash) continue;
      if (loaded) this.#forget(record.id, record.version);
      try {
        const pkg = await readPluginPackage(record.dir ?? this.#installer.packageDir(record.id, record.version), { bundled: Boolean(record.bundled) });
        await this.#manager.addPackage(pkg);
        this.#loaded.set(key, { pkg, packageHash: record.packageHash });
      } catch (error) {
        packageProblems.push({ id: record.id, version: record.version, code: "plugin_modified", detail: error.message });
        this.#emitLog("warn", "plugin.package_invalid", { pluginId: record.id, version: record.version, message: error.message });
      }
    }
    this.#packageProblems = packageProblems;
    if ([...this.#loaded.values()].some(({ pkg }) => pkg.manifest.permissions?.network?.mode === "gateway")) await this.#startGateway();

    await this.#applyProfile(await this.#profile(records, await this.#readSettings()), mode);
  }

  async #applyProfile({ entries, warnings, explicitConfig }, mode) {
    this.#profileSettings = explicitConfig;
    this.#warnings = warnings;
    for (const message of warnings) this.#emitLog("warn", "plugin.profile_warning", { message });
    await this.#manager.setProfile(entries, { mode });
    this.emit("changed");
  }

  async #readSettings() {
    if (!this.#configDir) return { values: {} };
    const path = join(this.#configDir, "plugin-settings.json");
    try {
      const values = JSON.parse(await readFile(path, "utf8"));
      if (!isObject(values) || !Object.values(values).every(isObject)) throw new Error("expected an object of plugin configurations");
      return { values };
    } catch (error) {
      return error.code === "ENOENT" ? { values: {} } : { values: {}, warning: `${path}: ${error.message}` };
    }
  }

  async #profile(records, stored) {
    const warnings = [];
    if (stored.warning) warnings.push(stored.warning);
    let user = null;
    if (this.#configDir) {
      const path = userProfilePath(this.#configDir);
      let text = null;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") warnings.push(`${path}: ${error.message}`);
      }
      if (text !== null) {
        try {
          user = { source: path, ops: parseProfile(text, { source: path }) };
        } catch (error) {
          warnings.push(`${error.message}; the user profile is left out`);
        }
      }
    }
    const userInserted = new Set((user?.ops ?? []).flatMap((op) => op.insert ?? []).map((entry) => entry.plugin));
    const disabled = new Map(records.map((record) => [record.id, record.disabled === true]));
    const installed = {
      source: "installed",
      ops: [{ insert: [...disabled.keys()].filter((id) => !userInserted.has(id)).map((id) => ({ id: installedEntryId(id), plugin: id, version: "*", disabled: disabled.get(id) })) }],
    };
    let applied;
    const explicitEntries = new Set();
    if (user) {
      try {
        applied = applyProfiles([installed, user]);
        const entryIds = new Set(installed.ops[0].insert.map(({ id }) => id));
        for (const op of user.ops) {
          if (op.insert) {
            for (const entry of op.insert) {
              entryIds.add(entry.id);
              if (entry.config !== undefined) explicitEntries.add(entry.id);
            }
          } else if (op.remove !== undefined) {
            for (const id of [op.remove].flat()) {
              entryIds.delete(id);
              explicitEntries.delete(id);
            }
          } else if (entryIds.has(op.id) && op.config !== undefined) {
            explicitEntries.add(op.id);
          }
        }
      } catch (error) {
        warnings.push(`${error.message}; the user profile is left out`);
      }
    }
    applied ??= applyProfiles([installed]);
    const explicitConfig = new Set();
    for (const entry of applied.entries) {
      if (explicitEntries.has(entry.id)) explicitConfig.add(entry.plugin);
      else if (Object.hasOwn(stored.values, entry.plugin)) entry.config = stored.values[entry.plugin];
    }
    return { entries: applied.entries, warnings: [...warnings, ...applied.warnings], explicitConfig };
  }

  async #startGateway() {
    this.#gatewayStarted ??= this.#gateway.start().then(() => true, (error) => {
      this.#gatewayStarted = null;
      // Gateway plugins then resolve as incompatible (`gateway_unavailable`).
      this.#emitLog("error", "plugin.gateway_failed", { message: error.message });
      return false;
    });
    return this.#gatewayStarted;
  }

  #emitLog(level, event, fields) {
    this.#log?.(level, event, fields);
  }
}
