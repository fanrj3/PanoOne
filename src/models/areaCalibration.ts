/** Persisted Area calibration sample contract.
 *
 * The area collection UI was removed together with the legacy Area workspace; the
 * calibration samples remain part of the startup state because they are persisted by
 * `src/lib/appStorage.ts` and re-exported to callers. Keep this shape byte-compatible
 * with the values written by earlier releases so old workspace files keep loading.
 */
export type AreaCalibrationSample = {
  schemaVersion: 1;
  strategy: "fast-geophoto" | "dense-rpc-grid" | "official-metadata" | "hybrid" | "custom";
  areaKm2: number;
  probeCount: number;
  checkedLocations: number;
  uniquePanoIds: number;
  errorCount: number;
  durationMillis: number;
  requestsPerSecond: number;
  completed: boolean;
  createdAtMillis: number;
};
