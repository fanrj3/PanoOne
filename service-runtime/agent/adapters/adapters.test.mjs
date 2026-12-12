import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import path from 'node:path';
import { createAdapter as createCodex, codexArguments } from './codex.mjs';
import { createAdapter as createClaude, claudeArguments } from './claude.mjs';
import { jsonLines, launch, stopChild } from './shared.mjs';

const mcp = { command: 'C:\\PanoOne 中文\\panoon.exe', args: ['mcp'], env: { PANOON_SERVER: 'http://127.0.0.1:8787' } };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fakeProcess(onRequest) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.kill = () => { child.exitCode = 0; queueMicrotask(() => child.emit('close', 0)); return true; };
  child.stdin = new Writable({ write(chunk, _encoding, callback) {
    for (const line of chunk.toString().trim().split('\n')) onRequest(JSON.parse(line), child);
    callback();
  } });
  child.reply = (message) => child.stdout.write(`${JSON.stringify(message)}\n`);
  return child;
}

function transport(script) {
  const messages = [];
  const children = [];
  const spawns = [];
  return {
    messages, children, spawns,
    spawn(command, args, options) {
      const child = fakeProcess((message, process) => {
        messages.push(message);
        queueMicrotask(() => script(message, process));
      });
      children.push(child);
      spawns.push({ command, args, options });
      return child;
    },
  };
}

test('launch preserves literal argv and refuses Windows shell wrappers', () => {
  let actual;
  launch({ executable: 'node.exe', args: ['C:\\中文 空格\\agent.js'] }, ['$(touch x); hello'], { cwd: 'C:\\Project', spawn: (...args) => { actual = args; } });
  assert.equal(actual[1][1], '$(touch x); hello');
  assert.equal(actual[2].shell, false);
  assert.equal(actual[2].windowsHide, true);
  assert.throws(() => launch({ executable: 'codex.cmd' }, []), /launcher/);
});

test('stopChild waits for asynchronous tree termination before acknowledging close', async () => {
  const child = new EventEmitter();
  child.exitCode = null;
  let closed = false;
  child.stdin = { end() {} };
  child.kill = () => {
    setTimeout(() => { child.exitCode = 1; closed = true; child.emit('close', null); }, 10);
  };
  await stopChild(child);
  assert.equal(closed, true);
});

test('JSONL decoder handles split UTF-8 and bounds malformed or oversized output', async () => {
  const source = new PassThrough();
  const values = [];
  const errors = [];
  jsonLines(source, (value) => values.push(value), (error) => errors.push(error));
  const bytes = Buffer.from('{"text":"街景"}\n');
  source.write(bytes.subarray(0, 11));
  source.write(bytes.subarray(11));
  await tick();
  assert.deepEqual(values, [{ text: '街景' }]);
  source.end('broken');
  await tick();
  assert.equal(errors.length, 1);
});

test('Codex process-local MCP config retains spaces and does not disable approvals', () => {
  const args = codexArguments(mcp);
  assert.ok(args.includes(`mcp_servers.panoone.command=${JSON.stringify(mcp.command)}`));
  assert.ok(args.includes('mcp_servers.panoone.required=true'));
  assert.ok(!args.some((arg) => arg.startsWith('sqlite_home=')));
  assert.ok(!args.some((arg) => /dangerously|bypass/.test(arg)));
});

test('Codex can isolate SQLite runtime state without relocating authentication or enabling plaintext logs', () => {
  const directory = path.resolve('应用私有目录');
  const args = codexArguments(mcp, { sqliteDirectory: directory });
  assert.ok(args.includes(`sqlite_home=${JSON.stringify(directory)}`));
  assert.ok(!codexArguments(mcp, { runtimeDirectory: directory }).some((arg) => arg.startsWith('sqlite_home=')));
  assert.ok(!args.some((arg) => /CODEX_HOME|log_dir|auth\.json|cli_auth_credentials_store/.test(arg)));
  assert.throws(() => codexArguments(mcp, { sqliteDirectory: 'relative' }), /absolute/);
});

test('Codex app-server streams, scopes approval, resumes exact session and interrupts', async () => {
  const events = [];
  let turnCount = 0;
  const wire = transport((message, child) => {
    if (message.method === 'initialize') child.reply({ id: message.id, result: {} });
    if (message.method === 'thread/resume') child.reply({ id: message.id, result: { thread: { id: message.params.threadId } } });
    if (message.method === 'turn/start') {
      turnCount++;
      child.reply({ id: message.id, result: { turn: { id: `turn-${turnCount}` } } });
      child.reply({ method: 'turn/started', params: { threadId: 'session-123', turn: { id: `turn-${turnCount}` } } });
    }
    if (message.method === 'turn/interrupt') {
      child.reply({ id: message.id, result: {} });
      child.reply({ method: 'turn/completed', params: { threadId: 'session-123', turn: { status: 'interrupted' } } });
    }
  });
  const adapter = await createCodex({ candidate: { executable: 'codex.exe' }, cwd: 'C:\\Data', mcp, sessionId: 'session-123', emit: (event) => events.push(event), spawn: wire.spawn });
  await adapter.send({ text: '下载街景' });
  const child = wire.children[0];
  child.reply({ method: 'item/agentMessage/delta', params: { threadId: 'unrelated-session', itemId: 'other', delta: 'ignore' } });
  child.reply({ method: 'item/agentMessage/delta', params: { threadId: 'session-123', itemId: 'reply-1', delta: '正在' } });
  child.reply({ method: 'item/completed', params: { threadId: 'session-123', item: { type: 'agentMessage', id: 'reply-1', text: '正在' } } });
  child.reply({ id: 99, method: 'item/commandExecution/requestApproval', params: { threadId: 'session-123', turnId: 'turn-1', command: 'download', reason: 'Resume the existing download task.' } });
  await tick();
  assert.equal(events.filter((event) => event.type === 'text_delta').length, 1);
  assert.equal(events.filter((event) => event.type === 'text').length, 0);
  assert.equal(events.find((event) => event.type === 'permission').requestId, '99');
  assert.equal(events.find((event) => event.type === 'permission').reason, 'Resume the existing download task.');
  await adapter.respond({ requestId: '99', approved: false });
  assert.deepEqual(wire.messages.at(-1), { id: 99, result: { decision: 'decline' } });
  child.reply({ method: 'turn/completed', params: { threadId: 'session-123', turn: { status: 'completed' } } });
  await tick();
  await adapter.send({ text: '继续' });
  assert.equal(wire.messages.filter((message) => message.method === 'thread/resume').length, 1);
  assert.equal(wire.messages.find((message) => message.method === 'thread/resume').params.threadId, 'session-123');
  await adapter.cancel();
  await tick();
  assert.equal(events.at(-1).status, 'cancelled');
  await adapter.close();
});

test('Claude arguments use control permission prompts and a precise session', () => {
  const args = claudeArguments({ mcp, sessionId: '-not-a-flag' });
  assert.ok(args.includes('--resume=-not-a-flag'));
  assert.ok(args.includes('--permission-prompt-tool'));
  assert.ok(args.includes('stdio'));
  assert.ok(!args.some((arg) => /dangerously|bypass/.test(arg)));
  const config = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
  assert.equal(config.mcpServers.panoone.command, mcp.command);
});

test('Claude control protocol streams text, asks permission, preserves tool input and supports multi-turn cancellation', async () => {
  const events = [];
  const wire = transport((message, child) => {
    if (message.type === 'control_request') {
      child.reply({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } });
      if (message.request.subtype === 'interrupt') child.reply({ type: 'result', subtype: 'success', terminal_reason: 'aborted_tools', is_error: false, session_id: 'claude-1' });
    }
  });
  const adapter = await createClaude({ candidate: { executable: 'claude.exe' }, cwd: 'C:\\Data', mcp, emit: (event) => events.push(event), spawn: wire.spawn });
  await adapter.send({ text: '新建项目' });
  const child = wire.children[0];
  child.reply({ type: 'system', subtype: 'init', session_id: 'claude-1', mcp_servers: [{ name: 'panoone', status: 'connected' }] });
  child.reply({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-1' } } });
  child.reply({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '好的' } } });
  child.reply({ type: 'assistant', message: { id: 'msg-1', content: [{ type: 'text', text: '好的' }, { type: 'tool_use', id: 'tool-1', name: 'mcp__panoone__create_project', input: { name: '研究区' } }] } });
  child.reply({ type: 'control_request', request_id: 'permit-1', request: { subtype: 'can_use_tool', tool_name: 'mcp__panoone__create_project', reason: 'Create a project for the research area.', input: { name: '研究区' } } });
  await tick();
  assert.equal(events.find((event) => event.type === 'permission').reason, 'Create a project for the research area.');
  await adapter.respond({ requestId: 'permit-1', approved: true });
  assert.deepEqual(wire.messages.at(-1).response.response, { behavior: 'allow', updatedInput: { name: '研究区' } });
  child.reply({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'created' }] } });
  child.reply({ type: 'result', subtype: 'success', is_error: false, session_id: 'claude-1' });
  await tick();
  assert.equal(events.filter((event) => event.type === 'text_delta').length, 1);
  assert.equal(events.filter((event) => event.type === 'text').length, 0);
  assert.equal(events.find((event) => event.type === 'session').sessionId, 'claude-1');
  assert.equal(events.find((event) => event.type === 'tool' && event.status === 'completed').output, 'created');
  await adapter.send({ text: '继续', sessionId: 'claude-1' });
  assert.equal(wire.children.length, 1);
  assert.equal(wire.messages.at(-1).session_id, 'claude-1');
  await adapter.cancel();
  await tick();
  assert.equal(events.at(-1).status, 'cancelled');
  await adapter.close();
});

test('Claude denies unknown host control requests instead of silently approving', async () => {
  const wire = transport((message, child) => {
    if (message.type === 'control_request') child.reply({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } });
  });
  const adapter = await createClaude({ candidate: { executable: 'claude.exe' }, mcp, emit() {}, spawn: wire.spawn });
  wire.children[0].reply({ type: 'control_request', request_id: 'unknown', request: { subtype: 'new_unhandled_capability' } });
  await tick();
  assert.equal(wire.messages.at(-1).response.subtype, 'error');
  await adapter.close();
});

test('malformed agent protocol fails the active turn once and closes the unusable transport', async () => {
  const events = [];
  const wire = transport((message, child) => {
    if (message.type === 'control_request') child.reply({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } });
  });
  const adapter = await createClaude({ candidate: { executable: 'claude.exe' }, mcp, emit: (event) => events.push(event), spawn: wire.spawn });
  await adapter.send({ text: 'hello' });
  wire.children[0].stdout.write('invalid-json\n');
  await tick();
  assert.equal(events.filter((event) => event.type === 'done').length, 1);
  assert.equal(events.at(-1).status, 'error');
  assert.equal(wire.children[0].exitCode, 0);
  await assert.rejects(adapter.send({ text: 'retry' }), /closed/);
  await adapter.close();
});

test('Codex publishes only official readable reasoning summaries and ignores raw or encrypted reasoning', async () => {
  const events = [];
  const wire = transport((message, child) => {
    if (message.method === 'initialize') child.reply({ id: message.id, result: {} });
    if (message.method === 'thread/start') child.reply({ id: message.id, result: { thread: { id: 'summary-thread' } } });
    if (message.method === 'turn/start') child.reply({ id: message.id, result: { turn: { id: 'summary-turn' } } });
  });
  const adapter = await createCodex({ candidate: { executable: 'codex.exe' }, mcp, emit: event => events.push(event), spawn: wire.spawn });
  try {
    await adapter.send({ text: '检查服务' });
    const child = wire.children[0];
    child.reply({ method: 'item/reasoning/summaryTextDelta', params: { threadId: 'summary-thread', itemId: 'reason-1', summaryIndex: 0, delta: '先检查服务' } });
    child.reply({ method: 'item/reasoning/textDelta', params: { threadId: 'summary-thread', itemId: 'reason-1', delta: 'private-raw-text' } });
    child.reply({ method: 'item/completed', params: { threadId: 'summary-thread', item: { id: 'reason-1', type: 'reasoning', summary: ['先检查服务状态'], content: [{ text: 'private-raw-text' }], encrypted_content: 'opaque-secret' } } });
    await tick();
    const records = events.filter(event => event.type === 'process');
    assert.equal(records.length, 2);
    assert.equal(records[0].id, records[1].id);
    assert.equal(records[0].append, true);
    assert.equal(records[1].text, '先检查服务状态');
    assert.ok(records.every(event => event.source === 'codex.reasoning_summary'));
    assert.ok(!JSON.stringify(events).includes('private-raw-text'));
    assert.ok(!JSON.stringify(events).includes('opaque-secret'));
  } finally { await adapter.close(); }
});

test('Claude forwards explicit readable thinking blocks without signatures, redactions or nested-agent replay', async () => {
  const events = [];
  const wire = transport((message, child) => {
    if (message.type === 'control_request') child.reply({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } });
  });
  const adapter = await createClaude({ candidate: { executable: 'claude.exe' }, mcp, emit: event => events.push(event), spawn: wire.spawn });
  try {
    await adapter.send({ text: '检查项目' });
    const child = wire.children[0];
    child.reply({ type: 'stream_event', event: { type: 'message_start', message: { id: 'thinking-message' } } });
    child.reply({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } });
    child.reply({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '检查项目目录' } } });
    child.reply({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'opaque-signature' } } });
    child.reply({ type: 'assistant', message: { id: 'thinking-message', content: [{ type: 'thinking', thinking: '检查项目目录和状态', signature: 'opaque-signature' }, { type: 'redacted_thinking', data: 'opaque-redacted' }] } });
    child.reply({ type: 'assistant', parent_tool_use_id: 'subagent', message: { id: 'nested', content: [{ type: 'thinking', thinking: 'nested-private' }] } });
    await tick();
    const records = events.filter(event => event.type === 'process');
    assert.equal(records.length, 3);
    assert.ok(records.every(event => event.id === 'thinking-message:thinking:0' && event.source === 'claude.thinking'));
    assert.equal(records[1].append, true);
    assert.equal(records[2].text, '检查项目目录和状态');
    assert.ok(!JSON.stringify(events).includes('opaque-signature'));
    assert.ok(!JSON.stringify(events).includes('opaque-redacted'));
    assert.ok(!JSON.stringify(events).includes('nested-private'));
  } finally { await adapter.close(); }
});
