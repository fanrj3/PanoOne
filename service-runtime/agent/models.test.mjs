import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentHost } from './host.mjs';
import { anthropicUsage, sanitizeModelCatalog, usageCounts } from './models.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) { for (let i = 0; i < 100; i++) { if (predicate()) return; await tick(); } assert.fail('operation unfinished'); }
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'panoone-model-host-'));
  const instances = [], hosts = [];
  let fail = false, release;
  const config = { directory, mcp: { command: 'test', args: ['mcp'] }, discovery: async () => [{ id: 'codex', available: true }], adapterFactory: async options => {
    const instance = { options, sends: [], closed: false, async models() { if (release) await new Promise(resolve => { release = resolve; }); if (fail) throw new Error('private credential must not escape'); return { models: [{ id: 'real/model-a', name: 'Actual model', endpoint: 'private' }], canSelect: true, source: 'client', private: 'secret' }; }, async send(value) { this.sends.push(value); }, async close() { this.closed = true; } }; instances.push(instance); return instance;
  } };
  const construct = () => { const host = new AgentHost(config); clearInterval(host.completionTimer); hosts.push(host); return host; };
  const host = construct();
  t.after(async () => { await Promise.allSettled(hosts.map(host => host.close())); assert.equal(path.dirname(directory), os.tmpdir()); assert.ok(path.basename(directory).startsWith('panoone-model-host-')); fs.rmSync(directory, { recursive: true, force: true }); });
  return { host, directory, instances, construct, failure: value => { fail = value; }, hold: () => { release = true; }, release: () => { const value = release; release = undefined; value?.(); } };
}

test('catalog projection keeps only bounded public actual IDs and reliable integer usage', () => {
  const result = sanitizeModelCatalog('codex', { source: 'client', canSelect: true, defaultModel: 'real', models: [{ id: 'real', name: 'Name', apiKey: 'secret', endpoint: 'private' }, { id: 'real' }, { id: 'bad\nmodel' }, { id: '' }] }, 123);
  assert.deepEqual(result, { agentId: 'codex', models: [{ id: 'real', name: 'Name' }], canSelect: true, source: 'client', defaultModel: 'real', checkedAt: 123 });
  assert.equal(usageCounts({ inputTokens: 1, outputTokens: -1, totalTokens: 2 }), undefined);
  assert.deepEqual(anthropicUsage({ input_tokens: 2, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 7 }), { inputTokens: 12, outputTokens: 5, totalTokens: 17, cacheReadTokens: 3, cacheWriteTokens: 7 });
});

test('models use an independent disposable adapter, cache results and cannot mutate the active user adapter', async t => {
  const f = fixture(t); const session = await f.host.request({ action: 'create', agentId: 'codex' });
  await f.host.request({ action: 'send', sessionId: session.id, text: 'research' }); await until(() => f.instances[0]?.sends.length);
  const catalog = await f.host.request({ action: 'models', sessionId: session.id });
  assert.equal(catalog.models[0].id, 'real/model-a'); assert.equal(catalog.models[0].endpoint, undefined);
  assert.equal(f.instances.length, 2); assert.equal(f.instances[1].options.catalogOnly, true); assert.equal(f.instances[1].closed, true); assert.equal(f.instances[1].sends.length, 0);
  assert.equal(f.instances[0].closed, false); assert.equal(session.busy, true);
  await f.host.request({ action: 'models', sessionId: session.id }); assert.equal(f.instances.length, 2);
  await assert.rejects(f.host.request({ action: 'setModel', sessionId: session.id, model: 'real/model-a' }), /turn_in_progress/);
});

test('model selection validates real catalog values, persists locally and sends exactly the selected model', async t => {
  const f = fixture(t);
  await assert.rejects(f.host.request({ action: 'create', agentId: 'codex', model: 'invented' }), /model_unavailable/);
  assert.equal(f.host.sessions.size, 0);
  const session = await f.host.request({ action: 'create', agentId: 'codex', model: 'real/model-a' });
  assert.equal(session.model, 'real/model-a');
  await f.host.request({ action: 'send', sessionId: session.id, text: 'real request', model: 'injected' }); await until(() => f.instances[1]?.sends.length);
  const adapter = f.instances[1]; assert.equal(adapter.sends[0].model, 'real/model-a');
  assert.equal(session.messages.at(-1).model, undefined); assert.equal(session.messages.at(-1).usage, undefined);
  adapter.options.emit({ type: 'text', text: 'answer' }); adapter.options.emit({ type: 'done', status: 'complete' });
  await f.host.request({ action: 'setModel', sessionId: session.id, model: null }); assert.equal(session.model, null);
  assert.equal(session.modelReset, true);
  assert.equal(f.construct().sessions.get(session.id).model, null);
  await f.host.request({ action: 'send', sessionId: session.id, text: 'default request' }); await until(() => adapter.sends.length === 2);
  assert.equal(adapter.sends[1].model, null); assert.equal(session.messages.at(-1).model, undefined);
  assert.equal(adapter.sends[1].resetModel, true);
});

test('catalog failures show explicit default fallback without exposing client errors or blocking default sends', async t => {
  const f = fixture(t); f.failure(true);
  const result = await f.host.request({ action: 'models', agentId: 'codex' });
  assert.deepEqual(result.models, []); assert.equal(result.canSelect, false); assert.equal(result.error, 'model_catalog_unavailable'); assert.equal(result.source, 'unavailable');
  assert.equal(JSON.stringify(result).includes('credential'), false);
  const session = await f.host.request({ action: 'create', agentId: 'codex' });
  await f.host.request({ action: 'send', sessionId: session.id, text: 'default remains usable' }); await until(() => f.instances.at(-1).sends.length);
  assert.equal(f.instances.at(-1).sends[0].model, null);
});

test('a pending independent catalog does not block default sending and a racing model change cannot alter a busy turn', async t => {
  const f = fixture(t); const session = await f.host.request({ action: 'create', agentId: 'codex' });
  f.hold();
  const selection = f.host.request({ action: 'setModel', sessionId: session.id, model: 'real/model-a' });
  await until(() => f.instances[0]?.options.catalogOnly);
  await f.host.request({ action: 'send', sessionId: session.id, text: 'default while reading catalog' });
  await until(() => f.instances[1]?.sends.length);
  assert.equal(f.instances[1].sends[0].model, null); assert.equal(f.instances[0].sends.length, 0);
  f.release(); await assert.rejects(selection, /turn_in_progress/);
  assert.equal(session.model, null); assert.equal(session.busy, true); assert.equal(f.instances[0].closed, true);
});

test('metadata stores only actual execution reports, overwrites snapshot usage once and records observed host times', async t => {
  const f = fixture(t); const session = await f.host.request({ action: 'create', agentId: 'codex' });
  await f.host.request({ action: 'send', sessionId: session.id, text: 'timing' }); await until(() => f.instances[0]?.sends.length);
  const emit = f.instances[0].options.emit, reply = session.messages.at(-1);
  assert.ok(reply.startedAt); assert.equal(reply.firstTextAt, undefined); assert.equal(reply.completedAt, undefined);
  emit({ type: 'metadata', model: 'returned-real-model', usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }, private: 'never store' });
  emit({ type: 'metadata', usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } });
  assert.equal(reply.model, 'returned-real-model'); assert.deepEqual(reply.usage, { inputTokens: 2, outputTokens: 3, totalTokens: 5 }); assert.equal(reply.private, undefined);
  emit({ type: 'metadata', model: 'bad\nmodel', usage: { inputTokens: -1, outputTokens: 3, totalTokens: 2 } }); assert.equal(reply.model, 'returned-real-model');
  emit({ type: 'text_delta', text: 'actual text' }); assert.ok(reply.firstTextAt >= reply.startedAt);
  emit({ type: 'tool', id: 'call', name: 'panoon_status', status: 'running' }); assert.ok(session.tools[0].startedAt); assert.equal(session.tools[0].completedAt, undefined);
  emit({ type: 'tool', id: 'call', status: 'complete' }); assert.ok(session.tools[0].completedAt >= session.tools[0].startedAt);
  emit({ type: 'metadata', clearUsage: true }); assert.equal(reply.usage, undefined);
  emit({ type: 'done', status: 'complete' }); assert.ok(reply.completedAt >= reply.firstTextAt);
  emit({ type: 'metadata', model: 'late' }); assert.equal(reply.model, 'returned-real-model');
});
