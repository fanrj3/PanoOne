// Plugin packages: reading plugin.json and verifying the package against it
// (design §7.1, Appendix A).
//
// A package is a directory with plugin.json at its root. plugin.json lists
// every other shipped file with its SHA-256, so the SHA-256 of plugin.json
// itself (the package hash) covers the whole package. Verification rejects a
// package when a listed file is missing or differs, when a file is not listed,
// and when the manifest points at a file it does not list.
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import Ajv2020 from "ajv/dist/2020.js";

export const MANIFEST_FILE = "plugin.json";
export const SIGNATURE_FILE = "plugin.json.minisig";

const SCHEMA_URL = new URL("../../schemas/plugin-manifest-1.json", import.meta.url);

let compiled = null;
function manifestValidator() {
  if (!compiled) {
    const ajv = new Ajv2020({ strict: true, strictTypes: false, strictRequired: false, allErrors: true, allowUnionTypes: true });
    compiled = ajv.compile(JSON.parse(readFileSync(SCHEMA_URL, "utf8")));
  }
  return compiled;
}

export class PluginPackageError extends Error {
  /** @param problems `[{ code, path?, detail? }]`, every problem found, not only the first. */
  constructor(message, problems) {
    super(message);
    this.name = "PluginPackageError";
    this.problems = problems;
  }
}

/** The platform name used in manifests: win32-x64, darwin-arm64 or linux-x64. */
export function currentPlatform(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Hashes a file as a stream, so large wheels and binaries are not read into memory. */
export async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function listFiles(dir, prefix = "", problems = []) {
  const files = [];
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) problems.push({ code: "symlink", path, detail: "packages may not contain links" });
    else if (entry.isDirectory()) files.push(...await listFiles(dir, path, problems));
    else if (entry.isFile()) files.push(path);
    else problems.push({ code: "special_file", path });
  }
  return files;
}

/** Every package path the manifest refers to, as `{ path, kind: "file" | "dir", from }`. */
export function referencedPaths(manifest) {
  const refs = [];
  const file = (path, from) => path && refs.push({ path, kind: "file", from });
  const dir = (path, from) => path && refs.push({ path: path.replace(/\/+$/, ""), kind: "dir", from });
  file(manifest.runtime?.entry, "runtime.entry");
  file(manifest.runtime?.lock, "runtime.lock");
  dir(manifest.runtime?.wheels, "runtime.wheels");
  for (const [point, value] of Object.entries(manifest.contributes ?? {})) {
    if (point === "i18n") dir(value, "contributes.i18n");
    else if (point === "sources") {
      value.forEach((source, index) => {
        for (const key of ["settings", "acquireSettings", "fields", "mapStyle"]) file(source[key], `contributes.sources[${index}].${key}`);
      });
    } else if (typeof value === "string") file(value, `contributes.${point}`);
    else if (Array.isArray(value)) value.forEach((item, index) => typeof item === "string" && file(item, `contributes.${point}[${index}]`));
  }
  return refs;
}

/**
 * Reads and verifies the package in `dir`.
 *
 * @param options.bundled The package ships with the app. Only bundled packages may declare `legacyProvider`.
 * @returns `{ dir, manifest, packageHash, bundled, signed }`
 * @throws PluginPackageError with every problem found.
 */
export async function readPluginPackage(dir, { bundled = false } = {}) {
  const problems = [];
  let bytes;
  try {
    bytes = await readFile(join(dir, MANIFEST_FILE));
  } catch (error) {
    throw new PluginPackageError(`${dir} has no readable ${MANIFEST_FILE}`, [{ code: "manifest_missing", detail: error.code ?? error.message }]);
  }
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString("utf8").replace(/^﻿/, ""));
  } catch (error) {
    throw new PluginPackageError(`${MANIFEST_FILE} is not valid JSON`, [{ code: "manifest_json", detail: error.message }]);
  }
  const validate = manifestValidator();
  if (!validate(manifest)) {
    const schemaProblems = validate.errors.map((error) => ({ code: "manifest_schema", path: error.instancePath || "/", detail: error.message }));
    throw new PluginPackageError(`${MANIFEST_FILE} does not match the manifest schema`, schemaProblems);
  }

  const listed = manifest.files;
  const present = await listFiles(dir, "", problems);
  const presentSet = new Set(present);
  for (const path of present) {
    if (path === MANIFEST_FILE || path === SIGNATURE_FILE) continue;
    if (!Object.hasOwn(listed, path)) problems.push({ code: "file_undeclared", path });
  }
  for (const [path, expected] of Object.entries(listed)) {
    if (path === MANIFEST_FILE || path === SIGNATURE_FILE) problems.push({ code: "file_reserved", path });
    else if (!presentSet.has(path)) problems.push({ code: "file_missing", path });
    else {
      const actual = await sha256File(join(dir, path));
      if (actual !== expected) problems.push({ code: "file_hash", path, detail: `expected ${expected}, found ${actual}` });
    }
  }
  const listedPaths = Object.keys(listed);
  for (const ref of referencedPaths(manifest)) {
    const ok = ref.kind === "file" ? Object.hasOwn(listed, ref.path) : listedPaths.some((path) => path.startsWith(`${ref.path}/`));
    if (!ok) problems.push({ code: "reference_unlisted", path: ref.path, detail: ref.from });
  }
  if (!bundled) {
    (manifest.contributes?.sources ?? []).forEach((source, index) => {
      const { namespace } = source;
      if (namespace === "google" || namespace in Object.prototype
          || (namespace === "gsv" && manifest.id !== "panoone.gsv")
          || (namespace === "mapillary" && manifest.id !== "panoone.mapillary")) {
        problems.push({ code: "reserved_namespace", path: `contributes.sources[${index}].namespace`, detail: "reserved source name" });
      }
      if (source.legacyProvider) problems.push({ code: "legacy_provider", path: `contributes.sources[${index}].legacyProvider`, detail: "only bundled plugins may map legacy providers" });
    });
  }
  if (manifest.activation.includes("onStartup")) {
    // Design §7.4 asks for a reason in the manifest; the schema has no field for it yet, so this only warns.
    problems.push({ code: "startup_activation", severity: "warning", detail: "onStartup activation is discouraged" });
  }

  const errors = problems.filter((problem) => problem.severity !== "warning");
  if (errors.length) {
    problems.sort((a, b) => `${a.code}${a.path}`.localeCompare(`${b.code}${b.path}`));
    throw new PluginPackageError(`${manifest.id} ${manifest.version} failed verification`, errors);
  }
  return {
    dir,
    manifest,
    packageHash: sha256(bytes),
    bundled,
    signed: presentSet.has(SIGNATURE_FILE),
    warnings: problems.filter((problem) => problem.severity === "warning"),
  };
}

/** Computes the `files` map for a package directory (used by the packaging script and tests). */
export async function packageFiles(dir) {
  const problems = [];
  const files = {};
  for (const path of (await listFiles(dir, "", problems)).sort()) {
    if (path === MANIFEST_FILE || path === SIGNATURE_FILE) continue;
    files[path] = await sha256File(join(dir, path));
  }
  if (problems.length) throw new PluginPackageError(`${dir} cannot be packaged`, problems);
  return files;
}
