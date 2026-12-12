// Mapillary area discovery and download (panoon-tui download --bbox): the 0.6.6
// Python runtime reads sequence IDs from zoom-14 vector tiles, pages through the
// Graph API for each sequence, keeps images whose points all fall in the box,
// and the Rust engine downloads them from the saved links.
import { DISCOVERY_ZOOM, image, mapillaryRoutes } from "../../fixtures/cassettes/mapillary.mjs";
import { tileOf } from "../../fixtures/mvt.mjs";
import { FIXTURE_TOKEN } from "./mapillary-ids.mjs";

const id = (n) => `30000000000000${String(n).padStart(2, "0")}`;

// West to east the box crosses the edge between tiles x=8296 and x=8297 (row 5636,
// latitudes 48.85026 to 48.86471) at zoom 14.
const BBOX = [2.29, 48.855, 2.315, 48.862];

const IMAGES = [
  image(id(1), { sequence: "seqParisA", lon: 2.2945, lat: 48.8584 }),
  image(id(2), { sequence: "seqParisA", lon: 2.2950, lat: 48.8590 }),
  image(id(3), { sequence: "seqParisA", lon: 2.2960, lat: 48.8600, isPano: false, width: 1200, height: 900 }),
  image(id(4), { sequence: "seqParisB", lon: 2.3100, lat: 48.8580 }),
  // Outside the box, in a tile that is not requested.
  image(id(5), { sequence: "seqParisB", lon: 2.3300, lat: 48.8580 }),
  // The recorded point is inside but the computed one is not, so it is dropped.
  image(id(6), { sequence: "seqParisB", lon: 2.2990, lat: 48.8570, computed: { lon: 2.2990, lat: 48.8700 } }),
  // A sequence in a requested tile with every image north of the box.
  image(id(7), { sequence: "seqParisC", lon: 2.2950, lat: 48.8635 }),
];

const { x, y } = tileOf(2.2945, 48.8584, DISCOVERY_ZOOM);
const FIRST_TILE = `${DISCOVERY_ZOOM}/${x}/${y}`;

const download = () => ({ output }) => [
  "download",
  "--provider", "mapillary",
  "--bbox", BBOX.join(","),
  "--output", output,
  "--mapillary-size", "256",
  "--workers", "2",
  "--metadata-retries", "3",
  "--tile-retries", "2",
  "--timeout-secs", "10",
  "--jpeg-quality", "85",
];

export default {
  name: "mapillary-area",
  description: "Mapillary area discovery and download for a box across two zoom-14 tiles: a tile retry after 429, a sequence split over two Graph pages, images outside the box or with a computed point outside it, a sequence with nothing inside; then a rerun that reads the discovery cache and finds the images already saved.",
  env: {
    MAPILLARY_ACCESS_TOKEN: FIXTURE_TOKEN,
    PANOON_MAPILLARY_PYTHON: process.env.PANOONE_GOLDEN_PYTHON || "python",
  },
  routes: () => mapillaryRoutes(IMAGES, { pageSize: { seqParisA: 2 }, tiles: { [FIRST_TILE]: [429, "ok"] } }),
  manifestKey: "panoid",
  // The input hash covers the metadata file's path, which is in the temporary workspace.
  volatileKeys: ["inputHash"],
  // Discovery writes images.json in the order its concurrent sequence requests finish.
  unorderedJson: [{ file: /\/images\.json$/, key: "id" }],
  steps: [
    { name: "first-run", args: download() },
    { name: "rerun-cached", args: download() },
  ],
};
