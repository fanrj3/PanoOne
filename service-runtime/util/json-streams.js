import { createReadStream, createWriteStream } from "node:fs";
import { compose, Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { JsonStreamStringify } from "json-stream-stringify";
import Parser from "stream-json/Parser.js";
import JsonlParser from "stream-json/jsonl/Parser.js";
import StreamValues from "stream-json/streamers/StreamValues.js";
import StreamArray from "stream-json/streamers/StreamArray.js";
import Pick from "stream-json/filters/Pick.js";
import Ignore from "stream-json/filters/Ignore.js";
import Stringer from "stream-json/Stringer.js";

export function jsonReadable(value) {
  return new JsonStreamStringify(value, undefined, undefined, false, 64 * 1024);
}

export function jsonLineValues(path, options = {}) {
  const { onBytes, ...streamOptions } = options;
  const input = createReadStream(path, streamOptions);
  let bytes = 0;
  if (onBytes) input.on("data", (chunk) => { bytes += chunk.length; onBytes(bytes); });
  return compose(input, new JsonlParser({ checkErrors: true }));
}

export async function readJsonFile(path, onProgress, options = {}) {
  const input = createReadStream(path);
  let bytes = 0;
  input.on("data", (chunk) => { bytes += chunk.length; onProgress?.(bytes); });
  const stages = [input, new Parser()];
  if (options.ignore) stages.push(new Ignore({ filter: options.ignore }));
  const values = compose(...stages, new StreamValues());
  let result;
  let count = 0;
  for await (const entry of values) {
    result = entry.value;
    count += 1;
  }
  if (count !== 1) throw new Error(`JSON 文件必须包含一个完整的值：${path}`);
  return result;
}

export async function* jsonArrayValues(path, property, onProgress) {
  const input = createReadStream(path);
  input.on("data", () => onProgress?.());
  const values = compose(input, new Parser(), new Pick({ filter: property }), new StreamArray());
  for await (const entry of values) yield entry.value;
}

export function streamJsonObjectFile(path, fields, expectedExecutionId) {
  let inputDepth = 0;
  let inputKey;
  let verifiedExecution = false;
  const validate = new Transform({ objectMode: true, transform(token, encoding, done) {
    if (token.name === "keyValue" && inputDepth === 1) inputKey = token.value;
    if (token.name === "stringValue" && inputDepth === 1 && inputKey === "executionId") {
      if (token.value !== expectedExecutionId) return done(new Error("结果文件与当前执行标识不一致。"));
      verifiedExecution = true;
    }
    if (token.name === "endObject" && inputDepth === 1 && !verifiedExecution) {
      return done(new Error("结果文件缺少 executionId。"));
    }
    if (["startObject", "startArray"].includes(token.name)) inputDepth += 1;
    if (["endObject", "endArray"].includes(token.name)) inputDepth -= 1;
    done(null, token);
  } });
  let outputDepth = 0;
  const appendFields = new Transform({ objectMode: true, transform(token, encoding, done) {
    if (token.name === "endObject" && outputDepth === 1) {
      for (const [key, value] of Object.entries(fields)) {
        this.push({ name: "keyValue", value: key });
        this.push({ name: typeof value === "number" ? "numberValue" : "stringValue", value: String(value) });
      }
    }
    if (["startObject", "startArray"].includes(token.name)) outputDepth += 1;
    if (["endObject", "endArray"].includes(token.name)) outputDepth -= 1;
    done(null, token);
  } });
  return compose(createReadStream(path), new Parser({ streamKeys: false, streamStrings: false, streamNumbers: false }),
    validate, new Ignore({ filter: (keys) => keys.length === 1 && Object.hasOwn(fields, keys[0]), streamKeys: false }),
    appendFields, new Stringer({ useValues: true }));
}

export async function writeJsonFile(path, value, onProgress) {
  const output = createWriteStream(path, { encoding: "utf8", flush: true });
  let bytes = 0;
  let lastReportedAt = 0;
  await pipeline(jsonReadable(value), async function* (source) {
    for await (const chunk of source) {
      bytes += Buffer.byteLength(chunk);
      if (Date.now() - lastReportedAt >= 250) {
        lastReportedAt = Date.now();
        onProgress?.(bytes);
      }
      yield chunk;
    }
  }, output);
  onProgress?.(bytes);
  return bytes;
}

export async function writeTextLines(path, values, onProgress) {
  let bytes = 0;
  let lastReportedAt = 0;
  await pipeline(Readable.from((function* () {
    let chunk = "";
    for (const value of values) {
      chunk += `${value}\n`;
      if (chunk.length >= 64 * 1024) { yield chunk; chunk = ""; }
    }
    if (chunk) yield chunk;
  })()), async function* (source) {
    for await (const chunk of source) {
      bytes += Buffer.byteLength(chunk);
      if (Date.now() - lastReportedAt >= 250) { lastReportedAt = Date.now(); onProgress?.(bytes); }
      yield chunk;
    }
  }, createWriteStream(path, { encoding: "utf8", flush: true }));
  onProgress?.(bytes);
  return bytes;
}
