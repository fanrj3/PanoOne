import { performance } from "node:perf_hooks";
import { collectAreaMetadata } from "../../service-runtime/server.js";
import {
  assertBenchmarksPassed,
  createBenchmarkReport,
  printBenchmarkReport,
  writeBenchmarkReport,
} from "./benchmark-report.mjs";

function makeBounds(centerLat, centerLng, spanLat, spanLng) {
  return [
    { lat: centerLat + spanLat / 2, lng: centerLng + spanLng / 2 },
    { lat: centerLat + spanLat / 2, lng: centerLng - spanLng / 2 },
    { lat: centerLat - spanLat / 2, lng: centerLng - spanLng / 2 },
    { lat: centerLat - spanLat / 2, lng: centerLng + spanLng / 2 },
  ];
}

function makeSeedPoints(bounds, count) {
  const lats = bounds.map((point) => point.lat);
  const lngs = bounds.map((point) => point.lng);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLng = Math.min(...lngs);
  const maxLng = Math.max(...lngs);
  const columns = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / columns);
  const points = [];
  for (let row = 0; row < rows && points.length < count; row += 1) {
    for (let column = 0; column < columns && points.length < count; column += 1) {
      points.push({
        lat: Number((minLat + ((row + 0.5) / rows) * (maxLat - minLat)).toFixed(7)),
        lng: Number((minLng + ((column + 0.5) / columns) * (maxLng - minLng)).toFixed(7)),
      });
    }
  }
  return points;
}

function makeGeoPhotoMock({ latencyMs = 0 } = {}) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    async fetchImpl() {
      calls += 1;
      const id = calls;
      if (latencyMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, latencyMs));
      }
      const lat = -37.826 + (id % 80) * 0.00008;
      const lng = 145.018 + (id % 100) * 0.00008;
      const payload = [
        null,
        [null, null, null, null, null, [[null, null, null, [[
          [[null, `bench-geophoto-${String(id).padStart(6, "0")}`], null, [[null, null, lat, lng]], ["Google"], null, null, null, null],
        ]], null, null, null, null, [[null, [2023, 7]]]]]],
      ];
      return {
        ok: true,
        status: 200,
        async text() {
          return `callbackfunc(${JSON.stringify(payload)})`;
        },
      };
    },
  };
}

async function runCase({ name, seedCount, concurrency, latencyMs }) {
  const boundsCoordinates = makeBounds(-37.826, 145.018, 0.016, 0.026);
  const seedPoints = makeSeedPoints(boundsCoordinates, seedCount);
  const mock = makeGeoPhotoMock({ latencyMs });
  const progressSamples = [];
  const memoryBefore = process.memoryUsage().rss;
  const started = performance.now();
  const result = await collectAreaMetadata(
    {
      strategy: "fast-geophoto",
      boundsCoordinates,
      crawlingDistanceMeters: 120,
      seedPoints,
      options: { outdoorOnly: true },
      filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
    },
    {
      fetchImpl: mock.fetchImpl,
      concurrency,
      fetchTimeoutMs: 2_000,
      now: () => Date.now(),
      onProgress: (progress) => progressSamples.push({ ...progress, atMillis: Date.now() }),
    },
  );
  const durationMillis = Math.max(1, Math.round(performance.now() - started));
  const memoryAfter = process.memoryUsage().rss;
  const errorRate = result.checkedLocations ? result.errorResults.length / result.checkedLocations : 0;
  const passed = result.checkedLocations === seedCount && result.uniquePanoIds.length === seedCount && errorRate === 0;

  return {
    name,
    type: "area-metadata",
    mode: "mock",
    strategy: "fast-geophoto",
    seedCount,
    concurrency,
    simulatedLatencyMillis: latencyMs,
    durationMillis,
    throughput: {
      requestsPerSecond: Number((mock.calls / (durationMillis / 1000)).toFixed(2)),
      panoIdsPerSecond: Number((result.uniquePanoIds.length / (durationMillis / 1000)).toFixed(2)),
    },
    checkedLocations: result.checkedLocations,
    uniquePanoIds: result.uniquePanoIds.length,
    errors: result.errorResults.length,
    errorRate,
    memory: {
      rssBeforeBytes: memoryBefore,
      rssAfterBytes: memoryAfter,
      rssDeltaBytes: memoryAfter - memoryBefore,
    },
    progressSamples: progressSamples.slice(-5),
    passed,
  };
}

const cases = [
  { name: "area-small-mock", seedCount: 256, concurrency: 32, latencyMs: 1 },
  { name: "area-medium-mock", seedCount: 4096, concurrency: 128, latencyMs: 1 },
];

const benchmarks = [];
for (const benchmarkCase of cases) {
  benchmarks.push(await runCase(benchmarkCase));
}

const report = createBenchmarkReport(benchmarks);
const outputPath = writeBenchmarkReport("area-metadata", report);
printBenchmarkReport("area metadata benchmark ok", outputPath, report);
assertBenchmarksPassed(report, "Area metadata benchmark");
