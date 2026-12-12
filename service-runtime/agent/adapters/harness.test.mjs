import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { readFile, access, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapter as createDsh } from "./dsh.mjs";
import { createAdapter as createOpenCode } from "./opencode.mjs";

const cwd = process.cwd();
const mcp = { command: "C:/PanoOne 空格/PanoOne.exe", args: ["mcp"], env: { PANOON_SERVICE_URL: "http://127.0.0.1:8787" } };
const tick = () => new Promise((resolve) => setImmediate(resolve));
function processMock(onInput) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({ write(chunk, _encoding, callback) { onInput?.(chunk.toString(), child); callback(); } });
  child.kill = () => { queueMicrotask(() => child.emit("close", null)); return true; };
  child.reply = (message) => child.stdout.write(JSON.stringify(message) + "\n");
  return child;
}

test("DSH uses one temporary MCP patch, stdin, no shell, and exact resumable NDJSON", async () => {
  const events = [], calls = [];
  let child, patchPath;
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    patchPath = args[args.indexOf("--patch") + 1];
    child = processMock((text) => {
      assert.equal(text, "下载项目内的街景");
      queueMicrotask(() => {
        child.reply({ type: "session", sessionId: "session-one" });
        child.reply({ type: "tool_call", callId: "tool-1", tool: "mcp__panoone__panoon_status", input: {} });
        child.reply({ type: "tool_result", callId: "tool-1", status: "completed", result: "ready" });
        const unicode = Buffer.from(JSON.stringify({ type: "text", text: "已完成" }) + "\n");
        child.stdout.write(unicode.subarray(0, unicode.length - 4));
        child.stdout.write(unicode.subarray(unicode.length - 4));
        child.reply({ type: "final", sessionId: "session-one", text: "已完成完整回复", reason: { kind: "completed" } });
        child.emit("close", 0);
      });
    });
    return child;
  };
  const adapter = await createDsh({ candidate: { executable: "dsh-host.exe", args: ["cli.js"], env: { ELECTRON_RUN_AS_NODE: "1" } }, cwd, mcp, emit: (value) => events.push(value), spawn });
  try {
    await adapter.send({ text: "下载项目内的街景" });
    const patch = JSON.parse(await readFile(patchPath, "utf8"));
    assert.deepEqual(patch[0].insert[0].config.args, ["mcp"]);
    assert.equal(patch[0].insert[0].config.command, mcp.command);
    assert.deepEqual(patch[0].insert[0].config.env, mcp.env);
    assert.equal(calls[0].options.shell, false);
    assert.equal(calls[0].options.env.ELECTRON_RUN_AS_NODE, "1");
    assert.equal(calls[0].args.at(-1), "-");
    assert.ok(calls[0].args.includes("never"));
    assert.ok(!calls[0].args.includes("--auto"));
    assert.ok(events.some((event) => event.type === "text_delta" && event.text === "已完成"));
    assert.ok(events.some((event) => event.type === "text" && event.text === "已完成完整回复"));
    assert.deepEqual(events.filter((event) => event.type === "done"), [{ type: "done", status: "complete" }]);
    await adapter.send({ text: "下载项目内的街景" });
    assert.equal(calls[1].args[calls[1].args.indexOf("--session-id") + 1], "session-one");
    await assert.rejects(adapter.respond({ requestId: "x", approved: true }), /does not support interactive/);
  } finally { await adapter.close(); }
  await assert.rejects(access(patchPath));
});

test("DSH does not report successful completion from process exit alone", async () => {
  const events = [];
  let child;
  const adapter = await createDsh({ candidate: { executable: "dsh" }, cwd, mcp, emit: (event) => events.push(event), spawn: () => {
    child = processMock(() => queueMicrotask(() => child.emit("close", 0)));
    return child;
  } });
  try {
    await adapter.send({ text: "status" });
    assert.equal(events.at(-1).status, "error");
    assert.ok(events.some((event) => event.type === "error"));
  } finally { await adapter.close(); }
});

test("DSH keeps a completed reply across transient errors and a disposed follow-up turn", async () => {
  const events = [];
  let child;
  const adapter = await createDsh({ candidate: { executable: "dsh" }, cwd, mcp, emit: event => events.push(event), spawn: () => {
    child = processMock(() => queueMicrotask(() => {
      child.reply({ type: "error", message: "Connection error." });
      child.reply({ type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } });
      child.reply({ type: "status", phase: "turn_start", turn: 2 });
      child.reply({ type: "status", phase: "turn_end", turn: 2, reason: { kind: "aborted", reason: { kind: "disposed" } } });
      child.reply({ type: "final", text: "已完成", reason: { kind: "aborted", reason: { kind: "disposed" } } });
      child.emit("close", 1);
    }));
    return child;
  } });
  try {
    await adapter.send({ text: "继续" });
    assert.deepEqual(events.filter(event => event.type === "done"), [{ type: "done", status: "complete" }]);
    assert.equal(events.filter(event => event.type === "error").length, 0);
    assert.ok(events.some(event => event.type === "text" && event.text === "已完成"));
  } finally { await adapter.close(); }
});

test("DSH still rejects a disposed turn without a completed boundary", async () => {
  const events = [];
  let child;
  const adapter = await createDsh({ candidate: { executable: "dsh" }, cwd, mcp, emit: event => events.push(event), spawn: () => {
    child = processMock(() => queueMicrotask(() => {
      child.reply({ type: "final", text: "", reason: { kind: "aborted", reason: { kind: "disposed" } } });
      child.emit("close", 1);
    }));
    return child;
  } });
  try {
    await adapter.send({ text: "继续" });
    assert.deepEqual(events.filter(event => event.type === "done"), [{ type: "done", status: "error" }]);
    assert.equal(events.filter(event => event.type === "error").length, 1);
  } finally { await adapter.close(); }
});

test("DSH retains one conversation namespace across new adapters and restores legacy MCP tool names", async () => {
  const configurations = [];
  async function configuration(options = {}) {
    let patchPath;
    const adapter = await createDsh({ candidate: { executable: "dsh" }, cwd, mcp, emit: () => {}, ...options,
      spawn(_command, args) {
        patchPath = args[args.indexOf("--patch") + 1];
        const child = processMock(() => queueMicrotask(() => {
          child.reply({ type: "final", text: "done", reason: { kind: "completed" } });
          child.emit("close", 0);
        }));
        return child;
      },
    });
    try {
      await adapter.send({ text: "status" });
      const patch = JSON.parse(await readFile(patchPath, "utf8"));
      const config = patch[0].insert[0].config;
      configurations.push(config);
      return config;
    } finally { await adapter.close(); }
  }
  const initial = await configuration({ sessionKey: "stable-panoone-session", sessionId: "native-before" });
  const resumed = await configuration({ sessionKey: "stable-panoone-session", sessionId: "native-after" });
  const separate = await configuration({ sessionKey: "different-panoone-session" });
  assert.equal(initial.serverName, resumed.serverName);
  assert.notEqual(initial.serverName, separate.serverName);
  assert.match(initial.serverName, /^panoone-chat-[a-f0-9]{16}$/);
  assert.equal((await configuration({ sessionKey: "stable-panoone-session", mcpServerName: "panoone-chat-eee8be1c" })).serverName, "panoone-chat-eee8be1c");
  assert.equal((await configuration({ sessionKey: "stable-panoone-session", mcpServerName: "invalid namespace" })).serverName, initial.serverName);
  for (const config of configurations) {
    assert.deepEqual(config.reconnect, { enabled: true, initialDelayMs: 500, maxDelayMs: 5000, maxAttempts: 3 });
    assert.equal(config.failOnStartupError, true);
    assert.equal(config.toolCallTimeoutMs, 120000);
    assert.equal(config.startupTimeoutMs, undefined, 'the official plugin has no startupTimeoutMs config key');
  }
});

test("DSH keeps committed public thinking and phase events distinct from answer text", async () => {
  const events = []; let child;
  const adapter = await createDsh({ candidate: { executable: "dsh" }, cwd, mcp, emit: event => events.push(event), spawn: () => {
    child = processMock(() => queueMicrotask(() => {
      child.reply({ type: "status", phase: "step_start", step: 1, private: { content: "opaque-private" } });
      child.reply({ type: "thinking", text: "先检查网络路由", opaque: "opaque-private" });
      child.reply({ type: "thinking", text: "再读取项目" });
      child.reply({ type: "final", text: "已检查", reason: { kind: "completed" } });
      child.emit("close", 0);
    }));
    return child;
  } });
  try {
    await adapter.send({ text: "检查项目" });
    const records = events.filter(event => event.type === "process");
    assert.equal(records.length, 2);
    assert.ok(records.every(event => event.kind === "thinking" && event.source === "dsh.thinking"));
    assert.notEqual(records[0].id, records[1].id);
    assert.equal(events.find(event => event.type === "status" && event.status === "step_start").text, "step_start");
    assert.ok(!JSON.stringify(events).includes("opaque-private"));
    assert.equal(events.filter(event => event.type === "text").at(-1).text, "已检查");
  } finally { await adapter.close(); }
});

test("DSH freezes inherited model configuration across resumed turns without copying credentials", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "panoone-dsh-resume-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const profileDirectory = join(home, "profiles", "desktop");
  await mkdir(profileDirectory, { recursive: true });
  const profile = join(profileDirectory, "cordis.patch.yml");
  const settings = model => JSON.stringify([
    { id: "agent-default-model", config: { provider: "research", model, reasoningEffort: "high" } },
    { id: "llm-pi-ai", config: { providers: { research: { apiKeyEnv: "RESEARCH_API_KEY", models: [{ id: model }] } } } },
  ]);
  await writeFile(profile, settings("initial-model"));
  const credentialFile = join(home, ".credentials.yaml");
  const privateMarker = "synthetic-credential-must-stay-in-native-store";
  await writeFile(credentialFile, privateMarker);
  const calls = [];
  let child;
  const adapter = await createDsh({
    candidate: { executable: "dsh", version: "0.2.2-rc.1", env: { DSH_HOME: home } }, cwd, mcp, emit: () => {},
    spawn(command, args, options) {
      calls.push({ command, args, options });
      child = processMock(() => queueMicrotask(() => {
        child.reply({ type: "session", sessionId: "stable-model-session" });
        child.reply({ type: "final", text: "done", reason: { kind: "completed" } });
        child.emit("close", 0);
      }));
      return child;
    },
  });
  let patch;
  try {
    await adapter.send({ text: "first" });
    patch = calls[0].args[calls[0].args.indexOf("--patch") + 1];
    const initialOverlay = await readFile(patch, "utf8");
    await writeFile(profile, settings("changed-in-dsh"));
    await adapter.send({ text: "continue" });
    assert.equal(await readFile(patch, "utf8"), initialOverlay);
    assert.deepEqual(JSON.parse(initialOverlay).find(row => row.id === "agent-default-model").config,
      { provider: "research", model: "initial-model", reasoningEffort: "high" });
    assert.equal(calls[1].args[calls[1].args.indexOf("--session-id") + 1], "stable-model-session");
    assert.ok(!JSON.stringify(calls).includes(privateMarker));
    assert.ok(!initialOverlay.includes(privateMarker));
    assert.equal(await readFile(credentialFile, "utf8"), privateMarker);
    assert.equal(await readFile(profile, "utf8"), settings("changed-in-dsh"));
    await adapter.send({ text: "different model uses its native default", model: '["research","other-model"]', reasoningEffort: null, resetReasoning: true });
    assert.deepEqual(JSON.parse(await readFile(patch, "utf8")).at(-1).config,
      { provider: "research", model: "other-model" });
    await adapter.send({ text: "explicit per-turn effort", reasoningEffort: "low" });
    assert.deepEqual(JSON.parse(await readFile(patch, "utf8")).at(-1).config,
      { provider: "research", model: "initial-model", reasoningEffort: "low" });
    await adapter.send({ text: "restore native configured effort", reasoningEffort: null, resetReasoning: true });
    assert.deepEqual(JSON.parse(await readFile(patch, "utf8")).at(-1).config,
      { provider: "research", model: "initial-model", reasoningEffort: "high" });
    assert.equal(await readFile(profile, "utf8"), settings("changed-in-dsh"));
  } finally { await adapter.close(); }
  await assert.rejects(access(patch));
});

function acpMock({ onPrompt, loadSession = true } = {}) {
  const messages = [], events = [];
  const child = processMock((line) => {
    for (const raw of line.trim().split("\n")) {
      const message = JSON.parse(raw);
      messages.push(message);
      queueMicrotask(() => {
        if (message.method === "initialize") child.reply({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession } } });
        else if (message.method === "session/new") child.reply({ jsonrpc: "2.0", id: message.id, result: { sessionId: "s-one" } });
        else if (message.method === "session/load") {
          child.reply({ jsonrpc: "2.0", method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "historical" } } } });
          child.reply({ jsonrpc: "2.0", id: message.id, result: {} });
        }
        else if (message.method === "session/prompt") {
          if (onPrompt) onPrompt(child, message);
          else child.reply({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
        }
      });
    }
  });
  return { child, messages, events, args: { candidate: { executable: "opencode.exe" }, cwd, mcp, emit: (event) => events.push(event), spawn: () => child } };
}

test("OpenCode initializes ACP and injects MCP into session/new without altering global config", async () => {
  const mock = acpMock({ onPrompt(child, prompt) {
    child.reply({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-one", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "你好" } } } });
    child.reply({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-one", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "panoon_status", rawInput: {}, status: "in_progress" } } });
    child.reply({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-one", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "ready" } }] } } });
    child.reply({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } });
  } });
  const adapter = await createOpenCode(mock.args);
  try {
    await adapter.send({ text: "hello" });
    assert.equal(mock.messages[0].method, "initialize");
    assert.equal(mock.messages[0].params.clientCapabilities.terminal, false);
    const server = mock.messages.find((message) => message.method === "session/new").params.mcpServers[0];
    assert.equal(server.command, mcp.command);
    assert.deepEqual(server.env, [{ name: "PANOON_SERVICE_URL", value: mcp.env.PANOON_SERVICE_URL }]);
    assert.ok(mock.events.some((event) => event.type === "text_delta" && event.text === "你好"));
    assert.ok(mock.events.some((event) => event.type === "tool" && event.output === "ready" && event.status === "complete"));
    const trace = Object.assign({}, ...mock.events.filter((event) => event.type === "tool"));
    assert.equal(trace.name, "panoon_status", "partial ACP tool updates must retain the original tool title");
    assert.deepEqual(mock.events.at(-1), { type: "done", status: "complete" });
    await adapter.send({ text: "again" });
    assert.equal(mock.messages.filter((message) => message.method === "session/new").length, 1);
  } finally { await adapter.close(); }
});

test("OpenCode exposes ACP readable thought chunks in ordered groups and excludes opaque content", async () => {
  const mock = acpMock({ onPrompt(child, prompt) {
    const update = value => child.reply({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-one", update: value } });
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "先检查" } });
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "服务" } });
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "resource", resource: { text: "opaque-private" } } });
    update({ sessionUpdate: "tool_call", toolCallId: "status", title: "panoon_status", status: "completed" });
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "再处理项目" } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已检查" } });
    child.reply({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } });
  } });
  const adapter = await createOpenCode(mock.args);
  try {
    await adapter.send({ text: "检查" });
    const records = mock.events.filter(event => event.type === "process");
    assert.equal(records.length, 3);
    assert.equal(records[0].id, records[1].id);
    assert.notEqual(records[1].id, records[2].id);
    assert.ok(records.every(event => event.kind === "thinking" && event.source === "opencode.agent_thought_chunk" && event.append));
    assert.ok(!JSON.stringify(mock.events).includes("opaque-private"));
    assert.equal(mock.events.find(event => event.type === "text_delta").text, "已检查");
  } finally { await adapter.close(); }
});

test("OpenCode restores exact ACP session, reinjects MCP, and excludes history replay", async () => {
  const mock = acpMock();
  const adapter = await createOpenCode({ ...mock.args, sessionId: "restored-session" });
  try {
    await adapter.send({ text: "continue" });
    const load = mock.messages.find((message) => message.method === "session/load");
    assert.equal(load.params.sessionId, "restored-session");
    assert.equal(load.params.mcpServers[0].name, "panoone");
    assert.ok(!mock.events.some((event) => event.text === "historical"));
  } finally { await adapter.close(); }
});

test("OpenCode routes permission decisions to the corresponding ACP request once", async () => {
  let promptId;
  const mock = acpMock({ onPrompt(child, message) {
    promptId = message.id;
    child.reply({ jsonrpc: "2.0", id: 500, method: "session/request_permission", params: { sessionId: "s-one", toolCall: { title: "Download", reason: "Resume the prepared image list.", rawInput: { project: "test" } }, options: [{ optionId: "always", kind: "allow_always" }, { optionId: "once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
  } });
  const adapter = await createOpenCode(mock.args);
  try {
    const running = adapter.send({ text: "download" });
    await tick(); await tick();
    assert.ok(mock.events.some((event) => event.type === "permission" && event.requestId === "500"));
    assert.equal(mock.events.find(event => event.type === "permission").reason, "Resume the prepared image list.");
    assert.deepEqual(mock.events.find(event => event.type === "permission").input, { project: "test" });
    await adapter.respond({ requestId: "500", approved: true });
    const answer = mock.messages.find((message) => message.id === 500 && message.result);
    assert.deepEqual(answer.result.outcome, { outcome: "selected", optionId: "once" });
    await assert.rejects(adapter.respond({ requestId: "500", approved: true }), /no longer pending/);
    mock.child.reply({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    await running;
  } finally { await adapter.close(); }
});

test("OpenCode rejects unexpected client execution and cancels a live turn", async () => {
  let promptId;
  const mock = acpMock({ onPrompt(child, message) {
    promptId = message.id;
    child.reply({ jsonrpc: "2.0", id: 77, method: "terminal/create", params: { command: "arbitrary" } });
  } });
  const adapter = await createOpenCode(mock.args);
  try {
    const running = adapter.send({ text: "status" });
    await tick(); await tick();
    assert.equal(mock.messages.find((message) => message.id === 77).error.code, -32601);
    await adapter.cancel();
    assert.ok(mock.messages.some((message) => message.method === "session/cancel"));
    mock.child.reply({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
    await running;
    assert.deepEqual(mock.events.at(-1), { type: "done", status: "cancelled" });
  } finally { await adapter.close(); }
});
