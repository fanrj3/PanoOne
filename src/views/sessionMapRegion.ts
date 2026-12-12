import L from "leaflet";
import type { MetadataCoordinate } from "../models/metadataSession";
export { parseRegionGeometry as regionCoordinatesFromPayload, regionAreaKm2, regionPayload } from "../lib/regionGeometry";

export function centeredRectangle(center: L.LatLng, corner: L.LatLng): MetadataCoordinate[] | null {
  const oppositeLatitude = 2 * center.lat - corner.lat;
  const oppositeLongitude = 2 * center.lng - corner.lng;
  if (Math.abs(corner.lat) > 85 || Math.abs(oppositeLatitude) > 85
    || Math.abs(corner.lng) > 180 || Math.abs(oppositeLongitude) > 180
    || Math.abs(corner.lat - center.lat) < 1e-9 || Math.abs(corner.lng - center.lng) < 1e-9) return null;
  const west = Math.min(corner.lng, oppositeLongitude);
  const east = Math.max(corner.lng, oppositeLongitude);
  const south = Math.min(corner.lat, oppositeLatitude);
  const north = Math.max(corner.lat, oppositeLatitude);
  return [[west, south], [east, south], [east, north], [west, north]];
}

export function scaleLatLngs(latlngs: unknown, anchor: L.LatLng, scale: number): unknown {
  if (Array.isArray(latlngs)) return latlngs.map((item) => scaleLatLngs(item, anchor, scale));
  const latlng = latlngs as L.LatLng;
  return L.latLng(anchor.lat + (latlng.lat - anchor.lat) * scale, anchor.lng + (latlng.lng - anchor.lng) * scale);
}
