import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import { Agent, request } from "undici";

import { EgressGateway, gatewayPolicy, threadPolicy } from "./egress-gateway.js";

// The upstream: a loopback server reached through the test fixture origin, so
// https://api.example.test/x arrives as /api.example.test/x.
async function upstream(t, handler) {
  const seen = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const server = createServer(async (req, res) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString(), at: Date.now() });
    res.on("close", () => {
      inFlight -= 1;
    });
    await handler(req, res, seen.at(-1));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { origin: `http://127.0.0.1:${server.address().port}`, seen, stats: () => ({ maxInFlight }) };
}

async function gateway(t, origin, options = {}) {
  const lines = [];
  const instance = new EgressGateway({ fixtureOrigin: origin, log: (level, event, fields) => lines.push({ event, ...fields }), ...options });
  await instance.start();
  t.after(() => instance.stop());
  return { gateway: instance, lines };
}

const POLICY = { hosts: ["api.example.test", "*.cdn.example.test", "alt.example.test:8443"], inject: ["accessToken"], maxConcurrency: 512, rates: {} };
const client = new Agent({ keepAliveTimeout: 4000 });

// Rotates across a plugin's gateway threads, as the SDKs do.
function threads(gw, pluginId) {
  const env = gw.environment(pluginId);
  const urls = env.PANOONE_EGRESS_URLS.split(",");
  let next = 0;
  return { token: env.PANOONE_EGRESS_TOKEN, urls, url: () => urls[next++ % urls.length] };
}

async function send(gatewayUrl, token, target, { method = "GET", headers = {}, body, inject = [], signal } = {}) {
  const response = await request(gatewayUrl, {
    method,
    headers: { ...headers, "x-panoone-token": token, "x-panoone-target": target, ...(inject.length ? { "x-panoone-inject": inject } : {}) },
    body,
    dispatcher: client,
    signal,
  });
  const text = await response.body.text();
  return { status: response.statusCode, headers: response.headers, text, json: () => JSON.parse(text) };
}

test("controller proxy inheritance reaches the configured proxy and keeps fixture requests on loopback", async (t) => {
  const connects = [];
  const proxy = createServer();
  proxy.on("connect", (request, socket) => {
    connects.push(request.url);
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => proxy.close(resolve)));
  const saved = { PANOON_PROXY: process.env.PANOON_PROXY, NO_PROXY: process.env.NO_PROXY };
  process.env.PANOON_PROXY = `http://127.0.0.1:${proxy.address().port}`;
  process.env.NO_PROXY = "127.0.0.1";
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const network = { inheritEnvironment: true };
  const endpoint = "https://api.example.test/data";
  const { gateway: routed } = await gateway(t, null, { network, threads: 1 });
  await routed.register("p.a", POLICY);
  const routedReply = await send(routed.url, routed.issueToken("p.a"), endpoint, { signal: AbortSignal.timeout(5_000) });
  assert.equal(routedReply.status, 502);
  assert.deepEqual(connects, ["api.example.test:443"]);

  const up = await upstream(t, (_req, response) => response.end("loopback fixture"));
  const { gateway: local } = await gateway(t, up.origin, { network, threads: 1 });
  await local.register("p.a", POLICY);
  const localReply = await send(local.url, local.issueToken("p.a"), endpoint);
  assert.equal(localReply.text, "loopback fixture");
  assert.equal(connects.length, 1);
});

test("a request passes through with its method, headers, body and the response unchanged", async (t) => {
  const up = await upstream(t, (req, res) => {
    res.writeHead(201, { "content-type": "text/plain", "x-upstream": "yes" });
    res.end(`echo ${req.method}`);
  });
  const { gateway: gw, lines } = await gateway(t, up.origin);
  await gw.register("p.a", POLICY);
  const token = gw.issueToken("p.a");
  const result = await send(gw.url, token, "https://api.example.test/v1/items?limit=2", { method: "POST", headers: { "content-type": "application/json", "x-custom": "1" }, body: '{"a":1}' });
  assert.equal(result.status, 201);
  assert.equal(result.text, "echo POST");
  assert.equal(result.headers["x-upstream"], "yes");
  const seen = up.seen[0];
  assert.equal(seen.url, "/api.example.test/v1/items?limit=2");
  assert.equal(seen.body, '{"a":1}');
  assert.equal(seen.headers["x-custom"], "1");
  assert.equal(seen.headers["x-panoone-token"], undefined);
  assert.equal(seen.headers["x-panoone-target"], undefined);
  await gw.flushLog();
  assert.deepEqual(lines.map(({ event, pluginId, method, host, status }) => ({ event, pluginId, method, host, status })), [
    { event: "egress.request", pluginId: "p.a", method: "POST", host: "api.example.test", status: 201 },
  ]);
  assert.ok(!JSON.stringify(lines).includes("limit=2"), "logs carry the host, not the URL");
});

test("concurrent scoped tokens use their selected proxy and expire independently", async (t) => {
  const connects = [];
  const proxies = await Promise.all(["default", "manual"].map(async (name) => {
    const proxy = createServer();
    proxy.on("connect", (request, socket) => {
      connects.push([name, request.url]);
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => proxy.close(resolve)));
    return `http://127.0.0.1:${proxy.address().port}`;
  }));
  const { gateway: gw } = await gateway(t, null, { network: { proxyUrl: proxies[0] }, threads: 2 });
  await gw.register("p.a", POLICY);
  const baseToken = gw.issueToken("p.a");
  const [first, second] = gw.urls;
  const options = { signal: AbortSignal.timeout(8_000) };
  await Promise.all([
    gw.withProxy("p.a", proxies[1], async (token) => {
      assert.equal((await send(second, token, "https://denied.example.test/data", options)).status, 403);
      assert.equal((await send(second, token, "https://alt.example.test:8443/data", options)).status, 502);
      return token;
    }).then(async (token) => {
      assert.equal((await send(first, token, "https://api.example.test/data", options)).status, 401);
    }),
    gw.withProxy("p.a", null, async (token) => {
      assert.equal((await send(first, token, "https://api.example.test/data", options)).status, 502);
    }),
    send(first, baseToken, "https://foo.cdn.example.test/data", options),
  ]);
  assert.deepEqual(connects.sort(), [
    ["default", "foo.cdn.example.test:443"],
    ["manual", "alt.example.test:8443"],
  ]);
});

test("large responses stream through", async (t) => {
  const size = 8 * 1024 * 1024;
  const up = await upstream(t, (req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    const chunk = Buffer.alloc(64 * 1024, 7);
    for (let sent = 0; sent < size; sent += chunk.length) res.write(chunk);
    res.end();
  });
  const { gateway: gw } = await gateway(t, up.origin);
  await gw.register("p.a", POLICY);
  const response = await request(gw.url, { headers: { "x-panoone-token": gw.issueToken("p.a"), "x-panoone-target": "https://img.cdn.example.test/big.bin" }, dispatcher: client });
  let bytes = 0;
  for await (const chunk of response.body) bytes += chunk.length;
  assert.equal(bytes, size);
});

test("desktop Mapillary injection reads the current credential for trusted Graph and public tile routes", async (t) => {
  const up = await upstream(t, (_req, res) => res.end("ok"));
  let stored = "first-fixture";
  const broker = await upstream(t, (req, res) => {
    assert.equal(req.url, "/mapillary/accessToken");
    assert.equal(req.headers.authorization, "Bearer broker-fixture");
    res.writeHead(stored ? 200 : 204).end(stored ?? "");
  });
  const { gateway: gw, lines } = await gateway(t, up.origin, {
    desktopCredentialBroker: { port: Number(new URL(broker.origin).port), token: "broker-fixture" },
  });
  const policy = { ...POLICY, hosts: ["graph.mapillary.com", "tiles.mapillary.com", "api.example.test"] };
  await gw.register("panoone.mapillary", { ...policy, desktopMapillary: true });
  await gw.register("p.other", policy);
  const trusted = gw.issueToken("panoone.mapillary");
  const other = gw.issueToken("p.other");
  const options = { inject: ["Authorization=OAuth {{accessToken}}"] };
  const tileOptions = { headers: { "x-panoone-inject-query": "access_token={{accessToken}}" } };
  const graph = "https://graph.mapillary.com/fixture";
  const tile = "https://tiles.mapillary.com/maps/vtp/mly1_public/2/14/10/20";
  assert.equal((await send(gw.url, other, graph, options)).status, 401);
  assert.equal((await send(gw.url, other, tile, tileOptions)).status, 401);
  assert.equal((await send(gw.url, trusted, tile, options)).status, 401);
  assert.equal((await send(gw.url, trusted, "https://tiles.mapillary.com/other", tileOptions)).status, 401);
  assert.equal((await send(gw.url, trusted, "https://api.example.test/fixture", options)).status, 401);
  assert.equal(broker.seen.length, 0);
  assert.equal((await send(gw.url, trusted, graph, options)).status, 200);
  stored = "second-fixture";
  assert.equal((await send(gw.url, trusted, graph, options)).status, 200);
  assert.equal((await send(gw.url, trusted, tile, tileOptions)).status, 200);
  stored = null;
  assert.equal((await send(gw.url, trusted, graph, options)).json().error.code, "credential_missing");
  assert.equal(broker.seen.length, 4);
  assert.deepEqual(up.seen.map(({ headers }) => headers.authorization), ["OAuth first-fixture", "OAuth second-fixture", undefined]);
  assert.ok(up.seen[2].url.endsWith("?access_token=second-fixture"));
  await gw.flushLog();
  assert.doesNotMatch(JSON.stringify(lines), /first-fixture|second-fixture|broker-fixture/);
});

test("hosts are checked against network.hosts, including wildcards and ports; loopback and http are refused", async (t) => {
  const up = await upstream(t, (req, res) => res.end("ok"));
  const { gateway: gw } = await gateway(t, up.origin);
  await gw.register("p.a", POLICY);
  const token = gw.issueToken("p.a");
  const status = async (target) => {
    const result = await send(gw.url, token, target);
    return result.status === 200 ? "ok" : `${result.status} ${result.headers["x-panoone-error"]} ${result.json().error.code}`;
  };
  assert.equal(await status("https://api.example.test/"), "ok");
  assert.equal(await status("https://a.b.cdn.example.test/x"), "ok");
  assert.equal(await status("https://alt.example.test:8443/x"), "ok");
  assert.equal(await status("https://cdn.example.test/x"), "403 forbidden host_not_allowed");
  assert.equal(await status("https://api.example.test:8443/x"), "403 forbidden host_not_allowed");
  assert.equal(await status("https://evil.test/"), "403 forbidden host_not_allowed");
  assert.equal(await status("https://localhost/"), "403 forbidden host_not_allowed");
  assert.equal(await status("http://api.example.test/"), "400 invalid_data bad_target");
  assert.equal(await status("not a url"), "400 invalid_data bad_target");
  assert.equal(up.seen.length, 3);
});

test("declared secrets are injected; undeclared or missing ones are refused", async (t) => {
  const up = await upstream(t, (req, res) => res.end(req.headers.authorization ?? "none"));
  const { gateway: gw, lines } = await gateway(t, up.origin);
  await gw.register("p.a", POLICY, { accessToken: "MLY|secret" });
  const token = gw.issueToken("p.a");
  const target = "https://api.example.test/me";
  assert.equal((await send(gw.url, token, target, { inject: ["Authorization=OAuth {{accessToken}}"] })).text, "OAuth MLY|secret");
  const undeclared = await send(gw.url, token, target, { inject: ["Authorization=OAuth {{otherToken}}"] });
  assert.equal(undeclared.status, 403);
  assert.equal(undeclared.json().error.code, "secret_not_declared");
  assert.equal((await send(gw.url, token, target, { inject: ["Host=x"] })).json().error.code, "bad_inject");
  await gw.setSecrets("p.a", {});
  const missing = await send(gw.url, token, target, { inject: ["Authorization=OAuth {{accessToken}}"] });
  assert.equal(missing.status, 401);
  assert.equal(missing.headers["x-panoone-error"], "auth");
  assert.ok(!JSON.stringify(lines).includes("secret"), "secret values are never logged");
});

test("a request without a User-Agent gets one naming the plugin", async (t) => {
  const up = await upstream(t, (req, res) => res.end(req.headers["user-agent"] ?? "none"));
  const { gateway: gw } = await gateway(t, up.origin);
  await gw.register("p.a", POLICY);
  const token = gw.issueToken("p.a");
  assert.equal((await send(gw.url, token, "https://api.example.test/ua")).text, "PanoOne (plugin p.a)");
  assert.equal((await send(gw.url, token, "https://api.example.test/ua", { headers: { "user-agent": "own/1" } })).text, "own/1");
});

test("declared secrets fill query parameters, and the logged target leaves them out", async (t) => {
  const up = await upstream(t, (req, res) => res.end(req.url));
  const { gateway: gw, lines } = await gateway(t, up.origin);
  await gw.register("p.a", POLICY, { accessToken: "MLY|secret" });
  const token = gw.issueToken("p.a");
  const answer = await send(gw.url, token, "https://api.example.test/tiles/1?x=1", { headers: { "x-panoone-inject-query": "access_token={{accessToken}}" } });
  assert.equal(new URL(answer.text, "http://x").searchParams.get("access_token"), "MLY|secret");
  assert.equal(new URL(answer.text, "http://x").searchParams.get("x"), "1");
  const undeclared = await send(gw.url, token, "https://api.example.test/tiles/1", { headers: { "x-panoone-inject-query": "access_token={{otherToken}}" } });
  assert.equal(undeclared.json().error.code, "secret_not_declared");
  await gw.flushLog();
  assert.ok(lines.length >= 2);
  assert.ok(!JSON.stringify(lines).includes("MLY|secret"), "secret values are never logged");
});

test("tokens: unknown ones are refused, a new token revokes the old one, unregistering revokes all", async (t) => {
  const up = await upstream(t, (req, res) => res.end("ok"));
  const { gateway: gw } = await gateway(t, up.origin);
  await gw.register("p.a", POLICY);
  assert.equal((await send(gw.url, "nope", "https://api.example.test/")).status, 401);
  const first = gw.issueToken("p.a");
  const second = gw.issueToken("p.a");
  assert.equal((await send(gw.url, first, "https://api.example.test/")).status, 401);
  assert.equal((await send(gw.url, second, "https://api.example.test/")).status, 200);
  await gw.unregister("p.a");
  assert.equal((await send(gw.url, second, "https://api.example.test/")).status, 401);
  assert.deepEqual(gw.environment("p.a"), {});
});

test("environment() gives registered plugins every thread's URL and a fresh token", async (t) => {
  const up = await upstream(t, (req, res) => res.end("ok"));
  const { gateway: gw } = await gateway(t, up.origin, { threads: 3 });
  await gw.register("p.a", POLICY);
  const env = gw.environment("p.a");
  assert.equal(env.PANOONE_EGRESS_URL, gw.url);
  assert.deepEqual(env.PANOONE_EGRESS_URLS.split(","), gw.urls);
  assert.equal(gw.urls.length, 3);
  assert.match(env.PANOONE_EGRESS_TOKEN, /^[0-9a-f]{64}$/);
  for (const url of gw.urls) assert.equal((await send(url, env.PANOONE_EGRESS_TOKEN, "https://api.example.test/")).status, 200);

  await gw.register("p.single", { ...POLICY, maxConcurrency: 2 });
  assert.deepEqual(gw.environment("p.single").PANOONE_EGRESS_URLS.split(","), gw.urls.slice(0, 2), "a plugin uses no more threads than its concurrency limit");
  assert.equal((await send(gw.urls[2], gw.issueToken("p.single"), "https://api.example.test/")).status, 401);
});

test("threadPolicy splits concurrency and rates so that they add up to the plugin's", () => {
  const parts = [0, 1, 2, 3].map((index) => threadPolicy({ ...POLICY, maxConcurrency: 10, rates: { "api.example.test": 20 } }, index, 4));
  assert.deepEqual(parts.map((part) => part.maxConcurrency), [3, 3, 2, 2]);
  assert.deepEqual(parts.map((part) => part.rates["api.example.test"]), [5, 5, 5, 5]);
});

test("politeness: maxConcurrency caps requests in flight, and requestsPerSecond spaces them", async (t) => {
  const up = await upstream(t, async (req, res) => {
    await sleep(40);
    res.end("ok");
  });
  const { gateway: gw } = await gateway(t, up.origin, { threads: 2 });
  await gw.register("p.capped", { ...POLICY, maxConcurrency: 3 });
  const capped = threads(gw, "p.capped");
  await Promise.all(Array.from({ length: 12 }, () => send(capped.url(), capped.token, "https://api.example.test/")));
  assert.equal(up.stats().maxInFlight, 3);

  await gw.register("p.slow", { ...POLICY, rates: { "api.example.test": 20 } });
  const slow = threads(gw, "p.slow");
  up.seen.length = 0;
  await Promise.all(Array.from({ length: 6 }, () => send(slow.url(), slow.token, "https://api.example.test/")));
  const span = up.seen.at(-1).at - up.seen[0].at;
  assert.ok(span >= 180, `6 requests at 20/s took ${span} ms`);
});

test("Retry-After holds later requests to that host, and the 429 itself passes through", async (t) => {
  let first = true;
  const up = await upstream(t, (req, res) => {
    if (first) {
      first = false;
      res.writeHead(429, { "retry-after": "1" });
      res.end("slow down");
    } else res.end("ok");
  });
  const { gateway: gw } = await gateway(t, up.origin, { threads: 2 });
  await gw.register("p.a", POLICY);
  const { token, urls } = threads(gw, "p.a");
  const limited = await send(urls[0], token, "https://api.example.test/");
  assert.equal(limited.status, 429);
  assert.equal(limited.headers["retry-after"], "1");
  await sleep(50); // the hold reaches the other thread through the main thread
  const started = Date.now();
  assert.equal((await send(urls[1], token, "https://api.example.test/")).status, 200, "the plugin's other thread holds the host too");
  assert.ok(Date.now() - started >= 900, `held for ${Date.now() - started} ms`);
  const other = Date.now();
  assert.equal((await send(gw.url, token, "https://img.cdn.example.test/")).status, 200);
  assert.ok(Date.now() - other < 500, "other hosts are not held");
});

test("a plugin that abandons a request cancels it upstream", async (t) => {
  let closed;
  const upstreamClosed = new Promise((resolve) => { closed = resolve; });
  const up = await upstream(t, (req, res) => {
    res.on("close", closed);
    res.writeHead(200);
    res.write("partial");
  });
  const { gateway: gw } = await gateway(t, up.origin);
  await gw.register("p.a", POLICY);
  const controller = new AbortController();
  const response = await request(gw.url, { headers: { "x-panoone-token": gw.issueToken("p.a"), "x-panoone-target": "https://api.example.test/stream" }, dispatcher: client, signal: controller.signal });
  assert.equal(response.statusCode, 200);
  controller.abort();
  await Promise.race([upstreamClosed, sleep(3000).then(() => assert.fail("the upstream request stayed open"))]);
});

test("an unreachable target is a network error", async (t) => {
  const { gateway: gw } = await gateway(t, "http://127.0.0.1:9");
  await gw.register("p.a", POLICY);
  const result = await send(gw.url, gw.issueToken("p.a"), "https://api.example.test/");
  assert.equal(result.status, 502);
  assert.equal(result.headers["x-panoone-error"], "network");
});

test("gatewayPolicy reads hosts, injectable secrets and politeness from a manifest", () => {
  const policy = gatewayPolicy({
    permissions: { network: { mode: "gateway", hosts: ["graph.mapillary.com"] }, secrets: { inject: ["accessToken"] } },
    contributes: { sources: [{ politeness: { maxConcurrency: 32, hosts: { "graph.mapillary.com": { requestsPerSecond: 50 } } } }] },
  });
  assert.deepEqual(policy, { hosts: ["graph.mapillary.com"], inject: ["accessToken"], maxConcurrency: 32, rates: { "graph.mapillary.com": 50 } });
  assert.equal(gatewayPolicy({}).maxConcurrency, 512);
});
