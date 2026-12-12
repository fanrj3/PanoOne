import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AREA_COVERAGE_QA_GENERATOR_VERSION,
  AREA_COVERAGE_QA_SCHEMA_VERSION,
  createAreaCoverageQaAccumulator,
} from "../plugins/panoone.gsv/collector/coverage-qa.mjs";

const boundsCoordinates = [
  { lat: -37.81, lng: 145.04 },
  { lat: -37.81, lng: 145.00 },
  { lat: -37.84, lng: 145.00 },
  { lat: -37.84, lng: 145.04 },
];

describe("area coverage QA summary", () => {
  it("preserves mixed probe outcomes and unprocessed work in deterministic cells", () => {
    const probes = [
      { lat: -37.839, lng: 145.001 },
      { lat: -37.839, lng: 145.039 },
      { lat: -37.811, lng: 145.001 },
      { lat: -37.811, lng: 145.039 },
    ];
    const accumulator = createAreaCoverageQaAccumulator({
      boundsCoordinates,
      probes,
      probeSpacingMeters: 40,
    });

    accumulator.recordProbe(probes[0], {
      status: "completed",
      candidateObservations: 3,
      acceptedObservations: 2,
      duplicateObservations: 1,
      filteredObservations: 1,
      outsideAreaObservations: 0,
      dateFilteredObservations: 0,
      copyrightFilteredObservations: 0,
      unattributedFilteredObservations: 1,
      newUniquePanoIds: 1,
      acceptedPanoIds: ["pano-a", "pano-a"],
    });
    accumulator.recordProbe(probes[1], { status: "completed" });
    accumulator.recordProbe(probes[2], { status: "failed" });

    const result = accumulator.snapshot();
    assert.equal(result.schemaVersion, AREA_COVERAGE_QA_SCHEMA_VERSION);
    assert.equal(result.generatorVersion, AREA_COVERAGE_QA_GENERATOR_VERSION);
    assert.deepEqual(result.probeSummary, {
      plannedProbes: 4,
      checkedProbes: 3,
      completedProbes: 2,
      failedProbes: 1,
      probesWithCandidates: 1,
      emptyProbes: 1,
      candidateObservations: 3,
      acceptedObservations: 2,
      duplicateObservations: 1,
      filteredObservations: 1,
      outsideAreaObservations: 0,
      dateFilteredObservations: 0,
      copyrightFilteredObservations: 0,
      unattributedFilteredObservations: 1,
      newUniquePanoIds: 1,
      unprocessedProbes: 1,
      distinctAcceptedPanoIds: 1,
      complete: false,
    });
    assert.equal(result.cellGrid.populatedCells, 4);
    assert.ok(result.cellGrid.totalCells <= result.cellGrid.maxCells);
    assert.deepEqual(
      result.cells.map((cell) => [cell.row, cell.column]),
      [...result.cells]
        .sort((left, right) => left.row - right.row || left.column - right.column)
        .map((cell) => [cell.row, cell.column]),
    );
    assert.equal(result.cells.reduce((sum, cell) => sum + cell.plannedProbes, 0), 4);
    assert.equal(result.cells.reduce((sum, cell) => sum + cell.checkedProbes, 0), 3);
    assert.equal(result.cells.reduce((sum, cell) => sum + cell.unprocessedProbes, 0), 1);
    assert.equal(result.gapClassification.schemaVersion, 1);
    assert.equal(
      result.gapClassification.summary.inAreaCells,
      result.gapClassification.summary.gapCells + result.gapClassification.summary.coveredCells,
    );
    assert.ok(result.gapClassification.cells.every((cell) => Number.isFinite(cell.center.lat) && Number.isFinite(cell.center.lng)));
    assert.doesNotThrow(() => JSON.stringify(result));
  });

  it("marks every remaining probe as failed for preflight failures", () => {
    const probes = [
      { lat: -37.83, lng: 145.01 },
      { lat: -37.82, lng: 145.02 },
    ];
    const accumulator = createAreaCoverageQaAccumulator({
      boundsCoordinates,
      probes,
      probeSpacingMeters: 463,
    });

    accumulator.recordAllRemainingAsFailed();
    const result = accumulator.snapshot();
    assert.equal(result.probeSummary.checkedProbes, 2);
    assert.equal(result.probeSummary.failedProbes, 2);
    assert.equal(result.probeSummary.unprocessedProbes, 0);
    assert.equal(result.probeSummary.complete, true);
    assert.equal(result.cells.reduce((sum, cell) => sum + cell.failedProbes, 0), 2);
    assert.ok(result.gapClassification.summary.byCategory["probes-failed"] > 0);
  });

  it("distinguishes a returned candidate from an empty probe when cancellation stops candidate processing", () => {
    const probe = { lat: -37.83, lng: 145.02 };
    const accumulator = createAreaCoverageQaAccumulator({
      boundsCoordinates,
      probes: [probe],
      probeSpacingMeters: 40,
    });

    accumulator.recordProbe(probe, { status: "completed", hasCandidates: true });
    const result = accumulator.snapshot();
    assert.equal(result.probeSummary.probesWithCandidates, 1);
    assert.equal(result.probeSummary.emptyProbes, 0);
    assert.equal(result.probeSummary.candidateObservations, 0);
  });

  it("caps grid cardinality for very large bounds", () => {
    const accumulator = createAreaCoverageQaAccumulator({
      boundsCoordinates: [
        { lat: 40.50, lng: -74.30 },
        { lat: 40.50, lng: -73.60 },
        { lat: 41.00, lng: -73.60 },
        { lat: 41.00, lng: -74.30 },
      ],
      probes: [{ lat: 40.75, lng: -73.95 }],
      probeSpacingMeters: 25,
      maxCells: 64,
    });

    const result = accumulator.snapshot();
    assert.ok(result.cellGrid.totalCells <= 64);
    assert.ok(result.cellGrid.targetCellSizeMeters > 200);
  });

  it("keeps serialized output bounded independently of probe count", () => {
    const probes = Array.from({ length: 10_000 }, (_, index) => ({
      lat: 40.50 + Math.floor(index / 100) * 0.001,
      lng: -74.30 + (index % 100) * 0.001,
    }));
    const accumulator = createAreaCoverageQaAccumulator({
      boundsCoordinates: [
        { lat: 40.50, lng: -74.30 },
        { lat: 40.50, lng: -74.20 },
        { lat: 40.60, lng: -74.20 },
        { lat: 40.60, lng: -74.30 },
      ],
      probes,
      probeSpacingMeters: 25,
      maxCells: 128,
    });

    const result = accumulator.snapshot();
    assert.equal(result.probeSummary.plannedProbes, 10_000);
    assert.equal(result.probeSummary.unprocessedProbes, 10_000);
    assert.ok(result.cells.length <= 128);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 128 * 1_024);
  });

  it("rejects unknown, duplicate, and internally inconsistent observations", () => {
    const probe = { lat: -37.83, lng: 145.02 };
    const accumulator = createAreaCoverageQaAccumulator({
      boundsCoordinates,
      probes: [probe],
      probeSpacingMeters: 40,
    });

    assert.throws(
      () => accumulator.recordProbe({ lat: -37.82, lng: 145.02 }),
      /was not planned/,
    );
    assert.throws(
      () => accumulator.recordProbe(probe, { candidateObservations: 1, acceptedObservations: 2 }),
      /exceed candidates/,
    );
    assert.throws(
      () => accumulator.recordProbe(probe, {
        candidateObservations: 1,
        filteredObservations: 1,
        dateFilteredObservations: 2,
      }),
      /attributed filtered observations exceed/,
    );
    accumulator.recordProbe(probe, { status: "completed" });
    assert.throws(() => accumulator.recordProbe(probe), /recorded twice/);
  });
});
