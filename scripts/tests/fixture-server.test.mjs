import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { startFixtureServer, sourceTarget } from "../fixtures/fixture-server.mjs";
import { gsvRoutes, panorama } from "../fixtures/cassettes/gsv.mjs";

const PB = (id) => `!1m4!1smaps_sv.tactile!11m2!2m1!1b1!2m2!1sen!2sus!3m3!1m2!1e2!2s${id}!4m57!1e1`;
const pointer = (value, path) => path.split("/").slice(1).reduce((node, key) => node?.[Number(key)], value);

function proxyGet(port, absoluteUrl) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, method: "GET", path: absoluteUrl }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    });
    request.on("error", reject);
    request.end();
  });
}

test("request targets are split into source host and path", () => {
  assert.deepEqual(sourceTarget("/www.google.com/maps/photometa/v1?pb=x"),
    { host: "www.google.com", path: "/maps/photometa/v1", search: "?pb=x", form: "origin" });
  assert.deepEqual(sourceTarget("http://www.google.com/generate_204"),
    { host: "www.google.com", path: "/generate_204", search: "", form: "proxy" });
  assert.deepEqual(sourceTarget("http://127.0.0.1:9/streetviewpixels-pa.googleapis.com/v1/tile?x=1"),
    { host: "streetviewpixels-pa.googleapis.com", path: "/v1/tile", search: "?x=1", form: "proxy-rewritten" });
});

test("the GSV cassette serves photometa, tiles, retries and failures", async () => {
  const fixture = await startFixtureServer({ routes: gsvRoutes([
    panorama("okPano", { lat: 1.5, lon: 2.5, rawHeading: 30, date: { year: 2019, month: 4 } }),
    panorama("gonePano", { metadata: 404 }),
    panorama("flakyPano", { metadata: [503, "ok"] }),
    panorama("shortPano", { metadata: "short" }),
    panorama("brokenTile", { tiles: { "1,0": 404 } }),
  ]) });
  try {
    const photometa = (id) => fetch(`${fixture.origin}/www.google.com/maps/photometa/v1?authuser=0&pb=${PB(id)}`);
    const ok = await photometa("okPano");
    const text = await ok.text();
    assert.equal(ok.status, 200);
    assert.ok(text.startsWith(")]}'\n") && Buffer.byteLength(text) >= 100);
    const data = JSON.parse(text.slice(5));
    assert.equal(pointer(data, "/1/0/5/0/1/0/2"), 1.5);
    assert.equal(pointer(data, "/1/0/5/0/1/0/3"), 2.5);
    assert.equal(pointer(data, "/1/0/5/0/1/2/0"), 30);
    assert.deepEqual(pointer(data, "/1/0/6/7"), [2019, 4]);
    assert.equal(pointer(data, "/1/0/2/3/0/3/0/1"), 4096);
    assert.equal(pointer(data, "/1/0/2/3/0/3/0/0"), 2048);

    assert.equal((await photometa("gonePano")).status, 404);
    assert.equal((await photometa("flakyPano")).status, 503);
    assert.equal((await photometa("flakyPano")).status, 200);
    assert.ok(Buffer.byteLength(await (await photometa("shortPano")).text()) < 100);

    const tile = (id, x, y, zoom = 1) => fetch(`${fixture.origin}/streetviewpixels-pa.googleapis.com/v1/tile?cb_client=maps_sv.tactile&panoid=${id}&zoom=${zoom}&x=${x}&y=${y}`);
    const png = Buffer.from(await (await tile("okPano", 1, 0)).arrayBuffer());
    assert.deepEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47]);
    assert.deepEqual(png, Buffer.from(await (await tile("okPano", 1, 0)).arrayBuffer()), "tiles are deterministic");
    assert.notDeepEqual(png, Buffer.from(await (await tile("okPano", 0, 0)).arrayBuffer()), "tiles differ by position");
    assert.equal((await tile("okPano", 2, 0)).status, 400, "zoom 1 has two columns");
    assert.equal((await tile("brokenTile", 1, 0)).status, 404);

    assert.equal(await proxyGet(fixture.port, "http://www.google.com/generate_204"), 204);
    assert.equal(fixture.misses.length, 0);
    assert.equal((await fetch(`${fixture.origin}/graph.mapillary.com/images`)).status, 501);
    assert.deepEqual(fixture.misses, [{ method: "GET", url: "/graph.mapillary.com/images" }]);
    assert.ok(fixture.requests.every((request) => !("headers" in request)), "request headers are not logged");
  } finally {
    await fixture.close();
  }
});
