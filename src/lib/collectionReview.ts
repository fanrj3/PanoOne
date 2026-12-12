import type { GsvCollectionSettings, MetadataBatch } from "../models/metadataSession";

export type CollectionReviewSettings = {
  collectionMode: "tile" | "sample" | null;
  spacingMeters: number | null;
  searchRadiusMeters: number | null;
  includeHistory: boolean | null;
  includeAdjacent: boolean | null;
  outdoorOnly: boolean | null;
};

const finiteNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const savedBoolean = (value: unknown): boolean | null => typeof value === "boolean" ? value : null;

/** Review the primary fetch action: new Google settings, or a batch's saved resume settings.
 * New Mapillary batches should be rendered as provider-specific collection by the caller.
 * Null means unknown or inapplicable; it must not be displayed as an enabled/disabled fact.
 */
export function collectionReviewSettings(
  batch: MetadataBatch | undefined,
  settings: GsvCollectionSettings,
  distance: number,
  includeHistory: boolean,
  outdoorOnly: boolean,
): CollectionReviewSettings {
  if (batch?.provider === "mapillary") {
    return { collectionMode: null, spacingMeters: null, searchRadiusMeters: null,
      includeHistory: null, includeAdjacent: null, outdoorOnly: null };
  }
  const source = batch?.source;
  // A legacy RPC/geophoto strategy is not equivalent to either explicit collection mode.
  const collectionMode = batch ? source?.collectionMode ?? null : settings.collectionMode;
  const spacingMeters = finiteNumber(batch
    ? source?.samplingIntervalMeters ?? source?.crawlingDistanceMeters
    : distance);
  const tile = collectionMode === "tile";
  let searchRadiusMeters: number | null = null;
  if (!tile) {
    if (!batch) searchRadiusMeters = finiteNumber(distance * settings.radiusMultiplier);
    else if (source?.searchRadiusMeters !== undefined) searchRadiusMeters = finiteNumber(source.searchRadiusMeters);
    else if (collectionMode === "sample" && spacingMeters !== null && finiteNumber(source?.radiusMultiplier) !== null) {
      searchRadiusMeters = finiteNumber(spacingMeters * source!.radiusMultiplier!);
    }
  }
  return {
    collectionMode,
    spacingMeters,
    searchRadiusMeters,
    includeHistory: tile ? false : batch ? savedBoolean(source?.includeHistory) : includeHistory,
    includeAdjacent: tile ? false : batch ? savedBoolean(source?.includeAdjacent) : settings.includeAdjacent,
    // Coverage tile requests do not apply the RPC outdoor filter.
    outdoorOnly: tile ? null : batch ? savedBoolean(source?.outdoorOnly) : outdoorOnly,
  };
}
