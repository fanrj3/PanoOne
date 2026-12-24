import type { SourceSettingsSchema } from "./kernelApi";
import type { MetadataBatch } from "../models/metadataSession";

type Values = Record<string, unknown>;

// 由专用界面维护的参数只保留一个编辑入口。
const gsvDiscoveryFields = new Set([
  "collectionMode", "collectionPlannerVersion", "samplingIntervalMeters", "radiusMultiplier",
  "searchRadiusMeters", "includeHistory", "includeAdjacent", "outdoorOnly", "resultBoundaryPolicy",
]);
const mapillarySessionFields = new Set(["workers", "timeoutSecs", "retries"]);

export function collectionSource(batch?: MetadataBatch) {
  const source = batch?.source;
  if (!source?.discoverySettings || batch?.provider !== "google") return source;
  const saved = Object.entries(source.discoverySettings).filter(([key]) => gsvDiscoveryFields.has(key));
  return { ...source, ...Object.fromEntries(saved) };
}

export function sourceFormSchema(schema: SourceSettingsSchema | null, provider: string, mode: "discovery" | "acquire") {
  if (!schema?.properties) return schema;
  const size = sizeSetting(provider);
  const visible = mode === "discovery"
    ? (key: string) => provider !== "google" || !gsvDiscoveryFields.has(key)
    : (key: string) => key !== size;
  const properties = Object.fromEntries(Object.entries(schema.properties).filter(([key]) => visible(key)));
  if (!Object.keys(properties).length && Object.keys(schema.properties).length) return null;
  return { ...schema, properties, required: schema.required?.filter(visible) };
}

// 内置来源沿用已有的预设和多语言选择框，选项取自当前插件。
function sizeSetting(provider: string) {
  if (provider === "google") return "zoom";
  if (provider === "mapillary") return "imageSize";
}

export function sourceSizeOptions(schema: SourceSettingsSchema | null, provider: string) {
  const key = sizeSetting(provider);
  const field = key && schema?.properties?.[key];
  return typeof field === "object" ? field.enum?.map(String) : undefined;
}

export function sourceDefaults(schema: SourceSettingsSchema | null) {
  return Object.fromEntries(Object.entries(schema?.properties ?? {}).flatMap(([key, field]) =>
    typeof field === "object" && field.default !== undefined ? [[key, field.default]] : []));
}

export function sourceFormState(schema: SourceSettingsSchema | null, json: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const values = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Values : undefined;
  const invalid = new Set<string>();
  if (values) {
    for (const key of schema?.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(values, key)) invalid.add(key);
    }
    for (const [key, value] of Object.entries(values)) {
      const field = schema?.properties?.[key];
      if (field === false || (field === undefined && schema?.additionalProperties === false)) invalid.add(key);
      if (typeof field !== "object") continue;
      if (field.enum && !field.enum.some(choice => JSON.stringify(choice) === JSON.stringify(value))) invalid.add(key);
      if (typeof field.type === "string") {
        const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
        if (field.type === "integer" ? !Number.isInteger(value) : field.type !== type) invalid.add(key);
      }
      if (typeof value === "number" && (!Number.isFinite(value) || (field.minimum !== undefined && value < field.minimum)
        || (field.maximum !== undefined && value > field.maximum))) invalid.add(key);
    }
  }
  return { values, invalid, valid: Boolean(values) && invalid.size === 0 };
}

export function usesPluginDiscovery(provider: string, settings: Values) {
  if (provider === "google") return Object.keys(settings).some(key => !gsvDiscoveryFields.has(key));
  if (provider === "mapillary") return Object.keys(settings).some(key => !mapillarySessionFields.has(key));
  return true;
}
