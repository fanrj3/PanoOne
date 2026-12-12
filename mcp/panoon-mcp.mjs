#!/usr/bin/env node
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 20 || (major === 20 && minor < 11)) {
  process.stderr.write(`panoon-mcp 需要 Node.js >=20.11，当前 ${process.version}。\n`);
  process.exit(78);
}

await import("./src/server.bundle.mjs");
