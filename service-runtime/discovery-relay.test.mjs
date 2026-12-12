import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { createRelayAnnouncer } from "./discovery-relay.js";

const execFileAsync = promisify(execFile);

function fixtureIdentity() {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey.export({ format: "der", type: "spki" });
  return {
    controllerId: "controller-endpoint-test", httpPort: 8787, pairingCode: "946882", deviceId: "node_endpoint_test",
    fingerprint: `sha256:${createHash("sha256").update(publicKey).digest("hex")}`,
    publicKey: publicKey.toString("base64"),
    privateKey: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  };
}

test("renaming a controller immediately renews its relay name without changing device identity", async () => {
  const bodies = [];
  const identity = fixtureIdentity();
  const announcer = createRelayAnnouncer({ ...identity, controllerName: "Office Mac", relayUrl: "http://relay.invalid/register",
    fetchImpl: async (_url, options) => { bodies.push(JSON.parse(options.body)); return { ok: true, status: 200 }; } });
  announcer.setEnabled(true);
  announcer.setControllerName("旅行主控 🗺️");
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].controllerName, "旅行主控 🗺️");
  for (const key of ["controllerId", "deviceId", "fingerprint", "publicKey", "lookupKey"]) assert.equal(bodies[1][key], bodies[0][key]);
  announcer.setEnabled(false);
  announcer.setControllerName("Paused name");
  assert.equal(bodies.length, 2, "closed sharing must not announce a rename");
  announcer.close();
});

test("controller relay announcer derives registration from either standard endpoint", async () => {
  const identity = fixtureIdentity();
  for (const [configured, expected] of [
    ["https://relay.example/panoon/discovery/v1/controllers/register", "https://relay.example/panoon/discovery/v1/controllers/register"],
    [" https://relay.example/panoon/discovery/v1/controllers/lookup/ ", "https://relay.example/panoon/discovery/v1/controllers/register"],
    ["http://127.0.0.1:1234/custom-register", "http://127.0.0.1:1234/custom-register"],
  ]) {
    let requested;
    const announcer = createRelayAnnouncer({ ...identity, relayUrl: configured,
      fetchImpl: async url => { requested = url; return { ok: true, status: 200 }; } });
    announcer.setEnabled(true);
    await announcer.announce();
    announcer.close();
    assert.equal(requested, expected);
  }
  assert.equal(createRelayAnnouncer({ ...identity, relayUrl: " OFF " }), null);
});

test("native relay registration bypasses Node's global environment proxy", { timeout: 15_000 }, async () => {
  let received;
  const server = createServer((request, response) => {
    request.resume();
    received = { url: request.url, method: request.method };
    response.end("{}");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const relayUrl = `http://127.0.0.1:${server.address().port}/controllers/lookup`;
    const source = `
      import http from 'node:http';
      import { createRelayAnnouncer } from ${JSON.stringify(new URL("./discovery-relay.js", import.meta.url).href)};
      console.log('globalProxy=' + Boolean(http.globalAgent.options.proxyEnv?.HTTP_PROXY));
      const announcer = createRelayAnnouncer(${JSON.stringify({ ...fixtureIdentity(), relayUrl })});
      announcer.setEnabled(true);
      await announcer.announce();
      announcer.close();
    `;
    const { stdout, stderr } = await execFileAsync(process.execPath, ["--input-type=module", "-e", source], {
      timeout: 10_000,
      env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1",
        http_proxy: "http://127.0.0.1:1", https_proxy: "http://127.0.0.1:1", NO_PROXY: "", no_proxy: "" },
    });
    assert.match(stdout, /globalProxy=true/);
    assert.doesNotMatch(stderr, /registration unavailable/);
    assert.deepEqual(received, { url: "/controllers/register", method: "POST" });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("controller relay announcer signs and publishes a lease payload", async () => {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey.export({ format: "der", type: "spki" });
  const privateKey = pair.privateKey.export({ format: "der", type: "pkcs8" });
  let body;
  const announcer = createRelayAnnouncer({
    controllerId: "controller-relay-test",
    controllerName: "Relay fixture",
    httpPort: 8787,
    pairingCode: "946880",
    deviceId: "node_relay_test",
    fingerprint: `sha256:${createHash("sha256").update(publicKey).digest("hex")}`,
    publicKey: publicKey.toString("base64"),
    privateKey: privateKey.toString("base64"),
    relayUrl: "http://relay.invalid/register",
    fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body);
      return { ok: true, status: 200 };
    },
  });
  assert.ok(announcer);
  announcer.setEnabled(true);
  await new Promise(resolve => setTimeout(resolve, 20));
  announcer.close();
  assert.equal(body.controllerId, "controller-relay-test");
  assert.equal(body.deviceId, "node_relay_test");
  assert.match(body.signature, /^[A-Za-z0-9+/]+=*$/);
  assert.match(body.addresses[0], /^http:\/\/[^:]+:8787$/);
});

test("controller relay announcer uses the native HTTP transport without fetch", async () => {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey.export({ format: "der", type: "spki" });
  const privateKey = pair.privateKey.export({ format: "der", type: "pkcs8" });
  let received;
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      received = { method: request.method, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
      response.writeHead(201, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    const announcer = createRelayAnnouncer({
      controllerId: "controller-native-http-test",
      controllerName: "Native HTTP fixture",
      httpPort: 8787,
      pairingCode: "946881",
      deviceId: "node_native_http_test",
      fingerprint: `sha256:${createHash("sha256").update(publicKey).digest("hex")}`,
      publicKey: publicKey.toString("base64"),
      privateKey: privateKey.toString("base64"),
      relayUrl: `http://127.0.0.1:${address.port}/register`,
    });
    assert.ok(announcer);
    const requestReceived = new Promise(resolve => {
      const poll = () => received ? resolve() : setImmediate(poll);
      poll();
    });
    announcer.setEnabled(true);
    await requestReceived;
    announcer.close();
    assert.equal(received.method, "POST");
    assert.equal(received.body.controllerId, "controller-native-http-test");
    assert.match(received.body.signature, /^[A-Za-z0-9+/]+=*$/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
