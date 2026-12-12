// .panoplugin reading and writing (design §7.1).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";

import { FAKE_SOURCE } from "../../scripts/fixtures/plugins/install-fixtures.mjs";
import { extractPanoplugin, writePanoplugin } from "./panoplugin.js";
import { readPluginPackage, sha256 } from "./plugin-package.js";

const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "panoone-zip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** Builds a ZIP by hand, so tests can write what a well-behaved writer never would. */
function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data = "", deflate = false, mode = 0o100644, madeBy = 3, flags = 0, size, crc } of entries) {
    const bytes = Buffer.from(data);
    const body = deflate ? deflateRawSync(bytes) : bytes;
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc ?? crc32(bytes), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size ?? bytes.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((madeBy << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc ?? crc32(bytes), 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(size ?? bytes.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, body);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const MANIFEST = { name: "plugin.json", data: "{}" };

async function rejects(t, entries, code, limits) {
  const dir = temp(t);
  const file = join(dir, "bad.panoplugin");
  writeFileSync(file, Buffer.isBuffer(entries) ? entries : zip(entries));
  await assert.rejects(extractPanoplugin(file, join(dir, "out"), limits), (error) => {
    assert.equal(error.code, code, error.message);
    return true;
  });
}

test("a packed directory unpacks to the same verified package, and packing is reproducible", async (t) => {
  const dir = temp(t);
  await writePanoplugin(FAKE_SOURCE, join(dir, "a.panoplugin"));
  await writePanoplugin(FAKE_SOURCE, join(dir, "b.panoplugin"));
  assert.equal(sha256(readFileSync(join(dir, "a.panoplugin"))), sha256(readFileSync(join(dir, "b.panoplugin"))));
  const files = await extractPanoplugin(join(dir, "a.panoplugin"), join(dir, "out"));
  assert.ok(files.includes("plugin.json"));
  const [original, unpacked] = await Promise.all([readPluginPackage(FAKE_SOURCE), readPluginPackage(join(dir, "out"))]);
  assert.equal(unpacked.packageHash, original.packageHash);
});

test("an archive of the directory itself (one top-level folder) unpacks without the folder", async (t) => {
  const dir = temp(t);
  const file = join(dir, "nested.panoplugin");
  writeFileSync(file, zip([{ name: "fake/" , mode: 0o40755 }, { name: "fake/plugin.json", data: "{}" }, { name: "fake/src/main.mjs", data: "x", deflate: true }]));
  assert.deepEqual((await extractPanoplugin(file, join(dir, "out"))).sort(), ["plugin.json", "src/main.mjs"]);
  assert.equal(readFileSync(join(dir, "out", "src", "main.mjs"), "utf8"), "x");
});

test("names that escape the package, links, duplicates and encryption are refused", async (t) => {
  await rejects(t, [MANIFEST, { name: "../evil.js", data: "x" }], "unsafe_name");
  await rejects(t, [MANIFEST, { name: "/etc/evil", data: "x" }], "unsafe_name");
  await rejects(t, [MANIFEST, { name: "a\\..\\..\\evil", data: "x" }], "unsafe_name");
  await rejects(t, [MANIFEST, { name: "C:evil", data: "x" }], "unsafe_name");
  await rejects(t, [MANIFEST, { name: "src/./a.js", data: "x" }], "unsafe_name");
  await rejects(t, [MANIFEST, { name: "link", data: "/etc/passwd", mode: 0o120777 }], "link");
  await rejects(t, [MANIFEST, { name: "Main.mjs", data: "a" }, { name: "main.mjs", data: "b" }], "duplicate_name");
  await rejects(t, [MANIFEST, { name: "secret.js", data: "x", flags: 1 }], "unsupported");
  await rejects(t, [{ name: "readme.txt", data: "x" }], "manifest_missing");
  await rejects(t, Buffer.from("not a zip file at all"), "not_zip");
});

test("sizes, CRCs and limits are enforced while unpacking", async (t) => {
  await rejects(t, [MANIFEST, { name: "big.bin", data: "x".repeat(100), deflate: true, size: 10 }], "corrupt");
  await rejects(t, [MANIFEST, { name: "short.bin", data: "x", size: 5 }], "corrupt");
  await rejects(t, [MANIFEST, { name: "crc.bin", data: "x", crc: 1 }], "corrupt");
  await rejects(t, [MANIFEST, { name: "bomb.bin", data: "x".repeat(4096), deflate: true }], "too_large", { maxBytes: 1024 });
  await rejects(t, [MANIFEST, { name: "a", data: "" }, { name: "b", data: "" }], "too_large", { maxEntries: 2 });
});
