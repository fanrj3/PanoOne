import test from "node:test";
import assert from "node:assert/strict";
import { fetchMapillaryMetadataViaNetwork } from "./network-mapillary.js";

test("Mapillary metadata uses bounded fixed-endpoint batches, proxy policy and cleanup", async () => {
  const calls = [];
  let policy, closed = false;
  const ids = Array.from({ length: 123 }, (_, index) => String(1000 + index));
  const records = await fetchMapillaryMetadataViaNetwork({ panoids: [...ids, ids[0]], accessToken: "test-token", proxyUrl: "http://127.0.0.1:7897", noProxy: "localhost" }, {
    networkFactory: (proxyUrl, options) => {
      policy = { proxyUrl, ...options };
      return {
        fetch: async (url, options) => {
          calls.push({ url: new URL(url), options });
          return new Response(JSON.stringify({ data: new URL(url).searchParams.get("image_ids").split(",").map(id => ({ id, thumb_256_url: `https://example.com/${id}` })) }));
        },
        close: async () => { closed = true; },
      };
    },
  });
  assert.deepEqual(policy, { proxyUrl: "http://127.0.0.1:7897", noProxy: "localhost" });
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.url.origin === "https://graph.mapillary.com" && call.url.pathname === "/images" && call.url.searchParams.get("image_ids").split(",").length <= 50));
  assert.ok(calls.every(call => call.url.searchParams.get("fields").includes("thumb_256_url") && call.url.searchParams.get("fields").includes("thumb_original_url")));
  assert.ok(calls.every(call => call.options.headers.authorization === "OAuth test-token" && call.options.redirect === "error"));
  assert.deepEqual(records.map(record => record.id), ids);
  assert.equal(closed, true);
});

test("Mapillary upstream failures do not expose tokens or response bodies", async () => {
  let closed = false;
  await assert.rejects(fetchMapillaryMetadataViaNetwork({ panoids: ["123"], accessToken: "private-token" }, {
    networkFactory: () => ({
      fetch: async () => new Response("secret upstream details private-token", { status: 429 }),
      close: async () => { closed = true; },
    }),
  }), error => error.status === 429 && !error.message.includes("private-token") && !error.message.includes("secret"));
  assert.equal(closed, true);
});

test("Mapillary rejects invalid inputs before opening any network client", async () => {
  const networkFactory = () => { assert.fail("invalid input opened a network client"); };
  for (const body of [{ panoids: [], accessToken: "x" }, { panoids: ["not-an-id"], accessToken: "x" }, { panoids: ["123"], accessToken: "" }]) {
    await assert.rejects(fetchMapillaryMetadataViaNetwork(body, { networkFactory }), error => error.status === 400);
  }
});
