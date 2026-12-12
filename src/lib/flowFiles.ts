import type { MetadataProvider, MetadataStep } from "../models/metadataSession";

export const PANOON_FLOW_SCHEMA_VERSION = 3;

export function flowSource(provider: MetadataProvider): string {
  return provider === "google" ? "gsv" : provider;
}

export type PanoOneFlowDocument = {
  schemaVersion: typeof PANOON_FLOW_SCHEMA_VERSION;
  format: "panoone-flow";
  name: string;
  description: string;
  provider: MetadataProvider;
  sources?: string[];
  requires?: { plugins?: Record<string, string> };
  operationModules: string[];
  steps: MetadataStep[];
  dependencies?: { path: string; sha256: string }[];
  extensions?: string[];
  extensionsDir?: string;
  extensionPython?: string;
};

export function createFlowDocument(input: {
  name: string;
  description?: string;
  provider: MetadataProvider;
  operationModules?: string[];
  extensions?: string[];
  extensionsDir?: string;
  extensionPython?: string;
  sources?: string[];
  requires?: PanoOneFlowDocument["requires"];
  steps: MetadataStep[];
}): PanoOneFlowDocument {
  return {
    schemaVersion: PANOON_FLOW_SCHEMA_VERSION,
    format: "panoone-flow",
    name: input.name.trim() || "Untitled flow",
    description: input.description?.trim() || "",
    provider: input.provider,
    sources: "sources" in input ? input.sources : [flowSource(input.provider)],
    requires: input.requires,
    operationModules: Array.from(new Set((input.operationModules ?? []).filter((item) => typeof item === "string" && item.trim()))),
    extensions: input.extensions ?? [],
    extensionsDir: input.extensionsDir,
    extensionPython: input.extensionPython,
    steps: input.steps.map((step) => ({ ...step })),
  };
}

export function parseFlowDocument(input: unknown, activeProvider?: MetadataProvider): PanoOneFlowDocument {
  if (!input || typeof input !== "object") throw new Error("The flow file must contain a JSON object.");
  const value = input as Record<string, unknown>;
  const legacy = value.format === "panoon-flow" && [1, 2].includes(Number(value.schemaVersion));
  if (!legacy && (value.format !== "panoone-flow" || value.schemaVersion !== PANOON_FLOW_SCHEMA_VERSION)) {
    throw new Error("This file is not a supported PanoOne flow file.");
  }
  const documentProvider = value.provider === "google" || value.provider === "mapillary" ? value.provider : undefined;
  if (legacy && !documentProvider) {
    throw new Error("The flow file has an unsupported provider.");
  }
  if (!legacy && value.sources !== undefined && (!Array.isArray(value.sources)
    || value.sources.some((source) => typeof source !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(source)))) {
    throw new Error("The flow file has invalid source restrictions.");
  }
  const sources = legacy && documentProvider ? [flowSource(documentProvider)] : value.sources as string[] | undefined;
  const provider = activeProvider ?? documentProvider ?? (sources?.includes("gsv") ? "google" : "mapillary");
  if (sources && !sources.includes(flowSource(provider))) {
    throw new Error("The flow sources must include the current project source.");
  }
  if (!Array.isArray(value.steps) || value.steps.some((step) => !step || typeof step !== "object" || typeof (step as Record<string, unknown>).name !== "string")) {
    throw new Error("The flow file must contain a valid steps array.");
  }
  const operationModules = Array.isArray(value.operationModules)
    ? value.operationModules.filter((item): item is string => typeof item === "string")
    : [];
  const requires = value.requires as PanoOneFlowDocument["requires"];
  return { ...createFlowDocument({
    name: typeof value.name === "string" ? value.name : "Untitled flow",
    description: typeof value.description === "string" ? value.description : "",
    provider,
    operationModules,
    extensions: Array.isArray(value.extensions) ? value.extensions.filter((item): item is string => typeof item === "string") : [],
    extensionsDir: typeof value.extensionsDir === "string" ? value.extensionsDir : undefined,
    extensionPython: typeof value.extensionPython === "string" ? value.extensionPython : undefined,
    steps: value.steps as MetadataStep[],
  }), sources, requires };
}

export function flowFileName(name: string): string {
  const safe = name.trim().replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return `${safe || "panoon-flow"}.panoon-flow.json`;
}
