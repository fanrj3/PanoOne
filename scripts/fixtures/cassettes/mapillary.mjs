// Synthetic Mapillary responses for the goldens: Graph API image metadata and
// sequence pages, vector tiles with the `sequence` layer, and thumbnail images.
// Shapes follow what 0.6.6 reads (core/mapillary.rs, mapillary-runtime/fetch.py)
// and design Appendix G. Images are deterministic PNGs; no real imagery is used.
import { encodeTile, tileLocal, tileOf } from "../mvt.mjs";
import { gradientPng, seedColour } from "../png.mjs";

export const GRAPH_HOST = "graph.mapillary.com";
export const TILES_HOST = "tiles.mapillary.com";
export const THUMB_HOST = "scontent.fixture.invalid";
export const SIZES = ["256", "1024", "2048", "original"];
export const DISCOVERY_ZOOM = 14;

/**
 * An image.
 * - lon, lat: `geometry`; computed: {lon, lat} or null for `computed_geometry` (default: same point).
 *   geometry: false leaves out both.
 * - capturedAt (ms or null), compass, computedCompass, isPano (true, false or undefined to leave out),
 *   width, height (null to leave out), sequence, creator.
 * - thumbs: sizes that have a link (default all).
 * - graph: "ok", a status, "other-id", or a list for successive attempts (GET graph.mapillary.com/<id>).
 * - sizes: {size: status | [status, ...] | {width, height}} overrides for one thumbnail.
 * - expired: sizes whose saved link (generation 1) answers 403; links from the Graph API (generation 2)
 *   work unless listed in `refreshExpired`.
 */
export function image(id, options = {}) {
  return {
    id,
    lon: 2.2945,
    lat: 48.8584,
    computed: undefined,
    geometry: true,
    capturedAt: Date.UTC(2021, 5, 15, 9, 30),
    compass: 90.4,
    computedCompass: 91.2,
    isPano: true,
    width: 1600,
    height: 800,
    sequence: "seqDefault",
    creator: { id: "100000000000001", username: "fixture-user" },
    thumbs: SIZES,
    graph: "ok",
    sizes: {},
    expired: [],
    refreshExpired: [],
    ...options,
  };
}

function signature(text) {
  return seedColour(text).map((byte) => byte.toString(16).padStart(2, "0")).join("").padEnd(16, "0");
}

// Links look like Mapillary's CDN links: a path per image and size plus signed query parameters.
export function thumbUrl(item, size, generation) {
  const expiry = 1900000000 + generation;
  const query = new URLSearchParams({ stp: `s${size}`, _nc_gid: `g${generation}`, oh: `00_${signature(`${item.id}/${size}/${generation}`)}`, oe: expiry.toString(16) });
  return `https://${THUMB_HOST}/m1/v/t6/${item.id}-${size}.jpg?${query}`;
}

const point = (lon, lat) => ({ type: "Point", coordinates: [lon, lat] });

// The full Graph API body for an image; `generation` 1 is a saved record, 2 a fresh response.
export function graphBody(item, generation = 2) {
  const body = { id: item.id };
  if (item.geometry) {
    body.geometry = point(item.lon, item.lat);
    if (item.computed !== null) body.computed_geometry = item.computed ? point(item.computed.lon, item.computed.lat) : point(item.lon, item.lat);
  }
  if (item.capturedAt != null) body.captured_at = item.capturedAt;
  if (item.compass != null) body.compass_angle = item.compass;
  if (item.computedCompass != null) body.computed_compass_angle = item.computedCompass;
  if (item.isPano !== undefined) body.is_pano = item.isPano;
  body.camera_type = item.isPano ? "spherical" : "perspective";
  if (item.width != null) body.width = item.width;
  if (item.height != null) body.height = item.height;
  body.sequence = item.sequence;
  body.creator = item.creator;
  for (const size of item.thumbs) body[`thumb_${size}_url`] = thumbUrl(item, size, generation);
  return body;
}

// Saved metadata as 0.6.6 discovery writes it (images.json): Graph fields plus region_match.
export function savedRecord(item) {
  return { ...graphBody(item, 1), region_match: "inside" };
}

function pick(body, fields) {
  if (!fields) return body;
  const wanted = new Set(fields.split(","));
  return Object.fromEntries(Object.entries(body).filter(([key]) => key === "id" || wanted.has(key)));
}

function attempt(value, count) {
  return Array.isArray(value) ? value[Math.min(count, value.length) - 1] : value;
}

const json = (status, body) => ({ status, headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body) });
const graphError = (status) => json(status, { error: { message: "fixture error", type: "OAuthException", code: status === 404 ? 100 : 1 } });

// Pixel size of a thumbnail as the CDN returns it: the width capped at the size, the aspect kept.
export function thumbSize(item, size) {
  const override = item.sizes[size];
  if (override && typeof override === "object" && !Array.isArray(override)) return override;
  const width = item.width ?? 1600;
  const height = item.height ?? 800;
  if (size === "original") return { width, height };
  const scaled = Math.min(Number(size), width);
  return { width: scaled, height: Math.round((height * scaled) / width) };
}

// thumbBody(item, size, width, height) returns a thumbnail's bytes (see gsvRoutes tileBody).
const gradientThumb = (item, size, width, height) => gradientPng(width, height, seedColour(`${item.id}/${size}`));

function thumbResponse(item, size, generation, count, thumbBody = gradientThumb) {
  if (generation === 1 && item.expired.includes(size)) return { status: 403, body: "URL signature expired" };
  if (generation === 2 && item.refreshExpired.includes(size)) return { status: 403, body: "URL signature expired" };
  const override = item.sizes[size];
  const outcome = typeof override === "number" || Array.isArray(override) ? attempt(override, count) : 200;
  if (outcome !== 200) return { status: outcome, body: "error" };
  const { width, height } = thumbSize(item, size);
  return { status: 200, headers: { "content-type": "image/png" }, body: thumbBody(item, size, width, height) };
}

function sequenceFeatures(images, tile) {
  const bySequence = new Map();
  for (const item of images.filter((candidate) => candidate.geometry)) {
    const at = tileOf(item.lon, item.lat, tile.z);
    if (at.x !== tile.x || at.y !== tile.y) continue;
    if (!bySequence.has(item.sequence)) bySequence.set(item.sequence, []);
    bySequence.get(item.sequence).push(item);
  }
  return [...bySequence].sort(([a], [b]) => a.localeCompare(b)).map(([sequence, items], index) => {
    const line = items.map((item) => tileLocal(item.lon, item.lat, tile));
    if (line.length === 1) line.push([Math.min(4096, line[0][0] + 1), line[0][1]]);
    return {
      id: index + 1,
      properties: { id: sequence, image_id: Number(items[0].id), captured_at: items[0].capturedAt ?? 0, is_pano: Boolean(items[0].isPano) },
      line,
    };
  });
}

/**
 * Routes for a set of images.
 * - pageSize: {sequence: n} splits a sequence's Graph pages (default one page).
 * - tiles: {"z/x/y": status | [status | "ok", ...]} overrides for single tiles.
 */
export function mapillaryRoutes(images, { pageSize = {}, tiles = {}, thumbBody } = {}) {
  const byId = new Map(images.map((item) => [item.id, item]));
  return [
    {
      host: GRAPH_HOST,
      path: "/images",
      respond(request) {
        const sequence = request.query.sequence_ids;
        const members = images.filter((item) => item.sequence === sequence).sort((a, b) => a.id.localeCompare(b.id));
        const size = pageSize[sequence] ?? 500;
        const start = request.query.after ? Number(request.query.after.replace(/^cursor-/, "")) : 0;
        const page = members.slice(start, start + size);
        const next = start + size < members.length ? `cursor-${start + size}` : null;
        const paging = next
          ? { cursors: { before: `cursor-${start}`, after: next }, next: `https://${GRAPH_HOST}/images?${new URLSearchParams({ ...request.query, after: next })}` }
          : { cursors: { before: `cursor-${start}` } };
        return json(200, { data: page.map((item) => pick(graphBody(item), request.query.fields)), paging });
      },
    },
    {
      host: GRAPH_HOST,
      path: /^\/\d+$/,
      respond(request, { count }) {
        const item = byId.get(request.path.slice(1));
        if (!item) return graphError(404);
        const outcome = attempt(item.graph, count);
        if (typeof outcome === "number") return graphError(outcome);
        const body = pick(graphBody(item), request.query.fields);
        if (outcome === "other-id") body.id = String(BigInt(item.id) + 1n);
        return json(200, body);
      },
    },
    {
      host: TILES_HOST,
      path: /^\/maps\/vtp\/mly1_public\/2\/\d+\/\d+\/\d+$/,
      respond(request, { count }) {
        const [z, x, y] = request.path.split("/").slice(-3).map(Number);
        const outcome = attempt(tiles[`${z}/${x}/${y}`] ?? "ok", count);
        if (typeof outcome === "number") return { status: outcome, headers: { "retry-after": "0" }, body: "error" };
        const features = sequenceFeatures(images, { x, y, z });
        return {
          status: 200,
          headers: { "content-type": "application/x-protobuf" },
          body: features.length ? encodeTile([{ name: "sequence", features }]) : Buffer.alloc(0),
        };
      },
    },
    {
      host: THUMB_HOST,
      path: /^\/m1\/v\/t6\/\d+-(256|1024|2048|original)\.jpg$/,
      respond(request, { count }) {
        const [, id, size] = request.path.match(/(\d+)-(\w+)\.jpg$/);
        const item = byId.get(id);
        if (!item || !item.thumbs.includes(size)) return { status: 404, body: "not found" };
        const generation = Number(request.query._nc_gid?.slice(1) ?? 0);
        return thumbResponse(item, size, generation, count, thumbBody);
      },
    },
  ];
}
