import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AgentHost } from './host.mjs';

const endpoint = 'http://127.0.0.1:18787';
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) { for (let i = 0; i < 100; i++) { if (check()) return; await tick(); } assert.fail('Queued host operation did not settle'); }
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'panoone-followup-test-'));
  const hosts = [], adapters = [];
  const options = { directory, mcp: { command: 'synthetic-only', env: { PANOON_SERVICE_URL: endpoint } }, discovery: async () => [{ id: 'codex', available: true }],
    adapterFactory: async options => { const value = { options, sends: [], async send(input) { this.sends.push(input); }, async cancel() {}, async close() {} }; adapters.push(value); return value; } };
  const construct = () => { const value = new AgentHost(options); clearInterval(value.completionTimer); hosts.push(value); return value; };
  const host = construct();
  t.after(async () => { await Promise.allSettled(hosts.map(host => host.close())); assert.equal(path.dirname(directory), os.tmpdir()); assert(path.basename(directory).startsWith('panoone-followup-test-')); fs.rmSync(directory, { recursive: true, force: true }); });
  return { host, construct, adapters, directory };
}
async function start(f) {
  const session = await f.host.request({ action: 'create', agentId: 'codex' });
  await f.host.request({ action: 'send', sessionId: session.id, text: 'first', _serviceUrl: endpoint });
  await until(() => f.adapters[0]?.sends.length);
  return session;
}
const queue = (f, session, text, extra = {}) => f.host.request({ action: 'send', sessionId: session.id, text, queueIfBusy: true, _serviceUrl: endpoint, ...extra });
function attachment(f) {
  const bytes = Buffer.from('synthetic attachment');
  const id = createHash('sha256').update(bytes).digest('hex');
  const folder = path.join(f.directory, 'attachments', id); fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'blob'), bytes); fs.writeFileSync(path.join(folder, 'attachment.json'), JSON.stringify({ id, name: '研究区.csv', size: bytes.length }));
  return { id, folder };
}

test('live follow-ups do not overlap the current reply and dispatch once in FIFO order', async t => {
  const f = fixture(t), session = await start(f), replyId = session.replyId;
  await queue(f, session, 'second'); await queue(f, session, 'third');
  assert.equal(session.replyId, replyId); assert.equal(session.messages.length, 2); assert.equal(f.adapters[0].sends.length, 1);
  assert.deepEqual(session.queuedMessages.map(item => item.text), ['second', 'third']);
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  await until(() => f.adapters[0].sends.length === 2);
  assert(f.adapters[0].sends[1].text.endsWith('second')); assert.deepEqual(session.queuedMessages.map(item => item.text), ['third']);
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  await until(() => f.adapters[0].sends.length === 3);
  assert(f.adapters[0].sends[2].text.endsWith('third')); assert.equal(session.queuedMessages.length, 0);
  f.adapters[0].options.emit({ type: 'done', status: 'complete' }); await tick();
  assert.equal(session.messages.length, 6); assert.equal(f.adapters[0].sends.length, 3);
});

test('stop wins the completion microtask, preserves queued content and requires explicit resume', async t => {
  const f = fixture(t), session = await start(f); await queue(f, session, 'keep me');
  const id = session.queuedMessages[0].id;
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  await f.host.request({ action: 'cancel', sessionId: session.id }); await tick();
  assert.equal(session.busy, false); assert.equal(session.queuePaused, true); assert.equal(f.adapters[0].sends.length, 1);
  await f.host.request({ action: 'send', sessionId: session.id, queuedMessageId: id, _serviceUrl: endpoint });
  await until(() => f.adapters[0].sends.length === 2); assert.equal(session.queuedMessages.length, 0);
});

test('restart restores a bounded paused queue and never silently submits it', async t => {
  const f = fixture(t), session = await start(f); await queue(f, session, 'after restart');
  const restoredHost = f.construct(), restored = restoredHost.sessions.get(session.id);
  assert.equal(restored.busy, false); assert.equal(restored.queuePaused, true);
  assert.equal(restored.queuedMessages[0].text, 'after restart');
  await restoredHost.pollCompletionReports(); await tick(); assert.equal(f.adapters.length, 1);
  await restoredHost.request({ action: 'send', sessionId: restored.id, queuedMessageId: restored.queuedMessages[0].id, _serviceUrl: endpoint });
  await until(() => f.adapters[1]?.sends.length); assert.equal(restored.queuedMessages.length, 0);
});

for (const cause of ['stop', 'error', 'restart']) test(`appending to a ${cause}-paused queue preserves the pause until explicit FIFO resume`, async t => {
  const f = fixture(t); let session = await start(f), host = f.host;
  await queue(f, session, 'retained first');
  if (cause === 'stop') await host.request({ action: 'cancel', sessionId: session.id });
  else if (cause === 'error') f.adapters[0].options.emit({ type: 'done', status: 'error' });
  else { host = f.construct(); session = host.sessions.get(session.id); }
  await tick();
  const sendsBefore = f.adapters.reduce((count, adapter) => count + adapter.sends.length, 0);
  await host.request({ action: 'send', sessionId: session.id, text: 'appended second', queueIfBusy: true, _serviceUrl: endpoint });
  await tick();
  assert.equal(session.queuePaused, true); assert.equal(session.busy, false);
  assert.equal(f.adapters.reduce((count, adapter) => count + adapter.sends.length, 0), sendsBefore);
  assert.deepEqual(session.queuedMessages.map(item => item.text), ['retained first', 'appended second']);
  const saved = JSON.parse(fs.readFileSync(path.join(f.directory, session.id + '.json')));
  assert.equal(saved.queuePaused, true); assert.equal(saved.queuedMessages.length, 2);
  const firstId = session.queuedMessages[0].id;
  await host.request({ action: 'send', sessionId: session.id, queuedMessageId: firstId, _serviceUrl: endpoint });
  await until(() => f.adapters.reduce((count, adapter) => count + adapter.sends.length, 0) === sendsBefore + 1);
  assert.equal(session.queuePaused, false); assert.deepEqual(session.queuedMessages.map(item => item.text), ['appended second']);
  const adapter = f.adapters.at(-1); assert(adapter.sends.at(-1).text.endsWith('retained first'));
  await assert.rejects(host.request({ action: 'send', sessionId: session.id, queuedMessageId: firstId, queueIfBusy: true, _serviceUrl: endpoint }), /queued_message_not_found/);
  adapter.options.emit({ type: 'done', status: 'complete' });
  await until(() => f.adapters.reduce((count, adapter) => count + adapter.sends.length, 0) === sendsBefore + 2);
  assert(adapter.sends.at(-1).text.endsWith('appended second')); assert.equal(session.queuedMessages.length, 0);
});

test('removing the final paused item clears only the empty queue state so fresh follow-ups run normally', async t => {
  const f = fixture(t), session = await start(f); await queue(f, session, 'discard this');
  await f.host.request({ action: 'cancel', sessionId: session.id });
  session.queueError = 'attachment_integrity_failed';
  const id = session.queuedMessages[0].id, save = f.host.save.bind(f.host);
  f.host.save = () => { throw new Error('synthetic disk full'); };
  await assert.rejects(f.host.request({ action: 'removeQueuedMessage', sessionId: session.id, messageId: id }), /history_write_failed/);
  assert.equal(session.queuePaused, true); assert.equal(session.queueError, 'attachment_integrity_failed'); assert.equal(session.queuedMessages[0].id, id);
  f.host.save = save;
  await f.host.request({ action: 'removeQueuedMessage', sessionId: session.id, messageId: id });
  assert.equal(session.queuePaused, false); assert.equal(session.queueError, undefined); assert.equal(session.queuedMessages.length, 0);
  const saved = JSON.parse(fs.readFileSync(path.join(f.directory, session.id + '.json')));
  assert.equal(saved.queuePaused, false); assert.equal(saved.queueError, undefined);
  await queue(f, session, 'new current'); await until(() => f.adapters[1]?.sends.length === 1);
  await queue(f, session, 'new follow-up');
  f.adapters[1].options.emit({ type: 'done', status: 'complete' });
  await until(() => f.adapters[1].sends.length === 2);
  assert(f.adapters[1].sends[1].text.endsWith('new follow-up')); assert.equal(session.queuedMessages.length, 0);
});

test('single removal is durable during a turn and validation cannot discard a draft or exceed queue bounds', async t => {
  const f = fixture(t), session = await start(f);
  await assert.rejects(queue(f, session, ' '), /invalid_prompt_length/);
  for (let index = 0; index < 8; index++) await queue(f, session, 'follow-up ' + index);
  await assert.rejects(queue(f, session, 'overflow'), /queued_messages_full/);
  await assert.rejects(queue(f, session, 'bad endpoint', { _serviceUrl: 'http://example.com:18787' }), /invalid_service_url/);
  const id = session.queuedMessages[3].id;
  await f.host.request({ action: 'removeQueuedMessage', sessionId: session.id, messageId: id });
  assert.equal(session.queuedMessages.length, 7); assert(!session.queuedMessages.some(item => item.id === id));
  const saved = JSON.parse(fs.readFileSync(path.join(f.directory, session.id + '.json'))); assert.equal(saved.queuedMessages.length, 7);
  await assert.rejects(f.host.request({ action: 'send', sessionId: session.id, queuedMessageId: session.queuedMessages[0].id, queueIfBusy: true }), /turn_in_progress/);
});

test('queue snapshots attachments independently and persists no transport endpoint or private paths', async t => {
  const f = fixture(t), session = await start(f), file = attachment(f), refs = [{ id: file.id }];
  await queue(f, session, 'with file', { attachments: refs }); refs.length = 0;
  assert.equal(session.queuedMessages[0].attachments[0].name, '研究区.csv');
  const saved = fs.readFileSync(path.join(f.directory, session.id + '.json'), 'utf8');
  assert(!saved.includes(endpoint)); assert(!saved.includes(file.folder)); assert(!Object.hasOwn(session.queuedMessages[0].attachments[0], 'path'));
  f.adapters[0].options.emit({ type: 'done', status: 'complete' }); await until(() => f.adapters[0].sends.length === 2);
  assert.equal(f.adapters[0].sends[1].attachments[0].id, file.id); assert.equal(f.adapters[0].sends[1].attachments[0].path, path.join(file.folder, 'blob'));
});

test('failed turns and missing attachments pause retained follow-ups without automatic retries', async t => {
  const f = fixture(t), session = await start(f), file = attachment(f);
  await queue(f, session, 'keep after failure', { attachments: [{ id: file.id }] });
  f.adapters[0].options.emit({ type: 'done', status: 'error' }); await tick();
  assert.equal(session.queuePaused, true); assert.equal(session.queuedMessages.length, 1); assert.equal(f.adapters[0].sends.length, 1);
  fs.rmSync(path.join(file.folder, 'blob'));
  await assert.rejects(f.host.request({ action: 'send', sessionId: session.id, queuedMessageId: session.queuedMessages[0].id, _serviceUrl: endpoint }), /invalid_attachment_path/);
  assert.equal(session.queuedMessages.length, 1); assert.equal(session.messages.length, 2);
});

test('failed queue persistence prevents submission and restores the queued prompt exactly', async t => {
  const f = fixture(t), session = await start(f), save = f.host.save.bind(f.host);
  f.host.save = () => { throw new Error('synthetic disk full'); };
  await assert.rejects(queue(f, session, 'not saved'), /history_write_failed/); assert.equal(session.queuedMessages.length, 0);
  f.host.save = save; await queue(f, session, 'retained');
  f.host.save = () => { throw new Error('synthetic disk full'); };
  f.adapters[0].options.emit({ type: 'done', status: 'complete' }); await tick();
  assert.equal(f.adapters[0].sends.length, 1); assert.equal(session.busy, false); assert.equal(session.queuedMessages[0].text, 'retained');
  assert.equal(session.messages.length, 2); assert.equal(session.queuePaused, true); assert.equal(session.queueError, 'history_write_failed'); f.host.save = save;
});
