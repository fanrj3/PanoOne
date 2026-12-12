// JSTS 2.12.1 — SPDX-License-Identifier: EDL-1.0 OR EPL-1.0.
// One shared module preserves constructor identity in every geometry consumer.
// PointLocator is also exported for the geometry reference tests.
export { default as GeoJSONReader } from 'jsts/org/locationtech/jts/io/GeoJSONReader.js';
export { default as GeoJSONWriter } from 'jsts/org/locationtech/jts/io/GeoJSONWriter.js';
export { default as IsValidOp } from 'jsts/org/locationtech/jts/operation/valid/IsValidOp.js';
export { default as UnaryUnionOp } from 'jsts/org/locationtech/jts/operation/union/UnaryUnionOp.js';
export { default as RelateOp } from 'jsts/org/locationtech/jts/operation/relate/RelateOp.js';
export { default as InteriorPointArea } from 'jsts/org/locationtech/jts/algorithm/InteriorPointArea.js';
export { default as IndexedPointInAreaLocator } from 'jsts/org/locationtech/jts/algorithm/locate/IndexedPointInAreaLocator.js';
export { default as Coordinate } from 'jsts/org/locationtech/jts/geom/Coordinate.js';
export { default as Location } from 'jsts/org/locationtech/jts/geom/Location.js';
export { default as TopologyPreservingSimplifier } from 'jsts/org/locationtech/jts/simplify/TopologyPreservingSimplifier.js';
export { default as OverlayOp } from 'jsts/org/locationtech/jts/operation/overlay/OverlayOp.js';
export { default as PolygonExtracter } from 'jsts/org/locationtech/jts/geom/util/PolygonExtracter.js';
export { default as Envelope } from 'jsts/org/locationtech/jts/geom/Envelope.js';
export { default as STRtree } from 'jsts/org/locationtech/jts/index/strtree/STRtree.js';
export { default as RectangleLineIntersector } from 'jsts/org/locationtech/jts/algorithm/RectangleLineIntersector.js';
export { default as PointLocator } from 'jsts/org/locationtech/jts/algorithm/PointLocator.js';

