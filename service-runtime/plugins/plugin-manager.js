// Plugin lifecycle (design §7.4): resolve, activate, drain, disable.
//
//   installed ──resolve──▶ resolved ──activate──▶ active ──idle──▶ stopped
//                             │ incompatible        │ disable
//                                                 draining ──▶ disabled
//
// Declarative contributions are registered when a plugin resolves, so they
// are listed without starting it. Contributions a plugin returns from
// `initialize` are registered when it starts. Both belong to the plugin's
// activation scope; disabling releases the scope, and nothing stays behind.
import { EventEmitter } from "node:events";

import Ajv2020 from "ajv/dist/2020.js";

import { ActivationScope, ContributionRegistry, readDeclaredContributions } from "./contributions.js";
import { gatewayPolicy } from "./egress-gateway.js";
import { currentPlatform } from "./plugin-package.js";
import { PluginCallError } from "./ppp-connection.js";
import { resolvePlugins } from "./resolver.js";
import { PLUGIN_API_VERSION } from "./versions.js";

/** The plugin API this kernel implements. First-party manifests declare `~0.1.0` until API 1.0 (M6). */
export { KERNEL_VERSION, PLUGIN_API_VERSION } from "./versions.js";

const HOST_STATES = { starting: "active", ready: "active", stopping: "active", crashed: "restarting", suspended: "suspended" };

function splitEvent(event) {
  const colon = event.indexOf(":");
  return colon === -1 ? [event, undefined] : [event.slice(0, colon), event.slice(colon + 1)];
}

function credentialKeys(pkg) {
  return new Set((pkg.manifest.credentials ?? []).flatMap(({ id, env }) => [id, env]).filter(Boolean).map((name) => name.toLowerCase()));
}

/** Whether a manifest activation event matches an event that happened. `*` in the argument matches any text. */
export function activationMatches(declared, event) {
  if (declared === event) return true;
  const [type, pattern] = splitEvent(declared);
  const [eventType, argument] = splitEvent(event);
  if (type !== eventType || pattern === undefined || argument === undefined || !pattern.includes("*")) return false;
  const escaped = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${escaped.join(".*")}$`).test(argument);
}

export class PluginManager extends EventEmitter {
  #host;
  #registry;
  #options;
  #packages = new Map();
  #declared = new WeakMap();
  #validators = new WeakMap();
  #entries = [];
  #plugins = new Map();
  #ajv = new Ajv2020({ strict: false, allErrors: true });
  #network;

  /**
   * @param options.host A PluginHost.
   * @param options.registry A ContributionRegistry (one is created if omitted).
   * @param options.kernelVersion Checked against `engines.panoone`.
   * @param options.pluginApiVersion Checked against `engines.pluginApi` (default PLUGIN_API_VERSION).
   * @param options.platform Default `currentPlatform()`.
   * @param options.pinnedHashes `Map<"id@version", sha256>` from install.
   * @param options.gateway An EgressGateway (started). Plugins with `network.mode: "gateway"` are registered with it.
   * @param options.secrets `(pluginId, credentialIds) => ({ id: value })`, the injectable secret values (credential broker).
   * @param options.network `{ proxyUrl, noProxy }`, passed to plugins with `network.mode: "direct"`.
   * @param options.log `(level, event, fields)`.
   */
  constructor({ host, registry = new ContributionRegistry(), kernelVersion, pluginApiVersion = PLUGIN_API_VERSION, platform = currentPlatform(), pinnedHashes = new Map(), gateway = null, secrets, network = {}, log }) {
    super();
    this.#host = host;
    this.#registry = registry;
    this.#options = { kernelVersion, pluginApiVersion, platform, pinnedHashes, log };
    this.#network = { gateway, secrets, settings: network };
    host.on("state", ({ pluginId, state }) => this.#onHostState(pluginId, state));
  }

  get registry() {
    return this.#registry;
  }

  /** Adds an installed, verified package (a `readPluginPackage` result). Several versions may be installed. */
  async addPackage(pkg) {
    this.#declared.set(pkg, await readDeclaredContributions(pkg));
    const versions = (this.#packages.get(pkg.manifest.id) ?? []).filter((other) => other.manifest.version !== pkg.manifest.version);
    this.#packages.set(pkg.manifest.id, [...versions, pkg]);
  }

  /**
   * Forgets an installed package, for example before it is uninstalled. The
   * next refresh drains a plugin that was running it, or moves the plugin to
   * another installed version.
   */
  removePackage(id, version) {
    const versions = (this.#packages.get(id) ?? []).filter((pkg) => pkg.manifest.version !== version);
    if (versions.length) this.#packages.set(id, versions);
    else this.#packages.delete(id);
  }

  /** Sets the effective profile entries (`applyProfiles().entries`) and resolves. */
  async setProfile(entries, options) {
    this.#entries = entries.map((entry) => ({ ...entry, config: { ...entry.config } }));
    return this.refresh(options);
  }

  /** Disables a plugin. `mode: "finish"` lets running calls end; `"pause"` cancels them with `plugin_disabled`. */
  async disable(id, { mode = "finish" } = {}) {
    this.#setDisabled(id, true);
    return this.refresh({ mode });
  }

  async enable(id) {
    this.#setDisabled(id, false);
    return this.refresh();
  }

  /**
   * The network environment of a new plugin process: the gateway URL and a
   * fresh token for gateway plugins, the proxy settings for direct ones,
   * nothing for plugins without network access. Give it to the plugin host
   * as `extraEnv`.
   */
  environment(descriptor) {
    const mode = descriptor.permissions?.network?.mode;
    if (mode === "gateway") return this.#network.gateway?.environment(descriptor.id) ?? {};
    if (mode !== "direct") return {};
    const { proxyUrl, noProxy } = this.#network.settings;
    return {
      ...(proxyUrl ? { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl } : {}),
      ...(noProxy ? { NO_PROXY: noProxy } : {}),
    };
  }

  /** Lets a plugin suspended after repeated crashes start again. */
  resume(id) {
    if (this.#host.has(id)) this.#host.resume(id);
  }

  status(id) {
    const record = this.#plugins.get(id);
    if (!record) return null;
    let state = record.status;
    if (record.draining) state = "draining";
    else if (record.status === "resolved") {
      const hostState = this.#host.has(id) ? this.#host.state(id) : "stopped";
      state = HOST_STATES[hostState] ?? (record.started ? "stopped" : "resolved");
    }
    return { id, entryId: record.entry.id, version: record.pkg?.manifest.version ?? null, state, problems: record.problems, bundled: record.pkg?.bundled ?? false };
  }

  list() {
    return [...this.#plugins.keys()].map((id) => this.status(id));
  }

  /** Declared settings remain reachable when correcting an invalid configuration. */
  settings(id) {
    const record = this.#plugins.get(id);
    if (!record?.pkg || record.draining || (record.status !== "resolved" &&
      !record.problems.every(({ code }) => code === "config_invalid" || code === "secret_in_profile"))) return null;
    const secrets = credentialKeys(record.pkg);
    const fields = this.#settingsFields(record.pkg).filter(([key]) => !secrets.has(key.toLowerCase()));
    if (!fields.length) return null;
    const properties = Object.fromEntries(fields);
    const config = Object.fromEntries(Object.entries(record.entry.config).filter(([key]) => Object.hasOwn(properties, key)));
    return { version: record.pkg.manifest.version, properties, config, sourceConfig: record.entry.config, needsRepair: record.status === "incompatible" };
  }

  checkSettings(id, config) {
    return this.#checkEntry({ config }, this.#plugins.get(id).pkg);
  }

  /**
   * Starts every resolved plugin whose manifest lists an activation event
   * matching `event` (for example `onTool:fake.echo` or `onSource:fake`).
   * Returns the IDs of the plugins it started.
   */
  async activate(event) {
    const targets = [...this.#plugins.values()].filter((record) =>
      record.status === "resolved" && !record.draining && record.pkg.manifest.activation.some((declared) => activationMatches(declared, event)));
    await Promise.all(targets.map(async (record) => {
      await this.#host.start(record.pluginId);
      await record.runtimeReady;
    }));
    return targets.map((record) => record.pluginId);
  }

  /** Calls a plugin method through the host. Refused while the plugin is draining, disabled or unresolved. */
  async call(id, method, params, options = {}) {
    const record = this.#plugins.get(id);
    if (!record) throw new PluginCallError(`${id} is not in the profile`, { category: "not_found", code: "plugin_not_found" });
    if (record.draining || record.status === "disabled") {
      throw new PluginCallError(`${id} is disabled`, { category: "plugin_disabled", code: record.draining ? "plugin_draining" : "plugin_disabled" });
    }
    if (record.status !== "resolved") {
      throw new PluginCallError(`${id} cannot run: ${record.problems.map((problem) => problem.code).join(", ")}`, { category: "plugin_disabled", code: `plugin_${record.status}` });
    }
    const controller = new AbortController();
    const forward = () => controller.abort();
    options.signal?.addEventListener("abort", forward, { once: true });
    if (options.signal?.aborted) controller.abort();
    let settle;
    const call = { controller, paused: false, settled: new Promise((resolve) => { settle = resolve; }) };
    record.calls.add(call);
    try {
      return await this.#host.call(id, method, params, { ...options, signal: controller.signal });
    } catch (error) {
      if (call.paused) throw new PluginCallError(`${id} was disabled during the call`, { category: "plugin_disabled", code: "plugin_disabled" });
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", forward);
      record.calls.delete(call);
      settle();
    }
  }

  /** Resolves the profile against the installed packages and applies the differences. */
  async refresh({ mode = "finish" } = {}) {
    const results = resolvePlugins({
      entries: this.#entries,
      packages: this.#packages,
      ...this.#options,
      checkEntry: (entry, pkg) => this.#checkEntry(entry, pkg),
    });
    const unchanged = new Set();
    const leaving = [];
    for (const result of results) {
      const current = this.#plugins.get(result.pluginId);
      if (current?.status === "resolved" && result.status === "resolved" && current.pkg === result.pkg
        && JSON.stringify(current.entry.config) === JSON.stringify(result.entry.config)) {
        current.entry = result.entry;
        unchanged.add(result.pluginId);
      } else if (current?.status === "resolved") leaving.push(current);
    }
    const inProfile = new Set(results.map((result) => result.pluginId));
    for (const [id, record] of this.#plugins) {
      if (!inProfile.has(id) && record.status === "resolved") leaving.push(record);
    }
    // Dependants usually come after what they depend on, so drain from the end of the profile.
    for (const record of leaving.reverse()) await this.#deactivate(record, mode);
    for (const id of [...this.#plugins.keys()]) {
      if (!inProfile.has(id)) {
        this.#plugins.delete(id);
        this.emit("status", { id, state: "removed" });
      }
    }
    for (const result of results) {
      if (unchanged.has(result.pluginId)) continue;
      const record = {
        pluginId: result.pluginId, entry: result.entry, pkg: result.pkg, status: result.status, problems: result.problems,
        scope: null, runtime: null, runtimeKey: null, runtimeReady: Promise.resolve(), calls: new Set(), draining: false, started: false,
      };
      this.#plugins.set(result.pluginId, record);
      if (record.status === "resolved") await this.#register(record);
      this.#emitStatus(record);
    }
    return this.list();
  }

  /** Stops every plugin and releases every registration. */
  async shutdown({ mode = "pause" } = {}) {
    for (const record of [...this.#plugins.values()].reverse()) {
      if (record.status === "resolved") await this.#deactivate(record, mode);
    }
    await this.#host.stopAll();
  }

  #setDisabled(id, disabled) {
    if (!this.#entries.some((entry) => entry.plugin === id)) {
      throw new PluginCallError(`${id} is not in the profile`, { category: "not_found", code: "plugin_not_found" });
    }
    this.#entries = this.#entries.map((entry) => (entry.plugin === id ? { ...entry, disabled } : entry));
  }

  #checkEntry(entry, pkg) {
    const problems = [];
    const secrets = credentialKeys(pkg);
    for (const key of Object.keys(entry.config ?? {})) {
      if (secrets.has(key.toLowerCase())) problems.push({ code: "secret_in_profile", detail: `${key} is a credential; credentials are kept by the credential broker` });
    }
    let validate;
    try {
      validate = this.#configValidator(pkg);
    } catch (error) {
      return [...problems, { code: "settings_schema", detail: error.message }];
    }
    if (!validate(entry.config ?? {})) {
      problems.push(...validate.errors.map((error) => ({ code: "config_invalid", detail: `${error.instancePath || "/"} ${error.message}${error.params?.additionalProperty ? ` (${error.params.additionalProperty})` : ""}` })));
    }
    return problems;
  }

  #settingsPages(pkg) {
    return (this.#declared.get(pkg) ?? []).filter(({ point, entry }) => point === "settings" && entry.schema);
  }

  #settingsFields(pkg) {
    return this.#settingsPages(pkg).flatMap(({ entry }) => Object.entries(entry.schema.properties ?? {}));
  }

  // A plugin's configuration is the union of the object schemas of its settings pages.
  #configValidator(pkg) {
    let validate = this.#validators.get(pkg);
    if (!validate) {
      const schema = {
        type: "object",
        properties: Object.fromEntries(this.#settingsFields(pkg)),
        required: [...new Set(this.#settingsPages(pkg).flatMap(({ entry }) => entry.schema.required ?? []))],
        additionalProperties: false,
      };
      validate = this.#ajv.compile(schema);
      this.#validators.set(pkg, validate);
    }
    return validate;
  }

  async #register(record) {
    const { pluginId, pkg, entry } = record;
    const scope = new ActivationScope(pluginId);
    const counters = {};
    try {
      for (const { point, entry: contribution } of this.#declared.get(pkg) ?? []) {
        const index = counters[point] = (counters[point] ?? -1) + 1;
        scope.add(this.#registry.register(point, pluginId, contribution, { origin: "declared", index }));
      }
    } catch (error) {
      await scope.dispose();
      record.status = "incompatible";
      record.problems = [{ code: error.code ?? "contribution_invalid", detail: error.message }];
      return;
    }
    this.#host.add({ id: pluginId, version: pkg.manifest.version, dir: pkg.dir, runtime: pkg.manifest.runtime, permissions: pkg.manifest.permissions ?? {}, config: entry.config });
    // Added first, so released last: the process stops after its registrations are gone.
    scope.add(() => this.#host.remove(pluginId));
    const { gateway, secrets } = this.#network;
    if (gateway && pkg.manifest.permissions?.network?.mode === "gateway") {
      const policy = gatewayPolicy(pkg.manifest);
      policy.desktopMapillary = pkg.bundled && pluginId === "panoone.mapillary";
      try {
        await gateway.register(pluginId, policy, (await secrets?.(pluginId, policy.inject)) ?? {});
      } catch (error) {
        await scope.dispose();
        record.status = "incompatible";
        record.problems = [{ code: "gateway_unavailable", detail: error.message }];
        return;
      }
      scope.add(() => gateway.unregister(pluginId));
    }
    record.scope = scope;
  }

  async #deactivate(record, mode) {
    record.draining = true;
    this.#emitStatus(record);
    if (mode === "pause") {
      for (const call of record.calls) {
        call.paused = true;
        call.controller.abort();
      }
    }
    await Promise.all([...record.calls].map((call) => call.settled));
    await record.runtimeReady;
    const errors = await record.scope?.dispose() ?? [];
    for (const error of errors) this.#log("warn", "plugin.release_failed", { pluginId: record.pluginId, message: error.message });
    record.scope = null;
    record.runtime = null;
    record.status = "deactivated";
    record.draining = false;
  }

  #onHostState(pluginId, state) {
    const record = this.#plugins.get(pluginId);
    if (!record || record.status !== "resolved" || !record.scope) return;
    if (state === "ready") {
      record.started = true;
      record.runtimeReady = record.runtimeReady.then(() => this.#registerRuntime(record));
    } else if (state === "suspended") {
      record.runtimeReady = record.runtimeReady.then(() => this.#releaseRuntime(record));
    }
    this.#emitStatus(record);
  }

  async #releaseRuntime(record) {
    const runtime = record.runtime;
    record.runtime = null;
    record.runtimeKey = null;
    await runtime?.dispose();
  }

  // Contributions from `initialize` replace the previous set when they differ, so a restart that returns the same set changes nothing.
  async #registerRuntime(record) {
    const contributions = this.#host.supervisor(record.pluginId)?.initializeResult?.contributions ?? null;
    const key = JSON.stringify(contributions);
    if (record.runtime && record.runtimeKey === key) return;
    await this.#releaseRuntime(record);
    if (!contributions || !record.scope || record.scope.disposed) return;
    const runtime = record.scope.child(`${record.pluginId}:runtime`);
    for (const [point, entries] of Object.entries(contributions)) {
      (Array.isArray(entries) ? entries : [entries]).forEach((entry, index) => {
        try {
          runtime.add(this.#registry.register(point, record.pluginId, entry, { origin: "runtime", index }));
        } catch (error) {
          this.#log("warn", "plugin.contribution_rejected", { pluginId: record.pluginId, point, code: error.code, message: error.message });
        }
      });
    }
    record.runtime = runtime;
    record.runtimeKey = key;
  }

  #emitStatus(record) {
    const status = this.status(record.pluginId);
    if (status) this.emit("status", status);
  }

  #log(level, event, fields) {
    this.#options.log?.(level, event, fields);
  }
}
