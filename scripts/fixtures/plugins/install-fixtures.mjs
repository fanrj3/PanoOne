// Fixtures for the plugin installer tests: a minisign signer with a throwaway
// key, and .panoplugin files built from fake-source with manifest changes.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { writePanoplugin } from "../../../service-runtime/plugins/panoplugin.js";
import { packageFiles, sha256 } from "../../../service-runtime/plugins/plugin-package.js";

export const FAKE_SOURCE = fileURLToPath(new URL("./fake-source/", import.meta.url));
const NODE_SDK = fileURLToPath(new URL("../../../sdk/node/src/index.mjs", import.meta.url));
const SDK_IMPORT = "../../../../sdk/node/src/index.mjs";

/** A minisign key pair: `{ publicKey, fingerprint, sign(message, trustedComment) }`. */
export function createSigner({ prehash = true } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const keyId = randomBytes(8);
  return {
    publicKey: Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64"),
    fingerprint: Buffer.from(keyId).reverse().toString("hex").toUpperCase(),
    sign(message, trustedComment = "timestamp:1763500000\tfile:plugin.json\thashed") {
      const signed = prehash ? createHash("blake2b512").update(message).digest() : message;
      const signature = sign(null, signed, privateKey);
      const global = sign(null, Buffer.concat([signature, Buffer.from(trustedComment)]), privateKey);
      return [
        "untrusted comment: signature from a test key",
        Buffer.concat([Buffer.from(prehash ? "ED" : "Ed"), keyId, signature]).toString("base64"),
        `trusted comment: ${trustedComment}`,
        global.toString("base64"),
        "",
      ].join("\n");
    },
  };
}

/**
 * Writes a .panoplugin of fake-source into `dir`.
 * @param options.manifest `(manifest) => void`, edits plugin.json before signing.
 * @param options.signer Sets `publisherKey` and signs plugin.json.
 * @param options.afterSign `(packageDir) => Promise`, changes the package after signing.
 * @param options.name The file name (default `<id>-<version>-any.panoplugin`).
 * @param options.checksum Writes `<file>.sha256`: `true` for the right hash, or a string to write instead.
 * @param options.vendorSdk Copies the Node.js SDK into the package (`sdk/index.mjs`), so the installed plugin can run.
 * @returns `{ file, manifest, packageHash }`
 */
export async function buildPackage(dir, { manifest: edit, signer, afterSign, name, checksum = false, vendorSdk = false } = {}) {
  const work = await mkdtemp(join(tmpdir(), "panoone-pkg-"));
  try {
    const source = join(work, "pkg");
    await cp(FAKE_SOURCE, source, { recursive: true });
    const manifest = JSON.parse(await readFile(join(source, "plugin.json"), "utf8"));
    if (vendorSdk) {
      await cp(NODE_SDK, join(source, "sdk", "index.mjs"));
      const main = join(source, "main.mjs");
      await writeFile(main, (await readFile(main, "utf8")).replace(SDK_IMPORT, "./sdk/index.mjs"));
      manifest.files = await packageFiles(source);
    }
    edit?.(manifest);
    if (signer) manifest.publisherKey = signer.publicKey;
    const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    await writeFile(join(source, "plugin.json"), bytes);
    if (signer) await writeFile(join(source, "plugin.json.minisig"), signer.sign(bytes));
    await afterSign?.(source);
    const file = join(dir, name ?? `${manifest.id}-${manifest.version}-any.panoplugin`);
    await writePanoplugin(source, file);
    if (checksum) await writeFile(`${file}.sha256`, `${checksum === true ? sha256(await readFile(file)) : checksum}  ${basename(file)}\n`);
    return { file, manifest, packageHash: sha256(bytes) };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
