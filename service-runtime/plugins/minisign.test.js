// Minisign verification (publisher signatures, design §15.2).
import assert from "node:assert/strict";
import test from "node:test";

import { createSigner } from "../../scripts/fixtures/plugins/install-fixtures.mjs";
import { parsePublicKey, verifyMinisign } from "./minisign.js";

const message = Buffer.from('{"id":"test.plugin"}\n');
const code = (expected) => (error) => {
  assert.equal(error.code, expected, error.message);
  return true;
};

test("prehashed and legacy signatures verify with their key", () => {
  for (const prehash of [true, false]) {
    const signer = createSigner({ prehash });
    const result = verifyMinisign(message, signer.sign(message, "file:plugin.json"), signer.publicKey);
    assert.equal(result.fingerprint, signer.fingerprint);
    assert.match(result.fingerprint, /^[0-9A-F]{16}$/);
    assert.equal(result.trustedComment, "file:plugin.json");
  }
  const signer = createSigner();
  const pub = `untrusted comment: minisign public key ${signer.fingerprint}\n${signer.publicKey}\n`;
  assert.equal(parsePublicKey(pub).fingerprint, signer.fingerprint);
});

test("a changed message, trusted comment or key does not verify", () => {
  const signer = createSigner();
  const signature = signer.sign(message);
  assert.throws(() => verifyMinisign(Buffer.from(`${message} `), signature, signer.publicKey), code("invalid"));
  const lines = signature.split("\n");
  lines[2] = "trusted comment: changed";
  assert.throws(() => verifyMinisign(message, lines.join("\n"), signer.publicKey), code("invalid"));
  assert.throws(() => verifyMinisign(message, signature, createSigner().publicKey), code("key_mismatch"));
  assert.throws(() => verifyMinisign(message, "not a signature", signer.publicKey), code("malformed"));
  assert.throws(() => verifyMinisign(message, signature, "RWQ"), code("malformed"));
});
