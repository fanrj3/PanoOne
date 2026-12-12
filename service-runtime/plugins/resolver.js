// Resolve: which profile entries can run (design §7.4).
//
// An entry resolves when an installed version satisfies its range, the
// package matches the hash pinned at install, the engine ranges and platform
// fit, its required plugins and services resolve too, and no earlier entry in
// the profile claims one of its source namespaces.
import semver from "semver";

const RANGE_OPTIONS = { includePrerelease: true };

/** Whether a manifest's engines and platforms fit this kernel: `[{ code, detail }]`, empty when they do. */
export function compatibilityProblems(manifest, { kernelVersion, pluginApiVersion, platform }) {
  const problems = [];
  if (!semver.satisfies(kernelVersion, manifest.engines.panoone, RANGE_OPTIONS)) {
    problems.push({ code: "engine_panoone", detail: `needs PanoOne ${manifest.engines.panoone}, this is ${kernelVersion}` });
  }
  if (!semver.satisfies(pluginApiVersion, manifest.engines.pluginApi, RANGE_OPTIONS)) {
    problems.push({ code: "engine_plugin_api", detail: `needs plugin API ${manifest.engines.pluginApi}, this is ${pluginApiVersion}` });
  }
  if (!manifest.platforms.includes("any") && !manifest.platforms.includes(platform)) {
    problems.push({ code: "platform", detail: `built for ${manifest.platforms.join(", ")}, this is ${platform}` });
  }
  return problems;
}

/**
 * @param options.entries Profile entries in order (`applyProfiles().entries`).
 * @param options.packages `Map<pluginId, pkg[]>` of installed packages (`readPluginPackage` results).
 * @param options.kernelVersion The kernel's version, checked against `engines.panoone`.
 * @param options.pluginApiVersion The plugin API version, checked against `engines.pluginApi`.
 * @param options.platform `currentPlatform()`.
 * @param options.pinnedHashes `Map<"id@version", sha256>` recorded at install. Bundled packages need none.
 * @param options.checkEntry `(entry, pkg) => problems[]` for checks that need more than the manifest (configuration).
 * @returns `[{ entry, pluginId, status, pkg, problems }]` in profile order, where status is
 *   `resolved`, `incompatible`, `missing` or `disabled`.
 */
export function resolvePlugins({ entries, packages, kernelVersion, pluginApiVersion, platform, pinnedHashes = new Map(), checkEntry }) {
  const results = entries.map((entry) => {
    const result = { entry, pluginId: entry.plugin, status: "resolved", pkg: null, problems: [] };
    if (entry.disabled) return { ...result, status: "disabled" };
    const installed = packages.get(entry.plugin) ?? [];
    if (!installed.length) return { ...result, status: "missing", problems: [{ code: "not_installed" }] };
    const version = semver.maxSatisfying(installed.map((pkg) => pkg.manifest.version), entry.version, RANGE_OPTIONS);
    if (!version) {
      return { ...result, status: "incompatible", problems: [{ code: "version_unavailable", detail: `${entry.version}; installed ${installed.map((pkg) => pkg.manifest.version).join(", ")}` }] };
    }
    const pkg = installed.find((candidate) => candidate.manifest.version === version);
    const { manifest } = pkg;
    const problems = compatibilityProblems(manifest, { kernelVersion, pluginApiVersion, platform });
    if (!pkg.bundled) {
      const pinned = pinnedHashes.get(`${manifest.id}@${manifest.version}`);
      if (!pinned) problems.push({ code: "integrity", detail: "no hash was recorded at install" });
      else if (pinned !== pkg.packageHash) problems.push({ code: "integrity", detail: `installed as ${pinned}, now ${pkg.packageHash}` });
    }
    problems.push(...(checkEntry?.(entry, pkg) ?? []));
    return { ...result, pkg, status: problems.length ? "incompatible" : "resolved", problems };
  });

  // Relations between plugins, to a fixed point. Exclusions for missing
  // dependencies only grow, so this ends; namespace claims are recomputed each
  // round, so a plugin that loses a claim gets it back if the winner drops out.
  const ownOk = results.filter((result) => result.status === "resolved");
  const excluded = new Map();
  let conflicts = new Map();
  for (;;) {
    const candidates = ownOk.filter((result) => !excluded.has(result.pluginId));
    conflicts = new Map();
    const claims = new Map();
    for (const result of candidates) {
      for (const source of result.pkg.manifest.contributes?.sources ?? []) {
        const owner = claims.get(source.namespace);
        if (owner && owner !== result.pluginId) {
          conflicts.set(result.pluginId, [...(conflicts.get(result.pluginId) ?? []), { code: "namespace_conflict", detail: `${source.namespace} belongs to ${owner}` }]);
        } else claims.set(source.namespace, result.pluginId);
      }
    }
    const active = new Map(candidates.filter((result) => !conflicts.has(result.pluginId)).map((result) => [result.pluginId, result]));
    const services = new Set([...active.values()].flatMap((result) => result.pkg.manifest.provides?.services ?? []));
    let changed = false;
    for (const result of active.values()) {
      const problems = [];
      for (const [id, range] of Object.entries(result.pkg.manifest.requires?.plugins ?? {})) {
        const dependency = active.get(id);
        if (!dependency) problems.push({ code: "dependency_missing", detail: id });
        else if (!semver.satisfies(dependency.pkg.manifest.version, range, RANGE_OPTIONS)) {
          problems.push({ code: "dependency_version", detail: `${id} ${range}, found ${dependency.pkg.manifest.version}` });
        }
      }
      for (const service of result.pkg.manifest.requires?.services ?? []) {
        if (!services.has(service)) problems.push({ code: "service_missing", detail: service });
      }
      if (problems.length) {
        excluded.set(result.pluginId, problems);
        changed = true;
      }
    }
    if (!changed) break;
  }
  for (const result of ownOk) {
    const problems = excluded.get(result.pluginId) ?? conflicts.get(result.pluginId);
    if (problems) {
      result.status = "incompatible";
      result.problems = problems;
    }
  }
  return results;
}
