// Injected latency for the benchmark fixture servers (design §18).
//
// The design asks for latency drawn from recorded timings. The M0 fixtures are
// synthetic, so this profile stands in until real timings are recorded: each host
// and path gets a log-normal delay with a chosen median and 95th percentile.
// Delays are deterministic: they come from a hash of the request (method, host,
// path, query) and how many times it has been asked, so every run and every
// implementation that makes the same requests waits the same time.

import { THUMB_HOST } from "../fixtures/cassettes/mapillary.mjs";

export const MAPILLARY_BENCH_CDN = "scontent-benchmark.fbcdn.net";

// [host, path pattern or null, median ms, p95 ms]
export const LATENCY_PROFILE = [
  ["www.google.com", /^\/maps\/photometa\/v1$/, 120, 300],
  ["www.google.com", /^\/maps\/photometa\/ac\/v1$/, 100, 250],
  ["www.google.com", /^\/generate_204$/, 30, 60],
  ["streetviewpixels-pa.googleapis.com", null, 60, 180],
  ["maps.googleapis.com", null, 150, 350],
  ["graph.mapillary.com", null, 180, 450],
  ["tiles.mapillary.com", null, 90, 220],
  [THUMB_HOST, null, 80, 250],
  [null, null, 100, 250],
];

function fnv1a(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619) >>> 0;
  return hash;
}

// Two independent uniforms in (0, 1) from the request key.
function uniforms(key) {
  const a = (fnv1a(`a:${key}`) + 0.5) / 4294967296;
  const b = (fnv1a(`b:${key}`) + 0.5) / 4294967296;
  return [a, b];
}

export function latencyFor(request, count, profile = LATENCY_PROFILE) {
  const hostname = request.host === MAPILLARY_BENCH_CDN ? THUMB_HOST : request.host;
  const [, , median, p95] = profile.find(([host, path]) =>
    (host === null || host === hostname) && (path === null || path.test(request.path)));
  const [u1, u2] = uniforms(`${request.method} ${hostname}${request.path}${request.search}#${count}`);
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const sigma = Math.log(p95 / median) / 1.645;
  return Math.round(Math.min(median * Math.exp(sigma * z), p95 * 5));
}

function normalize(value) {
  return typeof value === "number" ? { status: value } : value;
}

// The routes with each response delayed by latencyFor.
export function withLatency(routes, profile = LATENCY_PROFILE) {
  return routes.map((route) => ({
    ...route,
    responses: undefined,
    async respond(request, context) {
      const response = normalize(route.respond
        ? await route.respond(request, context)
        : route.responses[Math.min(context.count, route.responses.length) - 1]);
      return { ...response, delayMs: (response.delayMs ?? 0) + latencyFor(request, context.count, profile) };
    },
  }));
}

export function describeProfile(profile = LATENCY_PROFILE) {
  return profile.map(([host, path, median, p95]) => ({
    host: host ?? "*", path: path ? String(path) : "*", medianMs: median, p95Ms: p95,
  }));
}
