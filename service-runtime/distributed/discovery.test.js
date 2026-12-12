import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import dgram from "node:dgram";
import { once } from "node:events";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  createDiscoveryResponder,
  discoveryRequestProof,
  discoveryResponseProof,
  verifyDiscoveryRequest,
} from "./discovery.js";

const pairingCode = "ABCD-2345";
const nonce = "0123456789abcdef0123456789abcdef";
const request = () => ({ type: "panoon-discover", version: 1, nonce, proof: discoveryRequestProof(pairingCode, nonce) });

test("discovery authenticates a versioned nonce without sharing the code", () => {
  assert.equal(verifyDiscoveryRequest(request(), pairingCode), true);
  assert.equal(verifyDiscoveryRequest({ ...request(), nonce: "reused-or-invalid" }, pairingCode), false);
  assert.equal(verifyDiscoveryRequest({ ...request(), version: 2 }, pairingCode), false);
  assert.equal(verifyDiscoveryRequest({ ...request(), proof: "0".repeat(64) }, pairingCode), false);
  assert.equal(verifyDiscoveryRequest(request(), "WXYZ-6789"), false);
  assert.equal(JSON.stringify(request()).includes(pairingCode), false);
});

test("LAN responder returns the current HTTP port and a verifiable identity proof", { timeout: 5000 }, async () => {
  let controllerName = "Office Mac";
  const responder = createDiscoveryResponder({ pairingCode, controllerId: "controller-stable-identity", getName: () => controllerName,
    getPort: () => 18787, port: 0, address: "127.0.0.1" });
  const client = dgram.createSocket("udp4");
  try {
    await once(responder.socket, "listening");
    await new Promise((resolve) => client.bind(0, "127.0.0.1", resolve));
    const message = once(client, "message");
    client.send(Buffer.from(JSON.stringify(request())), responder.socket.address().port, "127.0.0.1");
    const [packet] = await message;
    const reply = JSON.parse(packet.toString("utf8"));
    assert.equal(reply.type, "panoon-controller");
    assert.equal(reply.version, 1);
    assert.equal(reply.nonce, nonce);
    assert.equal(reply.controllerId, "controller-stable-identity");
    assert.equal(reply.name, "Office Mac");
    assert.equal(reply.port, 18787);
    assert.equal(reply.proof, discoveryResponseProof(pairingCode, nonce, reply.controllerId, reply.port));
    assert.equal(packet.toString("utf8").includes(pairingCode), false);
    assert.notEqual(reply.proof, discoveryResponseProof(pairingCode, nonce, reply.controllerId, 18788));
    controllerName = "旅行主控 🗺️";
    const renamedMessage = once(client, "message");
    client.send(Buffer.from(JSON.stringify(request())), responder.socket.address().port, "127.0.0.1");
    const [renamedPacket] = await renamedMessage;
    const renamed = JSON.parse(renamedPacket.toString("utf8"));
    assert.equal(renamed.name, controllerName);
    assert.equal(renamed.controllerId, reply.controllerId);
  } finally {
    client.close();
    await new Promise((resolve) => responder.close(resolve));
  }
});

test("p4 discovers only the public controller fields over loopback UDP", { timeout: 5000 }, async () => {
  let requestCount = 0;
  const controller = { controllerId: "p4-fixture", port: 18789 };
  const publicReply = { ...controller, name: "Fixture controller" };
  const responder = createDiscoveryResponder({
    pairingCode, port: 0, address: "127.0.0.1",
    isEnabled: () => false,
    getName: () => publicReply.name,
    getP4(address) {
      assert.equal(address, "127.0.0.1");
      requestCount += 1;
      return controller;
    },
  });
  const client = dgram.createSocket("udp4");
  try {
    await once(responder.socket, "listening");
    const port = responder.socket.address().port;
    await new Promise((resolve) => client.bind(0, "127.0.0.1", resolve));
    const valid = { version: 4, nonce };
    const message = once(client, "message");
    client.send(JSON.stringify({ ...valid, proof: "legacy-field" }), port, "127.0.0.1");
    client.send(JSON.stringify(valid), port, "127.0.0.1");
    const [packet] = await message;
    assert.deepEqual(JSON.parse(packet), publicReply);
    assert.equal(requestCount, 1);
    if (process.env.PANOONE_P4_WORKER) {
      const { stdout } = await promisify(execFile)(process.env.PANOONE_P4_WORKER,
        ["discover-p4", "--target", `127.0.0.1:${port}`], { windowsHide: true });
      assert.deepEqual(JSON.parse(stdout), [{ ...publicReply, address: "127.0.0.1" }]);
    }
  } finally {
    client.close();
    await new Promise((resolve) => responder.close(resolve));
  }
});

