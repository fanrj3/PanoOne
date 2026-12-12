// GSV area collection through panoon-tui (design §20.1): `area start` sends the
// legacy strategy request (no collectionMode) to the local service, `area poll`
// follows the job and `area result` writes the result files.
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { AREA_MASKS, AREA_UNORDERED, gsvAreaRoutes, neighbourhood, smallRegion } from "../../fixtures/cassettes/gsv-area.mjs";
import { startAreaService } from "../area-service.mjs";

const X0 = 109762;
const Y0 = 53556;
// Separate neighbourhoods keep each step's coverage tiles apart.
const DEFAULT = neighbourhood("gsvCli", X0, Y0);
const RPC = neighbourhood("gsvCliRpc", X0 + 10, Y0);
const FAILING_TILE = { x: X0 + 20, y: Y0 };

const bounds = (points) => points.map(({ lat, lng }) => `${lat},${lng}`).join(";");

const STEPS = ["default", "dense-rpc-grid", "rpc-search", "failing-tile"];

const areaJob = (name, region, extra = []) => ({
  name,
  capture: name,
  allowFailure: true,
  async run({ tui, server, output }) {
    const started = await tui(["--server", server, "area", "start", "--bounds", bounds(region), "--distance-m", "100", ...extra]);
    const jobId = started.stdout.match(/started area job (\S+)/)?.[1];
    if (!jobId) return started;
    const polled = await tui(["--server", server, "area", "poll", jobId, "--interval-ms", "250"]);
    const saved = await tui(["--server", server, "area", "result", jobId, "--output", join(output, name)]);
    const runs = [started, polled, saved];
    return {
      code: runs.find((item) => item.code !== 0)?.code ?? 0,
      stdout: runs.map((item) => item.stdout).join("\n"),
      stderr: runs.map((item) => item.stderr).join(""),
    };
  },
});

// The final job line without timing, and the result counts; or the strategy list.
function areaSummary(stdout) {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const jobLines = lines.filter((line) => line.startsWith("area job state="));
  if (!jobLines.length) return lines;
  const last = jobLines.at(-1).split(" ").filter((part) => !/^elapsed=|req\/s$|^\d+(\.\d+)?$/.test(part)).join(" ");
  return [last, ...lines.filter((line) => line.startsWith("counts:"))];
}

export default {
  name: "gsv-area-cli",
  description: "GSV area collection through panoon-tui area start/poll/result: the strategy list; the default strategy (fast-geophoto with StreetViewDownload compatibility) over four coverage tiles with a panorama outside the region, a row without a location and a tile retried after 500; --strategy dense-rpc-grid alone, which collects exactly like the default; the RPC search mode without StreetViewDownload compatibility, with SingleImageSearch answering 404 and coverage tiles as the fallback; a tile that keeps failing.",
  routes: () => gsvAreaRoutes([...DEFAULT.panoramas, ...RPC.panoramas], {
    tiles: {
      [DEFAULT.tiles.southEast]: [500, 200],
      [`${FAILING_TILE.x},${FAILING_TILE.y}`]: 500,
    },
    extraRows: { [DEFAULT.tiles.east]: [[[[2, "gsvCliNoLocation000000"], null, []]]] },
    // The endpoint 0.6.6 notes as decommissioned.
    rpc: 404,
  }),
  volatileKeys: ["revision", "downloadTime"],
  // Probes check the job's tile cache before waiting for their dispatch slot, so how many
  // ask for the same tile before its first answer arrives depends on timing.
  uncountedRequests: [/ www\.google\.com\/maps\/photometa\/ac\/v1\?/],
  masks: [...AREA_MASKS, [/area-metadata-\d{8}-\d{6}/g, "area-metadata-<time>"]],
  unorderedJson: AREA_UNORDERED,
  summary: areaSummary,
  prepare({ output }) {
    for (const name of STEPS) mkdirSync(join(output, name), { recursive: true });
  },
  start: startAreaService,
  steps: [
    { name: "strategies", capture: "strategies", run: ({ tui, server }) => tui(["--server", server, "area", "strategy", "list"]) },
    areaJob("default", DEFAULT.region),
    areaJob("dense-rpc-grid", RPC.region, ["--strategy", "dense-rpc-grid"]),
    // The TUI always sends searchMode (geophoto unless --search-mode) and legacyCompatibility
    // (true unless set), and both win over the strategy, so --strategy alone changes nothing (F-023).
    areaJob("rpc-search", RPC.region, ["--strategy", "dense-rpc-grid", "--search-mode", "rpc", "--legacy-compatibility=false"]),
    areaJob("failing-tile", smallRegion(FAILING_TILE.x, FAILING_TILE.y)),
  ],
};
