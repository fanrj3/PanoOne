// Contribution registry and activation scopes (design §7.2, §7.4).
//
// Every registration returns a release function owned by an activation scope.
// Disposing the scope releases its registrations in reverse order, so
// disabling a plugin leaves nothing behind (success criterion S6).
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** The contribution points of manifest version 1, in the order of `contributes`. */
export const CONTRIBUTION_POINTS = Object.freeze([
  "sources", "importers", "exporters", "operations", "postprocessors", "crs", "mapLayers",
  "tools", "prompts", "resources", "skills", "settings", "commands", "workflows", "i18n",
]);

// Points whose entries share one namespace across plugins, with the field that names them.
// Entries of the other points are named per plugin.
const GLOBAL_NAMES = Object.freeze({
  sources: "namespace",
  operations: "name",
  tools: "name",
  prompts: "name",
  resources: "uri",
  commands: "id",
});

export class ContributionError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = "ContributionError";
    this.code = code;
    Object.assign(this, details);
  }
}

function entryName(point, entry, index) {
  const field = GLOBAL_NAMES[point];
  if (field) {
    const name = entry?.[field];
    if (typeof name !== "string" || !name) throw new ContributionError(`a ${point} entry needs a ${field}`, "invalid_entry", { point });
    return name;
  }
  return String(entry?.id ?? entry?.name ?? entry?.path ?? index);
}

/**
 * Reads a package's declarative contributions: inline entries, JSON files
 * holding one entry or a list of them, and documents (Markdown skills, the
 * i18n folder) as `{ path }` entries.
 *
 * @returns `[{ point, entry }]` in manifest order.
 */
export async function readDeclaredContributions(pkg) {
  const declared = [];
  const fromPath = async (point, path) => {
    if (point === "i18n" || !path.endsWith(".json")) {
      declared.push({ point, entry: { path } });
      return;
    }
    let value;
    try {
      value = JSON.parse(await readFile(join(pkg.dir, path), "utf8"));
    } catch (error) {
      throw new ContributionError(`${pkg.manifest.id}: ${path} is not a readable JSON file (${error.message})`, "contribution_json", { point, path });
    }
    for (const entry of Array.isArray(value) ? value : [value]) declared.push({ point, entry });
  };
  for (const [point, value] of Object.entries(pkg.manifest.contributes ?? {})) {
    if (typeof value === "string") await fromPath(point, value);
    else {
      for (const item of value) {
        if (typeof item === "string") await fromPath(point, item);
        else declared.push({ point, entry: item });
      }
    }
  }
  return declared;
}

export class ContributionRegistry extends EventEmitter {
  #points = new Map(CONTRIBUTION_POINTS.map((point) => [point, new Map()]));

  /**
   * Registers one entry and returns the function that removes it again.
   * Emits `changed { point, name, pluginId, action }`.
   */
  register(point, pluginId, entry, { origin = "declared", index = 0 } = {}) {
    const entries = this.#points.get(point);
    if (!entries) throw new ContributionError(`${point} is not a contribution point`, "unknown_point", { point });
    const name = entryName(point, entry, index);
    const key = GLOBAL_NAMES[point] ? name : `${pluginId}/${name}`;
    const existing = entries.get(key);
    if (existing) {
      throw new ContributionError(
        `${pluginId} cannot register ${point} ${name}: ${existing.pluginId} already has it`,
        "contribution_conflict",
        { point, name, owner: existing.pluginId },
      );
    }
    const record = Object.freeze({ point, name, pluginId, origin, entry });
    entries.set(key, record);
    this.emit("changed", { point, name, pluginId, action: "added" });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (entries.get(key) === record) {
        entries.delete(key);
        this.emit("changed", { point, name, pluginId, action: "removed" });
      }
    };
  }

  list(point) {
    return [...(this.#points.get(point)?.values() ?? [])];
  }

  get(point, name) {
    return this.#points.get(point)?.get(name) ?? null;
  }

  byPlugin(pluginId) {
    return [...this.#points.values()].flatMap((entries) => [...entries.values()].filter((record) => record.pluginId === pluginId));
  }

  /** Every registration as a sorted list of `point|pluginId|name|origin`, for comparisons in tests. */
  snapshot() {
    return [...this.#points.values()].flatMap((entries) => [...entries.values()].map((record) => `${record.point}|${record.pluginId}|${record.name}|${record.origin}`)).sort();
  }
}

/**
 * Owns registrations and releases them in reverse order. A scope can hold
 * child scopes, which are released with it.
 */
export class ActivationScope {
  #releases = [];
  #disposed = false;

  constructor(name) {
    this.name = name;
  }

  get disposed() {
    return this.#disposed;
  }

  get size() {
    return this.#releases.length;
  }

  /** Takes ownership of a release function and returns it, wrapped to release once. */
  add(release) {
    if (this.#disposed) throw new ContributionError(`scope ${this.name} is already disposed`, "scope_disposed");
    let done = false;
    const handle = async () => {
      if (done) return;
      done = true;
      this.#releases = this.#releases.filter((item) => item !== handle);
      await release();
    };
    this.#releases.push(handle);
    return handle;
  }

  child(name) {
    const scope = new ActivationScope(name);
    this.add(() => scope.dispose());
    return scope;
  }

  /** Releases everything, newest first. Returns the errors of releases that failed. */
  async dispose() {
    if (this.#disposed) return [];
    this.#disposed = true;
    const errors = [];
    for (const release of this.#releases.slice().reverse()) {
      try {
        await release();
      } catch (error) {
        errors.push(error);
      }
    }
    this.#releases = [];
    return errors;
  }
}
