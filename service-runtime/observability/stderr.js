import { redactText } from "./redaction.js";

export function observeStderr(stream, logger, childPid, context, receive = () => {}) {
  let pending = Buffer.alloc(0), bytes = 0, truncated = false;
  const emit = () => {
    const text = truncated ? "<STDERR_LINE_LIMIT>" : redactText(pending.toString("utf8"));
    void logger.recordEvent("warn", "process.stderr", "子进程 stderr", { childPid, bytesRead: bytes,
      summary: { text, truncated, originalBytes: bytes, retainedBytes: truncated ? 0 : Buffer.byteLength(text) } }, context);
    receive(text);
    pending = Buffer.alloc(0); bytes = 0; truncated = false;
  };
  const append = (part) => {
    bytes += part.length;
    if (!truncated && pending.length + part.length <= 16384) pending = Buffer.concat([pending, part]);
    else { truncated = true; pending = Buffer.alloc(0); }
  };
  stream.on("data", (chunk) => {
    let start = 0;
    for (let index = 0; index < chunk.length; index += 1) if (chunk[index] === 10) {
      append(chunk.subarray(start, index + 1)); emit(); start = index + 1;
    }
    append(chunk.subarray(start));
  });
  stream.on("end", () => { if (bytes) emit(); });
  stream.on("error", (error) => { throw error; });
}
