import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { createCollectionNetwork } from "./network-proxy.js";
import { TEST_FIXTURE_ORIGIN_ENV, fixtureInput, fixtureOrigin, fixtureUrl, installFixtureFetch } from "./test-fixture-origin.js";

const ORIGIN = "http://127.0.0.1:8123";

test("only a plain-HTTP loopback origin without a path is accepted", () => {
  const origin = (value) => fixtureOrigin({ [TEST_FIXTURE_ORIGIN_ENV]: value });
  assert.equal(origin("http://127.0.0.1:8123"), ORIGIN);
  assert.equal(origin("http://localhost:9/"), "http://localhost:9");
  assert.equal(origin("http://[::1]:9"), "http://[::1]:9");
  for (const value of [undefined, "", "https://127.0.0.1:8123", "http://192.168.1.2:8123", "http://127.0.0.1:8123/prefix",
    "http://127.0.0.1:8123/?x=1", "http://user:pass@127.0.0.1:8123", "not a url"]) {
    assert.equal(origin(value), null, String(value));
  }
});

test("remote URLs move under the origin; loopback URLs stay", () => {
  assert.equal(fixtureUrl("https://www.google.com/maps/photometa/v1?authuser=0&pb=!1s%2Fabc", ORIGIN),
    `${ORIGIN}/www.google.com/maps/photometa/v1?authuser=0&pb=!1s%2Fabc`);
  assert.equal(fixtureUrl("https://example.com:8443/a", ORIGIN), `${ORIGIN}/example.com:8443/a`);
  assert.equal(fixtureUrl("http://127.0.0.1:5000/health", ORIGIN), "http://127.0.0.1:5000/health");
  assert.equal(fixtureUrl("http://localhost:5000/health", ORIGIN), "http://localhost:5000/health");
  assert.equal(fixtureUrl("http://[::1]:5000/health", ORIGIN), "http://[::1]:5000/health");
  assert.equal(fixtureUrl("https://www.google.com/", null), "https://www.google.com/");
  const request = fixtureInput(new Request("https://graph.mapillary.com/images?limit=1", { headers: { authorization: "OAuth x" } }), ORIGIN);
  assert.equal(request.url, `${ORIGIN}/graph.mapillary.com/images?limit=1`);
  assert.equal(request.headers.get("authorization"), "OAuth x");
  assert.equal(fixtureInput(new URL("https://graph.mapillary.com/x"), ORIGIN), `${ORIGIN}/graph.mapillary.com/x`);
});

async function withFixtureServer(run) {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push(request.url);
    response.end("fixture");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const previous = process.env[TEST_FIXTURE_ORIGIN_ENV];
  process.env[TEST_FIXTURE_ORIGIN_ENV] = origin;
  try {
    await run(seen);
  } finally {
    if (previous === undefined) delete process.env[TEST_FIXTURE_ORIGIN_ENV];
    else process.env[TEST_FIXTURE_ORIGIN_ENV] = previous;
    await new Promise((resolve) => server.close(resolve));
  }
}

test("the collection network and the global fetch reach the fixture server", async () => {
  await withFixtureServer(async (seen) => {
    const network = createCollectionNetwork(null, { noProxy: "" });
    try {
      const response = await network.fetch("https://maps.googleapis.com/maps/api/streetview/metadata?location=1,2");
      assert.equal(await response.text(), "fixture");
    } finally {
      await network.close();
    }
    const original = globalThis.fetch;
    try {
      assert.equal(installFixtureFetch(), true);
      assert.equal(installFixtureFetch(), false, "installs once");
      assert.equal(await (await fetch("https://tiles.mapillary.com/maps/vtp/mly1_public/2/14/1/2")).text(), "fixture");
    } finally {
      globalThis.fetch = original;
    }
    assert.deepEqual(seen, ["/maps.googleapis.com/maps/api/streetview/metadata?location=1,2", "/tiles.mapillary.com/maps/vtp/mly1_public/2/14/1/2"]);
  });
});
