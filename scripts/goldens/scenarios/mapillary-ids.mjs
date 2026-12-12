// Mapillary download by image ID (panoon-tui download --provider mapillary): metadata
// from the Graph API for each ID, then the thumbnail of the chosen size.
import { image, mapillaryRoutes } from "../../fixtures/cassettes/mapillary.mjs";

export const FIXTURE_TOKEN = "MLY|0000000000000000|fixture";

const id = (n) => `10000000000000${String(n).padStart(2, "0")}`;

const IMAGES = [
  image(id(1)),
  image(id(2), { isPano: false, width: 1200, height: 900, computed: { lon: 2.29461, lat: 48.85852 }, computedCompass: null, compass: 12.6 }),
  image(id(3), { graph: [503, "ok"] }),
  image(id(4), { graph: 404 }),
  image(id(5), { graph: "other-id" }),
  image(id(6), { isPano: undefined }),
  image(id(7), { sizes: { 256: 404 } }),
  image(id(8), { sizes: { 256: [500, 200] } }),
  image(id(9), { thumbs: ["1024", "2048", "original"] }),
  image(id(10), { capturedAt: null, compass: null, computedCompass: null }),
  image(id(11), { geometry: false }),
  image(id(12), { lon: 151.2093, lat: -33.8688, capturedAt: Date.UTC(2015, 10, 3), computedCompass: 359.6 }),
];

const download = (extra = []) => ({ output }) => [
  "download",
  "--provider", "mapillary",
  "--inline", IMAGES.map((item) => item.id).join("\n"),
  "--output", output,
  "--mapillary-size", "256",
  "--workers", "2",
  "--metadata-retries", "3",
  "--tile-retries", "2",
  "--timeout-secs", "10",
  "--jpeg-quality", "85",
  ...extra,
];

export default {
  name: "mapillary-ids",
  description: "Mapillary download by image ID: panorama and perspective images, computed geometry and compass, a metadata retry after 503, a Graph 404, a response for another ID, a missing is_pano, a thumbnail 404, a thumbnail retry after 500, a missing link for the chosen size, missing date and compass, missing geometry; then a rerun over the existing output, a --retry-failed run, and an invalid ID.",
  env: { MAPILLARY_ACCESS_TOKEN: FIXTURE_TOKEN },
  routes: () => mapillaryRoutes(IMAGES),
  manifestKey: "panoid",
  steps: [
    { name: "first-run", args: download(), allowFailure: true },
    { name: "rerun-existing", args: download(), allowFailure: true },
    { name: "retry-failed", args: download(["--retry-failed"]), allowFailure: true },
    {
      name: "invalid-id",
      args: ({ output }) => ["download", "--provider", "mapillary", "--inline", `${id(1)}\nnot-a-number`, "--output", `${output}-invalid`, "--mapillary-size", "256"],
      allowFailure: true,
    },
    {
      name: "no-token",
      env: { MAPILLARY_ACCESS_TOKEN: "" },
      args: ({ output }) => ["download", "--provider", "mapillary", "--inline", id(1), "--output", `${output}-no-token`, "--mapillary-size", "256"],
      allowFailure: true,
    },
  ],
};
