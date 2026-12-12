import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AREA_GAP_CATEGORIES,
  AREA_GAP_CLASSIFICATION_SCHEMA_VERSION,
  AREA_GAP_CLASSIFIER_VERSION,
  classifyAreaCoverageGaps,
} from "../plugins/panoone.gsv/collector/gap-classifier.mjs";

describe("area coverage gap classifier", () => {
  it("emits stable factual categories for planned, failed, filtered, and duplicate-only cells", () => {
    const cases = [
      ["covered", rawCell(0, 0)],
      ["no-probes-planned", null],
      ["unprocessed", rawCell(0, 0, {
        plannedProbes: 2,
        checkedProbes: 0,
        completedProbes: 0,
        candidateObservations: 0,
        acceptedObservations: 0,
        newUniquePanoIds: 0,
        distinctAcceptedPanoIds: 0,
      })],
      ["probes-failed", rawCell(0, 0, {
        plannedProbes: 2,
        checkedProbes: 2,
        completedProbes: 0,
        failedProbes: 2,
        candidateObservations: 0,
        acceptedObservations: 0,
        newUniquePanoIds: 0,
        distinctAcceptedPanoIds: 0,
      })],
      ["filtered-out", rawCell(0, 0, {
        candidateObservations: 2,
        acceptedObservations: 0,
        filteredObservations: 2,
        dateFilteredObservations: 2,
        newUniquePanoIds: 0,
        distinctAcceptedPanoIds: 0,
      })],
      ["duplicate-only", rawCell(0, 0, {
        candidateObservations: 2,
        acceptedObservations: 2,
        duplicateObservations: 2,
        newUniquePanoIds: 0,
        distinctAcceptedPanoIds: 1,
      })],
      ["no-street-view", emptyCell(0, 0)],
    ];

    for (const [expected, cell] of cases) {
      const result = classify({ rows: 1, columns: 1, cells: cell ? [cell] : [] });
      assert.equal(result.cells[0].category, expected);
      assert.equal(result.summary.byCategory[expected], 1);
      assert.equal(result.cells[0].isGap, expected !== "covered");
      if (expected === "filtered-out") assert.ok(result.cells[0].reasonCodes.includes("date-filtered-observations"));
    }
  });

  it("marks empty cells beside coverage as low-confidence retry gaps", () => {
    const result = classify({
      rows: 1,
      columns: 2,
      cells: [rawCell(0, 0), emptyCell(0, 1)],
    });
    const empty = result.cells.find((cell) => cell.cellId === "r0-c1");

    assert.equal(empty.category, "low-confidence-gap");
    assert.equal(empty.retryRecommended, true);
    assert.equal(empty.confidenceLevel, "medium");
    assert.ok(empty.reasonCodes.includes("adjacent-cells-have-coverage"));
  });

  it("labels large contiguous fully checked empty components as low-confidence expected empty", () => {
    const result = classify({
      rows: 1,
      columns: 3,
      cells: [emptyCell(0, 0), emptyCell(0, 1), emptyCell(0, 2)],
      outdoorOnly: true,
    });

    assert.equal(result.policy.expectedEmptyMinimumCellsResolved, 3);
    assert.equal(result.summary.byCategory["expected-empty"], 3);
    assert.equal(result.summary.retryRecommendedCells, 0);
    assert.ok(result.cells.every((cell) => cell.confidenceLevel === "low"));
    assert.ok(result.cells.every((cell) => cell.reasonCodes.includes("semantic-land-context-unavailable")));
    assert.ok(result.cells.every((cell) => cell.reasonCodes.includes("outdoor-only-query-active")));
  });

  it("detects a sparse covered cell relative to two covered neighbors", () => {
    const result = classify({
      rows: 1,
      columns: 3,
      cells: [
        rawCell(0, 0, denseMetrics()),
        rawCell(0, 1, {
          plannedProbes: 20,
          checkedProbes: 20,
          completedProbes: 20,
          candidateObservations: 1,
          acceptedObservations: 1,
          newUniquePanoIds: 1,
          distinctAcceptedPanoIds: 1,
        }),
        rawCell(0, 2, denseMetrics()),
      ],
    });
    const sparse = result.cells.find((cell) => cell.cellId === "r0-c1");

    assert.equal(sparse.category, "low-confidence-gap");
    assert.equal(sparse.retryRecommended, true);
    assert.ok(sparse.reasonCodes.includes("sparse-relative-to-covered-neighbors"));
  });

  it("keeps partial and mixed-failure work retryable without overstating the cause", () => {
    const partial = classify({
      rows: 1,
      columns: 1,
      cells: [rawCell(0, 0, {
        plannedProbes: 4,
        checkedProbes: 2,
        completedProbes: 2,
        candidateObservations: 0,
        acceptedObservations: 0,
        newUniquePanoIds: 0,
        distinctAcceptedPanoIds: 0,
      })],
    }).cells[0];
    const mixedFailure = classify({
      rows: 1,
      columns: 1,
      cells: [rawCell(0, 0, {
        plannedProbes: 4,
        checkedProbes: 4,
        completedProbes: 3,
        failedProbes: 1,
        candidateObservations: 0,
        acceptedObservations: 0,
        newUniquePanoIds: 0,
        distinctAcceptedPanoIds: 0,
      })],
    }).cells[0];

    assert.equal(partial.category, "unprocessed");
    assert.equal(partial.retryRecommended, true);
    assert.equal(mixedFailure.category, "low-confidence-gap");
    assert.ok(mixedFailure.reasonCodes.includes("partial-probe-failures"));
  });

  it("classifies only cells intersecting a concave selected polygon", () => {
    const result = classifyAreaCoverageGaps({
      cellGrid: grid(2, 2),
      cells: [],
      boundsCoordinates: [
        { lat: 0, lng: 0 },
        { lat: 0, lng: 2 },
        { lat: 1, lng: 2 },
        { lat: 1, lng: 1 },
        { lat: 2, lng: 1 },
        { lat: 2, lng: 0 },
      ],
    });

    assert.equal(result.summary.inAreaCells, 3);
    assert.equal(result.summary.outsideAreaCells, 1);
    assert.deepEqual(result.cells.map((cell) => cell.cellId), ["r0-c0", "r0-c1", "r1-c0"]);
  });

  it("keeps positive-area triangular intersections whose vertices lie on cell boundaries", () => {
    const result = classifyAreaCoverageGaps({
      cellGrid: grid(1, 1),
      cells: [],
      boundsCoordinates: [
        { lat: 0, lng: 0 },
        { lat: 0, lng: 1 },
        { lat: 1, lng: 0 },
      ],
    });

    assert.equal(result.summary.inAreaCells, 1);
    assert.equal(result.cells[0].category, "no-probes-planned");
  });

  it("returns a complete deterministic summary with every stable category key", () => {
    const first = classify({ rows: 1, columns: 2, cells: [rawCell(0, 0), emptyCell(0, 1)] });
    const second = classify({ rows: 1, columns: 2, cells: [emptyCell(0, 1), rawCell(0, 0)] });

    assert.equal(first.schemaVersion, AREA_GAP_CLASSIFICATION_SCHEMA_VERSION);
    assert.equal(first.classifierVersion, AREA_GAP_CLASSIFIER_VERSION);
    assert.deepEqual(Object.keys(first.summary.byCategory), AREA_GAP_CATEGORIES);
    assert.deepEqual(first, second);
    assert.equal(first.summary.inAreaCells, first.summary.gapCells + first.summary.coveredCells);
    assert.equal(
      Object.values(first.summary.byCategory).reduce((sum, value) => sum + value, 0),
      first.summary.inAreaCells,
    );
    assert.equal(
      Object.values(first.summary.byConfidence).reduce((sum, value) => sum + value, 0),
      first.summary.inAreaCells,
    );
    assert.equal(
      first.cells.filter((cell) => cell.retryRecommended).length,
      first.summary.retryRecommendedCells,
    );
  });

  it("rejects malformed grids and duplicate cells", () => {
    assert.throws(
      () => classifyAreaCoverageGaps({
        cellGrid: { ...grid(1, 1), totalCells: 2 },
        cells: [],
        boundsCoordinates: rectangle(1, 1),
      }),
      /totalCells/,
    );
    assert.throws(
      () => classify({ rows: 1, columns: 1, cells: [rawCell(0, 0), rawCell(0, 0)] }),
      /duplicate coverage QA cell/,
    );
    assert.throws(
      () => classify({
        rows: 1,
        columns: 1,
        cells: [rawCell(0, 0, { plannedProbes: 2, checkedProbes: 2, completedProbes: 1, failedProbes: 0 })],
      }),
      /must equal checkedProbes/,
    );
    assert.throws(
      () => classify({
        rows: 1,
        columns: 1,
        cells: [rawCell(0, 0, {
          candidateObservations: 1,
          acceptedObservations: 0,
          filteredObservations: 1,
          dateFilteredObservations: 2,
          newUniquePanoIds: 0,
          distinctAcceptedPanoIds: 0,
        })],
      }),
      /attributed filtered observations exceed/,
    );
  });
});

function classify({ rows, columns, cells, outdoorOnly = false }) {
  return classifyAreaCoverageGaps({
    cellGrid: grid(rows, columns),
    cells,
    boundsCoordinates: rectangle(rows, columns),
    outdoorOnly,
  });
}

function grid(rows, columns) {
  return {
    rows,
    columns,
    totalCells: rows * columns,
    extent: { south: 0, west: 0, north: rows, east: columns },
  };
}

function rectangle(rows, columns) {
  return [
    { lat: 0, lng: 0 },
    { lat: 0, lng: columns },
    { lat: rows, lng: columns },
    { lat: rows, lng: 0 },
  ];
}

function rawCell(row, column, overrides = {}) {
  return {
    cellId: `r${row}-c${column}`,
    row,
    column,
    plannedProbes: 1,
    checkedProbes: 1,
    completedProbes: 1,
    failedProbes: 0,
    probesWithCandidates: 1,
    emptyProbes: 0,
    candidateObservations: 1,
    acceptedObservations: 1,
    duplicateObservations: 0,
    filteredObservations: 0,
    outsideAreaObservations: 0,
    dateFilteredObservations: 0,
    copyrightFilteredObservations: 0,
    unattributedFilteredObservations: 0,
    newUniquePanoIds: 1,
    unprocessedProbes: 0,
    distinctAcceptedPanoIds: 1,
    ...overrides,
  };
}

function emptyCell(row, column) {
  return rawCell(row, column, {
    probesWithCandidates: 0,
    emptyProbes: 1,
    candidateObservations: 0,
    acceptedObservations: 0,
    newUniquePanoIds: 0,
    distinctAcceptedPanoIds: 0,
  });
}

function denseMetrics() {
  return {
    plannedProbes: 4,
    checkedProbes: 4,
    completedProbes: 4,
    candidateObservations: 4,
    acceptedObservations: 4,
    newUniquePanoIds: 4,
    distinctAcceptedPanoIds: 4,
  };
}
