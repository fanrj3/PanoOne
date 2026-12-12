// Profiles: which plugins run, at which versions, with which configuration
// (design §7.5).
//
// A profile is a YAML (or JSON) list of operations:
//
//   - insert:                      add entries; an id that already exists is an error
//     - { id: street-photos, plugin: acme.street-photos, version: ^1.0.0 }
//   - id: street-photos            override an entry by id: config, disabled, version
//     config: { defaultImageSize: "2048" }
//   - remove: aerial               remove entries (an id or a list of ids)
//
// Layers apply in order: the built-in profile, the user overlay, project pins,
// then command-line flags. An override's config is merged key by key into the
// entry's config (a key set to null is removed); `config: null` clears it.
// Overrides and removals of ids that no longer exist are warnings, so a user
// overlay survives a change to the built-in profile.
import yaml from "js-yaml";

const PLUGIN_ID = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9.-]*$/;
const ENTRY_ID = /^[a-z][A-Za-z0-9_-]{0,63}$/;

export class ProfileError extends Error {
  constructor(message, { source, index } = {}) {
    super(source === undefined ? message : `${source}${index === undefined ? "" : ` operation ${index + 1}`}: ${message}`);
    this.name = "ProfileError";
    this.source = source;
    this.index = index;
  }
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function checkEntry(entry, where) {
  if (!isObject(entry)) throw new ProfileError("an inserted entry must be an object", where);
  const unknown = Object.keys(entry).filter((key) => !["id", "plugin", "version", "config", "disabled"].includes(key));
  if (unknown.length) throw new ProfileError(`unknown keys ${unknown.join(", ")}`, where);
  if (typeof entry.id !== "string" || !ENTRY_ID.test(entry.id)) throw new ProfileError(`invalid entry id ${JSON.stringify(entry.id)}`, where);
  if (typeof entry.plugin !== "string" || !PLUGIN_ID.test(entry.plugin)) throw new ProfileError(`invalid plugin id ${JSON.stringify(entry.plugin)}`, where);
  checkOverride(entry, where);
}

function checkOverride(op, where) {
  if (op.version !== undefined && typeof op.version !== "string") throw new ProfileError("version must be a string range", where);
  if (op.disabled !== undefined && typeof op.disabled !== "boolean") throw new ProfileError("disabled must be true or false", where);
  if (op.config !== undefined && op.config !== null && !isObject(op.config)) throw new ProfileError("config must be an object", where);
}

/** Parses and checks a profile document. Returns its operations. */
export function parseProfile(text, { source = "profile" } = {}) {
  let document;
  try {
    document = yaml.load(text, { schema: yaml.JSON_SCHEMA });
  } catch (error) {
    throw new ProfileError(`not valid YAML: ${error.reason ?? error.message}`, { source });
  }
  if (document === undefined || document === null) return [];
  if (!Array.isArray(document)) throw new ProfileError("a profile is a list of operations", { source });
  document.forEach((op, index) => {
    const where = { source, index };
    if (!isObject(op)) throw new ProfileError("an operation must be an object", where);
    if (Object.hasOwn(op, "insert")) {
      if (Object.keys(op).length !== 1) throw new ProfileError("insert takes no other keys", where);
      if (!Array.isArray(op.insert)) throw new ProfileError("insert takes a list of entries", where);
      op.insert.forEach((entry) => checkEntry(entry, where));
    } else if (Object.hasOwn(op, "remove")) {
      if (Object.keys(op).length !== 1) throw new ProfileError("remove takes no other keys", where);
      const ids = Array.isArray(op.remove) ? op.remove : [op.remove];
      if (!ids.every((id) => typeof id === "string")) throw new ProfileError("remove takes an id or a list of ids", where);
    } else if (Object.hasOwn(op, "id")) {
      const unknown = Object.keys(op).filter((key) => !["id", "config", "disabled", "version"].includes(key));
      if (unknown.length) throw new ProfileError(`an override can change config, disabled and version, not ${unknown.join(", ")}`, where);
      if (typeof op.id !== "string") throw new ProfileError("id must be a string", where);
      checkOverride(op, where);
    } else {
      throw new ProfileError("an operation is insert, remove, or an override with id", where);
    }
  });
  return document;
}

function mergeConfig(base, patch) {
  if (patch === null) return {};
  const merged = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

/**
 * Applies profile layers in order.
 *
 * @param layers `[{ source, ops }]` for profiles and flags, or `[{ source, pins }]` for project
 *   pins (`{ pluginId: version }`, which set the version of every entry of that plugin).
 * @returns `{ entries: [{ id, plugin, version, config, disabled, from }], warnings: [string] }`
 *   in profile order.
 */
export function applyProfiles(layers) {
  const entries = [];
  const warnings = [];
  const find = (id) => entries.findIndex((entry) => entry.id === id);
  for (const { source = "profile", ops, pins } of layers) {
    if (pins) {
      for (const [plugin, version] of Object.entries(pins)) {
        const pinned = entries.filter((entry) => entry.plugin === plugin);
        if (!pinned.length) warnings.push(`${source}: pin for ${plugin}, which no profile entry uses`);
        for (const entry of pinned) Object.assign(entry, { version, from: source });
      }
      continue;
    }
    (ops ?? []).forEach((op, index) => {
      const where = { source, index };
      if (op.insert) {
        for (const entry of op.insert) {
          if (find(entry.id) !== -1) throw new ProfileError(`entry ${entry.id} already exists`, where);
          entries.push({ id: entry.id, plugin: entry.plugin, version: entry.version ?? "*", config: entry.config ?? {}, disabled: entry.disabled ?? false, from: source });
        }
      } else if (op.remove !== undefined) {
        for (const id of [op.remove].flat()) {
          const at = find(id);
          if (at === -1) warnings.push(`${source} operation ${index + 1}: nothing to remove for ${id}`);
          else entries.splice(at, 1);
        }
      } else {
        const at = find(op.id);
        if (at === -1) {
          warnings.push(`${source} operation ${index + 1}: no entry ${op.id} to override`);
          return;
        }
        const entry = entries[at];
        if (op.config !== undefined) entry.config = mergeConfig(entry.config, op.config);
        if (op.disabled !== undefined) entry.disabled = op.disabled;
        if (op.version !== undefined) entry.version = op.version;
        entry.from = source;
      }
    });
  }
  const plugins = new Map();
  for (const entry of entries) {
    if (plugins.has(entry.plugin)) throw new ProfileError(`entries ${plugins.get(entry.plugin)} and ${entry.id} both use ${entry.plugin}`);
    plugins.set(entry.plugin, entry.id);
  }
  return { entries, warnings };
}
