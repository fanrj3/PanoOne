// The 0.6.6 local service (service-runtime/server.js) for the GSV area goldens, as
// the desktop app runs it: Node on a loopback port with a plugin directory, so area
// jobs collect through the bundled GSV source plugin (M5). Its job state, journals and
// plugin data stay in the run's folder and LAN discovery is off.
import { join } from "node:path";

export async function startAreaService({ start, freePort, waitFor, workspace, bin }) {
  const port = await freePort();
  const server = `http://127.0.0.1:${port}`;
  start("service", process.execPath, ["service-runtime/server.js"], {
    PORT: String(port),
    PANOON_AREA_JOB_STATE_FILE: join(workspace, "service", "area-jobs.json"),
    PANOONE_PLUGINS_DIR: join(workspace, "service", "plugins"),
    PANOON_LAN_DISCOVERY: "0",
    // Acquisition tasks run in the worker built beside the TUI (with test-fixtures).
    PANOON_WORKER_BINARY: bin("panoon-worker"),
    // 0.6.6 retries a job with failed probes after 30 s, 60 s, ... up to five times;
    // the same schedule from 200 ms.
    AREA_COLLECTION_RETRY_BASE_MS: "200",
  });
  await waitFor("the service", async () => (await fetch(`${server}/v1/capabilities`)).ok);
  return { server };
}

const polygon = (points) => ({
  type: "Polygon",
  coordinates: [[...points, points[0]].map(({ lat, lng }) => [lng, lat])],
});

// src/models/metadataSession.ts gsvCollectionRequest.
function gsvCollectionRequest(collectionMode, collectionPlannerVersion, distance, includeHistory) {
  const sample = collectionMode === "sample";
  return {
    collectionMode, collectionPlannerVersion,
    resultBoundaryPolicy: collectionPlannerVersion === "gsv-collection-units-v1" ? "region" : "query-unit",
    samplingIntervalMeters: distance,
    radiusMultiplier: 1,
    searchRadiusMeters: sample ? distance : null,
    includeHistory: sample && includeHistory, includeAdjacent: sample,
  };
}

// The quick_fetch request the desktop app hands the Python runtime
// (src/views/QuickWorkspace.tsx crawlAndSave), for mapillary-runtime/fetch.py on stdin.
export function quickFetchRequest({ server, region, outputPath, mode, version, spacing }) {
  return {
    action: "quick_fetch", provider: "google", regionGeometry: polygon(region), outputPath,
    crawlingDistanceMeters: spacing, outdoorOnly: true, includeHistory: true, serviceUrl: server,
    ...gsvCollectionRequest(mode, version, spacing, true),
    workers: 4, timeoutSecs: 20, retries: 2, accessToken: "", proxyUrl: null,
  };
}
