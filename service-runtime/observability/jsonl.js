import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { compose, Transform } from "node:stream";
import split2 from "split2";
import { parse, printParseErrorCode } from "jsonc-parser";

export async function* jsonlRecords(path) {
  const snapshot = typeof path === "object" ? path : null;
  const size = snapshot ? snapshot.length : (await stat(path)).size;
  if (!size) return;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const utf8 = new Transform({
    transform(chunk, encoding, callback) { try { callback(null, decoder.decode(chunk, { stream: true })); } catch (error) { callback(error); } },
    flush(callback) { try { callback(null, decoder.decode()); } catch (error) { callback(error); } },
  });
  let offset = 0, lineNumber = 0;
  const lines = split2("\n", (line) => {
    const start = offset, bytes = Buffer.byteLength(line);
    offset += bytes + (start + bytes < size ? 1 : 0); lineNumber += 1;
    if (bytes > 256 * 1024) return { error: { reason: "corruptLog", offsetBytes: start, bytes, lineNumber, code: "LOG_EVENT_TOO_LARGE" } };
    try { return { value: JSON.parse(line), offsetBytes: start, bytes, lineNumber }; }
    catch {
      const errors = [];
      parse(line, errors, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false });
      const eof = errors.length > 0 && errors.every((error) => error.offset >= line.length || [11, 12, 13].includes(error.error));
      return { error: { reason: start + bytes === size && eof ? "incompleteTail" : "corruptLog", offsetBytes: start, bytes, lineNumber,
        errors: errors.slice(0, 8).map((error) => ({ code: printParseErrorCode(error.error), offsetBytes: start + Buffer.byteLength(line.slice(0, error.offset)) })) } };
    }
  }, { maxLength: 256 * 1024 });
  lines.on("error", (error) => { error.code ??= "LOG_LINE_TOO_LARGE"; });
  const input = snapshot ? snapshot.file.createReadStream({ start: 0, end: size - 1, autoClose: false }) : createReadStream(path);
  try { for await (const record of compose(input, utf8, lines)) yield record; }
  catch (error) {
    if (!["LOG_LINE_TOO_LARGE", "ERR_ENCODING_INVALID_ENCODED_DATA"].includes(error.code)) throw error;
    yield { error: { reason: "corruptLog", offsetBytes: offset, bytes: size - offset, lineNumber: lineNumber + 1,
      unknownEventCount: true, code: error.code } };
  }
}
