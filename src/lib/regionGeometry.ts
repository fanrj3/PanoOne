import {
  parseRegionGeometry, regionBounds, regionContainingPolygonIndex, regionGeometriesEqual, regionPolygons, type RegionGeometry,
} from "../../service-runtime/region-geometry.js";
import type { MetadataCoordinate, MetadataSource } from "../models/metadataSession";

export type { RegionGeometry } from "../../service-runtime/region-geometry.js";
export { parseRegionGeometry, regionBounds, regionPolygons } from "../../service-runtime/region-geometry.js";

export function sourceRegionGeometry(source?: MetadataSource | null): RegionGeometry | null {
  if (source?.regionGeometry || source?.boundsCoordinates?.length) return parseRegionGeometry(source);
  if (source?.kind === "area" && source.bbox?.length) return parseRegionGeometry(source.bbox);
  return null;
}

export function editableRegionPolygons(geometry: RegionGeometry | null): MetadataCoordinate[][][] {
  if (!geometry) return [];
  return regionPolygons(geometry).map((polygon) => polygon.map((ring) => {
    const points = ring.map(([longitude, latitude]) => [longitude, latitude] as MetadataCoordinate);
    const first = points[0], last = points[points.length - 1];
    return first[0] === last[0] && first[1] === last[1] ? points.slice(0, -1) : points;
  }));
}

export function geometryFromEditablePolygons(polygons: MetadataCoordinate[][][]): RegionGeometry {
  return parseRegionGeometry({
    type: "MultiPolygon",
    coordinates: polygons.map((polygon) => polygon.map((ring) => [...ring, ring[0]])),
  });
}

export function regionIsRectangle(geometry: RegionGeometry | null): boolean {
  if (!geometry) return false;
  const polygons = regionPolygons(geometry);
  if (polygons.length !== 1 || polygons[0].length !== 1 || polygons[0][0].length !== 5) return false;
  const [west, south, east, north] = regionBounds(geometry);
  return polygons[0][0].every(([longitude, latitude]) => (longitude === west || longitude === east)
    && (latitude === south || latitude === north));
}

export function regionPayload(geometry: RegionGeometry): string {
  return `${JSON.stringify({
    type: "FeatureCollection",
    features: [{
      type: "Feature",
      properties: { generator: "PanoOn", createdAt: new Date().toISOString() },
      geometry: parseRegionGeometry(geometry),
    }],
  }, null, 2)}\n`;
}

function ringAreaKm2(points: number[][]): number {
  const radians = Math.PI / 180;
  const radius = 6371.0088;
  let sum = 0;
  for (let index = 0; index < points.length - 1; index += 1) {
    const [west, south] = points[index];
    const [east, north] = points[index + 1];
    sum += (east - west) * radians * (2 + Math.sin(south * radians) + Math.sin(north * radians));
  }
  return Math.abs(sum * radius * radius / 2);
}

export function regionAreaKm2(geometry: RegionGeometry | null): number {
  if (!geometry) return 0;
  return regionPolygons(geometry).reduce((total, polygon) => total + ringAreaKm2(polygon[0])
    - polygon.slice(1).reduce((holes, ring) => holes + ringAreaKm2(ring), 0), 0);
}

export function regionCounts(geometry: RegionGeometry | null): { polygons: number; holes: number; vertices: number } {
  const polygons = geometry ? regionPolygons(geometry) : [];
  return {
    polygons: polygons.length,
    holes: polygons.reduce((total, polygon) => total + polygon.length - 1, 0),
    vertices: polygons.reduce((total, polygon) => total + polygon.reduce((count, ring) => count + ring.length - 1, 0), 0),
  };
}

export function regionSelectionForPolygon(geometry: RegionGeometry, targetPolygon: MetadataCoordinate[][], targetRingIndex = 0): { polygonIndex: number; ringIndex: number } {
  const targetGeometry = geometryFromEditablePolygons([targetPolygon]);
  const polygonIndex = regionContainingPolygonIndex(geometry, targetGeometry);
  if (polygonIndex < 0) throw new Error("编辑后的多边形未保留在区域中。");
  if (targetRingIndex === 0) return { polygonIndex, ringIndex: 0 };
  const targetRing = parseRegionGeometry(targetPolygon[targetRingIndex]);
  const polygon = regionPolygons(geometry)[polygonIndex];
  const holeIndex = polygon.slice(1).findIndex((ring) => regionGeometriesEqual(parseRegionGeometry(ring), targetRing));
  return { polygonIndex, ringIndex: holeIndex < 0 ? 0 : holeIndex + 1 };
}

export function updateRegionVertex(geometry: RegionGeometry, polygonIndex: number, ringIndex: number, vertexIndex: number, point: MetadataCoordinate): RegionGeometry {
  const polygons = editableRegionPolygons(geometry);
  if (!polygons[polygonIndex]?.[ringIndex]?.[vertexIndex]) throw new Error("选择的区域顶点不存在。");
  polygons[polygonIndex][ringIndex][vertexIndex] = point;
  return geometryFromEditablePolygons(polygons);
}

export function translateRegionPolygon(geometry: RegionGeometry, polygonIndex: number, longitude: number, latitude: number): RegionGeometry {
  const polygons = editableRegionPolygons(geometry);
  if (!polygons[polygonIndex]) throw new Error("选择的多边形不存在。");
  polygons[polygonIndex] = polygons[polygonIndex].map((ring) => ring.map(([lng, lat]) => [lng + longitude, lat + latitude]));
  return geometryFromEditablePolygons(polygons);
}

export function removeRegionPart(geometry: RegionGeometry, polygonIndex: number, ringIndex: number): RegionGeometry | null {
  const polygons = editableRegionPolygons(geometry);
  if (!polygons[polygonIndex]?.[ringIndex]) throw new Error("选择的区域边界不存在。");
  if (ringIndex === 0) polygons.splice(polygonIndex, 1);
  else polygons[polygonIndex].splice(ringIndex, 1);
  return polygons.length ? geometryFromEditablePolygons(polygons) : null;
}
