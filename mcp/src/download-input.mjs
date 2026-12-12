import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { extname } from "node:path";
import StreamArray from "stream-json/streamers/StreamArray.js";
import { allowedRoots, MAX_MAPILLARY_IMAGES, MAX_PANOIDS } from "./config.mjs";
import { fail, validateUserPath } from "./util.mjs";

const MAX_INPUT_BYTES = 128 * 1024 * 1024;

export async function readDownloadInput(value, provider, signal) {
  if (/^[A-Za-z][A-Za-z\d+.-]*:\/\//.test(value)) fail("inputPath 必须为本机文件路径，不能使用网络 URL。", "INVALID_INPUT");
  const path = validateUserPath(value, { roots: allowedRoots, mustBeAbsolute: allowedRoots.length > 0 });
  const canonical = await realpath(path);
  const roots = await Promise.all(allowedRoots.map(root => realpath(root)));
  validateUserPath(canonical, { roots, mustBeAbsolute: true });
  const info = await stat(canonical);
  if (!info.isFile()) fail("inputPath 必须指向普通文件。", "INVALID_INPUT");
  if (info.size > MAX_INPUT_BYTES) fail("下载清单超过 128 MiB；请拆分为多个任务。", "PAYLOAD_TOO_LARGE");
  const panoids = [], metadata = [], seen = new Set();
  const limit = provider === "mapillary" ? MAX_MAPILLARY_IMAGES : MAX_PANOIDS;
  const push = (value, record) => {
    const id = typeof value === "string" ? value.trim() : "";
    if (!id || id.length > 256 || /\s|\0/.test(id) || provider === "mapillary" && !/^\d+$/.test(id)) fail("下载清单含无效的影像 ID。", "INVALID_INPUT");
    if (seen.has(id)) return;
    seen.add(id);
    if (seen.size > limit) fail(`${provider} 单任务最多 ${limit} 个影像 ID。`, "PAYLOAD_TOO_LARGE");
    panoids.push(id);
    if (record) metadata.push(record);
  };
  const source = createReadStream(canonical, { signal });
  if (provider === "mapillary" && extname(canonical).toLowerCase() === ".json") {
    const stream = source.pipe(StreamArray.withParser());
    const onSourceError = error => stream.destroy(error);
    source.on("error", onSourceError);
    try {
      for await (const { value: record } of stream) {
        if (!record || typeof record !== "object" || Array.isArray(record) || record.provider && record.provider !== "mapillary") fail("Mapillary 项目清单必须为同一来源的元信息记录数组。", "INVALID_INPUT");
        const id = typeof record.id === "number" && Number.isSafeInteger(record.id) ? String(record.id) : record.id;
        push(id, { ...record, id });
      }
    } catch (error) {
      if (error.code || signal?.aborted) throw error;
      fail("Mapillary 下载清单不是有效的 JSON 记录数组。", "INVALID_INPUT");
    } finally {
      source.removeListener("error", onSourceError);
      stream.destroy(); source.destroy();
    }
  } else {
    // Readline's async iterator does not forward input errors. Iterate the file
    // itself so an aborted or unreadable manifest cannot submit partial IDs.
    source.setEncoding("utf8");
    let pending = "";
    const line = value => { const id = value.replace(/^\uFEFF/, "").trim(); if (id) push(id); };
    try {
      for await (const chunk of source) {
        pending += chunk;
        let start = 0, end;
        while ((end = pending.indexOf("\n", start)) !== -1) { line(pending.slice(start, end)); start = end + 1; }
        pending = pending.slice(start);
        if (pending.length > 8192) fail("下载清单单行过长；每行只能包含一个影像 ID。", "INVALID_INPUT");
      }
      if (pending) line(pending);
    } finally { source.destroy(); }
  }
  if (!panoids.length) fail("下载清单没有影像 ID。", "INVALID_INPUT");
  return { panoids, metadata: metadata.length ? metadata : null };
}
