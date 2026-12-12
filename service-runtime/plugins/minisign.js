// Minisign signatures (https://jedisct1.github.io/minisign/), for publisher
// signatures on plugin.json (design §15.2).
//
// Public key: base64 of "Ed" + key ID (8 bytes) + Ed25519 key (32 bytes).
// Signature file: an untrusted comment line, base64 of "Ed" or "ED" + key ID +
// signature (64 bytes), a trusted comment line, and a global signature over
// the signature and the trusted comment. "ED" signs the BLAKE2b-512 of the
// message; "Ed" (legacy) signs the message itself.
import { createHash, createPublicKey, verify } from "node:crypto";

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export class MinisignError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "MinisignError";
    this.code = code;
  }
}

function base64(text, length, what) {
  const bytes = Buffer.from(String(text).trim(), "base64");
  if (bytes.length !== length || bytes.toString("base64").replace(/=+$/, "") !== String(text).trim().replace(/=+$/, "")) {
    throw new MinisignError(`the ${what} is not valid base64 of ${length} bytes`, "malformed");
  }
  return bytes;
}

/** The key ID as minisign prints it: a 64-bit little-endian number in uppercase hex. */
export function keyFingerprint(keyId) {
  return Buffer.from(keyId).reverse().toString("hex").toUpperCase();
}

/**
 * Parses a public key: the base64 line, or a whole `.pub` file.
 * @returns `{ keyId, key, fingerprint, text }`
 */
export function parsePublicKey(text) {
  const line = String(text).split(/\r?\n/).map((value) => value.trim()).filter((value) => value && !value.startsWith("untrusted comment:")).at(-1);
  if (!line) throw new MinisignError("the public key is empty", "malformed");
  const bytes = base64(line, 42, "public key");
  if (bytes.subarray(0, 2).toString("latin1") !== "Ed") throw new MinisignError("the public key is not an Ed25519 minisign key", "malformed");
  const keyId = bytes.subarray(2, 10);
  return { keyId, key: bytes.subarray(10), fingerprint: keyFingerprint(keyId), text: line };
}

/** Parses a `.minisig` file: `{ algorithm, keyId, signature, trustedComment, globalSignature }`. */
export function parseSignature(text) {
  const lines = String(text).split(/\r?\n/);
  if (lines.length < 4 || !lines[0].startsWith("untrusted comment:") || !lines[2].startsWith("trusted comment: ")) {
    throw new MinisignError("the signature file does not have the minisign layout", "malformed");
  }
  const bytes = base64(lines[1], 74, "signature");
  const algorithm = bytes.subarray(0, 2).toString("latin1");
  if (algorithm !== "Ed" && algorithm !== "ED") throw new MinisignError(`unknown signature algorithm ${JSON.stringify(algorithm)}`, "malformed");
  return {
    algorithm,
    keyId: bytes.subarray(2, 10),
    signature: bytes.subarray(10),
    trustedComment: lines[2].slice("trusted comment: ".length),
    globalSignature: base64(lines[3], 64, "global signature"),
  };
}

/**
 * Verifies `message` (bytes) against a minisign signature file and public key.
 * @returns `{ fingerprint, trustedComment }`
 * @throws MinisignError with code `key_mismatch` or `invalid` when it does not verify.
 */
export function verifyMinisign(message, signatureText, publicKeyText) {
  const publicKey = parsePublicKey(publicKeyText);
  const signature = parseSignature(signatureText);
  if (!signature.keyId.equals(publicKey.keyId)) {
    throw new MinisignError(`signed by key ${keyFingerprint(signature.keyId)}, not ${publicKey.fingerprint}`, "key_mismatch");
  }
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, publicKey.key]), format: "der", type: "spki" });
  const signed = signature.algorithm === "ED" ? createHash("blake2b512").update(message).digest() : Buffer.from(message);
  if (!verify(null, signed, key, signature.signature)) throw new MinisignError("the signature does not match", "invalid");
  const global = Buffer.concat([signature.signature, Buffer.from(signature.trustedComment, "utf8")]);
  if (!verify(null, global, key, signature.globalSignature)) throw new MinisignError("the trusted comment's signature does not match", "invalid");
  return { fingerprint: publicKey.fingerprint, trustedComment: signature.trustedComment };
}
