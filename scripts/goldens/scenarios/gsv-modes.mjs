// GSV zoom and size modes and depth maps by ID through panoon-tui download.
// Each step writes to its own folder under the output. The baseline is 0.6.6;
// since M5 the TUI submits a Kernel acquisition task to the local service.
import { join } from "node:path";

import { gsvRoutes, panorama } from "../../fixtures/cassettes/gsv.mjs";
import { depthPayload } from "../../fixtures/depth.mjs";
import { startAreaService } from "../area-service.mjs";

const id = (label) => `gsv${label}`.padEnd(22, "0");

// An older camera's levels: widths that are not multiples of the 512-pixel tile,
// so the right and bottom tiles are cropped when stitching.
const ODD_LEVELS = [[208, 416], [416, 832], [832, 1664], [1664, 3328]];

const PANORAMAS = [
  panorama(id("ModeStandard"), { depth: depthPayload() }),
  panorama(id("ModeOdd"), { levels: ODD_LEVELS, lat: 35.6595, lon: 139.7005, rawHeading: 12.5, depth: depthPayload({ width: 32, height: 16 }) }),
  panorama(id("ModeBadDepth"), { depth: "bm90IGEgZGVwdGggbWFw" }),
  panorama(id("ModeNoDepth"), { depth: null }),
];

const download = (folder, extra) => ({ output, server }) => [
  "--server", server,
  "download",
  "--provider", "google",
  "--inline", PANORAMAS.map((pano) => pano.id).join("\n"),
  "--output", join(output, folder),
  "--workers", "2",
  "--metadata-retries", "2",
  "--tile-retries", "2",
  "--timeout-secs", "10",
  "--jpeg-quality", "85",
  ...extra,
];

export default {
  name: "gsv-modes",
  description: "GSV zoom and size modes and depth maps: zoom 2 stitched from 8 tiles and resized, a panorama whose levels are not multiples of the tile size, automatic zoom selection for a resize target, the source size with no resize, depth previews and descriptions from a valid payload, an undecodable payload and no payload, and depth descriptions alone.",
  env: { PANOON_MAPILLARY_PYTHON: process.env.PANOONE_GOLDEN_PYTHON || "python" },
  routes: () => gsvRoutes(PANORAMAS),
  manifestKey: "panoid",
  start: startAreaService,
  steps: [
    { name: "zoom2-resized", capture: "zoom2", args: download("zoom2", ["--zoom", "2", "--resize", "1024x512"]), allowFailure: true },
    { name: "auto-size", capture: "auto", args: download("auto", ["--source-size-mode", "auto", "--resize", "1024x512"]), allowFailure: true },
    { name: "source-size", capture: "source", args: download("source", ["--zoom", "1", "--resize", "none"]), allowFailure: true },
    { name: "depth-maps", capture: "depth", args: download("depth", ["--zoom", "0", "--resize", "none", "--depth-maps"]), allowFailure: true },
    { name: "depth-metadata-only", capture: "depth-metadata", args: download("depth-metadata", ["--zoom", "0", "--resize", "none", "--depth-map-metadata"]), allowFailure: true },
  ],
};
