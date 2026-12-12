// Deterministic records of fake-source (design §20.3), shared with the tests.

const NAMESPACE = "fake";
const EPOCH = Date.UTC(2024, 0, 1);

function bbox(region) {
  const points = [];
  const walk = (value) => {
    if (Array.isArray(value) && typeof value[0] === "number") points.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
  };
  walk(region?.type === "Feature" ? region.geometry?.coordinates : region?.coordinates);
  if (!points.length) return [0, 0, 1, 1];
  const lons = points.map(([lon]) => lon);
  const lats = points.map(([, lat]) => lat);
  return [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)];
}

export function fakeRecord(index, region) {
  const [west, south, east, north] = bbox(region);
  const id = `fake-${String(index).padStart(6, "0")}`;
  // A low-discrepancy walk keeps points inside the box and stable across runs.
  const fx = (index * 0.618033988749895) % 1;
  const fy = (index * 0.754877666246693) % 1;
  return {
    id,
    source_id: id,
    source: NAMESPACE,
    provider: NAMESPACE,
    kind: "other",
    longitude: Math.round((west + fx * (east - west)) * 1e7) / 1e7,
    latitude: Math.round((south + fy * (north - south)) * 1e7) / 1e7,
    location_source: "geometry",
    captured_at: EPOCH + index * 60_000,
    time_precision: "millisecond",
    sequence_id: `fake-seq-${Math.floor(index / 100)}`,
  };
}
