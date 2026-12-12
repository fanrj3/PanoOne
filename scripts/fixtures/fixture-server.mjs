// Fixture server for the all-in-plugin goldens (M0, docs/architecture/all-in-plugin.md §20.1).
//
// Source requests reach it in one of two forms:
// - origin rewrite: with PANOONE_TEST_FIXTURE_ORIGIN=<origin>, every runtime sends
//   https://<host><path> to <origin>/<host><path> (network::fixture_url in Rust,
//   runtime_network.fixture_url in Python, test-fixture-origin.js in Node);
// - forward proxy: a client that uses this server as its HTTP proxy sends
//   absolute-form requests (GET http://<host><path>).
//
// Routes come from cassettes. An unmatched request gets HTTP 501 and is kept in
// `misses`, so a golden fails instead of silently reaching the internet.
import http from "node:http";

import { isFetchBlockedPort } from "../../service-runtime/listen-support.mjs";

const ABSOLUTE = /^[a-z][a-z0-9+.-]*:\/\//i;

// Splits a request target into the source host and the path on that host.
export function sourceTarget(rawUrl) {
  if (ABSOLUTE.test(rawUrl)) {
    const url = new URL(rawUrl);
    const nested = url.pathname.match(/^\/([^/]+)(\/.*)?$/);
    // A proxied request for the rewritten URL: http://<fixture origin>/<host>/<path>.
    if (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && nested?.[1].includes(".")) {
      return { host: nested[1].toLowerCase(), path: nested[2] ?? "/", search: url.search, form: "proxy-rewritten" };
    }
    return { host: url.host.toLowerCase(), path: url.pathname, search: url.search, form: "proxy" };
  }
  const url = new URL(rawUrl, "http://fixture.invalid");
  const match = url.pathname.match(/^\/([^/]+)(\/.*)?$/);
  if (!match) return null;
  return { host: decodeURIComponent(match[1]).toLowerCase(), path: match[2] ?? "/", search: url.search, form: "origin" };
}

function matches(route, request) {
  if ((route.method ?? "GET") !== request.method) return false;
  if (route.host !== request.host) return false;
  if (route.path instanceof RegExp) return route.path.test(request.path);
  return route.path === request.path;
}

function normalizeResponse(value) {
  const response = typeof value === "number" ? { status: value } : value;
  const body = response.body ?? "";
  return {
    status: response.status ?? 200,
    headers: { "content-type": "application/octet-stream", ...response.headers },
    body: Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
    delayMs: response.delayMs ?? 0,
  };
}

/**
 * Starts the fixture server.
 * @param {object} options
 * @param {Array<object>} options.routes {method?, host, path: string | RegExp, respond(request, context)} or
 *   {..., responses: [response, ...]} where successive calls get successive responses and the last repeats.
 *   A response is {status?, headers?, body?, delayMs?} or a bare status code.
 * @param {string} [options.host]
 */
export async function startFixtureServer({ routes, host = "127.0.0.1" }) {
  const requests = [];
  const misses = [];
  const counts = new Map();
  const server = http.createServer(async (incoming, outgoing) => {
    const target = sourceTarget(incoming.url ?? "/");
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const request = target && {
      method: incoming.method,
      host: target.host,
      path: target.path,
      query: Object.fromEntries(new URLSearchParams(target.search)),
      search: target.search,
      form: target.form,
      headers: incoming.headers,
      body: Buffer.concat(chunks),
    };
    const route = request && routes.find((candidate) => matches(candidate, request));
    if (!route) {
      misses.push({ method: incoming.method, url: incoming.url });
      outgoing.writeHead(501, { "content-type": "text/plain; charset=utf-8" });
      outgoing.end(`no fixture route for ${incoming.method} ${incoming.url}`);
      return;
    }
    const key = `${request.method} ${request.host}${request.path}${request.search}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    let response;
    try {
      response = normalizeResponse(route.respond
        ? await route.respond(request, { count })
        : route.responses[Math.min(count, route.responses.length) - 1]);
    } catch (error) {
      response = normalizeResponse({ status: 500, body: `fixture route failed: ${error.message}` });
    }
    requests.push({ method: request.method, host: request.host, path: request.path, search: request.search,
      form: request.form, status: response.status });
    if (response.delayMs) await new Promise((resolve) => setTimeout(resolve, response.delayMs));
    outgoing.writeHead(response.status, { ...response.headers, "content-length": response.body.length });
    outgoing.end(response.body);
  });
  server.on("connect", (request, socket) => {
    misses.push({ method: "CONNECT", url: request.url });
    socket.end("HTTP/1.1 501 Not Implemented\r\n\r\n");
  });
  // Node's fetch refuses the Fetch spec's "bad ports"; listen again until the port is fetchable.
  let port;
  for (;;) {
    await new Promise((resolve) => server.listen(0, host, resolve));
    ({ port } = server.address());
    if (!isFetchBlockedPort(port)) break;
    await new Promise((resolve) => server.close(resolve));
  }
  return {
    origin: `http://${host}:${port}`,
    port,
    requests,
    misses,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
