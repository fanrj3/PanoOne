import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createAdapter as createCodex } from './codex.mjs';
import { createAdapter as createClaude } from './claude.mjs';
import { createAdapter as createOpenCode } from './opencode.mjs';
import { createAdapter as createDsh } from './dsh.mjs';

const mcp = { command: 'test-mcp', args: ['mcp'] };
const tick = () => new Promise(resolve => setImmediate(resolve));
function transport(script) {
  const messages = [], children = [];
  return { messages, children, spawn(_command, _args, _options) {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
    child.kill = () => { child.exitCode = 0; queueMicrotask(() => child.emit('close', 0)); return true; };
    child.reply = message => child.stdout.write(JSON.stringify(message) + '\n');
    child.stdin = new Writable({ write(chunk, _encoding, callback) { for (const line of chunk.toString().trim().split('\n')) { const message = JSON.parse(line); messages.push(message); queueMicrotask(() => script(message, child)); } callback(); } });
    children.push(child); return child;
  } };
}

test('Codex catalogs real paginated model values and selects per turn without treating configured model as telemetry', async () => {
  const events = []; let sequence = 0;
  const wire = transport((message, child) => {
    if (message.method === 'initialize') child.reply({ id: message.id, result: {} });
    if (message.method === 'config/read') child.reply({ id: message.id, result: { config: { model: 'real/b' } } });
    if (message.method === 'model/list') child.reply({ id: message.id, result: message.params.cursor ? { data: [{ id: 'b-id', model: 'real/b', displayName: 'B' }] } : { data: [{ id: 'a-id', model: 'real/a', displayName: 'A', isDefault: true }, { id: 'hidden', model: 'hidden', hidden: true }], nextCursor: 'next' } });
    if (message.method === 'thread/start') child.reply({ id: message.id, result: { thread: { id: 'thread' }, model: 'configured-only' } });
    if (message.method === 'turn/start') { const id = `turn-${++sequence}`; child.reply({ method: 'turn/started', params: { threadId: 'thread', turn: { id } } }); child.reply({ id: message.id, result: { turn: { id } } }); }
  });
  const adapter = await createCodex({ candidate: { executable: 'codex.exe' }, cwd: '.', mcp, spawn: wire.spawn, emit: event => events.push(event) });
  try {
    const catalog = await adapter.models(); assert.deepEqual(catalog.models.map(model => model.id), ['real/a', 'real/b']); assert.equal(catalog.defaultModel, 'real/b');
    await adapter.send({ text: 'first', model: 'real/b' });
    assert.equal(wire.messages.find(message => message.method === 'thread/start').params.model, 'real/b');
    assert.equal(wire.messages.find(message => message.method === 'turn/start').params.model, 'real/b');
    assert.equal(events.some(event => event.type === 'metadata' && event.model), false);
    const child = wire.children[0];
    const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
    child.reply({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread', turnId: 'turn-1', tokenUsage: { total: usage, last: usage } } });
    child.reply({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread', turnId: 'turn-1', tokenUsage: { total: usage, last: usage } } });
    child.reply({ method: 'model/rerouted', params: { threadId: 'thread', turnId: 'turn-1', toModel: 'actual-reroute' } });
    child.reply({ method: 'turn/completed', params: { threadId: 'thread', turn: { status: 'completed' } } }); await tick();
    assert.deepEqual(events.filter(event => event.usage).at(-1).usage, usage); assert.equal(events.find(event => event.model)?.model, 'actual-reroute');
    await adapter.send({ text: 'second', model: null });
    assert.equal(wire.messages.filter(message => message.method === 'turn/start').at(-1).params.model, 'real/b');
    child.reply({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread', turnId: 'turn-2', tokenUsage: { total: { inputTokens: 14, outputTokens: 8, totalTokens: 22 } } } }); await tick();
    assert.deepEqual(events.filter(event => event.usage).at(-1).usage, { inputTokens: 4, outputTokens: 3, totalTokens: 7 });
  } finally { await adapter.close(); }
});

test('Codex inherited resumed sessions keep their native model and omit unreliable first-turn cumulative usage', async () => {
  const events = [];
  const wire = transport((message, child) => {
    if (message.method === 'initialize') child.reply({ id: message.id, result: {} });
    if (message.method === 'thread/resume') child.reply({ id: message.id, result: { thread: { id: 'resumed' } } });
    if (message.method === 'turn/start') child.reply({ id: message.id, result: { turn: { id: 'resumed-turn' } } });
  });
  const adapter = await createCodex({ candidate: { executable: 'codex.exe' }, cwd: '.', sessionId: 'resumed', mcp, spawn: wire.spawn, emit: event => events.push(event) });
  try {
    await adapter.send({ text: 'resume', model: null });
    assert.equal(wire.messages.find(message => message.method === 'thread/resume').params.model, undefined);
    assert.equal(wire.messages.find(message => message.method === 'turn/start').params.model, undefined);
    assert.equal(wire.messages.some(message => message.method === 'model/list' || message.method === 'config/read'), false);
    wire.children[0].reply({ method: 'thread/tokenUsage/updated', params: { threadId: 'resumed', turnId: 'resumed-turn', tokenUsage: { total: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 }, last: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } } }); await tick();
    assert.equal(events.some(event => event.usage), false);
  } finally { await adapter.close(); }
});

test('Claude uses initialize models and set_model, records actual assistant models and deduplicated per-message token usage', async () => {
  const events = [];
  const wire = transport((message, child) => {
    if (message.type === 'control_request') child.reply({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: message.request.subtype === 'initialize' ? { models: [{ value: 'actual-alias', displayName: 'Actual' }] } : {} } });
  });
  const adapter = await createClaude({ candidate: { executable: 'claude.exe' }, cwd: '.', mcp, spawn: wire.spawn, emit: event => events.push(event) });
  try {
    assert.equal((await adapter.models()).models[0].id, 'actual-alias');
    await adapter.send({ text: 'first', model: 'actual-alias' });
    assert.deepEqual(wire.messages.find(message => message.request?.subtype === 'set_model').request, { subtype: 'set_model', model: 'actual-alias' });
    const child = wire.children[0]; const assistant = { type: 'assistant', message: { id: 'actual-message', model: 'returned-model-version', usage: { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 5 }, content: [{ type: 'text', text: 'answer' }] } };
    child.reply(assistant); child.reply(assistant);
    child.reply({ ...assistant, message: { ...assistant.message, id: 'second-api-message', usage: { input_tokens: 1, output_tokens: 4 } } });
    child.reply({ type: 'result', usage: { input_tokens: 10000, output_tokens: 9000 }, is_error: false }); await tick();
    assert.deepEqual(events.filter(event => event.usage).at(-1).usage, { inputTokens: 8, outputTokens: 7, totalTokens: 15 });
    assert.equal(events.filter(event => event.model).at(-1).model, 'returned-model-version');
    await adapter.send({ text: 'default', model: null });
    assert.deepEqual(wire.messages.filter(message => message.request?.subtype === 'set_model').at(-1).request, { subtype: 'set_model' });
    child.reply({ ...assistant, message: { ...assistant.message, usage: undefined } }); await tick();
    assert.equal(events.filter(event => event.type === 'metadata').at(-1).clearUsage, true);
  } finally { await adapter.close(); }
});

test('OpenCode catalogs only its own empty ACP session, deletes it, selects exact model config and never treats config/context usage as telemetry', async () => {
  const events = []; let nextSession = 0;
  const configOptions = [{ id: 'model-picker', category: 'model', type: 'select', currentValue: 'provider/default', options: [{ value: 'provider/default', name: 'Default' }, { value: 'provider/selected', name: 'Selected' }] }];
  const wire = transport((message, child) => {
    if (message.method === 'initialize') child.reply({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: {} } } } });
    if (message.method === 'session/new') child.reply({ id: message.id, result: { sessionId: `own-${++nextSession}`, configOptions } });
    if (message.method === 'session/delete') child.reply({ id: message.id, result: {} });
    if (message.method === 'session/set_config_option') child.reply({ id: message.id, result: { configOptions } });
    if (message.method === 'session/prompt') { child.reply({ method: 'session/update', params: { sessionId: message.params.sessionId, update: { sessionUpdate: 'usage_update', used: 800, size: 10000 } } }); child.reply({ id: message.id, result: { stopReason: 'end_turn' } }); }
  });
  const adapter = await createOpenCode({ candidate: { executable: 'opencode.exe' }, cwd: '.', mcp, spawn: wire.spawn, emit: event => events.push(event) });
  try {
    const catalog = await adapter.models(); assert.deepEqual(catalog.models.map(model => model.id), ['provider/default', 'provider/selected']);
    assert.equal(wire.messages.find(message => message.method === 'session/new').params.mcpServers.length, 0);
    assert.deepEqual(wire.messages.find(message => message.method === 'session/delete').params, { sessionId: 'own-1' });
    assert.equal(wire.messages.some(message => message.method === 'session/prompt'), false);
    await adapter.send({ text: 'real request', model: 'provider/selected' });
    assert.deepEqual(wire.messages.find(message => message.method === 'session/set_config_option').params, { sessionId: 'own-2', configId: 'model-picker', value: 'provider/selected' });
    assert.equal(events.some(event => event.usage || event.model), false);
    assert.deepEqual(events.find(event => event.context)?.context.usedTokens, 800);
    assert.deepEqual(events.find(event => event.context)?.context.contextWindow, 10000);
    await adapter.send({ text: 'inherit default', model: null });
    assert.equal(wire.messages.filter(message => message.method === 'session/set_config_option').at(-1).params.value, 'provider/default');
    assert.deepEqual(wire.messages.filter(message => message.method === 'session/delete').map(message => message.params.sessionId), ['own-1', 'own-3']);
  } finally { await adapter.close(); }
});

test('DSH selects only through its private patch and records complete real step usage without guessing actual model', async () => {
  const events = [], patches = [];
  let run = 0;
  const spawn = (_command, args) => {
    patches.push(JSON.parse(fs.readFileSync(args[args.indexOf('--patch') + 1], 'utf8')));
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null; child.kill = () => { child.exitCode = 0; child.emit('close', 0); };
    child.stdin = new Writable({ write(_chunk, _encoding, done) { done(); }, final(done) { queueMicrotask(() => {
      run++;
      const usage = { inputTokens: 2, outputTokens: 3, cacheReadTokens: 5, totalTokens: 10 };
      const records = [{ type: 'status', phase: 'step_end', turn: run, step: 1, usage }, { type: 'status', phase: 'step_end', turn: run, step: 1, usage }, ...(run === 2 ? [{ type: 'status', phase: 'step_end', turn: run, step: 2 }] : []), { type: 'final', text: 'done', reason: { kind: 'completed' } }];
      child.stdout.write(records.map(value => JSON.stringify(value)).join('\n') + '\n'); child.exitCode = 0; child.emit('close', 0);
    }); done(); } }); return child;
  };
  const adapter = await createDsh({ candidate: { executable: 'dsh.exe' }, cwd: '.', mcp, spawn, emit: event => events.push(event) });
  try {
    await adapter.send({ text: 'first', model: JSON.stringify(['actual-provider', 'actual/model']) });
    assert.deepEqual(patches[0].at(-1).config, { provider: 'actual-provider', model: 'actual/model' });
    assert.deepEqual(events.filter(event => event.usage).at(-1).usage, { inputTokens: 7, outputTokens: 3, totalTokens: 10, cacheReadTokens: 5 });
    assert.equal(events.some(event => event.model), false);
    await adapter.send({ text: 'default', model: null });
    assert.equal(patches[1].some(value => value.id === 'agent-default-model'), false);
    assert.equal(events.filter(event => event.type === 'metadata').at(-1).clearUsage, true);
    await assert.rejects(adapter.send({ text: 'bad', model: 'invented-route' }), /invalid_model/);
  } finally { await adapter.close(); }
});
