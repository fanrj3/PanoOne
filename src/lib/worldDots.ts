import land from '@/assets/geo/world-land-dots.json';
import countries from '@/assets/geo/world-country-lookup.json';

export const WORLD_LAND = land;
export const WORLD_WIDTH = land.width;
export const WORLD_HEIGHT = land.height;
export function projectWorld(longitude: number, latitude: number): [number, number] {
  return [(longitude - land.west) / (land.east - land.west) * land.width, (land.north - latitude) / (land.north - land.south) * land.height];
}
export function visibleWorldCoordinate(longitude: number, latitude: number) {
  return Number.isFinite(longitude) && Number.isFinite(latitude) && longitude >= land.west && longitude <= land.east && latitude >= land.south && latitude <= land.north;
}
export function worldFocusTransform(longitude: number, latitude: number, focused: boolean) {
  const scale = focused ? 2.6 : 1;
  const [x, y] = projectWorld(longitude, latitude);
  const tx = focused ? Math.min(0, Math.max(WORLD_WIDTH * (1 - scale), WORLD_WIDTH / 2 - x * scale)) : 0;
  const ty = focused ? Math.min(0, Math.max(WORLD_HEIGHT * (1 - scale), WORLD_HEIGHT / 2 - y * scale)) : 0;
  return { scale, tx, ty };
}
type Coordinate = [number, number];
type CountryPolygon = [string, [number, number, number, number], Coordinate[][]];
function insideRing(longitude: number, latitude: number, ring: Coordinate[]) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > latitude) !== (yj > latitude) && longitude < (xj - xi) * (latitude - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
// Bounded to <=256 observed metadata cells by the caller. Bounding boxes reject
// most polygons before a ray test; there is no reverse-geocoder or I/O.
export function worldCountryCode(longitude: number, latitude: number): string | null {
  for (const [code, [west, south, east, north], rings] of countries as CountryPolygon[]) {
    if (longitude < west || longitude > east || latitude < south || latitude > north) continue;
    if (insideRing(longitude, latitude, rings[0]) && !rings.slice(1).some(ring => insideRing(longitude, latitude, ring))) return code;
  }
  return null;
}
