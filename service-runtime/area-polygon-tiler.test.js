import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AREA_POLYGON_TILING_GENERATOR_VERSION,
  AREA_POLYGON_TILING_SCHEMA_VERSION,
  AreaPolygonTilingError,
  planDeterministicPolygonTiles,
} from "./area-polygon-tiler.js";

const MELBOURNE = [
  { lat: -37.8136, lng: 145.0406 },
  { lat: -37.8136, lng: 145 },
  { lat: -37.84, lng: 145 },
  { lat: -37.84, lng: 145.0406 },
];

describe("deterministic polygon tiler", () => {
  it("produces immutable row-major tiles with stable identity and complete area accounting", () => {
    const first = planDeterministicPolygonTiles({
      boundsCoordinates: MELBOURNE,
      targetTileSizeMeters: 1_500,
    });
    const second = planDeterministicPolygonTiles({
      boundsCoordinates: MELBOURNE.map((point) => ({ ...point })),
      targetTileSizeMeters: "1500",
      maxGridCells: 50,
    });

    assert.deepEqual(second, first);
    assert.equal(first.schemaVersion, AREA_POLYGON_TILING_SCHEMA_VERSION);
    assert.equal(first.generatorVersion, AREA_POLYGON_TILING_GENERATOR_VERSION);
    assert.match(first.planId, /^tiles-[a-f0-9]{16}$/);
    assert.match(first.fingerprint, /^sha256:[a-f0-9]{64}$/);
    assert.equal(first.grid.rowOrigin, "south");
    assert.equal(first.grid.columnOrigin, "west");
    assert.equal(first.grid.rows, 2);
    assert.equal(first.grid.columns, 3);
    assert.equal(first.grid.candidateTiles, 6);
    assert.equal(first.grid.includedTiles, 6);
    assert.equal(first.grid.excludedTiles, 0);
    assert.equal(first.summary.tileCount, first.tiles.length);
    assert.ok(Math.abs(first.summary.polygonAreaKm2 - first.summary.tiledIntersectionAreaKm2) <= 0.000001);
    assert.deepEqual(first.tiles.map((tile) => [tile.row, tile.column]), [
      [0, 0], [0, 1], [0, 2],
      [1, 0], [1, 1], [1, 2],
    ]);
    assert.equal(new Set(first.tiles.map((tile) => tile.tileId)).size, first.tiles.length);
    assert.ok(first.tiles.every((tile, index) => tile.index === index));
    assert.ok(first.tiles.every((tile) => tile.intersectionAreaKm2 > 0 && tile.coverageRatio > 0));
    assert.ok(first.tiles.every((tile) => tile.boundsCoordinates.length === 4));
    assert.ok(Object.isFrozen(first));
    assert.ok(Object.isFrozen(first.tiles));
    assert.ok(Object.isFrozen(first.tiles[0].bounds));
    assert.throws(() => first.tiles.push({}), TypeError);
  });

  it("canonicalizes winding, starting vertex, explicit closure, and redundant collinear points", () => {
    const canonical = planDeterministicPolygonTiles({
      boundsCoordinates: MELBOURNE,
      targetTileSizeMeters: 2_000,
    });
    const equivalent = [
      { lat: -37.84, lng: 145.0406 },
      { lat: -37.84, lng: 145.0203 },
      { lat: -37.84, lng: 145 },
      { lat: -37.8136, lng: 145 },
      { lat: -37.8136, lng: 145.0406 },
      { lat: -37.84, lng: 145.0406 },
    ];
    const normalized = planDeterministicPolygonTiles({
      boundsCoordinates: equivalent,
      targetTileSizeMeters: 2_000,
    });

    assert.deepEqual(normalized, canonical);
    assert.equal(normalized.canonicalPolygon.length, 4);

    for (let offset = 0; offset < MELBOURNE.length; offset += 1) {
      const rotated = [...MELBOURNE.slice(offset), ...MELBOURNE.slice(0, offset)];
      assert.equal(
        JSON.stringify(planDeterministicPolygonTiles({ boundsCoordinates: rotated, targetTileSizeMeters: 2_000 })),
        JSON.stringify(canonical),
      );
      assert.equal(
        JSON.stringify(planDeterministicPolygonTiles({ boundsCoordinates: [...rotated].reverse(), targetTileSizeMeters: 2_000 })),
        JSON.stringify(canonical),
      );
    }
  });

  it("excludes zero-area boundary contacts while preserving concave polygon area", () => {
    const concave = [
      { lat: 0, lng: 0 },
      { lat: 0, lng: 0.04 },
      { lat: 0.01, lng: 0.04 },
      { lat: 0.01, lng: 0.01 },
      { lat: 0.03, lng: 0.01 },
      { lat: 0.03, lng: 0.04 },
      { lat: 0.04, lng: 0.04 },
      { lat: 0.04, lng: 0 },
    ];
    const plan = planDeterministicPolygonTiles({
      boundsCoordinates: concave,
      targetTileSizeMeters: 1_100,
    });

    assert.ok(plan.grid.excludedTiles > 0);
    assert.ok(plan.tiles.length < plan.grid.candidateTiles);
    assert.ok(Math.abs(plan.summary.polygonAreaKm2 - plan.summary.tiledIntersectionAreaKm2) <= 0.000001);
    assert.ok(plan.tiles.every((tile) => tile.intersectionAreaKm2 > 0));
  });

  it("uses the plan fingerprint in every deterministic tile id", () => {
    const plan = planDeterministicPolygonTiles({
      boundsCoordinates: MELBOURNE,
      targetTileSizeMeters: 1_500,
    });

    assert.equal(plan.planId, "tiles-dd9ba5e750df9be1");
    assert.deepEqual(plan.tiles.map((tile) => tile.tileId), [
      "tiles-dd9ba5e750df9be1-r0000-c0000",
      "tiles-dd9ba5e750df9be1-r0000-c0001",
      "tiles-dd9ba5e750df9be1-r0000-c0002",
      "tiles-dd9ba5e750df9be1-r0001-c0000",
      "tiles-dd9ba5e750df9be1-r0001-c0001",
      "tiles-dd9ba5e750df9be1-r0001-c0002",
    ]);
  });

  it("preserves identity and area invariants across a deterministic multi-latitude corpus", () => {
    const random = seededRandom(0x64a9c3ef);
    for (let sample = 0; sample < 64; sample += 1) {
      const centerLat = -60 + random() * 120;
      const centerLng = -150 + random() * 300;
      const vertexCount = 5 + Math.floor(random() * 7);
      const baseRadius = 0.008 + random() * 0.02;
      const polygon = Array.from({ length: vertexCount }, (_, index) => {
        const angle = (Math.PI * 2 * index) / vertexCount + (random() - 0.5) * 0.18;
        const radius = baseRadius * (0.55 + random() * 0.45);
        return {
          lat: centerLat + Math.sin(angle) * radius,
          lng: centerLng + Math.cos(angle) * radius,
        };
      });
      const targetTileSizeMeters = 500 + Math.floor(random() * 1_500);
      const first = planDeterministicPolygonTiles({ boundsCoordinates: polygon, targetTileSizeMeters });
      const offset = sample % vertexCount;
      const rotated = [...polygon.slice(offset), ...polygon.slice(0, offset)].reverse();
      const equivalent = planDeterministicPolygonTiles({ boundsCoordinates: rotated, targetTileSizeMeters });

      assert.equal(JSON.stringify(equivalent), JSON.stringify(first), `sample ${sample} identity drifted`);
      assert.equal(first.summary.tileCount, first.tiles.length);
      assert.equal(new Set(first.tiles.map((tile) => tile.tileId)).size, first.tiles.length);
      assert.ok(first.tiles.every((tile, index) => tile.index === index && tile.intersectionAreaKm2 > 0));
      assert.ok(
        Math.abs(first.summary.polygonAreaKm2 - first.summary.tiledIntersectionAreaKm2) <= 0.000001,
        `sample ${sample} rounded area drifted`,
      );
      for (let index = 1; index < first.tiles.length; index += 1) {
        const previous = first.tiles[index - 1];
        const current = first.tiles[index];
        assert.ok(
          current.row > previous.row || (current.row === previous.row && current.column > previous.column),
          `sample ${sample} tile order drifted`,
        );
      }
    }
  });

  it("supports the bounded 10,000-cell planning ceiling without weakening identity", () => {
    const plan = planDeterministicPolygonTiles({
      boundsCoordinates: [
        { lat: 0, lng: 0 },
        { lat: 0, lng: 0.224 },
        { lat: 0.224, lng: 0.224 },
        { lat: 0.224, lng: 0 },
      ],
      targetTileSizeMeters: 250,
    });

    assert.equal(plan.grid.rows, 100);
    assert.equal(plan.grid.columns, 100);
    assert.equal(plan.grid.candidateTiles, 10_000);
    assert.equal(plan.tiles.length, 10_000);
    assert.equal(plan.tiles[0].tileId.endsWith("-r0000-c0000"), true);
    assert.equal(plan.tiles.at(-1).tileId.endsWith("-r0099-c0099"), true);
    assert.ok(Math.abs(plan.summary.polygonAreaKm2 - plan.summary.tiledIntersectionAreaKm2) <= 0.000001);
  });

  it("rejects ambiguous, invalid, and unbounded tiling requests with stable codes", () => {
    const cases = [
      [{ boundsCoordinates: [] }, "AREA_TILE_POLYGON_INVALID"],
      [{ boundsCoordinates: [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 0, lng: 2 }] }, "AREA_TILE_POLYGON_DEGENERATE"],
      [{ boundsCoordinates: [{ lat: 0, lng: 0 }, { lat: 1, lng: 1 }, { lat: 0, lng: 1 }, { lat: 1, lng: 0 }] }, "AREA_TILE_POLYGON_SELF_INTERSECTION"],
      [{ boundsCoordinates: [{ lat: 0, lng: 0 }, { lat: 0, lng: 2 }, { lat: 0, lng: 1 }, { lat: 1, lng: 1 }, { lat: 1, lng: 0 }] }, "AREA_TILE_POLYGON_SELF_INTERSECTION"],
      [{ boundsCoordinates: [{ lat: 0, lng: -179 }, { lat: 1, lng: -179 }, { lat: 1, lng: 179 }, { lat: 0, lng: 179 }] }, "AREA_TILE_ANTIMERIDIAN_UNSUPPORTED"],
      [{ boundsCoordinates: MELBOURNE, targetTileSizeMeters: 100 }, "AREA_TILE_SIZE_INVALID"],
      [{ boundsCoordinates: MELBOURNE, maxGridCells: 0 }, "AREA_TILE_LIMIT_INVALID"],
      [{ boundsCoordinates: MELBOURNE, targetTileSizeMeters: 250, maxGridCells: 1 }, "AREA_TILE_GRID_TOO_LARGE"],
      [{ boundsCoordinates: [{ lat: 86, lng: 0 }, { lat: 86, lng: 1 }, { lat: 84, lng: 0 }] }, "AREA_TILE_POLYGON_INVALID"],
      [{ boundsCoordinates: Array.from({ length: 1_026 }, (_, index) => ({ lat: Math.sin(index / 100) * 0.01, lng: index / 10_000 })) }, "AREA_TILE_POLYGON_TOO_COMPLEX"],
    ];

    for (const [input, code] of cases) {
      assert.throws(
        () => planDeterministicPolygonTiles(input),
        (error) => error instanceof AreaPolygonTilingError && error.code === code && error.message.startsWith(`${code}:`),
      );
    }
  });
});

function seededRandom(initialSeed) {
  let seed = initialSeed >>> 0;
  return () => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed / 0x1_0000_0000;
  };
}
