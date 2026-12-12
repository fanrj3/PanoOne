import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { createAdapter as createCodex } from './codex.mjs';
const tick = () => new Promise(resolve => setImmediate(resolve));
function transport(script) {
  let child;
  return { get child() { return child; }, spawn() {
    child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
    child.kill = () => { child.exitCode = 0; queueMicrotask(() => child.emit('close', 0)); return true; };
    child.reply = message => child.stdout.write(JSON.stringify(message) + '\n');
    child.stdin = new Writable({ write(chunk, _encoding, done) { for (const line of chunk.toString().trim().split('\n')) { const message = JSON.parse(line); queueMicrotask(() => script(message, child)); } done(); } }); return child;
  } };
}

test('Codex reports confirmed thread model separately and preserves exact last/current/cumulative/cache fields', async () => {
  const events = []; let turn = 0;
  const wire = transport((message, child) => {
    if (message.method === 'initialize') child.reply({ id: message.id, result: {} });
    if (message.method === 'thread/start') child.reply({ id: message.id, result: { thread: { id: 'thread' }, model: 'confirmed-native-model' } });
    if (message.method === 'turn/start') child.reply({ id: message.id, result: { turn: { id: `turn-${++turn}` } } });
  });
  const adapter = await createCodex({ candidate: { executable: 'fake-codex' }, cwd: '.', mcp: { command: 'test' }, emit: event => events.push(event), spawn: wire.spawn });
  try {
    await adapter.send({ text: 'synthetic', model: null });
    assert.equal(events.some(event => event.model), false); assert.equal(events.find(event => event.clientModel)?.clientModel, 'confirmed-native-model');
    const total = { inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedInputTokens: 70, reasoningOutputTokens: 5 };
    const last = { inputTokens: 40, outputTokens: 10, totalTokens: 50, cachedInputTokens: 30, reasoningOutputTokens: 2 };
    wire.child.reply({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread', turnId: 'turn-1', tokenUsage: { total, last, modelContextWindow: 1000 } } }); await tick();
    const context = events.filter(event => event.context).at(-1).context;
    assert.equal(context.contextWindow, 1000); assert.equal(context.lastRequest.totalTokens, 50); assert.equal(context.lastRequest.cacheReadTokens, 30);
    assert.equal(context.cumulativeUsage.totalTokens, 120); assert.equal(events.filter(event => event.usage).at(-1).usage.cacheReadTokens, 70);
    wire.child.reply({ method: 'turn/completed', params: { threadId: 'thread', turn: { status: 'completed' } } }); await tick();
    await adapter.send({ text: 'second', model: null });
    wire.child.reply({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread', turnId: 'turn-2', tokenUsage: { total: { inputTokens: 150, outputTokens: 30, totalTokens: 180, cachedInputTokens: 100, reasoningOutputTokens: 7 }, last, modelContextWindow: 1000 } } }); await tick();
    assert.deepEqual(events.filter(event => event.usage).at(-1).usage, { inputTokens: 50, outputTokens: 10, totalTokens: 60, cacheReadTokens: 30, reasoningTokens: 2 });
  } finally { await adapter.close(); }
});
