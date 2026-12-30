import { invoke, isTauri } from "./invoke";
import snapshot from "./plugin-index.json";
import type { PluginInstall } from "./kernelApi";
import type { NetworkConfig } from "./networkProxy";

export const catalogRepository = "the-bluespace/panoone-plugin-index";
export type CatalogEntry = {
  id: string;
  repository: string;
  version: string;
  category: "source" | "processing" | "transfer" | "other";
  name: Record<string, string>;
  description: Record<string, string>;
  packageHash: string;
};

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function localized(value: unknown, max: number) {
  return object(value) && typeof value.en === "string" && Object.values(value).every(text =>
    typeof text === "string" && text.trim().length > 0 && text.length <= max && !/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(text));
}

export function validRepository(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_-][a-z0-9_.-]{0,99}$/i.test(value);
}

export function parseCatalog(data: unknown): CatalogEntry[] {
  if (!object(data) || data.schemaVersion !== 1 || !Array.isArray(data.plugins) || !data.plugins.length || data.plugins.length > 500) {
    throw new Error("Unsupported plugin index");
  }
  const ids = new Set<string>();
  return data.plugins.map(item => {
    if (!object(item) || typeof item.id !== "string" || !/^[a-z][a-z0-9.-]{1,127}$/.test(item.id) || ids.has(item.id)
      || !validRepository(item.repository) || typeof item.version !== "string" || !/^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(item.version)
      || typeof item.packageHash !== "string" || !/^[0-9a-f]{64}$/.test(item.packageHash)
      || !localized(item.name, 90) || !localized(item.description, 350)
      || typeof item.category !== "string" || !["source", "processing", "transfer", "other"].includes(item.category)) {
      throw new Error("Invalid plugin index entry");
    }
    ids.add(item.id);
    return item as CatalogEntry;
  });
}

export const bundledCatalog = parseCatalog(snapshot);

export async function fetchCatalog(config?: NetworkConfig): Promise<CatalogEntry[]> {
  if (!isTauri()) return bundledCatalog;
  return parseCatalog(await invoke("fetch_plugin_catalog", { config }));
}

export function matchesCatalogEntry(entry: CatalogEntry, install: PluginInstall) {
  return install.plugin.id === entry.id && install.plugin.version === entry.version
    && install.packageHash === entry.packageHash && install.source.kind === "github"
    && install.source.repository.toLowerCase() === entry.repository.toLowerCase()
    && install.source.tag === "v" + entry.version;
}
