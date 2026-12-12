// GSV area collection as the desktop app runs it (design §20.1, "each collection
// mode"): the app hands a quick_fetch request to the Python runtime, which starts an
// area job on the local service, follows it and writes the records file. Each step
// feeds mapillary-runtime/fetch.py the request the app builds (QuickWorkspace,
// gsvCollectionRequest) against service-runtime/server.js on a free loopback port.
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { AREA_MASKS, AREA_UNORDERED, gsvAreaRoutes, neighbourhood, smallRegion } from "../../fixtures/cassettes/gsv-area.mjs";
import { quickFetchRequest, startAreaService } from "../area-service.mjs";

const X0 = 109762;
const Y0 = 53556;
const WORLD = neighbourhood("gsvArea", X0, Y0);
const FAILING_TILE = { x: X0 + 20, y: Y0 };
const SPACING_METERS = 100;

const quickFetch = (name, mode, version, region = WORLD.region) => ({
  name,
  capture: name,
  allowFailure: true,
  run({ python, exec, output, server }) {
    const request = quickFetchRequest({ server, region, outputPath: join(output, name, "area.json"), mode, version, spacing: SPACING_METERS });
    return exec(python, ["mapillary-runtime/fetch.py"], { input: JSON.stringify(request) });
  },
});

// The last progress event and the result, from the JSON lines fetch.py writes.
function quickFetchSummary(stdout) {
  const events = stdout.split(/\r?\n/).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter((event) => event && typeof event === "object");
  const progress = events.filter((event) => typeof event.state === "string").at(-1);
  const done = events.find((event) => event.workspace);
  return [
    ...(progress ? [`state=${progress.state} stage=${progress.stage} checked=${progress.completed}/${progress.total} images=${progress.images} errors=${progress.errorCount}`] : []),
    ...(done ? [`records=${done.workspace.count}`] : []),
  ];
}

export default {
  name: "gsv-area",
  description: "GSV area collection through the desktop path (Python quick_fetch and the local service): tile mode and sample mode, each with planner v1 (region boundary) and v2 (query-unit boundary). Four panoramas in a region over four coverage tiles, one outside the region in a tile it touches, an earlier capture, a linked panorama near one and another far away, no capture date, a row without a location, a tile retried after 500, a SingleImageSearch retry after 500; then a tile that keeps failing.",
  routes: () => gsvAreaRoutes(WORLD.panoramas, {
    tiles: {
      [WORLD.tiles.southEast]: [500, 200],
      [`${FAILING_TILE.x},${FAILING_TILE.y}`]: 500,
    },
    extraRows: { [WORLD.tiles.east]: [[[[2, "gsvAreaNoLocation00000"], null, []]]] },
    rpc: [500, 200],
  }),
  env: { PANOON_MAPILLARY_PYTHON: process.env.PANOONE_GOLDEN_PYTHON || "python" },
  // Revisions count snapshot updates; downloadTime is the clock.
  volatileKeys: ["revision", "downloadTime"],
  masks: AREA_MASKS,
  unorderedJson: AREA_UNORDERED,
  summary: quickFetchSummary,
  prepare({ output }) {
    for (const name of ["tile-v2", "tile-v1", "sample-v2", "sample-v1", "failing-tile"]) mkdirSync(join(output, name), { recursive: true });
  },
  start: startAreaService,
  steps: [
    quickFetch("tile-v2", "tile", "gsv-collection-units-v2"),
    quickFetch("tile-v1", "tile", "gsv-collection-units-v1"),
    quickFetch("sample-v2", "sample", "gsv-collection-units-v2"),
    quickFetch("sample-v1", "sample", "gsv-collection-units-v1"),
    quickFetch("failing-tile", "tile", "gsv-collection-units-v2", smallRegion(FAILING_TILE.x, FAILING_TILE.y)),
  ],
};
