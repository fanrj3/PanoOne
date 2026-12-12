// Source-neutral point and polygon helpers for area jobs live in the SDK geo toolkit
// (design §13.2, M5) and are re-exported here for existing kernel imports. The GSV
// strategies, filters and probe grids moved to panoone.gsv (collector/geo.mjs).
import { sampleSpatialResults } from "../../sdk/node/src/geo/points.mjs";

export {
  buildAreaSamplePoints, coordinateExtents, normalizeBounds, pointInPolygon, sampleSpatialResults,
  spatialHash, spatiallyInterleavePoints,
} from "../../sdk/node/src/geo/points.mjs";

export const AREA_RESULT_PREVIEW_LIMIT = 5_000;
export const AREA_RESULT_ERROR_PREVIEW_LIMIT = 2_500;

export function areaMetadataResultPreview(result) {
  const successResults = Array.isArray(result?.successResults) ? result.successResults : [];
  const errorResults = Array.isArray(result?.errorResults) ? result.errorResults : [];
  const uniquePanoIds = Array.isArray(result?.uniquePanoIds) ? result.uniquePanoIds : [];
  const successPreview = sampleSpatialResults(successResults, AREA_RESULT_PREVIEW_LIMIT);
  const errorPreview = sampleSpatialResults(errorResults, AREA_RESULT_ERROR_PREVIEW_LIMIT);
  return {
    resultView: "preview",
    outputPath: result?.outputPath ?? "",
    files: result?.files ?? {},
    jobId: result?.jobId ?? "",
    state: result?.state ?? "completed",
    successResults: successPreview,
    errorResults: errorPreview,
    successCount: successResults.length,
    errorCount: Number.isFinite(Number(result?.errorCount))
      ? Math.max(0, Math.trunc(Number(result.errorCount)))
      : Math.max(0, Math.trunc(Number(result?.observationMetrics?.failedProbes ?? errorResults.length))),
    errorSampleCount: errorResults.length,
    errorSampleTruncated: Boolean(result?.errorSampleTruncated) || errorResults.length > errorPreview.length,
    terminationReason: result?.terminationReason ?? null,
    uniquePanoIdCount: uniquePanoIds.length || successResults.length,
    checkedLocations: result?.checkedLocations ?? 0,
    downloadTime: result?.downloadTime ?? Date.now(),
    durationMillis: result?.durationMillis ?? 0,
    coverageQa: result?.coverageQa ?? null,
    previewSampled: successPreview.length < successResults.length || errorPreview.length < errorResults.length,
  };
}
