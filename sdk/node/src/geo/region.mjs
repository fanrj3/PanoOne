import { GeoJSONReader, GeoJSONWriter, IsValidOp, UnaryUnionOp, RelateOp } from "../vendor/jsts.bundle.mjs";

export function parseRegionGeometry(input) {
  const reader = new GeoJSONReader();
  const polygons = [];
  collectPolygons(input, "region", polygons, reader);
  if (!polygons.length) throw new Error("区域需要至少一个有效的 Polygon。");
  const collection = reader.read({ type: "GeometryCollection", geometries: polygons });
  const geometry = UnaryUnionOp.union(collection);
  validateGeometry(geometry, "region");
  geometry.normalize();
  return new GeoJSONWriter().write(geometry);
}

export function regionPolygons(geometry) {
  if (geometry?.type === "Polygon") return [geometry.coordinates];
  if (geometry?.type === "MultiPolygon") return geometry.coordinates;
  throw new Error("区域几何需要使用 Polygon 或 MultiPolygon。");
}

export function regionBounds(geometry) {
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  for (const polygon of regionPolygons(geometry)) {
    for (const ring of polygon) {
      for (const [longitude, latitude] of ring) {
        west = Math.min(west, longitude);
        south = Math.min(south, latitude);
        east = Math.max(east, longitude);
        north = Math.max(north, latitude);
      }
    }
  }
  if (![west, south, east, north].every(Number.isFinite)) throw new Error("区域范围为空。");
  return [west, south, east, north];
}

export function regionLegacyBounds(geometry) {
  const polygons = regionPolygons(geometry);
  if (polygons.length !== 1 || polygons[0].length !== 1) return undefined;
  return polygons[0][0].slice(0, -1).map(([lng, lat]) => ({ lat, lng }));
}

export function regionGeometriesEqual(first, second) {
  const reader = new GeoJSONReader();
  return RelateOp.equalsTopo(reader.read(parseRegionGeometry(first)), reader.read(parseRegionGeometry(second)));
}

export function regionContainingPolygonIndex(geometry, target) {
  const reader = new GeoJSONReader();
  const targetGeometry = reader.read(parseRegionGeometry(target));
  return regionPolygons(geometry).findIndex((coordinates) =>
    RelateOp.covers(reader.read({ type: "Polygon", coordinates }), targetGeometry));
}

function collectPolygons(input, label, polygons, reader) {
  if (Array.isArray(input)) {
    const ring = input.length === 4 && input.every((value) => typeof value === "number")
      ? rectangleRing(input, label)
      : input.map((point) => Array.isArray(point) ? point : [point?.lng, point?.lat]);
    addPolygon([ring], label, polygons, reader);
    return;
  }
  if (!input || typeof input !== "object") throw new Error(`${label} 缺少有效的区域几何。`);
  if (input.regionGeometry !== undefined) {
    collectPolygons(input.regionGeometry, `${label}.regionGeometry`, polygons, reader);
    if (input.boundsCoordinates !== undefined
      && !regionGeometriesEqual(input.regionGeometry, input.boundsCoordinates)) {
      throw new Error(`${label}.regionGeometry 与 boundsCoordinates 的范围不一致。`);
    }
    return;
  }
  if (input.type === "FeatureCollection") {
    if (!Array.isArray(input.features) || !input.features.length) throw new Error(`${label}.features 需要包含区域要素。`);
    input.features.forEach((feature, index) => collectPolygons(feature, `${label}.features[${index}]`, polygons, reader));
    return;
  }
  if (input.type === "Feature") {
    collectPolygons(input.geometry, `${label}.geometry`, polygons, reader);
    return;
  }
  if (input.type === "Polygon") {
    addPolygon(input.coordinates, label, polygons, reader);
    return;
  }
  if (input.type === "MultiPolygon") {
    if (!Array.isArray(input.coordinates) || !input.coordinates.length) throw new Error(`${label}.coordinates 需要包含 Polygon。`);
    input.coordinates.forEach((polygon, index) => addPolygon(polygon, `${label}.coordinates[${index}]`, polygons, reader));
    return;
  }
  if (input.type !== undefined) throw new Error(`${label} 需要使用 Polygon 或 MultiPolygon。`);
  if (input.boundsCoordinates !== undefined) {
    collectPolygons(input.boundsCoordinates, `${label}.boundsCoordinates`, polygons, reader);
    return;
  }
  if (input.bbox !== undefined || input.bounds !== undefined) {
    collectPolygons(input.bbox ?? input.bounds, `${label}.bbox`, polygons, reader);
    return;
  }
  if (["west", "south", "east", "north"].every((key) => typeof input[key] === "number")) {
    collectPolygons([input.west, input.south, input.east, input.north], label, polygons, reader);
    return;
  }
  throw new Error(`${label} 缺少有效的区域几何。`);
}

function rectangleRing(bounds, label) {
  const [west, south, east, north] = bounds;
  if (!(west < east && south < north)) throw new Error(`${label} 的矩形范围无效。`);
  return [[west, south], [east, south], [east, north], [west, north]];
}

function addPolygon(coordinates, label, polygons, reader) {
  if (!Array.isArray(coordinates) || !coordinates.length) throw new Error(`${label} 需要包含外环。`);
  const rings = coordinates.map((ring, ringIndex) => {
    const ringLabel = `${label}.rings[${ringIndex}]`;
    if (!Array.isArray(ring) || ring.length < 3) throw new Error(`${ringLabel} 至少需要三个坐标。`);
    const points = ring.map((point, pointIndex) => {
      if (!Array.isArray(point) || point.length !== 2 || !point.every((value) => typeof value === "number" && Number.isFinite(value))
        || Math.abs(point[0]) > 180 || Math.abs(point[1]) > 85) {
        throw new Error(`${ringLabel}[${pointIndex}] 需要有效的 WGS84 坐标，纬度范围为 -85 至 85。`);
      }
      return [point[0], point[1]];
    });
    if (points[0][0] !== points.at(-1)[0] || points[0][1] !== points.at(-1)[1]) points.push([...points[0]]);
    if (points.length < 4) throw new Error(`${ringLabel} 至少需要三个不同的坐标。`);
    return points;
  });
  const polygon = { type: "Polygon", coordinates: rings };
  const geometry = reader.read(polygon);
  validateGeometry(geometry, label);
  const envelope = geometry.getEnvelopeInternal();
  if (envelope.getWidth() > 180) throw new Error(`${label} 的单个 Polygon 经度跨度不能超过 180 度。`);
  polygons.push(polygon);
}

function validateGeometry(geometry, label) {
  const error = new IsValidOp(geometry).getValidationError();
  if (geometry.isEmpty() || error || geometry.getArea() <= 0) {
    throw new Error(`${label} 的区域几何无效${error ? `：${error}` : "。"}`);
  }
}
