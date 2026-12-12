import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findAreaStrategyDefinition } from "./area-strategy-contract.mjs";

export const AREA_VALIDATION_DATASET_SCHEMA_VERSION = 1;
export const AREA_VALIDATION_DATASET_VERSION = "p6.5-mocked-area-validation-v1";
export const AREA_VALIDATION_MANIFEST_SCHEMA_VERSION = 1;
export const AREA_VALIDATION_MANIFEST_VERSION = "p6.5-mocked-area-validation-manifest-v1";
export const AREA_VALIDATION_SUITE_ID = "p6.5-mocked-area-validation";

const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(moduleDirectory, "../..");
export const AREA_VALIDATION_DATASET_DIRECTORY = path.join(
  repoRoot,
  "baselines",
  "area-validation",
  "p6.5",
);

const PROBE_STATUSES = Object.freeze(["completed", "failed", "unprocessed"]);
const FAILURE_CATEGORIES = Object.freeze(["timeout", "http-429", "http-5xx", "quota", "transport", "parse", "unknown"]);
const FILTER_REASONS = Object.freeze(["outside-area", "date", "copyright"]);
const DECISIONS = Object.freeze(["accepted", "filtered"]);
const MAX_DATASETS = 32;
const MAX_PROBES = 4_096;
const SAFE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_PANO_ID = /^mock_[a-z0-9_]{1,120}$/;
const SECRET_OR_LOCATION_PATTERN = /(?:AIza[0-9A-Za-z_-]{20,}|\bBearer\s+[0-9A-Za-z._~-]{16,}|https?:\/\/|[A-Za-z]:\\|\/home\/|\/Users\/)/i;

const PROVENANCE = Object.freeze({
  mode: "deterministic-mock",
  source: "hand-authored-synthetic",
  networkAccess: "forbidden",
  credentialRequirement: "none",
});

const DEFINITIONS = Object.freeze([
  Object.freeze({
    datasetId: "dense-urban-parity",
    title: "Dense urban parity with deterministic duplicates",
    description: "Healthy compact-grid fixture with empty probes, repeated observations, stable dates, and broad accepted-cell coverage.",
    tags: Object.freeze(["dense", "duplicates", "healthy"]),
    boundsCoordinates: rectangle(10, 20, 10.03, 20.03),
    rows: 3,
    columns: 3,
    probeSpacingMeters: 250,
    crawlingDistanceMeters: 100,
    strategyId: "dense-rpc-grid",
    concurrency: 3,
    filters: filters("2018-01", "2025-12", "Mock Street View"),
    outcomes: Object.freeze([
      completed(12, accepted("mock_dense_a", 2024, 1), accepted("mock_dense_b", 2023, 2)),
      completed(18, accepted("mock_dense_a", 2024, 1), accepted("mock_dense_c", 2022, 3)),
      completed(8),
      completed(14, accepted("mock_dense_d", 2021, 4)),
      completed(20, accepted("mock_dense_d", 2021, 4), accepted("mock_dense_e", 2020, 5)),
      completed(11, accepted("mock_dense_f", 2024, 6)),
      completed(16, accepted("mock_dense_b", 2023, 2)),
      completed(7),
      completed(13, accepted("mock_dense_g", 2025, 7)),
    ]),
  }),
  Object.freeze({
    datasetId: "transient-pressure-recovery",
    title: "Transient timeout and HTTP pressure recovery",
    description: "Mixed deterministic successes, empty probes, timeout, HTTP 429, and HTTP 5xx outcomes for degraded-run validation.",
    tags: Object.freeze(["adaptive-pressure", "failures", "recovery"]),
    boundsCoordinates: rectangle(11, 21, 11.03, 21.04),
    rows: 3,
    columns: 4,
    probeSpacingMeters: 250,
    crawlingDistanceMeters: 100,
    strategyId: "dense-rpc-grid",
    concurrency: 4,
    filters: filters("2018-01", "2025-12", "Mock Street View"),
    outcomes: Object.freeze([
      completed(10, accepted("mock_pressure_a", 2024, 1)),
      failed(60, "timeout"),
      completed(12, accepted("mock_pressure_b", 2023, 2)),
      failed(40, "http-429"),
      completed(15, accepted("mock_pressure_c", 2022, 3)),
      completed(11, accepted("mock_pressure_a", 2024, 1)),
      failed(55, "http-5xx"),
      completed(9),
      completed(14, accepted("mock_pressure_d", 2021, 4)),
      completed(13, accepted("mock_pressure_e", 2020, 5)),
      completed(16, accepted("mock_pressure_e", 2020, 5)),
      completed(8),
    ]),
  }),
  Object.freeze({
    datasetId: "filtered-sparse-boundary",
    title: "Sparse accepted coverage with explicit filter causes",
    description: "Boundary-oriented fixture separating accepted, empty, date-filtered, copyright-filtered, and outside-area observations.",
    tags: Object.freeze(["filters", "outside-area", "sparse"]),
    boundsCoordinates: rectangle(12, 22, 12.03, 22.04),
    rows: 3,
    columns: 4,
    probeSpacingMeters: 250,
    crawlingDistanceMeters: 100,
    strategyId: "dense-rpc-grid",
    concurrency: 3,
    filters: filters("2020-01", "2025-12", "Allowed Mock"),
    outcomes: Object.freeze([
      completed(10, accepted("mock_filter_a", 2024, 1, "Allowed Mock")),
      completed(11, filtered("mock_filter_old", 2015, 2, "Allowed Mock", "date")),
      completed(12, filtered("mock_filter_copyright_1", 2023, 3, "Blocked Mock", "copyright")),
      completed(9, filtered("mock_filter_outside_1", 2023, 4, "Allowed Mock", "outside-area", { lat: 12.04, lng: 22.05 })),
      completed(14, accepted("mock_filter_b", 2023, 5, "Allowed Mock")),
      completed(13, accepted("mock_filter_b", 2023, 5, "Allowed Mock")),
      completed(12, filtered("mock_filter_future", 2028, 6, "Allowed Mock", "date")),
      completed(15, filtered("mock_filter_copyright_2", 2022, 7, "Other Mock", "copyright")),
      completed(10, filtered("mock_filter_outside_2", 2021, 8, "Allowed Mock", "outside-area", { lat: 11.99, lng: 21.99 })),
      completed(16, accepted("mock_filter_c", 2022, 9, "Allowed Mock")),
      completed(8),
      completed(7),
    ]),
  }),
  Object.freeze({
    datasetId: "cancelled-partial-harvest",
    title: "Cancelled harvest with preserved partial facts",
    description: "Partially checked grid with successes, duplicate evidence, two failures, one empty response, and ten unprocessed probes.",
    tags: Object.freeze(["cancellation", "partial", "unprocessed"]),
    boundsCoordinates: rectangle(13, 23, 13.04, 23.04),
    rows: 4,
    columns: 4,
    probeSpacingMeters: 250,
    crawlingDistanceMeters: 100,
    strategyId: "dense-rpc-grid",
    concurrency: 4,
    filters: filters("2018-01", "2025-12", "Mock Street View"),
    outcomes: Object.freeze([
      completed(10, accepted("mock_partial_a", 2024, 1)),
      completed(12, accepted("mock_partial_b", 2023, 2)),
      failed(50, "timeout"),
      completed(11, accepted("mock_partial_a", 2024, 1)),
      failed(45, "http-5xx"),
      completed(8),
      ...Array.from({ length: 10 }, () => unprocessed()),
    ]),
  }),
]);

export const areaValidationDatasetIds = Object.freeze(DEFINITIONS.map((definition) => definition.datasetId));

export function buildMockedAreaValidationDatasets() {
  const datasets = DEFINITIONS.map(buildDataset);
  for (const dataset of datasets) validateAreaValidationDataset(dataset);
  return deepFreeze(datasets);
}

export function deriveAreaValidationExpected(dataset) {
  const probes = dataset.probes;
  const acceptedPanoIds = new Map();
  const acceptedCells = new Set();
  const errorsByCategory = orderedCounter(FAILURE_CATEGORIES);
  const filterReasons = orderedCounter(FILTER_REASONS);
  let checkedProbes = 0;
  let completedProbes = 0;
  let failedProbes = 0;
  let unprocessedProbes = 0;
  let emptyProbes = 0;
  let candidateObservations = 0;
  let acceptedObservations = 0;
  let filteredObservations = 0;
  let duplicateObservations = 0;
  let totalResponseLatencyMillis = 0;
  const laneAvailableAt = Array.from({ length: dataset.collection.concurrency }, () => 0);

  for (const probe of probes) {
    if (probe.status === "unprocessed") {
      unprocessedProbes += 1;
      continue;
    }
    checkedProbes += 1;
    totalResponseLatencyMillis += probe.latencyMillis;
    const lane = earliestLane(laneAvailableAt);
    laneAvailableAt[lane] += probe.latencyMillis;
    if (probe.status === "failed") {
      failedProbes += 1;
      errorsByCategory[probe.failureCategory] += 1;
      continue;
    }
    completedProbes += 1;
    if (probe.observations.length === 0) emptyProbes += 1;
    for (const observation of probe.observations) {
      candidateObservations += 1;
      if (observation.decision === "filtered") {
        filteredObservations += 1;
        filterReasons[observation.filterReason] += 1;
        continue;
      }
      acceptedObservations += 1;
      acceptedCells.add(`${probe.row}:${probe.column}`);
      if (acceptedPanoIds.has(observation.panoId)) duplicateObservations += 1;
      else acceptedPanoIds.set(observation.panoId, observation);
    }
  }

  const virtualDurationMillis = Math.max(...laneAvailableAt, 0);
  const seconds = Math.max(0.001, virtualDurationMillis / 1_000);
  const cellsTotal = dataset.area.rows * dataset.area.columns;
  return {
    state: unprocessedProbes > 0 ? "cancelled" : "completed",
    plannedProbes: probes.length,
    checkedProbes,
    completedProbes,
    failedProbes,
    unprocessedProbes,
    emptyProbes,
    candidateObservations,
    acceptedObservations,
    filteredObservations,
    duplicateObservations,
    uniquePanoIdCount: acceptedPanoIds.size,
    errorRate: ratio(failedProbes, checkedProbes),
    duplicateRatio: ratio(duplicateObservations, acceptedObservations),
    errorsByCategory: compactCounter(errorsByCategory),
    filterReasons: compactCounter(filterReasons),
    spatialCoverage: {
      cellsTotal,
      cellsWithAcceptedPanoIds: acceptedCells.size,
      coverageRatio: ratio(acceptedCells.size, cellsTotal),
    },
    dateDistribution: dateDistribution(acceptedPanoIds.values()),
    virtualTiming: {
      model: "greedy-fixed-concurrency-v1",
      requestCount: checkedProbes,
      totalResponseLatencyMillis,
      durationMillis: virtualDurationMillis,
      requestsPerSecond: Number((checkedProbes / seconds).toFixed(2)),
      uniquePanoIdsPerSecond: Number((acceptedPanoIds.size / seconds).toFixed(2)),
    },
  };
}

export function validateAreaValidationDataset(dataset) {
  assertPlainObject(dataset, "dataset");
  assertExactKeys(dataset, [
    "schemaVersion",
    "datasetVersion",
    "recordType",
    "datasetId",
    "title",
    "description",
    "tags",
    "provenance",
    "area",
    "collection",
    "probes",
    "expected",
  ], "dataset");
  assert(dataset.schemaVersion === AREA_VALIDATION_DATASET_SCHEMA_VERSION, "Dataset schemaVersion must be 1");
  assert(dataset.datasetVersion === AREA_VALIDATION_DATASET_VERSION, "Dataset version is unsupported");
  assert(dataset.recordType === "area-validation-dataset", "Dataset recordType is unsupported");
  assert(SAFE_ID.test(dataset.datasetId), "Dataset ID must be kebab-case");
  assertSafeText(dataset.title, "Dataset title", 8, 120);
  assertSafeText(dataset.description, "Dataset description", 40, 500);
  validateTags(dataset.tags, dataset.datasetId);
  assertDeepEqual(dataset.provenance, PROVENANCE, `${dataset.datasetId} provenance must be canonical`);
  const extent = validateArea(dataset.area, dataset.datasetId);
  validateCollection(dataset.collection, dataset.datasetId);
  validateProbes(dataset.probes, dataset, extent);
  assertPlainObject(dataset.expected, `${dataset.datasetId} expected`);
  const derived = deriveAreaValidationExpected(dataset);
  assertDeepEqual(dataset.expected, derived, `${dataset.datasetId} expected metrics do not match probe facts`);
  assertNoSecretsOrLocations(dataset, dataset.datasetId);
  return dataset;
}

export function serializeAreaValidationDataset(dataset) {
  validateAreaValidationDataset(dataset);
  return Buffer.from(`${JSON.stringify(dataset, null, 2)}\n`, "utf8");
}

export function buildAreaValidationManifest(datasets) {
  assert(Array.isArray(datasets) && datasets.length > 0 && datasets.length <= MAX_DATASETS, "Dataset suite size is invalid");
  const sorted = [...datasets].sort((left, right) => left.datasetId.localeCompare(right.datasetId));
  const seen = new Set();
  const entries = sorted.map((dataset) => {
    validateAreaValidationDataset(dataset);
    assert(!seen.has(dataset.datasetId), `Duplicate dataset ${dataset.datasetId}`);
    seen.add(dataset.datasetId);
    const bytes = serializeAreaValidationDataset(dataset);
    return {
      datasetId: dataset.datasetId,
      file: datasetFileName(dataset.datasetId),
      sha256: `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`,
      bytes: bytes.length,
      tags: [...dataset.tags],
      expectedState: dataset.expected.state,
      plannedProbes: dataset.expected.plannedProbes,
      checkedProbes: dataset.expected.checkedProbes,
      failedProbes: dataset.expected.failedProbes,
      uniquePanoIdCount: dataset.expected.uniquePanoIdCount,
      coverageRatio: dataset.expected.spatialCoverage.coverageRatio,
      virtualDurationMillis: dataset.expected.virtualTiming.durationMillis,
    };
  });
  const states = { completed: 0, cancelled: 0 };
  for (const dataset of sorted) states[dataset.expected.state] += 1;
  return {
    schemaVersion: AREA_VALIDATION_MANIFEST_SCHEMA_VERSION,
    manifestVersion: AREA_VALIDATION_MANIFEST_VERSION,
    recordType: "area-validation-dataset-manifest",
    suiteId: AREA_VALIDATION_SUITE_ID,
    datasetVersion: AREA_VALIDATION_DATASET_VERSION,
    mode: "deterministic-mock",
    networkAccess: "forbidden",
    datasets: entries,
    summary: {
      datasetCount: entries.length,
      totalPlannedProbes: sorted.reduce((sum, dataset) => sum + dataset.expected.plannedProbes, 0),
      totalCheckedProbes: sorted.reduce((sum, dataset) => sum + dataset.expected.checkedProbes, 0),
      totalFailedProbes: sorted.reduce((sum, dataset) => sum + dataset.expected.failedProbes, 0),
      totalUniquePanoIds: sorted.reduce((sum, dataset) => sum + dataset.expected.uniquePanoIdCount, 0),
      states,
    },
    limitations: [
      "Synthetic deterministic probe outcomes; no live Google or third-party request is made.",
      "Virtual timing validates arithmetic and scheduling inputs, not production network throughput.",
      "Mock PanoIDs, coordinates, dates, and copyright values are test-only and not real observations.",
    ],
  };
}

export function serializeAreaValidationManifest(manifest) {
  validateManifestShape(manifest);
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

export function renderAreaValidationReadme(manifest) {
  validateManifestShape(manifest);
  const rows = manifest.datasets.map((entry) => (
    `| \`${entry.datasetId}\` | ${entry.expectedState} | ${entry.plannedProbes} | ${entry.checkedProbes} | ${entry.failedProbes} | ${entry.uniquePanoIdCount} | ${entry.coverageRatio} | ${entry.virtualDurationMillis} |`
  ));
  return [
    "# P6.5 Mocked Area Validation Datasets",
    "",
    `- Suite: \`${manifest.suiteId}\``,
    `- Dataset version: \`${manifest.datasetVersion}\``,
    `- Mode: \`${manifest.mode}\``,
    `- Network access: \`${manifest.networkAccess}\``,
    "",
    "These fixtures are deterministic synthetic inputs and expected oracles. They contain no live PanoIDs, credentials, server URLs, or local paths.",
    "",
    "| Dataset | State | Planned | Checked | Failed | Unique | Coverage | Virtual ms |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows,
    "",
    "Regenerate with `npm run record:area-validation-datasets` after intentionally changing definitions or schema.",
    "Validate with `npm run test:area-benchmarks`.",
    "",
  ].join("\n");
}

export function loadRecordedAreaValidationSuite({ directory = AREA_VALIDATION_DATASET_DIRECTORY } = {}) {
  const manifestPath = path.join(directory, "manifest.json");
  const manifest = parseJsonFile(manifestPath, "validation manifest");
  validateManifestShape(manifest);
  const expectedFiles = new Set(["manifest.json", "README.md", ...manifest.datasets.map((entry) => entry.file)]);
  const actualFiles = fs.readdirSync(directory).filter((name) => !name.startsWith(".")).sort();
  assertDeepEqual(actualFiles, [...expectedFiles].sort(), "Validation dataset directory contains missing or unexpected files");
  const datasets = [];
  for (const entry of manifest.datasets) {
    const filePath = path.join(directory, entry.file);
    const bytes = Buffer.from(fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n"), "utf8");
    assert(bytes.length === entry.bytes, `${entry.datasetId} byte count does not match manifest`);
    const digest = `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;
    assert(digest === entry.sha256, `${entry.datasetId} hash does not match manifest`);
    const dataset = JSON.parse(bytes.toString("utf8"));
    validateAreaValidationDataset(dataset);
    assert(dataset.datasetId === entry.datasetId, `${entry.datasetId} file identity does not match manifest`);
    assert(entry.file === datasetFileName(dataset.datasetId), `${entry.datasetId} filename is not canonical`);
    assertDeepEqual(entry.tags, dataset.tags, `${entry.datasetId} manifest tags do not match`);
    datasets.push(dataset);
  }
  const expectedManifest = buildAreaValidationManifest(datasets);
  assertDeepEqual(manifest, expectedManifest, "Validation manifest does not match its datasets");
  const readme = fs.readFileSync(path.join(directory, "README.md"), "utf8").replace(/\r\n/g, "\n");
  assert(readme === renderAreaValidationReadme(manifest), "Validation dataset README is stale");
  return deepFreeze({ manifest, datasets });
}

function buildDataset(definition) {
  assert(
    definition.outcomes.length === definition.rows * definition.columns,
    `${definition.datasetId} outcome count must equal rows * columns`,
  );
  const extent = extentFor(definition.boundsCoordinates);
  const probes = definition.outcomes.map((outcome, index) => {
    const row = Math.floor(index / definition.columns);
    const column = index % definition.columns;
    const location = centerForCell(extent, definition.rows, definition.columns, row, column);
    return {
      probeId: `r${String(row).padStart(2, "0")}-c${String(column).padStart(2, "0")}`,
      row,
      column,
      location,
      status: outcome.status,
      failureCategory: outcome.failureCategory,
      latencyMillis: outcome.latencyMillis,
      observations: outcome.observations.map((observation) => ({
        panoId: observation.panoId,
        location: observation.location ? { ...observation.location } : { ...location },
        date: { ...observation.date },
        copyright: observation.copyright,
        decision: observation.decision,
        filterReason: observation.filterReason,
      })),
    };
  });
  const base = {
    schemaVersion: AREA_VALIDATION_DATASET_SCHEMA_VERSION,
    datasetVersion: AREA_VALIDATION_DATASET_VERSION,
    recordType: "area-validation-dataset",
    datasetId: definition.datasetId,
    title: definition.title,
    description: definition.description,
    tags: [...definition.tags],
    provenance: { ...PROVENANCE },
    area: {
      coordinateSystem: "WGS84",
      boundsCoordinates: definition.boundsCoordinates.map((point) => ({ ...point })),
      rows: definition.rows,
      columns: definition.columns,
      probeSpacingMeters: definition.probeSpacingMeters,
      crawlingDistanceMeters: definition.crawlingDistanceMeters,
    },
    collection: {
      strategyId: definition.strategyId,
      concurrency: definition.concurrency,
      requestModel: "one-response-per-checked-probe",
      outdoorOnly: true,
      filters: cloneJson(definition.filters),
    },
    probes,
  };
  return {
    ...base,
    expected: deriveAreaValidationExpected(base),
  };
}

function validateArea(area, datasetId) {
  assertPlainObject(area, `${datasetId} area`);
  assertExactKeys(area, [
    "coordinateSystem",
    "boundsCoordinates",
    "rows",
    "columns",
    "probeSpacingMeters",
    "crawlingDistanceMeters",
  ], `${datasetId} area`);
  assert(area.coordinateSystem === "WGS84", `${datasetId} coordinate system must be WGS84`);
  assert(Array.isArray(area.boundsCoordinates) && area.boundsCoordinates.length === 4, `${datasetId} bounds must be a four-point rectangle`);
  for (const point of area.boundsCoordinates) validatePoint(point, `${datasetId} bound`);
  const extent = extentFor(area.boundsCoordinates);
  assert(extent.north > extent.south && extent.east > extent.west, `${datasetId} bounds are degenerate`);
  const corners = new Set(area.boundsCoordinates.map((point) => `${point.lat},${point.lng}`));
  assert(corners.size === 4, `${datasetId} bounds must have four unique corners`);
  for (const point of area.boundsCoordinates) {
    assert(
      (point.lat === extent.south || point.lat === extent.north)
      && (point.lng === extent.west || point.lng === extent.east),
      `${datasetId} bounds must be axis-aligned corners`,
    );
  }
  positiveInteger(area.rows, `${datasetId} area.rows`, 64);
  positiveInteger(area.columns, `${datasetId} area.columns`, 64);
  assert(area.rows * area.columns <= MAX_PROBES, `${datasetId} grid exceeds ${MAX_PROBES} probes`);
  finiteRange(area.probeSpacingMeters, `${datasetId} probeSpacingMeters`, 1, 100_000);
  finiteRange(area.crawlingDistanceMeters, `${datasetId} crawlingDistanceMeters`, 1, 100_000);
  return extent;
}

function validateCollection(collection, datasetId) {
  assertPlainObject(collection, `${datasetId} collection`);
  assertExactKeys(collection, [
    "strategyId",
    "concurrency",
    "requestModel",
    "outdoorOnly",
    "filters",
  ], `${datasetId} collection`);
  const strategy = findAreaStrategyDefinition(collection.strategyId);
  assert(strategy?.implementationStatus === "implemented", `${datasetId} strategy must be implemented`);
  positiveInteger(collection.concurrency, `${datasetId} concurrency`, 512);
  assert(collection.requestModel === "one-response-per-checked-probe", `${datasetId} request model is unsupported`);
  assert(typeof collection.outdoorOnly === "boolean", `${datasetId} outdoorOnly must be boolean`);
  validateFilters(collection.filters, datasetId);
}

function validateFilters(value, datasetId) {
  assertPlainObject(value, `${datasetId} filters`);
  assertExactKeys(value, ["date", "copyright", "sampleSize"], `${datasetId} filters`);
  assertPlainObject(value.date, `${datasetId} date filter`);
  assertExactKeys(value.date, ["from", "to"], `${datasetId} date filter`);
  const from = parseYearMonth(value.date.from, `${datasetId} date.from`);
  const to = parseYearMonth(value.date.to, `${datasetId} date.to`);
  assert(from <= to, `${datasetId} date filter is inverted`);
  assertSafeText(value.copyright, `${datasetId} copyright filter`, 1, 80);
  assert(/mock/i.test(value.copyright), `${datasetId} copyright filter must be synthetic`);
  assert(value.sampleSize === 0, `${datasetId} sampleSize must be zero for full deterministic fixtures`);
}

function validateProbes(probes, dataset, extent) {
  const expectedCount = dataset.area.rows * dataset.area.columns;
  assert(Array.isArray(probes) && probes.length === expectedCount, `${dataset.datasetId} probes must cover the full grid`);
  const seenProbeIds = new Set();
  for (let index = 0; index < probes.length; index += 1) {
    const probe = probes[index];
    assertPlainObject(probe, `${dataset.datasetId} probe ${index}`);
    assertExactKeys(probe, [
      "probeId",
      "row",
      "column",
      "location",
      "status",
      "failureCategory",
      "latencyMillis",
      "observations",
    ], `${dataset.datasetId} probe ${index}`);
    const row = Math.floor(index / dataset.area.columns);
    const column = index % dataset.area.columns;
    const expectedId = `r${String(row).padStart(2, "0")}-c${String(column).padStart(2, "0")}`;
    assert(probe.probeId === expectedId && !seenProbeIds.has(probe.probeId), `${dataset.datasetId} probes must be unique and row-major`);
    seenProbeIds.add(probe.probeId);
    assert(probe.row === row && probe.column === column, `${dataset.datasetId} probe coordinates are not row-major`);
    validatePoint(probe.location, `${dataset.datasetId} ${probe.probeId} location`);
    const cell = cellExtent(extent, dataset.area.rows, dataset.area.columns, row, column);
    assert(pointInRectangle(probe.location, cell, true), `${dataset.datasetId} ${probe.probeId} lies outside its grid cell`);
    assert(PROBE_STATUSES.includes(probe.status), `${dataset.datasetId} ${probe.probeId} status is unsupported`);
    assert(Array.isArray(probe.observations) && probe.observations.length <= 64, `${dataset.datasetId} ${probe.probeId} observations are invalid`);
    if (probe.status === "unprocessed") {
      assert(probe.failureCategory === null && probe.latencyMillis === 0 && probe.observations.length === 0, `${dataset.datasetId} ${probe.probeId} unprocessed state is not canonical`);
    } else {
      positiveInteger(probe.latencyMillis, `${dataset.datasetId} ${probe.probeId} latencyMillis`, 60_000);
      if (probe.status === "failed") {
        assert(FAILURE_CATEGORIES.includes(probe.failureCategory), `${dataset.datasetId} ${probe.probeId} failure category is unsupported`);
        assert(probe.observations.length === 0, `${dataset.datasetId} ${probe.probeId} failed probe cannot contain observations`);
      } else {
        assert(probe.failureCategory === null, `${dataset.datasetId} ${probe.probeId} completed probe cannot contain a failure category`);
      }
    }
    probe.observations.forEach((observation, observationIndex) => {
      validateObservation(observation, dataset, extent, `${probe.probeId} observation ${observationIndex}`);
    });
  }
}

function validateObservation(observation, dataset, extent, label) {
  assertPlainObject(observation, `${dataset.datasetId} ${label}`);
  assertExactKeys(observation, [
    "panoId",
    "location",
    "date",
    "copyright",
    "decision",
    "filterReason",
  ], `${dataset.datasetId} ${label}`);
  assert(SAFE_PANO_ID.test(observation.panoId), `${dataset.datasetId} ${label} PanoID must use the mock_ namespace`);
  validatePoint(observation.location, `${dataset.datasetId} ${label} location`);
  assertPlainObject(observation.date, `${dataset.datasetId} ${label} date`);
  assertExactKeys(observation.date, ["year", "month"], `${dataset.datasetId} ${label} date`);
  positiveInteger(observation.date.year, `${dataset.datasetId} ${label} year`, 9_999);
  positiveInteger(observation.date.month, `${dataset.datasetId} ${label} month`, 12);
  assertSafeText(observation.copyright, `${dataset.datasetId} ${label} copyright`, 1, 80);
  assert(/mock/i.test(observation.copyright), `${dataset.datasetId} ${label} copyright must be synthetic`);
  assert(DECISIONS.includes(observation.decision), `${dataset.datasetId} ${label} decision is unsupported`);
  const actualReasons = observationFilterReasons(observation, dataset.collection.filters, extent);
  if (observation.decision === "accepted") {
    assert(observation.filterReason === null, `${dataset.datasetId} ${label} accepted observation cannot have a filter reason`);
    assert(actualReasons.length === 0, `${dataset.datasetId} ${label} accepted observation violates configured filters`);
  } else {
    assert(FILTER_REASONS.includes(observation.filterReason), `${dataset.datasetId} ${label} filter reason is unsupported`);
    assert(actualReasons.includes(observation.filterReason), `${dataset.datasetId} ${label} filter reason is not supported by its facts`);
  }
}

function observationFilterReasons(observation, filtersValue, extent) {
  const reasons = [];
  if (!pointInRectangle(observation.location, extent, false)) reasons.push("outside-area");
  const month = observation.date.year * 12 + observation.date.month;
  if (month < parseYearMonth(filtersValue.date.from, "date.from") || month > parseYearMonth(filtersValue.date.to, "date.to")) {
    reasons.push("date");
  }
  if (observation.copyright.toLowerCase() !== filtersValue.copyright.toLowerCase()) reasons.push("copyright");
  return reasons;
}

function validateManifestShape(manifest) {
  assertPlainObject(manifest, "validation manifest");
  assertExactKeys(manifest, [
    "schemaVersion",
    "manifestVersion",
    "recordType",
    "suiteId",
    "datasetVersion",
    "mode",
    "networkAccess",
    "datasets",
    "summary",
    "limitations",
  ], "validation manifest");
  assert(manifest.schemaVersion === AREA_VALIDATION_MANIFEST_SCHEMA_VERSION, "Validation manifest schema is unsupported");
  assert(manifest.manifestVersion === AREA_VALIDATION_MANIFEST_VERSION, "Validation manifest version is unsupported");
  assert(manifest.recordType === "area-validation-dataset-manifest", "Validation manifest record type is unsupported");
  assert(manifest.suiteId === AREA_VALIDATION_SUITE_ID, "Validation suite ID is unsupported");
  assert(manifest.datasetVersion === AREA_VALIDATION_DATASET_VERSION, "Validation manifest dataset version is unsupported");
  assert(manifest.mode === "deterministic-mock" && manifest.networkAccess === "forbidden", "Validation manifest must forbid live access");
  assert(Array.isArray(manifest.datasets) && manifest.datasets.length > 0 && manifest.datasets.length <= MAX_DATASETS, "Validation manifest datasets are invalid");
  assertPlainObject(manifest.summary, "validation manifest summary");
  assert(Array.isArray(manifest.limitations) && manifest.limitations.length >= 3, "Validation manifest limitations are required");
  assertNoSecretsOrLocations(manifest, "validation manifest");
}

function parseJsonFile(filePath, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`${label} could not be parsed: ${error.message}`);
  }
}

function datasetFileName(datasetId) {
  assert(SAFE_ID.test(datasetId), "Dataset filename ID is invalid");
  return `${datasetId}.json`;
}

function completed(latencyMillis, ...observations) {
  return Object.freeze({ status: "completed", failureCategory: null, latencyMillis, observations: Object.freeze(observations) });
}

function failed(latencyMillis, failureCategory) {
  return Object.freeze({ status: "failed", failureCategory, latencyMillis, observations: Object.freeze([]) });
}

function unprocessed() {
  return Object.freeze({ status: "unprocessed", failureCategory: null, latencyMillis: 0, observations: Object.freeze([]) });
}

function accepted(panoId, year, month, copyright = "Mock Street View") {
  return observation(panoId, year, month, copyright, "accepted", null, null);
}

function filtered(panoId, year, month, copyright, filterReason, location = null) {
  return observation(panoId, year, month, copyright, "filtered", filterReason, location);
}

function observation(panoId, year, month, copyright, decision, filterReason, location) {
  return Object.freeze({
    panoId,
    date: Object.freeze({ year, month }),
    copyright,
    decision,
    filterReason,
    location: location ? Object.freeze({ ...location }) : null,
  });
}

function rectangle(south, west, north, east) {
  return Object.freeze([
    Object.freeze({ lat: south, lng: east }),
    Object.freeze({ lat: south, lng: west }),
    Object.freeze({ lat: north, lng: west }),
    Object.freeze({ lat: north, lng: east }),
  ]);
}

function filters(from, to, copyright) {
  return Object.freeze({
    date: Object.freeze({ from, to }),
    copyright,
    sampleSize: 0,
  });
}

function extentFor(points) {
  return {
    south: Math.min(...points.map((point) => point.lat)),
    west: Math.min(...points.map((point) => point.lng)),
    north: Math.max(...points.map((point) => point.lat)),
    east: Math.max(...points.map((point) => point.lng)),
  };
}

function cellExtent(extent, rows, columns, row, column) {
  const latitudeSpan = extent.north - extent.south;
  const longitudeSpan = extent.east - extent.west;
  return {
    south: extent.south + (latitudeSpan * row) / rows,
    west: extent.west + (longitudeSpan * column) / columns,
    north: extent.south + (latitudeSpan * (row + 1)) / rows,
    east: extent.west + (longitudeSpan * (column + 1)) / columns,
  };
}

function centerForCell(extent, rows, columns, row, column) {
  const cell = cellExtent(extent, rows, columns, row, column);
  return {
    lat: Number(((cell.south + cell.north) / 2).toFixed(7)),
    lng: Number(((cell.west + cell.east) / 2).toFixed(7)),
  };
}

function pointInRectangle(point, extent, includeBoundary) {
  return includeBoundary
    ? point.lat >= extent.south && point.lat <= extent.north && point.lng >= extent.west && point.lng <= extent.east
    : point.lat > extent.south && point.lat < extent.north && point.lng > extent.west && point.lng < extent.east;
}

function validatePoint(point, label) {
  assertPlainObject(point, label);
  assertExactKeys(point, ["lat", "lng"], label);
  finiteRange(point.lat, `${label}.lat`, -90, 90);
  finiteRange(point.lng, `${label}.lng`, -180, 180);
}

function validateTags(tags, datasetId) {
  assert(Array.isArray(tags) && tags.length >= 2 && tags.length <= 12, `${datasetId} tags are invalid`);
  const normalized = tags.map((tag) => {
    assert(SAFE_ID.test(tag), `${datasetId} tag ${tag} is invalid`);
    return tag;
  });
  assert(new Set(normalized).size === normalized.length, `${datasetId} tags must be unique`);
  assertDeepEqual(normalized, [...normalized].sort(), `${datasetId} tags must be sorted`);
}

function dateDistribution(observations) {
  const counts = new Map();
  for (const observation of observations) {
    const key = String(observation.date.year);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Object.fromEntries([...counts].sort(([left], [right]) => Number(left) - Number(right)));
}

function earliestLane(lanes) {
  let selected = 0;
  for (let index = 1; index < lanes.length; index += 1) {
    if (lanes[index] < lanes[selected]) selected = index;
  }
  return selected;
}

function orderedCounter(keys) {
  return Object.fromEntries(keys.map((key) => [key, 0]));
}

function compactCounter(counter) {
  return Object.fromEntries(Object.entries(counter).filter(([, count]) => count > 0));
}

function ratio(numerator, denominator) {
  return denominator > 0 ? Number((numerator / denominator).toFixed(6)) : 0;
}

function parseYearMonth(value, label) {
  assert(typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(value), `${label} must use YYYY-MM`);
  const [year, month] = value.split("-").map(Number);
  return year * 12 + month;
}

function positiveInteger(value, label, maximum) {
  assert(Number.isSafeInteger(value) && value >= 1 && value <= maximum, `${label} must be an integer from 1 to ${maximum}`);
  return value;
}

function finiteRange(value, label, minimum, maximum) {
  assert(Number.isFinite(value) && value >= minimum && value <= maximum, `${label} must be from ${minimum} to ${maximum}`);
  return value;
}

function assertSafeText(value, label, minimum, maximum) {
  assert(typeof value === "string" && value.length >= minimum && value.length <= maximum, `${label} length is invalid`);
  assert(!SECRET_OR_LOCATION_PATTERN.test(value), `${label} contains a URL, credential, or local path`);
}

function assertNoSecretsOrLocations(value, label) {
  const serialized = JSON.stringify(value);
  assert(!SECRET_OR_LOCATION_PATTERN.test(serialized), `${label} contains a URL, credential, or local path`);
  for (const forbidden of ["apiKey", "licenseKey", "serverUrl", "outputPath", "password", "secret", "token"]) {
    assert(!serialized.toLowerCase().includes(`\"${forbidden.toLowerCase()}\"`), `${label} contains forbidden field ${forbidden}`);
  }
}

function assertExactKeys(value, expected, label) {
  const actual = Object.keys(value).sort();
  const canonical = [...expected].sort();
  assertDeepEqual(actual, canonical, `${label} fields are not canonical`);
}

function assertPlainObject(value, label) {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
  const prototype = Object.getPrototypeOf(value);
  assert(prototype === Object.prototype || prototype === null, `${label} must be a plain object`);
}

function assertDeepEqual(actual, expected, message) {
  assert(JSON.stringify(actual) === JSON.stringify(expected), message);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
