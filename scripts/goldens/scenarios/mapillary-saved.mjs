// Mapillary download from saved metadata (--mapillary-metadata-file), as after an
// area discovery: links come from the file, and the Graph API is used only to
// refresh an expired link. Covers automatic size selection with a resize target.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { image, mapillaryRoutes, savedRecord } from "../../fixtures/cassettes/mapillary.mjs";
import { FIXTURE_TOKEN } from "./mapillary-ids.mjs";

const id = (n) => `20000000000000${String(n).padStart(2, "0")}`;

const IMAGES = [
  // 1024 is the first size wide enough for 512x256, but its link returns a smaller image, so 2048 is tried.
  image(id(1), { width: 1200, height: 600, sizes: { 1024: { width: 500, height: 250 } } }),
  // An original smaller than the target is kept at its own size.
  image(id(2), { width: 400, height: 200 }),
  // The saved 1024 link has expired: without a token it fails; with one it is refreshed.
  image(id(3), { expired: ["1024"] }),
  // The refreshed link is refused too.
  image(id(4), { expired: ["1024"], refreshExpired: ["1024"] }),
  // Automatic selection needs the original width.
  image(id(5), { width: null }),
  // Only a 256 link, which cannot reach 512x256.
  image(id(6), { thumbs: ["256"] }),
  image(id(7), { isPano: false, width: 2048, height: 1536 }),
  image(id(8), { sizes: { 1024: [503, 200] } }),
];

const METADATA = "saved-metadata.json";

const download = (extra = []) => ({ output, workspace }) => [
  "download",
  "--provider", "mapillary",
  "--mapillary-metadata-file", join(workspace, METADATA),
  "--output", output,
  "--source-size-mode", "auto",
  "--resize", "512x256",
  "--workers", "2",
  "--metadata-retries", "3",
  "--tile-retries", "2",
  "--timeout-secs", "10",
  "--jpeg-quality", "85",
  ...extra,
];

export default {
  name: "mapillary-saved",
  description: "Mapillary download from saved metadata with automatic size selection for 512x256: a too-small response that moves to the next size, an original below the target, an expired link without and then with a token, a refreshed link that is refused too, a missing width, no link large enough, a perspective image, and a thumbnail retry after 503; then --retry-failed with a token and a rerun.",
  routes: () => mapillaryRoutes(IMAGES),
  prepare: ({ workspace }) => writeFileSync(join(workspace, METADATA), JSON.stringify(IMAGES.map(savedRecord), null, 2)),
  manifestKey: "panoid",
  // The input hash covers the metadata file's path, which is in the temporary workspace.
  volatileKeys: ["inputHash"],
  steps: [
    { name: "first-run-without-token", args: download(), allowFailure: true },
    { name: "retry-failed-with-token", env: { MAPILLARY_ACCESS_TOKEN: FIXTURE_TOKEN }, args: download(["--retry-failed"]), allowFailure: true },
    { name: "rerun-existing", env: { MAPILLARY_ACCESS_TOKEN: FIXTURE_TOKEN }, args: download(), allowFailure: true },
  ],
};
