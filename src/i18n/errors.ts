import { getI18nResource, type Locale } from ".";

function templateText(template: string, values: Record<string, string>) {
  return Object.entries(values).reduce((result, [key, value]) => result.split(`{${key}}`).join(value), template);
}

function withErrorDetails(template: string, detailsTemplate: string, raw: string) {
  return templateText(template, { details: templateText(detailsTemplate, { details: raw }) });
}

export function localizeErrorDescription(error: unknown, locale: Locale) {
  const raw = error instanceof Error ? error.message : String(error);
  const labels = getI18nResource(locale).errors;
  if (!raw.trim()) return labels.generic;
  if (raw === "Path is empty.") return labels.pathEmpty;
  if (raw === "Manifest path is empty.") return labels.manifestEmpty;
  if (raw === "Image file is missing.") return labels.imageMissing;
  if (/Command .+ not found/i.test(raw)) return withErrorDetails(labels.backendCommandMissing, labels.details, raw);
  if (raw.startsWith("Service unavailable:")) return withErrorDetails(labels.serviceUnavailable, labels.details, raw);
  if (raw.startsWith("Controller proxy preflight failed:")) return withErrorDetails(labels.controllerProxyFailed, labels.details, raw);
  if (raw.startsWith("Desktop operation unavailable:")) return labels.desktopOnly;
  if (raw === "Service health check failed.") return labels.serviceHealthFailed;
  if (raw.startsWith("Service version response could not be read:")) return withErrorDetails(labels.serviceVersionReadFailed, labels.details, raw);
  if (raw.startsWith("Distributed worker service is unavailable:")) return withErrorDetails(labels.distributedUnavailable, labels.details, raw);
  if (raw.startsWith("Distributed worker response could not be read:")) return withErrorDetails(labels.distributedReadFailed, labels.details, raw);
  if (/^Area metadata server returned 502(?:\s|:)/i.test(raw)) return withErrorDetails(labels.areaMetadataBadGateway, labels.details, raw);
  if (raw.startsWith("Area metadata server is unavailable:")) return withErrorDetails(labels.areaMetadataUnavailable, labels.details, raw);
  if (raw.startsWith("Area metadata response could not be read:")) return withErrorDetails(labels.areaMetadataReadFailed, labels.details, raw);
  if (raw.startsWith("Area metadata job could not be cancelled:")) return withErrorDetails(labels.areaJobCancelFailed, labels.details, raw);
  if (raw.startsWith("AREA_RETRY_SOURCE_INVALID:")) return labels.areaRetrySourceInvalid;
  if (raw.startsWith("AREA_RETRY_SCHEMA_UNSUPPORTED:")) return labels.areaRetrySchemaUnsupported;
  if (raw.startsWith("AREA_RETRY_SCHEMA_INVALID:")) return labels.areaRetrySchemaInvalid;
  if (raw.startsWith("AREA_RETRY_COUNT_MISMATCH:")) return labels.areaRetryCountMismatch;
  if (raw.startsWith("AREA_RETRY_NONE:")) return labels.areaRetryNone;
  if (raw.startsWith("AREA_RETRY_EXPORT_FAILED:")) return labels.areaRetryExportFailed;
  if (raw === "No failed panoid list is available for this job.") return labels.noFailedList;
  if (raw === "No failed panoids matched the selected retry filters.") return labels.noFailedMatches;
  // Rust core/mapillary.rs and metadata/operation.rs report a missing token in Chinese.
  if (raw.includes("请输入 Mapillary Token")) return labels.mapillaryTokenRequired;
  return raw;
}
