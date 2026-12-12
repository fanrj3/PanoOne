// Synthetic Google Street View responses for the goldens. The photometa body
// fills exactly the pointers 0.6.6 reads (core/download/google.rs
// parse_metadata_value; design Appendix G), and tiles are deterministic PNGs.
import { gradientPng, seedColour } from "../png.mjs";

export const TILE_SIZE = 512;

// Zoom levels as photometa lists them: [height, width] at /1/0/2/3/0/<zoom>/0.
export const STANDARD_LEVELS = [[256, 512], [512, 1024], [1024, 2048], [2048, 4096]];

/**
 * A panorama scenario.
 * - metadata: "ok" (default), a status code, "short" (under 100 bytes),
 *   "garbage" (not JSON), "no-location", or a list of those for successive attempts.
 * - tiles: {"x,y": status | [status, ...]} overrides for single tiles.
 */
export function panorama(id, options = {}) {
  return {
    id,
    levels: STANDARD_LEVELS,
    lat: 31.2304,
    lon: 121.4737,
    rawHeading: 90,
    date: { year: 2021, month: 6 },
    depth: null,
    metadata: "ok",
    tiles: {},
    ...options,
  };
}

function setPath(root, path, value) {
  let node = root;
  path.slice(0, -1).forEach((key, index) => {
    if (node[key] == null) node[key] = [];
    node = node[key];
    void index;
  });
  node[path.at(-1)] = value;
}

export function photometaBody(pano, { location = true } = {}) {
  const data = [];
  setPath(data, [1, 0, 2, 3, 0], pano.levels.map(([height, width]) => [[height, width]]));
  if (location) {
    setPath(data, [1, 0, 5, 0, 1, 0, 2], pano.lat);
    setPath(data, [1, 0, 5, 0, 1, 0, 3], pano.lon);
  }
  setPath(data, [1, 0, 5, 0, 1, 2, 0], pano.rawHeading);
  if (pano.date) setPath(data, [1, 0, 6, 7], [pano.date.year, pano.date.month]);
  if (pano.depth) setPath(data, [1, 0, 5, 0, 5, 1, 2], pano.depth);
  return `)]}'\n${JSON.stringify(data)}`;
}

function attempt(value, count) {
  return Array.isArray(value) ? value[Math.min(count, value.length) - 1] : value;
}

function metadataResponse(pano, count) {
  const outcome = attempt(pano.metadata, count);
  if (typeof outcome === "number") return { status: outcome, body: "error" };
  if (outcome === "short") return { status: 200, body: ")]}'\n[]" };
  if (outcome === "garbage") return { status: 200, body: `)]}'\n${"<html>not json</html>".padEnd(120, " ")}` };
  const body = photometaBody(pano, { location: outcome !== "no-location" });
  return { status: 200, headers: { "content-type": "application/json; charset=utf-8" }, body };
}

// The panorama ID follows "!1e2!2s" (core/download/google.rs PHOTO_META_PREFIX).
const PANOID = /!1m2!1e2!2s([^!]+)/;

// tileBody(panoid, zoom, x, y) returns a tile's bytes; benchmarks pass a pool of prebuilt
// tiles so the fixture server does not spend its time encoding images.
const gradientTile = (panoid, zoom, x, y) => gradientPng(TILE_SIZE, TILE_SIZE, seedColour(`${panoid}/${zoom}/${x}/${y}`));

export function gsvRoutes(panoramas, { tileBody = gradientTile } = {}) {
  const byId = new Map(panoramas.map((pano) => [pano.id, pano]));
  return [
    { host: "www.google.com", path: "/generate_204", responses: [204] },
    {
      host: "www.google.com",
      path: "/maps/photometa/v1",
      respond(request, { count }) {
        const id = decodeURIComponent(request.query.pb?.match(PANOID)?.[1] ?? "");
        const pano = byId.get(id);
        return pano ? metadataResponse(pano, count) : { status: 404, body: "unknown panorama" };
      },
    },
    {
      host: "streetviewpixels-pa.googleapis.com",
      path: "/v1/tile",
      respond(request, { count }) {
        const { panoid, zoom, x, y } = request.query;
        const pano = byId.get(panoid) ?? (panoid ? panorama(panoid) : null);
        const level = pano?.levels[Number(zoom)];
        if (!level) return { status: 400, body: "bad tile request" };
        const [height, width] = level;
        if (Number(x) >= Math.ceil(width / TILE_SIZE) || Number(y) >= Math.ceil(height / TILE_SIZE)) {
          return { status: 400, body: "tile out of range" };
        }
        const override = pano.tiles[`${x},${y}`];
        const status = override === undefined ? 200 : attempt(override, count);
        if (status !== 200) return { status, body: "tile error" };
        const body = tileBody(panoid, zoom, x, y);
        return { status: 200, headers: { "content-type": "image/png" }, body };
      },
    },
  ];
}
