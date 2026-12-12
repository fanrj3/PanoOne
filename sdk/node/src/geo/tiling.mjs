import { GeoJSONReader, GeoJSONWriter, OverlayOp, PolygonExtracter } from "../vendor/jsts.bundle.mjs";
import crypto from "node:crypto";
import { parseRegionGeometry, regionBounds, regionPolygons } from "./region.mjs";

export const AREA_POLYGON_TILING_SCHEMA_VERSION = 1;
export const AREA_POLYGON_TILING_GENERATOR_VERSION = "p6.4-deterministic-grid-v1";
export const AREA_REGION_TILING_SCHEMA_VERSION = 2;
export const AREA_REGION_TILING_GENERATOR_VERSION = "polygon-components-v2";
export const DEFAULT_AREA_TILE_SIZE_METERS = 2_000;
export const DEFAULT_AREA_TILE_MAX_GRID_CELLS = 10_000;

const COORDINATE_PRECISION = 7;
const AREA_PRECISION = 6;
const MAX_ABS_LATITUDE = 85;
const MAX_POLYGON_VERTICES = 1_024;
const MIN_TILE_SIZE_METERS = 250;
const MAX_TILE_SIZE_METERS = 100_000;
const MAX_GRID_CELL_LIMIT = 10_000;
const MIN_POLYGON_AREA_SQUARE_METERS = 1;
const MIN_INTERSECTION_AREA_SQUARE_METERS = 0.01;
const GEOMETRY_EPSILON = 1e-12;

export class AreaPolygonTilingError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = "AreaPolygonTilingError";
    this.code = code;
  }
}

export function planDeterministicPolygonTiles(input = {}) {
  if (input.regionGeometry !== undefined || input.boundsCoordinates === undefined && (input.bbox !== undefined || input.bounds !== undefined)) return planRegionTiles(input);
  const canonicalPolygon = canonicalizePolygon(input.boundsCoordinates);
  const targetTileSizeMeters = normalizeTileSize(input.targetTileSizeMeters);
  const maxGridCells = normalizeMaxGridCells(input.maxGridCells);
  const extent = polygonExtent(canonicalPolygon);
  const referenceLatitude = round((extent.south + extent.north) / 2, COORDINATE_PRECISION);
  const latitudeScale = latitudeMetersPerDegree(referenceLatitude);
  const longitudeScale = longitudeMetersPerDegree(referenceLatitude);
  const widthMeters = (extent.east - extent.west) * longitudeScale;
  const heightMeters = (extent.north - extent.south) * latitudeScale;
  const polygonAreaSquareMeters = polygonAreaDegrees(canonicalPolygon) * latitudeScale * longitudeScale;

  if (polygonAreaSquareMeters < MIN_POLYGON_AREA_SQUARE_METERS) {
    fail("AREA_TILE_POLYGON_DEGENERATE", "polygon area must be at least one square meter");
  }

  const rows = Math.max(1, Math.ceil(heightMeters / targetTileSizeMeters));
  const columns = Math.max(1, Math.ceil(widthMeters / targetTileSizeMeters));
  const candidateTiles = rows * columns;
  if (!Number.isSafeInteger(candidateTiles) || candidateTiles > maxGridCells) {
    fail(
      "AREA_TILE_GRID_TOO_LARGE",
      `grid requires ${candidateTiles} cells, above the configured limit of ${maxGridCells}`,
    );
  }

  const identity = tilePlanIdentity(canonicalPolygon, targetTileSizeMeters);
  const fingerprint = crypto.createHash("sha256").update(identity).digest("hex");
  const planId = `tiles-${fingerprint.slice(0, 16)}`;
  const rowDigits = Math.max(4, String(rows - 1).length);
  const columnDigits = Math.max(4, String(columns - 1).length);
  const tiles = [];
  let tiledIntersectionAreaSquareMeters = 0;

  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const rawBounds = boundsForCell(extent, rows, columns, row, column);
      const clipped = clipPolygonToRectangle(canonicalPolygon, rawBounds);
      const intersectionAreaSquareMeters = polygonAreaDegrees(clipped) * latitudeScale * longitudeScale;
      if (intersectionAreaSquareMeters <= MIN_INTERSECTION_AREA_SQUARE_METERS) continue;

      const bounds = roundBounds(rawBounds);
      const rectangleAreaSquareMeters = Math.max(
        MIN_INTERSECTION_AREA_SQUARE_METERS,
        (rawBounds.north - rawBounds.south)
          * latitudeScale
          * (rawBounds.east - rawBounds.west)
          * longitudeScale,
      );
      const index = tiles.length;
      tiledIntersectionAreaSquareMeters += intersectionAreaSquareMeters;
      tiles.push({
        tileId: `${planId}-r${String(row).padStart(rowDigits, "0")}-c${String(column).padStart(columnDigits, "0")}`,
        index,
        row,
        column,
        bounds,
        boundsCoordinates: rectangleCoordinates(bounds),
        intersectionAreaKm2: round(intersectionAreaSquareMeters / 1_000_000, AREA_PRECISION),
        coverageRatio: round(Math.min(1, intersectionAreaSquareMeters / rectangleAreaSquareMeters), AREA_PRECISION),
      });
    }
  }

  if (tiles.length === 0) {
    fail("AREA_TILE_POLYGON_DEGENERATE", "polygon does not intersect any positive-area grid cell");
  }

  const relativeAreaError = Math.abs(tiledIntersectionAreaSquareMeters - polygonAreaSquareMeters)
    / polygonAreaSquareMeters;
  if (relativeAreaError > 1e-8) {
    fail("AREA_TILE_GEOMETRY_INCONSISTENT", "tile intersections do not reproduce the source polygon area");
  }

  const result = {
    schemaVersion: AREA_POLYGON_TILING_SCHEMA_VERSION,
    generatorVersion: AREA_POLYGON_TILING_GENERATOR_VERSION,
    planId,
    fingerprint: `sha256:${fingerprint}`,
    canonicalPolygon,
    options: {
      targetTileSizeMeters,
      coordinatePrecision: COORDINATE_PRECISION,
    },
    grid: {
      rowOrigin: "south",
      columnOrigin: "west",
      rows,
      columns,
      candidateTiles,
      includedTiles: tiles.length,
      excludedTiles: candidateTiles - tiles.length,
      extent,
      referenceLatitude,
      actualTileWidthMeters: round(widthMeters / columns, 3),
      actualTileHeightMeters: round(heightMeters / rows, 3),
    },
    summary: {
      polygonAreaKm2: round(polygonAreaSquareMeters / 1_000_000, AREA_PRECISION),
      tiledIntersectionAreaKm2: round(tiledIntersectionAreaSquareMeters / 1_000_000, AREA_PRECISION),
      tileCount: tiles.length,
    },
    tiles,
  };

  return deepFreeze(result);
}

function planRegionTiles(input) {
  const regionGeometry = parseRegionGeometry(input);
  const targetTileSizeMeters = normalizeTileSize(input.targetTileSizeMeters);
  const maxGridCells = normalizeMaxGridCells(input.maxGridCells);
  const identity = JSON.stringify({ schemaVersion: AREA_REGION_TILING_SCHEMA_VERSION,
    generatorVersion: AREA_REGION_TILING_GENERATOR_VERSION, regionGeometry, targetTileSizeMeters });
  const fingerprint = crypto.createHash("sha256").update(identity).digest("hex");
  const planId = `tiles-${fingerprint.slice(0, 16)}`;
  const reader = new GeoJSONReader();
  const writer = new GeoJSONWriter();
  const grids = regionPolygons(regionGeometry).map((coordinates, index) => {
    const geometry = reader.read({ type: "Polygon", coordinates });
    const [west, south, east, north] = regionBounds({ type: "Polygon", coordinates });
    const extent = { west, south, east, north };
    const referenceLatitude = (south + north) / 2;
    const latitudeScale = latitudeMetersPerDegree(referenceLatitude);
    const longitudeScale = longitudeMetersPerDegree(referenceLatitude);
    const widthMeters = (east - west) * longitudeScale;
    const heightMeters = (north - south) * latitudeScale;
    const area = geometry.getArea() * latitudeScale * longitudeScale;
    if (area < MIN_POLYGON_AREA_SQUARE_METERS) fail("AREA_TILE_POLYGON_DEGENERATE", "区域面积至少需要一平方米。");
    const rows = Math.max(1, Math.ceil(heightMeters / targetTileSizeMeters));
    const columns = Math.max(1, Math.ceil(widthMeters / targetTileSizeMeters));
    return { componentId: `p${index}`, geometry, extent, referenceLatitude, latitudeScale, longitudeScale, rows, columns,
      area, candidateTiles: rows * columns, actualTileWidthMeters: widthMeters / columns, actualTileHeightMeters: heightMeters / rows };
  });
  const candidateTiles = grids.reduce((sum, grid) => sum + grid.candidateTiles, 0);
  if (!Number.isSafeInteger(candidateTiles) || candidateTiles > maxGridCells) {
    fail("AREA_TILE_GRID_TOO_LARGE", `全部区域需要 ${candidateTiles} 个候选格子，超过配置上限 ${maxGridCells}。`);
  }
  const tiles = [];
  let intersectionArea = 0;
  for (const grid of grids) {
    for (let row = 0; row < grid.rows; row += 1) {
      for (let column = 0; column < grid.columns; column += 1) {
        const bounds = boundsForCell(grid.extent, grid.rows, grid.columns, row, column);
        const rectangle = reader.read({ type: "Polygon", coordinates: [[
          [bounds.west, bounds.south], [bounds.east, bounds.south], [bounds.east, bounds.north],
          [bounds.west, bounds.north], [bounds.west, bounds.south],
        ]] });
        const clipped = OverlayOp.intersection(grid.geometry, rectangle);
        const intersection = clipped.getFactory().buildGeometry(PolygonExtracter.getPolygons(clipped));
        const area = intersection.getArea() * grid.latitudeScale * grid.longitudeScale;
        if (area <= 0) continue;
        intersection.normalize();
        const intersectionGeometry = writer.write(intersection);
        if (!["Polygon", "MultiPolygon"].includes(intersectionGeometry.type)) throw new Error("格子交集需要使用面几何。");
        intersectionArea += area;
        const rectangleArea = rectangle.getArea() * grid.latitudeScale * grid.longitudeScale;
        tiles.push({ tileId: `${planId}-${grid.componentId}-r${String(row).padStart(4, "0")}-c${String(column).padStart(4, "0")}`,
          index: tiles.length, componentId: grid.componentId, row, column, bounds,
          boundsCoordinates: rectangleCoordinates(bounds), regionGeometry: intersectionGeometry,
          intersectionAreaKm2: area / 1_000_000, coverageRatio: Math.min(1, area / rectangleArea) });
      }
    }
  }
  const originalArea = grids.reduce((sum, grid) => sum + grid.area, 0);
  if (!tiles.length || Math.abs(intersectionArea - originalArea) / originalArea > 1e-8) {
    fail("AREA_TILE_GEOMETRY_INCONSISTENT", "格子交集面积与完整区域面积不一致。");
  }
  const [west, south, east, north] = regionBounds(regionGeometry);
  return deepFreeze({ schemaVersion: AREA_REGION_TILING_SCHEMA_VERSION, generatorVersion: AREA_REGION_TILING_GENERATOR_VERSION,
    planId, fingerprint: `sha256:${fingerprint}`, regionGeometry, options: { targetTileSizeMeters },
    grid: { rowOrigin: "south", columnOrigin: "west", componentCount: grids.length, candidateTiles,
      includedTiles: tiles.length, excludedTiles: candidateTiles - tiles.length, extent: { west, south, east, north },
      components: grids.map(({ geometry, area, latitudeScale, longitudeScale, ...grid }) => grid) },
    summary: { polygonAreaKm2: originalArea / 1_000_000, tiledIntersectionAreaKm2: intersectionArea / 1_000_000, tileCount: tiles.length }, tiles });
}

function canonicalizePolygon(value) {
  if (!Array.isArray(value) || value.length < 3) {
    fail("AREA_TILE_POLYGON_INVALID", "boundsCoordinates must contain at least three points");
  }
  if (value.length > MAX_POLYGON_VERTICES + 1) {
    fail("AREA_TILE_POLYGON_TOO_COMPLEX", `polygon must contain at most ${MAX_POLYGON_VERTICES} effective vertices`);
  }

  let points = value.map((point, index) => normalizePoint(point, index));
  if (points.length > 1 && samePoint(points[0], points.at(-1))) points = points.slice(0, -1);
  points = removeConsecutiveDuplicates(points);
  points = removeCollinearVertices(points);
  if (points.length < 3) {
    fail("AREA_TILE_POLYGON_DEGENERATE", "polygon must contain at least three non-collinear vertices");
  }
  if (points.length > MAX_POLYGON_VERTICES) {
    fail("AREA_TILE_POLYGON_TOO_COMPLEX", `polygon must contain at most ${MAX_POLYGON_VERTICES} effective vertices`);
  }

  const unique = new Set(points.map(pointKey));
  if (unique.size !== points.length) {
    fail("AREA_TILE_POLYGON_INVALID", "polygon contains a repeated non-adjacent vertex");
  }

  if (points.every((point) => orientation(points[0], points[1], point) === 0)) {
    fail("AREA_TILE_POLYGON_DEGENERATE", "polygon must enclose a non-zero area");
  }

  for (let index = 0; index < points.length; index += 1) {
    const previous = points[(index + points.length - 1) % points.length];
    const current = points[index];
    const following = points[(index + 1) % points.length];
    if (orientation(previous, current, following) === 0) {
      fail("AREA_TILE_POLYGON_SELF_INTERSECTION", "adjacent polygon edges must not overlap or reverse direction");
    }
  }

  const extent = polygonExtent(points);
  if (extent.east - extent.west > 180) {
    fail("AREA_TILE_ANTIMERIDIAN_UNSUPPORTED", "polygons crossing the antimeridian are not supported by schema version 1");
  }
  assertSimplePolygon(points);

  const signedArea = signedPolygonAreaDegrees(points);
  if (Math.abs(signedArea) <= GEOMETRY_EPSILON) {
    fail("AREA_TILE_POLYGON_DEGENERATE", "polygon must enclose a non-zero area");
  }
  if (signedArea < 0) points.reverse();

  let firstIndex = 0;
  for (let index = 1; index < points.length; index += 1) {
    if (comparePoints(points[index], points[firstIndex]) < 0) firstIndex = index;
  }
  return [...points.slice(firstIndex), ...points.slice(0, firstIndex)];
}

function normalizePoint(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("AREA_TILE_POLYGON_INVALID", `coordinate ${index} must be an object`);
  }
  const lat = Number(value.lat);
  const lng = Number(value.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    fail("AREA_TILE_POLYGON_INVALID", `coordinate ${index} must contain finite lat and lng values`);
  }
  if (lat < -MAX_ABS_LATITUDE || lat > MAX_ABS_LATITUDE || lng < -180 || lng > 180) {
    fail("AREA_TILE_POLYGON_INVALID", `coordinate ${index} is outside the supported latitude or longitude range`);
  }
  return { lat: round(lat, COORDINATE_PRECISION), lng: round(lng, COORDINATE_PRECISION) };
}

function removeConsecutiveDuplicates(points) {
  const result = [];
  for (const point of points) {
    if (result.length === 0 || !samePoint(result.at(-1), point)) result.push(point);
  }
  if (result.length > 1 && samePoint(result[0], result.at(-1))) result.pop();
  return result;
}

function removeCollinearVertices(points) {
  let result = [...points];
  let changed = true;
  while (changed && result.length > 3) {
    changed = false;
    const next = [];
    for (let index = 0; index < result.length; index += 1) {
      const previous = result[(index + result.length - 1) % result.length];
      const current = result[index];
      const following = result[(index + 1) % result.length];
      if (pointOnSegment(current, previous, following)) {
        changed = true;
        continue;
      }
      next.push(current);
    }
    result = removeConsecutiveDuplicates(next);
  }
  return result;
}

function assertSimplePolygon(points) {
  for (let first = 0; first < points.length; first += 1) {
    const firstNext = (first + 1) % points.length;
    for (let second = first + 1; second < points.length; second += 1) {
      const secondNext = (second + 1) % points.length;
      if (first === second || firstNext === second || secondNext === first) continue;
      if (segmentsIntersect(points[first], points[firstNext], points[second], points[secondNext])) {
        fail("AREA_TILE_POLYGON_SELF_INTERSECTION", "polygon edges must not cross or overlap");
      }
    }
  }
}

function normalizeTileSize(value) {
  const number = value === undefined ? DEFAULT_AREA_TILE_SIZE_METERS : Number(value);
  if (!Number.isFinite(number) || number < MIN_TILE_SIZE_METERS || number > MAX_TILE_SIZE_METERS) {
    fail(
      "AREA_TILE_SIZE_INVALID",
      `targetTileSizeMeters must be between ${MIN_TILE_SIZE_METERS} and ${MAX_TILE_SIZE_METERS}`,
    );
  }
  return round(number, 3);
}

function normalizeMaxGridCells(value) {
  const number = value === undefined ? DEFAULT_AREA_TILE_MAX_GRID_CELLS : Number(value);
  if (!Number.isInteger(number) || number < 1 || number > MAX_GRID_CELL_LIMIT) {
    fail("AREA_TILE_LIMIT_INVALID", `maxGridCells must be an integer between 1 and ${MAX_GRID_CELL_LIMIT}`);
  }
  return number;
}

function tilePlanIdentity(canonicalPolygon, targetTileSizeMeters) {
  return JSON.stringify({
    schemaVersion: AREA_POLYGON_TILING_SCHEMA_VERSION,
    generatorVersion: AREA_POLYGON_TILING_GENERATOR_VERSION,
    canonicalPolygon: canonicalPolygon.map(({ lat, lng }) => [lat, lng]),
    targetTileSizeMeters,
  });
}

function polygonExtent(points) {
  let south = Number.POSITIVE_INFINITY;
  let west = Number.POSITIVE_INFINITY;
  let north = Number.NEGATIVE_INFINITY;
  let east = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    south = Math.min(south, point.lat);
    west = Math.min(west, point.lng);
    north = Math.max(north, point.lat);
    east = Math.max(east, point.lng);
  }
  return {
    south: round(south, COORDINATE_PRECISION),
    west: round(west, COORDINATE_PRECISION),
    north: round(north, COORDINATE_PRECISION),
    east: round(east, COORDINATE_PRECISION),
  };
}

function boundsForCell(extent, rows, columns, row, column) {
  const latitudeSpan = extent.north - extent.south;
  const longitudeSpan = extent.east - extent.west;
  return {
    south: extent.south + (latitudeSpan * row) / rows,
    west: extent.west + (longitudeSpan * column) / columns,
    north: extent.south + (latitudeSpan * (row + 1)) / rows,
    east: extent.west + (longitudeSpan * (column + 1)) / columns,
  };
}

function clipPolygonToRectangle(polygon, bounds) {
  let clipped = [...polygon];
  clipped = clipAgainstBoundary(
    clipped,
    (point) => point.lng >= bounds.west - GEOMETRY_EPSILON,
    (start, end) => intersectionAtLongitude(start, end, bounds.west),
  );
  clipped = clipAgainstBoundary(
    clipped,
    (point) => point.lng <= bounds.east + GEOMETRY_EPSILON,
    (start, end) => intersectionAtLongitude(start, end, bounds.east),
  );
  clipped = clipAgainstBoundary(
    clipped,
    (point) => point.lat >= bounds.south - GEOMETRY_EPSILON,
    (start, end) => intersectionAtLatitude(start, end, bounds.south),
  );
  return clipAgainstBoundary(
    clipped,
    (point) => point.lat <= bounds.north + GEOMETRY_EPSILON,
    (start, end) => intersectionAtLatitude(start, end, bounds.north),
  );
}

function clipAgainstBoundary(points, inside, intersection) {
  if (points.length === 0) return [];
  const output = [];
  let previous = points.at(-1);
  let previousInside = inside(previous);
  for (const current of points) {
    const currentInside = inside(current);
    if (currentInside) {
      if (!previousInside) output.push(intersection(previous, current));
      output.push(current);
    } else if (previousInside) {
      output.push(intersection(previous, current));
    }
    previous = current;
    previousInside = currentInside;
  }
  return removeConsecutiveDuplicates(output);
}

function intersectionAtLongitude(start, end, lng) {
  const span = end.lng - start.lng;
  if (Math.abs(span) <= GEOMETRY_EPSILON) return { lat: start.lat, lng };
  const ratio = (lng - start.lng) / span;
  return { lat: start.lat + (end.lat - start.lat) * ratio, lng };
}

function intersectionAtLatitude(start, end, lat) {
  const span = end.lat - start.lat;
  if (Math.abs(span) <= GEOMETRY_EPSILON) return { lat, lng: start.lng };
  const ratio = (lat - start.lat) / span;
  return { lat, lng: start.lng + (end.lng - start.lng) * ratio };
}

function rectangleCoordinates(bounds) {
  return [
    { lat: bounds.south, lng: bounds.west },
    { lat: bounds.south, lng: bounds.east },
    { lat: bounds.north, lng: bounds.east },
    { lat: bounds.north, lng: bounds.west },
  ];
}

function signedPolygonAreaDegrees(points) {
  if (points.length < 3) return 0;
  const origin = points[0];
  let sum = 0;
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index];
    const next = points[(index + 1) % points.length];
    const currentLng = current.lng - origin.lng;
    const currentLat = current.lat - origin.lat;
    const nextLng = next.lng - origin.lng;
    const nextLat = next.lat - origin.lat;
    sum += currentLng * nextLat - nextLng * currentLat;
  }
  return sum / 2;
}

function polygonAreaDegrees(points) {
  return Math.abs(signedPolygonAreaDegrees(points));
}

function segmentsIntersect(a, b, c, d) {
  const first = orientation(a, b, c);
  const second = orientation(a, b, d);
  const third = orientation(c, d, a);
  const fourth = orientation(c, d, b);
  if (first === 0 && pointOnSegment(c, a, b)) return true;
  if (second === 0 && pointOnSegment(d, a, b)) return true;
  if (third === 0 && pointOnSegment(a, c, d)) return true;
  if (fourth === 0 && pointOnSegment(b, c, d)) return true;
  return first !== second && third !== fourth;
}

function orientation(a, b, c) {
  const cross = (b.lng - a.lng) * (c.lat - a.lat) - (b.lat - a.lat) * (c.lng - a.lng);
  if (Math.abs(cross) <= GEOMETRY_EPSILON) return 0;
  return cross > 0 ? 1 : -1;
}

function pointOnSegment(point, start, end) {
  if (orientation(start, end, point) !== 0) return false;
  return point.lat >= Math.min(start.lat, end.lat) - GEOMETRY_EPSILON
    && point.lat <= Math.max(start.lat, end.lat) + GEOMETRY_EPSILON
    && point.lng >= Math.min(start.lng, end.lng) - GEOMETRY_EPSILON
    && point.lng <= Math.max(start.lng, end.lng) + GEOMETRY_EPSILON;
}

function latitudeMetersPerDegree(latitude) {
  const radians = (latitude * Math.PI) / 180;
  return 111_132.92
    - 559.82 * Math.cos(2 * radians)
    + 1.175 * Math.cos(4 * radians)
    - 0.0023 * Math.cos(6 * radians);
}

function longitudeMetersPerDegree(latitude) {
  const radians = (latitude * Math.PI) / 180;
  return 111_412.84 * Math.cos(radians)
    - 93.5 * Math.cos(3 * radians)
    + 0.118 * Math.cos(5 * radians);
}

function roundBounds(value) {
  return {
    south: round(value.south, COORDINATE_PRECISION),
    west: round(value.west, COORDINATE_PRECISION),
    north: round(value.north, COORDINATE_PRECISION),
    east: round(value.east, COORDINATE_PRECISION),
  };
}

function comparePoints(left, right) {
  return left.lat - right.lat || left.lng - right.lng;
}

function samePoint(left, right) {
  return Boolean(left && right && left.lat === right.lat && left.lng === right.lng);
}

function pointKey(point) {
  return `${point.lat.toFixed(COORDINATE_PRECISION)},${point.lng.toFixed(COORDINATE_PRECISION)}`;
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const nested of Object.values(value)) deepFreeze(nested);
  return value;
}

function round(value, digits) {
  return Number(value.toFixed(digits));
}

function fail(code, message) {
  throw new AreaPolygonTilingError(code, message);
}
