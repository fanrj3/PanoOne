// A plugin that breaks PPP on purpose, for the protocol robustness tests
// (design §20.4). It speaks the protocol by hand, without the SDK, so it can
// get it wrong. The first argument picks the fault (close_output.py covers a
// plugin that closes its output):
//
//   silent            never answers initialize
//   refuse            answers initialize with an error
//   old-protocol      answers initialize with protocolVersion 0.9
//   garbage           answers initialize, then writes a line that is not JSON on the first call
//   oversized         answers initialize, then writes one line of 200 KiB on the first call
//   unknown-response  answers initialize, then answers a request the kernel never sent
//   split             answers initialize and every call, writing each message in small pieces
const mode = process.argv[2] ?? "silent";
const out = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (text) => {
  buffer += text;
  let newline = buffer.indexOf("\n");
  while (newline !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim()) handle(JSON.parse(line));
    newline = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => process.exit(0));

function handle(message) {
  if (message.method === "exit") process.exit(0);
  if (!Object.hasOwn(message, "id")) return;
  if (message.method === "initialize") {
    if (mode === "silent") return;
    if (mode === "refuse") return out({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "no", data: { category: "plugin_error" } } });
    return out({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: mode === "old-protocol" ? "0.9" : "1.0" } });
  }
  if (message.method === "shutdown") return out({ jsonrpc: "2.0", id: message.id, result: null });
  switch (mode) {
    case "garbage":
      return process.stdout.write("this is not json\n");
    case "oversized":
      return process.stdout.write(`${"x".repeat(200 * 1024)}\n`);
    case "unknown-response":
      return out({ jsonrpc: "2.0", id: 987654, result: null });
    case "split": {
      const text = `${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { echo: message.params } })}\n`;
      let index = 0;
      const step = () => {
        if (index >= text.length) return;
        process.stdout.write(text.slice(index, index + 7));
        index += 7;
        setTimeout(step, 1);
      };
      return step();
    }
    default:
      return out({ jsonrpc: "2.0", id: message.id, result: null });
  }
}
