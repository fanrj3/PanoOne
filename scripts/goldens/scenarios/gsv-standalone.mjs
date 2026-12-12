// GSV acquisition by ID through panoon-tui download. The baseline is 0.6.6, which
// downloaded in the TUI process; since M5 the TUI submits a Kernel acquisition task
// to the local service, so this scenario is the S3 parity check for standalone IDs.
import { gsvRoutes, panorama } from "../../fixtures/cassettes/gsv.mjs";
import { startAreaService } from "../area-service.mjs";

// Classic GSV pano IDs are 22 characters (src-tauri/src/panoid.rs).
const id = (label) => `gsv${label}`.padEnd(22, "0");

const PANORAMAS = [
  panorama(id("OkShanghai"), { lat: 31.2304, lon: 121.4737, rawHeading: 90, date: { year: 2021, month: 6 } }),
  panorama(id("OkSydney"), { lat: -33.8688, lon: 151.2093, rawHeading: 275.4, date: { year: 2015, month: 11 } }),
  panorama(id("NoDate"), { lat: 48.8584, lon: 2.2945, rawHeading: 180, date: null }),
  panorama(id("FlakyMeta"), { lat: 40.7128, lon: -74.006, metadata: [503, 429, "ok"] }),
  panorama(id("FlakyTile"), { lat: 51.5072, lon: -0.1276, tiles: { "1,0": [500, 200] } }),
  panorama(id("Gone"), { metadata: 404 }),
  panorama(id("Short"), { metadata: "short" }),
  panorama(id("Garbage"), { metadata: "garbage" }),
  panorama(id("NoLocation"), { metadata: "no-location" }),
  panorama(id("BrokenTile"), { tiles: { "0,0": 404 } }),
];

const download = (extra = []) => ({ output, server }) => [
  "--server", server,
  "download",
  "--provider", "google",
  "--inline", [...PANORAMAS.map((pano) => pano.id), "bad"].join("\n"),
  "--output", output,
  "--zoom", "1",
  "--resize", "1024x512",
  "--workers", "2",
  "--metadata-retries", "3",
  "--tile-retries", "2",
  "--timeout-secs", "10",
  "--jpeg-quality", "85",
  ...extra,
];

export default {
  name: "gsv-standalone",
  description: "GSV download by pano ID in standalone mode: successes, missing date, metadata and tile retries, 404, short and unparseable metadata, missing location, a tile that stays 404; an ID too short to be valid; then a rerun over the existing output and a --retry-failed run.",
  routes: () => gsvRoutes(PANORAMAS),
  manifestKey: "panoid",
  volatileColumns: [],
  ignoreFiles: [],
  start: startAreaService,
  steps: [
    { name: "first-run", args: download(), allowFailure: true },
    { name: "rerun-existing", args: download(), allowFailure: true },
    { name: "retry-failed", args: download(["--retry-failed"]), allowFailure: true },
  ],
};
