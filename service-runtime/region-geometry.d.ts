export type RegionCoordinate = [number, number];
export type RegionPolygon = RegionCoordinate[][];
export type RegionGeometry = { type: "Polygon"; coordinates: RegionPolygon }
  | { type: "MultiPolygon"; coordinates: RegionPolygon[] };
export function parseRegionGeometry(input: unknown): RegionGeometry;
export function regionPolygons(geometry: RegionGeometry): RegionPolygon[];
export function regionBounds(geometry: RegionGeometry): [number, number, number, number];
export function regionLegacyBounds(geometry: RegionGeometry): { lat: number; lng: number }[] | undefined;
export function regionGeometriesEqual(first: unknown, second: unknown): boolean;
export function regionContainingPolygonIndex(geometry: RegionGeometry, target: unknown): number;
