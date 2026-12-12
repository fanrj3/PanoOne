import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EXPECTED_TOOLS } from "./fixtures/tool-names.mjs";

const entry = resolve(import.meta.dirname, "..", "panoon-mcp.mjs");

function start() {
  const root = mkdtempSync(join(tmpdir(), "panoon-mcp-stdio-"));
  const child = spawn(process.execPath, [entry], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PANOON_DIAGNOSTICS_DIR: root, PANOON_SERVICE_URL: "http://127.0.0.1:1" },
  });
  const messages = new Map();
  const readers = createInterface({ input: child.stdout });
  readers.on("line", (line) => {
    const message = JSON.parse(line);
    messages.set(message.id, message);
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8192); });
  const send = (id, method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  const wait = async (id) => {
    for (let i = 0; i < 500; i += 1) {
      if (messages.has(id)) return messages.get(id);
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timeout waiting for ${id}: ${stderr}`);
  };
  const close = async () => {
    child.stdin.end();
    await new Promise((resolveExit) => child.once("exit", resolveExit));
    return stderr;
  };
  return { send, wait, close };
}

test("2025-06-18 initialize and tools/list over stdio", async () => {
  const session = start();
  session.send(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "legacy", version: "1" } });
  const init = await session.wait(1);
  assert.equal(init.result.serverInfo.name, "panoon");
  assert.equal(init.result.serverInfo.version, "1.0.0");
  session.send(2, "tools/list", {});
  const tools = await session.wait(2);
  assert.deepEqual(tools.result.tools.map(tool => tool.name).sort(), EXPECTED_TOOLS);
  await session.close();
});

test("2026-07-28 server/discover over stdio", async () => {
  const session = start();
  session.send(1, "server/discover", {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  });
  const discover = await session.wait(1);
  assert.ok(discover.result.supportedVersions.includes("2026-07-28"));
  assert.equal(discover.result.resultType, "complete");
  assert.ok(discover.result.ttlMs >= 0);
  assert.equal(discover.result.cacheScope, "private");
  assert.equal(discover.result._meta["io.modelcontextprotocol/serverInfo"].version, "1.0.0");
  session.send(2, "tools/list", {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  });
  const tools = await session.wait(2);
  assert.deepEqual(tools.result.tools.map(tool => tool.name).sort(), EXPECTED_TOOLS);
  await session.close();
});
