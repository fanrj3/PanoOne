// `.panoplugin` files: a ZIP of a plugin directory (design §7.1).
//
// The reader is strict, because the file comes from anyone. It reads the
// central directory and streams each entry to disk, checking its size and
// CRC-32. It refuses encrypted entries, ZIP64, links, names that escape the
// package (absolute, `..`, backslashes, drive letters), names that differ
// only by case (one of them would overwrite the other on Windows and macOS),
// and archives over the size or entry limits. The writer produces the same
// bytes for the same directory: sorted names, fixed timestamps.
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createInflateRaw, deflateRawSync } from "node:zlib";

export const PANOPLUGIN_LIMITS = Object.freeze({ maxBytes: 1024 ** 3, maxEntries: 20_000 });

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const EOCD_SIZE = 22;
const MAX_COMMENT = 0xffff;
const DOS_TIME = 0; // 00:00:00
const DOS_DATE = (1 << 5) | 1; // 1980-01-01
const UTF8_FLAG = 1 << 11;

export class PanopluginError extends Error {
  constructor(message, code, path) {
    super(message);
    this.name = "PanopluginError";
    this.code = code;
    this.path = path;
  }
}

function badName(name) {
  if (!name || name.length > 1024) return "the name is empty or too long";
  if (/[\u0000-\u001f\\:]/.test(name)) return "the name has a control character, a backslash or a colon";
  if (name.startsWith("/")) return "the name is absolute";
  const segments = name.replace(/\/$/, "").split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return "the name has an empty, . or .. segment";
  return null;
}

async function readAt(handle, position, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  if (bytesRead !== length) throw new PanopluginError("the file ends early", "truncated");
  return buffer;
}

/** The central directory: `[{ name, method, flags, crc, compressedSize, size, offset, directory }]`. */
async function centralDirectory(handle, fileSize, { maxBytes, maxEntries }) {
  const tailLength = Math.min(fileSize, EOCD_SIZE + MAX_COMMENT);
  const tail = await readAt(handle, fileSize - tailLength, tailLength);
  let at = -1;
  for (let index = tail.length - EOCD_SIZE; index >= 0; index -= 1) {
    if (tail.readUInt32LE(index) === EOCD && index + EOCD_SIZE + tail.readUInt16LE(index + 20) === tail.length) {
      at = index;
      break;
    }
  }
  if (at < 0) throw new PanopluginError("this is not a ZIP file", "not_zip");
  const eocd = tail.subarray(at);
  const entries = eocd.readUInt16LE(10);
  const size = eocd.readUInt32LE(12);
  const offset = eocd.readUInt32LE(16);
  if (eocd.readUInt16LE(4) !== 0 || eocd.readUInt16LE(6) !== 0 || eocd.readUInt16LE(8) !== entries) {
    throw new PanopluginError("multi-volume ZIP files are not supported", "unsupported");
  }
  if (entries === 0xffff || size === 0xffffffff || offset === 0xffffffff) throw new PanopluginError("ZIP64 files are not supported", "unsupported");
  if (entries > maxEntries) throw new PanopluginError(`the file has ${entries} entries, more than ${maxEntries}`, "too_large");
  if (offset + size > fileSize - tailLength + at) throw new PanopluginError("the central directory is out of bounds", "corrupt");

  const directory = await readAt(handle, offset, size);
  const result = [];
  const seen = new Set();
  let total = 0;
  let cursor = 0;
  for (let index = 0; index < entries; index += 1) {
    if (cursor + 46 > directory.length || directory.readUInt32LE(cursor) !== CENTRAL) throw new PanopluginError("the central directory is corrupt", "corrupt");
    const madeBy = directory.readUInt16LE(cursor + 4) >> 8;
    const flags = directory.readUInt16LE(cursor + 8);
    const method = directory.readUInt16LE(cursor + 10);
    const crc = directory.readUInt32LE(cursor + 16);
    const compressedSize = directory.readUInt32LE(cursor + 20);
    const entrySize = directory.readUInt32LE(cursor + 24);
    const nameLength = directory.readUInt16LE(cursor + 28);
    const extraLength = directory.readUInt16LE(cursor + 30);
    const commentLength = directory.readUInt16LE(cursor + 32);
    const external = directory.readUInt32LE(cursor + 38);
    const localOffset = directory.readUInt32LE(cursor + 42);
    const rawName = directory.subarray(cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + extraLength + commentLength;

    const name = rawName.toString(flags & UTF8_FLAG || rawName.every((byte) => byte < 0x80) ? "utf8" : "latin1");
    const problem = badName(name);
    if (problem) throw new PanopluginError(`${JSON.stringify(name)}: ${problem}`, "unsafe_name", name);
    if (flags & 1) throw new PanopluginError(`${name} is encrypted`, "unsupported", name);
    if (method !== 0 && method !== 8) throw new PanopluginError(`${name} uses compression method ${method}`, "unsupported", name);
    if (compressedSize === 0xffffffff || entrySize === 0xffffffff || localOffset === 0xffffffff) throw new PanopluginError("ZIP64 entries are not supported", "unsupported", name);
    const mode = madeBy === 3 ? external >>> 16 : 0;
    if ((mode & 0o170000) === 0o120000) throw new PanopluginError(`${name} is a link`, "link", name);
    const key = name.replace(/\/$/, "").normalize("NFC").toLowerCase();
    if (seen.has(key)) throw new PanopluginError(`${name} appears twice (names are compared without case)`, "duplicate_name", name);
    seen.add(key);
    total += entrySize;
    if (total > maxBytes) throw new PanopluginError(`the package unpacks to more than ${maxBytes} bytes`, "too_large");
    result.push({ name, method, flags, crc, compressedSize, size: entrySize, offset: localOffset, directory: name.endsWith("/") });
  }
  return result;
}

/** Counts and checks an entry's bytes as they stream to disk. */
function checker(entry) {
  let length = 0;
  let crc = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      length += chunk.length;
      if (length > entry.size) return done(new PanopluginError(`${entry.name} is larger than its header says`, "corrupt", entry.name));
      crc = crc32(chunk, crc);
      return done(null, chunk);
    },
    flush(done) {
      if (length !== entry.size) return done(new PanopluginError(`${entry.name} is smaller than its header says`, "corrupt", entry.name));
      if (crc !== entry.crc) return done(new PanopluginError(`${entry.name} fails its CRC check`, "corrupt", entry.name));
      return done();
    },
  });
}

/**
 * Unpacks a `.panoplugin` file into `destination`, which must not exist. The
 * package is the archive's root, or its only top-level directory when
 * plugin.json is there (an archive made by zipping the directory itself).
 * @returns The list of unpacked file paths, relative to `destination`.
 */
export async function extractPanoplugin(file, destination, limits = {}) {
  const { maxBytes, maxEntries } = { ...PANOPLUGIN_LIMITS, ...limits };
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const entries = await centralDirectory(handle, size, { maxBytes, maxEntries });
    const names = new Set(entries.map((entry) => entry.name));
    let prefix = "";
    if (!names.has("plugin.json")) {
      const tops = new Set(entries.map((entry) => entry.name.split("/")[0]));
      const [top] = tops;
      if (tops.size === 1 && names.has(`${top}/plugin.json`)) prefix = `${top}/`;
      else throw new PanopluginError("the archive has no plugin.json at its root", "manifest_missing");
    }
    await mkdir(dirname(destination), { recursive: true });
    await mkdir(destination);
    const written = [];
    for (const entry of entries) {
      const relative = entry.name.slice(prefix.length);
      if (!relative) continue;
      const target = join(destination, ...relative.replace(/\/$/, "").split("/"));
      if (entry.directory) {
        await mkdir(target, { recursive: true });
        continue;
      }
      const header = await readAt(handle, entry.offset, 30);
      if (header.readUInt32LE(0) !== LOCAL) throw new PanopluginError(`${entry.name} has no local header`, "corrupt", entry.name);
      const start = entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
      if (start + entry.compressedSize > size) throw new PanopluginError(`${entry.name} is out of bounds`, "corrupt", entry.name);
      await mkdir(dirname(target), { recursive: true });
      const stages = [entry.compressedSize ? createReadStream(file, { start, end: start + entry.compressedSize - 1 }) : [Buffer.alloc(0)]];
      if (entry.method === 8) stages.push(createInflateRaw());
      stages.push(checker(entry), createWriteStream(target, { flags: "wx" }));
      try {
        await pipeline(...stages);
      } catch (error) {
        if (error instanceof PanopluginError) throw error;
        throw new PanopluginError(`${entry.name} cannot be unpacked: ${error.message}`, "corrupt", entry.name);
      }
      written.push(relative);
    }
    return written;
  } finally {
    await handle.close();
  }
}

async function listTree(dir, prefix = "") {
  const files = [];
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await listTree(dir, path));
    else if (entry.isFile()) files.push(path);
    else throw new PanopluginError(`${path} is not a regular file`, "link", path);
  }
  return files;
}

/** Packs the directory `dir` into the `.panoplugin` file `file`, with plugin.json at the root. */
export async function writePanoplugin(dir, file) {
  const central = [];
  const handle = await open(file, "wx");
  let offset = 0;
  const write = async (buffer) => {
    await handle.write(buffer);
    offset += buffer.length;
  };
  try {
    for (const name of (await listTree(dir)).sort()) {
      const data = await readFile(join(dir, ...name.split("/")));
      const deflated = deflateRawSync(data, { level: 9 });
      const [method, body] = deflated.length < data.length ? [8, deflated] : [0, data];
      const nameBytes = Buffer.from(name, "utf8");
      const crc = crc32(data);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(LOCAL, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(UTF8_FLAG, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(DOS_TIME, 10);
      local.writeUInt16LE(DOS_DATE, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(body.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBytes.length, 26);
      const header = Buffer.alloc(46);
      header.writeUInt32LE(CENTRAL, 0);
      header.writeUInt16LE((3 << 8) | 20, 4);
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(UTF8_FLAG, 8);
      header.writeUInt16LE(method, 10);
      header.writeUInt16LE(DOS_TIME, 12);
      header.writeUInt16LE(DOS_DATE, 14);
      header.writeUInt32LE(crc, 16);
      header.writeUInt32LE(body.length, 20);
      header.writeUInt32LE(data.length, 24);
      header.writeUInt16LE(nameBytes.length, 28);
      header.writeUInt32LE((0o100644 << 16) >>> 0, 38);
      header.writeUInt32LE(offset, 42);
      central.push(Buffer.concat([header, nameBytes]));
      await write(Buffer.concat([local, nameBytes]));
      await write(body);
    }
    const directory = Buffer.concat(central);
    const end = Buffer.alloc(EOCD_SIZE);
    end.writeUInt32LE(EOCD, 0);
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    await write(directory);
    await write(end);
  } finally {
    await handle.close();
  }
}
