// GSV area collection fixtures (M0, docs/architecture/all-in-plugin.md §20.1).
//
// One synthetic world answers both ways 0.6.6 enumerates panoramas over an area:
// - the zoom-17 coverage tile (GET www.google.com/maps/photometa/ac/v1?pb=...!1i<x>!2i<y>!3i17...),
//   which lists every panorama whose location falls in that tile;
// - SingleImageSearch (POST maps.googleapis.com/$rpc/.../SingleImageSearch), which returns the
//   panorama nearest the probe point within the requested radius, with its history and its
//   linked (adjacent) panoramas.
// The response shapes follow the 0.6.6 parsers in plugins/panoone.gsv/collector/streetview.mjs
// (fetchStreetViewCandidatesCoverageTile, parseGsvSampleResponse, parseStreetViewCandidates).

export const COVERAGE_ZOOM = 17;
const SCALE = 2 ** COVERAGE_ZOOM;
const RPC_PATH = "/$rpc/google.internal.maps.mapsjs.v1.MapsJsInternalService/SingleImageSearch";

const round = (value) => Math.round(value * 1e7) / 1e7;

// The tile a location falls in, with the formula of coverageTileCoordinate.
export function coverageTile(lat, lng) {
  const latRad = (lat * Math.PI) / 180;
  return {
    x: Math.floor(((lng + 180) / 360) * SCALE),
    y: Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * SCALE),
  };
}

// A location given in tile units: (109762.5, 53556.5) is the middle of tile 109762/53556.
export function atTile(x, y) {
  const lng = (x / SCALE) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / SCALE))) * 180) / Math.PI;
  return { lat: round(lat), lng: round(lng) };
}

export function distanceMeters(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(h));
}

/**
 * A panorama of the world.
 * @param {string} id
 * @param {object} options
 * @param {{lat: number, lng: number}} options.at
 * @param {number[] | null} [options.date] [year, month, day] of the current capture (SingleImageSearch only)
 * @param {string} [options.copyright]
 * @param {Array<{id: string, at: {lat, lng}, date: number[]}>} [options.history] earlier captures at the spot
 * @param {string[]} [options.links] adjacent panoramas SingleImageSearch lists with this one
 */
export function areaPanorama(id, { at, date = [2021, 6, 1], copyright = "Google", history = [], links = [] }) {
  return { id, ...at, date, copyright, history, links };
}

function coverageRow(pano) {
  return [[[2, pano.id], null, [[null, null, pano.lat, pano.lng]]]];
}

function sequenced(responses, count) {
  if (!Array.isArray(responses)) return responses;
  return responses[Math.min(count, responses.length) - 1];
}

function singleImageSearchBody(root, panoramas) {
  const byId = new Map(panoramas.map((pano) => [pano.id, pano]));
  const adjacent = root.links.map((id) => byId.get(id)).filter(Boolean);
  const row = (pano) => [[2, pano.id], null, [[null, null, pano.lat, pano.lng]], null, [pano.copyright ?? "Google"]];
  const rows = [root, ...root.history, ...adjacent].map(row);
  // Index -> [year, month] marks a row as an earlier capture of the root.
  const dates = root.history.map((entry, index) => [index + 1, [entry.date[0], entry.date[1]]]);
  const subset = [null, [[null, null, root.lat, root.lng]], null, [rows], null, null, null, null, dates];
  const current = [null, null, null, null, null, null, null, root.date];
  return [[0], [null, [null, root.id], null, null, [[[[root.copyright]]]], [subset], current]];
}

/**
 * Routes for the coverage tile and SingleImageSearch.
 * @param {object[]} panoramas from areaPanorama
 * @param {object} [options]
 * @param {Record<string, unknown>} [options.tiles] "x,y" -> a response or a sequence for that tile
 * @param {Record<string, unknown[]>} [options.extraRows] "x,y" -> raw rows added to that tile
 * @param {unknown} [options.rpc] a response or sequence for every SingleImageSearch call instead of the world's answer
 */
export function gsvAreaRoutes(panoramas, { tiles = {}, extraRows = {}, rpc } = {}) {
  return [
    {
      method: "GET",
      host: "www.google.com",
      path: "/maps/photometa/ac/v1",
      respond(request, { count }) {
        const match = /!1i(\d+)!2i(\d+)!3i(\d+)/.exec(request.query.pb ?? "");
        if (!match) return { status: 400, body: "unexpected coverage tile request" };
        const [x, y, zoom] = match.slice(1).map(Number);
        const key = `${x},${y}`;
        if (key in tiles) {
          const response = sequenced(tiles[key], count);
          if (response !== 200) return response;
        }
        const rows = panoramas
          .filter((pano) => zoom === COVERAGE_ZOOM && coverageTile(pano.lat, pano.lng).x === x && coverageTile(pano.lat, pano.lng).y === y)
          .map(coverageRow);
        return {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: `)]}'\n${JSON.stringify([null, [null, [...rows, ...(extraRows[key] ?? [])]]])}`,
        };
      },
    },
    {
      method: "POST",
      host: "maps.googleapis.com",
      path: RPC_PATH,
      respond(request, { count }) {
        if (rpc !== undefined) {
          const response = sequenced(rpc, count);
          if (response !== 200) return response;
        }
        const body = JSON.parse(request.body.toString("utf8"));
        const point = { lat: Number(body?.[1]?.[0]?.[2]), lng: Number(body?.[1]?.[0]?.[3]) };
        const radius = Number(body?.[1]?.[1]);
        const nearest = panoramas
          .map((pano) => ({ pano, distance: distanceMeters(point, pano) }))
          .filter(({ distance }) => distance <= radius)
          .sort((a, b) => a.distance - b.distance || a.pano.id.localeCompare(b.pano.id))[0];
        return {
          status: 200,
          headers: { "content-type": "application/json+protobuf; charset=utf-8" },
          body: JSON.stringify(nearest ? singleImageSearchBody(nearest.pano, panoramas) : [[5]]),
        };
      },
    },
  ];
}

/**
 * A neighbourhood around tile (x0, y0): four panoramas inside a region that spans
 * parts of four tiles, one panorama outside the region in a tile it touches, an
 * earlier capture, a linked panorama next to one and another far away, and a
 * panorama with no capture date.
 * @returns {{panoramas: object[], region: Array<{lat, lng}>, tiles: Record<string, string>}}
 */
export function neighbourhood(prefix, x0, y0) {
  const id = (label) => `${prefix}${label}`.padEnd(22, "0");
  const panoramas = [
    areaPanorama(id("North"), {
      at: atTile(x0 + 0.5, y0 + 0.5),
      history: [{ id: id("North2019"), ...atTile(x0 + 0.5002, y0 + 0.5), date: [2019, 4], copyright: "Google" }],
      links: [id("NorthNext")],
    }),
    areaPanorama(id("NorthNext"), { at: atTile(x0 + 0.62, y0 + 0.5) }),
    areaPanorama(id("East"), { at: atTile(x0 + 1.5, y0 + 0.5), copyright: "Fixture contributor", links: [id("South")] }),
    areaPanorama(id("South"), { at: atTile(x0 + 0.5, y0 + 1.3), date: null }),
    areaPanorama(id("SouthEast"), { at: atTile(x0 + 1.5, y0 + 1.3) }),
    areaPanorama(id("Outside"), { at: atTile(x0 + 0.08, y0 + 0.08) }),
  ];
  const region = [
    atTile(x0 + 0.2, y0 + 0.2), atTile(x0 + 1.8, y0 + 0.2), atTile(x0 + 1.8, y0 + 1.6), atTile(x0 + 0.2, y0 + 1.6),
  ];
  return {
    panoramas,
    region,
    tiles: {
      outside: `${x0},${y0}`,
      east: `${x0 + 1},${y0}`,
      southEast: `${x0 + 1},${y0 + 1}`,
    },
  };
}

// Golden masks for area results: job IDs are area_<base-36 clock>_<sequence>, and
// request diagnostics carry their timing.
export const AREA_MASKS = [
  [/area_[0-9a-z]{6,}_(\d+)/g, "area_<clock>_$1"],
  [/elapsedMs=\d+/g, "elapsedMs=<volatile>"],
  // A job's recent errors are de-duplicated while they still carry their timing, so the
  // same failure is listed a varying number of times; after masking, repeats collapse.
  [/(; [^;；]+)(?:\1)+/g, "$1"],
];

// Arrays in area results whose order follows the order probes finish.
export const AREA_UNORDERED = [
  { file: /\.json$/, key: "panoId" },
  { file: /\.json$/, path: ["successResults"], key: "panoId" },
  { file: /\.json$/, path: ["uniquePanoIds"] },
  { file: /\.json$/, path: ["sampleResults"], key: "sampleId" },
  { file: /\.json$/, path: ["errorResults"] },
  { file: /errors\.json$/ },
];

// A region inside one tile, for a tile that keeps failing.
export function smallRegion(x0, y0) {
  return [atTile(x0 + 0.3, y0 + 0.3), atTile(x0 + 0.7, y0 + 0.3), atTile(x0 + 0.7, y0 + 0.7), atTile(x0 + 0.3, y0 + 0.7)];
}
