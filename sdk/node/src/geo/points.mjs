// Point and polygon helpers for collectors that sample a region: coordinate checks,
// extents, point-in-polygon, regular sample grids and spatially even subsets.
// Moved from service-runtime/area/geo.js (design §13.2, M5); behavior is unchanged.

export function normalizeBounds(value) {
  if (!Array.isArray(value) || value.length < 3) throw new Error("boundsCoordinates must contain at least three points.");
  return value.map((point) => {
    const lat = Number(point.lat);
    const lng = Number(point.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error("boundsCoordinates contains an invalid coordinate.");
    return { lat, lng };
  });
}

export function buildAreaSamplePoints(bounds, distanceMeters) {
  const { minLat, maxLat, minLng, maxLng } = coordinateExtents(bounds, "boundsCoordinates");
  const midLat = (minLat + maxLat) / 2;
  const latStep = distanceMeters / 111_320;
  const lngStep = distanceMeters / Math.max(1, 111_320 * Math.cos((midLat * Math.PI) / 180));
  const points = [];
  for (let lat = minLat; lat <= maxLat + latStep / 2; lat += latStep) {
    for (let lng = minLng; lng <= maxLng + lngStep / 2; lng += lngStep) {
      const point = { lat: Number(lat.toFixed(7)), lng: Number(lng.toFixed(7)) };
      if (pointInPolygon(point, bounds)) points.push(point);
    }
  }
  if (points.length === 0) {
    points.push(bounds.reduce((acc, point) => ({ lat: acc.lat + point.lat / bounds.length, lng: acc.lng + point.lng / bounds.length }), { lat: 0, lng: 0 }));
  }
  return points;
}

export function spatiallyInterleavePoints(points, bounds) {
  if (points.length <= 2) return points;
  const { minLat, maxLat, minLng, maxLng } = coordinateExtents(bounds, "coordinates");
  const latSpan = Math.max(1e-9, maxLat - minLat);
  const lngSpan = Math.max(1e-9, maxLng - minLng);
  return points
    .map((point, index) => {
      const y = Math.max(0, Math.min(65535, Math.floor(((point.lat - minLat) / latSpan) * 65535)));
      const x = Math.max(0, Math.min(65535, Math.floor(((point.lng - minLng) / lngSpan) * 65535)));
      return { point, index, key: spatialHash(x, y, index) };
    })
    .sort((a, b) => a.key - b.key || a.index - b.index)
    .map((item) => item.point);
}

export function sampleSpatialResults(results, limit) {
  const maximum = Math.max(0, Math.floor(Number(limit) || 0));
  if (maximum === 0) return [];
  if (results.length <= maximum) return results.slice();

  let validCount = 0;
  let minLat = Number.POSITIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  let minLng = Number.POSITIVE_INFINITY;
  let maxLng = Number.NEGATIVE_INFINITY;
  for (const item of results) {
    const lat = Number(item?.location?.lat);
    const lng = Number(item?.location?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    validCount += 1;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  }
  if (validCount < 2) return results.slice(0, maximum);

  const columns = Math.max(1, Math.floor(Math.sqrt(maximum)));
  const rows = Math.max(1, Math.floor(maximum / columns));
  const latSpan = Math.max(1e-12, maxLat - minLat);
  const lngSpan = Math.max(1e-12, maxLng - minLng);
  const buckets = new Array(rows * columns);
  for (const item of results) {
    const lat = Number(item?.location?.lat);
    const lng = Number(item?.location?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const row = Math.min(rows - 1, Math.max(0, Math.floor(((lat - minLat) / latSpan) * rows)));
    const column = Math.min(columns - 1, Math.max(0, Math.floor(((lng - minLng) / lngSpan) * columns)));
    const index = row * columns + column;
    if (!buckets[index]) buckets[index] = item;
  }

  const sampled = [];
  const selected = new Set();
  for (const item of buckets) {
    if (!item || sampled.length >= maximum) continue;
    sampled.push(item);
    selected.add(item);
  }
  for (let index = 0; sampled.length < maximum && index < maximum; index += 1) {
    const item = results[Math.min(results.length - 1, Math.floor(((index + 0.5) * results.length) / maximum))];
    if (!selected.has(item)) {
      sampled.push(item);
      selected.add(item);
    }
  }
  for (const item of results) {
    if (sampled.length >= maximum) break;
    if (!selected.has(item)) {
      sampled.push(item);
      selected.add(item);
    }
  }
  return sampled;
}

export function coordinateExtents(points, label = "coordinates") {
  let minLat = Number.POSITIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  let minLng = Number.POSITIVE_INFINITY;
  let maxLng = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    const lat = Number(point?.lat);
    const lng = Number(point?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new Error(label + " contains an invalid coordinate.");
    }
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  }
  if (!Number.isFinite(minLat)) throw new Error(label + " must contain at least one coordinate.");
  return { minLat, maxLat, minLng, maxLng };
}

export function spatialHash(x, y, salt = 0) {
  let value = ((x * 73856093) ^ (y * 19349663) ^ (salt * 83492791)) >>> 0;
  value ^= value >>> 16;
  value = Math.imul(value, 2246822507) >>> 0;
  value ^= value >>> 13;
  value = Math.imul(value, 3266489909) >>> 0;
  return (value ^ (value >>> 16)) >>> 0;
}

export function pointInPolygon(point, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].lng;
    const yi = polygon[i].lat;
    const xj = polygon[j].lng;
    const yj = polygon[j].lat;
    const intersects = yi > point.lat !== yj > point.lat && point.lng < ((xj - xi) * (point.lat - yi)) / (yj - yi || Number.EPSILON) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}
