import {
  findAreaStrategyDefinition,
  implementedAreaStrategyIds,
} from "./area-strategy-contract.mjs";

export const AREA_BASELINE_SPEC_VERSION = 1;

const DEFAULT_STRATEGY_IDS = Object.freeze([
  "fast-geophoto",
  "dense-rpc-grid",
  "hybrid",
]);

const OPTIONAL_STRATEGY_IDS = Object.freeze([
  "official-metadata",
]);

export const areaBaselineSpecs = Object.freeze([
  createBaselineSpec({
    id: "melbourne-small",
    label: "Melbourne development sample",
    region: Object.freeze({
      countryCode: "AU",
      locality: "Melbourne",
      timezone: "Australia/Melbourne",
    }),
    sizeClass: "small",
    purpose: "Fast strategy-parity checks against the area used during PanoOn development.",
    boundsCoordinates: [
      { lat: -37.8136, lng: 145.0406 },
      { lat: -37.8136, lng: 145 },
      { lat: -37.84, lng: 145 },
      { lat: -37.84, lng: 145.0406 },
    ],
    expectedAreaKm2: Object.freeze({ min: 9.5, max: 11.5 }),
    crawlingDistanceMeters: 463,
    defaultStrategyIds: DEFAULT_STRATEGY_IDS,
    optionalStrategyIds: OPTIONAL_STRATEGY_IDS,
    notes: "Canonical small input. Result counts and timing belong in generated reports, not this spec.",
  }),
  createBaselineSpec({
    id: "new-york-medium",
    label: "New York medium dense-grid sample",
    region: Object.freeze({
      countryCode: "US",
      locality: "New York City",
      timezone: "America/New_York",
    }),
    sizeClass: "medium",
    purpose: "Medium-area parity and throughput checks over a dense urban street grid.",
    boundsCoordinates: [
      { lat: 40.775, lng: -73.885 },
      { lat: 40.775, lng: -73.975 },
      { lat: 40.7, lng: -73.975 },
      { lat: 40.7, lng: -73.885 },
    ],
    expectedAreaKm2: Object.freeze({ min: 55, max: 70 }),
    crawlingDistanceMeters: 463,
    defaultStrategyIds: DEFAULT_STRATEGY_IDS,
    optionalStrategyIds: OPTIONAL_STRATEGY_IDS,
    notes: "Canonical medium input near the requested 60 km2 scale. It does not assert a live PanoID count.",
  }),
]);

export const areaBaselineIds = Object.freeze(areaBaselineSpecs.map((spec) => spec.id));

export function findAreaBaselineSpec(areaId) {
  return areaBaselineSpecs.find((spec) => spec.id === areaId) ?? null;
}

export function calculatePolygonAreaKm2(points) {
  if (!Array.isArray(points) || points.length < 3) return 0;
  const meanLat = points.reduce((sum, point) => sum + point.lat, 0) / points.length;
  const metersPerLat = 111_320;
  const metersPerLng = Math.max(1, metersPerLat * Math.cos((meanLat * Math.PI) / 180));
  const projected = points.map((point) => ({
    x: point.lng * metersPerLng,
    y: point.lat * metersPerLat,
  }));
  let twiceArea = 0;
  for (let index = 0; index < projected.length; index += 1) {
    const next = projected[(index + 1) % projected.length];
    twiceArea += projected[index].x * next.y - next.x * projected[index].y;
  }
  return Math.abs(twiceArea) / 2 / 1_000_000;
}

export function validateAreaBaselineSpec(spec) {
  assert(spec && typeof spec === "object", "Area baseline spec must be an object");
  assert(spec.specVersion === AREA_BASELINE_SPEC_VERSION, "Area baseline specVersion must be 1");
  assert(typeof spec.id === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(spec.id), "Area baseline id must be kebab-case");
  assert(typeof spec.label === "string" && spec.label.length > 0, `${spec.id} label is required`);
  assert(spec.region && typeof spec.region === "object", `${spec.id} region is required`);
  for (const key of ["countryCode", "locality", "timezone"]) {
    assert(typeof spec.region[key] === "string" && spec.region[key].length > 0, `${spec.id} region.${key} is required`);
  }
  assert(["small", "medium"].includes(spec.sizeClass), `${spec.id} sizeClass must be small or medium`);
  assert(typeof spec.purpose === "string" && spec.purpose.length >= 20, `${spec.id} purpose must be useful`);
  validateBounds(spec.id, spec.boundsCoordinates);
  const calculatedAreaKm2 = calculatePolygonAreaKm2(spec.boundsCoordinates);
  assert(Number.isFinite(spec.areaKm2) && spec.areaKm2 > 0, `${spec.id} areaKm2 must be positive`);
  assert(Math.abs(spec.areaKm2 - calculatedAreaKm2) < 0.01, `${spec.id} areaKm2 must match its bounds`);
  assert(spec.expectedAreaKm2 && typeof spec.expectedAreaKm2 === "object", `${spec.id} expectedAreaKm2 is required`);
  assert(Number.isFinite(spec.expectedAreaKm2.min) && spec.expectedAreaKm2.min > 0, `${spec.id} expectedAreaKm2.min must be positive`);
  assert(Number.isFinite(spec.expectedAreaKm2.max) && spec.expectedAreaKm2.max > spec.expectedAreaKm2.min, `${spec.id} expectedAreaKm2.max must exceed min`);
  assert(spec.areaKm2 >= spec.expectedAreaKm2.min && spec.areaKm2 <= spec.expectedAreaKm2.max, `${spec.id} areaKm2 is outside its expected range`);
  assert(Number.isFinite(spec.crawlingDistanceMeters) && spec.crawlingDistanceMeters >= 10, `${spec.id} crawlingDistanceMeters must be at least 10`);
  validateStrategies(spec.id, spec.defaultStrategyIds, spec.optionalStrategyIds);
  assert(typeof spec.notes === "string" && spec.notes.length >= 20, `${spec.id} notes must explain intended use`);
}

function createBaselineSpec(fields) {
  const boundsCoordinates = Object.freeze(fields.boundsCoordinates.map((point) => Object.freeze({ ...point })));
  const spec = {
    specVersion: AREA_BASELINE_SPEC_VERSION,
    ...fields,
    boundsCoordinates,
    areaKm2: Number(calculatePolygonAreaKm2(boundsCoordinates).toFixed(2)),
  };
  validateAreaBaselineSpec(spec);
  return Object.freeze(spec);
}

function validateBounds(areaId, points) {
  assert(Array.isArray(points) && points.length >= 3, `${areaId} boundsCoordinates must contain at least three points`);
  const uniquePoints = new Set();
  for (const point of points) {
    assert(point && typeof point === "object", `${areaId} bounds point must be an object`);
    assert(Number.isFinite(point.lat) && point.lat >= -90 && point.lat <= 90, `${areaId} bounds point lat is invalid`);
    assert(Number.isFinite(point.lng) && point.lng >= -180 && point.lng <= 180, `${areaId} bounds point lng is invalid`);
    uniquePoints.add(`${point.lat},${point.lng}`);
  }
  assert(uniquePoints.size >= 3, `${areaId} boundsCoordinates must contain at least three unique points`);
  assert(calculatePolygonAreaKm2(points) > 0, `${areaId} boundsCoordinates must enclose a non-zero area`);
}

function validateStrategies(areaId, defaultStrategyIds, optionalStrategyIds) {
  assert(Array.isArray(defaultStrategyIds) && defaultStrategyIds.length > 0, `${areaId} defaultStrategyIds are required`);
  assert(Array.isArray(optionalStrategyIds), `${areaId} optionalStrategyIds must be an array`);
  const allIds = [...defaultStrategyIds, ...optionalStrategyIds];
  assert(new Set(allIds).size === allIds.length, `${areaId} strategy IDs must be unique across default and optional lists`);
  for (const strategyId of allIds) {
    assert(implementedAreaStrategyIds.includes(strategyId), `${areaId} strategy ${strategyId} must be implemented`);
  }
  for (const strategyId of defaultStrategyIds) {
    const definition = findAreaStrategyDefinition(strategyId);
    assert(definition?.credentialRequirement !== "server-google-key-required", `${areaId} default strategy ${strategyId} must not require a Google key`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
