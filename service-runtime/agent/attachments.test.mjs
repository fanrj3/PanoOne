import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { resolveAttachments, attachmentHistory, boundAttachmentHistory, MAX_ATTACHMENT_BYTES } from './attachments.mjs';
import { AgentHost } from './host.mjs';
import { createAdapter as createCodex } from './adapters/codex.mjs';
import { createAdapter as createClaude } from './adapters/claude.mjs';
import { createAdapter as createDsh } from './adapters/dsh.mjs';
import { createAdapter as createOpenCode } from './adapters/opencode.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const mcp = { command: 'panoone.exe', args: ['mcp'], env: {} };
const candidate = { id: 'codex', available: true, executable: 'agent.exe' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'panoone-attachments-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function store(root, bytes, name = '研究.txt', extra = {}) {
  const id = createHash('sha256').update(bytes).digest('hex');
  const directory = path.join(root, 'attachments', id);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'blob'), bytes);
  fs.writeFileSync(path.join(directory, 'attachment.json'), JSON.stringify({ id, name, size: bytes.length, mimeType: 'application/octet-stream', kind: 'file', ...extra }));
  return { id, directory, path: path.join(directory, 'blob') };
}
function transport(script, json = true) {
  const messages = []; let child;
  return { messages, get child() { return child; }, spawn() {
    child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
    child.reply = value => child.stdout.write(JSON.stringify(value) + '\n');
    child.kill = () => { child.exitCode = 0; queueMicrotask(() => child.emit('close', 0)); return true; };
    child.stdin = new Writable({ write(chunk, _, callback) {
      const lines = json ? chunk.toString().trim().split('\n').map(line => JSON.parse(line)) : [chunk.toString()];
      for (const message of lines) { messages.push(message); queueMicrotask(() => script(message, child)); }
      callback();
    } }); return child;
  } };
}
function image(root, size = png.length) {
  const bytes = size > png.length ? Buffer.concat([png, Buffer.alloc(size - png.length)]) : png;
  const data = store(root, bytes, '截图.png');
  return resolveAttachments(root, [{ id: data.id }])[0];
}

test('attachment IDs resolve private copied bytes and display-safe history without accepting frontend paths', t => {
  const root = fixture(t); const data = store(root, Buffer.from('pano ids'), '../区域\u0000.txt', { path: 'injected', previewDataUrl: 'https://bad.invalid/image' });
  const [resolved] = resolveAttachments(root, [{ id: data.id, path: 'C:/injected.txt', name: 'injected' }]);
  assert.equal(resolved.path, data.path); assert.equal(resolved.name, '区域.txt'); assert.equal(resolved.previewDataUrl, undefined);
  assert.equal(resolved.mimeType, 'application/octet-stream');
  const history = attachmentHistory([resolved]); assert.equal(history[0].path, undefined); assert.equal(history[0].id, data.id);
  assert.equal(boundAttachmentHistory([{ ...history[0], path: 'discard', previewDataUrl: 'data:text/html;base64,WA==' }])[0].previewDataUrl, undefined);
  assert.deepEqual(resolveAttachments(root), []);
});

test('attachments reject unknown, duplicate, excessive, missing and corrupted IDs before adapter use', t => {
  const root = fixture(t); const data = store(root, Buffer.from('ids'));
  assert.throws(() => resolveAttachments(root, [{ id: '../escape' }]), /invalid_attachment_id/);
  assert.throws(() => resolveAttachments(root, [{ id: 'f'.repeat(64) }]), /invalid_attachment_path/);
  assert.throws(() => resolveAttachments(root, [{ id: data.id }, { id: data.id }]), /invalid_attachment_id/);
  assert.throws(() => resolveAttachments(root, Array(9).fill({ id: data.id })), /invalid_attachments/);
  fs.writeFileSync(data.path, 'bad'); assert.throws(() => resolveAttachments(root, [{ id: data.id }]), /integrity/);
});

test('attachment metadata is bounded and image kind derives from bytes', t => {
  const root = fixture(t); const data = store(root, Buffer.from('ordinary file'), 'list.txt', { kind: 'image', mimeType: 'image/png' });
  assert.equal(resolveAttachments(root, [data.id])[0].kind, 'file');
  fs.writeFileSync(path.join(data.directory, 'attachment.json'), ' '.repeat(100 * 1024));
  assert.throws(() => resolveAttachments(root, [data.id]), /metadata/);
  const img = image(root); assert.equal(img.mimeType, 'image/png'); assert.equal(img.kind, 'image');
});

test('attachment files and totals have separate enforced byte limits', t => {
  const root = fixture(t);
  const big = store(root, Buffer.alloc(MAX_ATTACHMENT_BYTES + 1));
  assert.throws(() => resolveAttachments(root, [big.id]), /size_limit/);
  const entries = [0, 1, 2].map(value => store(root, Buffer.alloc(15 * 1024 * 1024, value)).id);
  assert.throws(() => resolveAttachments(root, entries), /attachments_size_limit/);
});

test('attachment directory junctions cannot point outside private history', t => {
  const root = fixture(t); const outside = fixture(t); const data = store(outside, Buffer.from('outside'));
  fs.mkdirSync(path.join(root, 'attachments'));
  fs.symlinkSync(data.directory, path.join(root, 'attachments', data.id), 'junction');
  assert.throws(() => resolveAttachments(root, [data.id]), /invalid_attachment_path/);
});

test('host validates attachments before reserving turn and supports attachment-only messages', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'panoone-attachments-')); const data = store(root, Buffer.from('selected list'));
  const sends = []; const host = new AgentHost({ directory: root, mcp, discovery: async () => [candidate], adapterFactory: async () => ({ send: async input => sends.push(input), close: async () => {} }) });
  t.after(async () => { await host.close(); fs.rmSync(root, { recursive: true, force: true }); }); const session = await host.request({ action: 'create', agentId: 'codex' });
  await assert.rejects(host.request({ action: 'send', sessionId: session.id, text: '', attachments: [{ id: '../bad' }] }), /invalid_attachment/);
  assert.equal(session.busy, false); assert.equal(session.messages.length, 0);
  await host.request({ action: 'send', sessionId: session.id, text: '', attachments: [{ id: data.id, path: 'spoof' }] });
  await tick(); assert.equal(sends.length, 1); assert.equal(sends[0].attachments[0].path, data.path);
  assert.equal(session.messages[0].text, ''); assert.equal(session.messages[0].attachments[0].id, data.id); assert.equal(session.messages[0].attachments[0].path, undefined);
});

test('Codex receives a real localImage block and ordinary file paths', async t => {
  const root = fixture(t); const img = image(root);
  const wire = transport((message, child) => {
    if (message.method === 'initialize') child.reply({ id: message.id, result: {} });
    if (message.method === 'thread/start') child.reply({ id: message.id, result: { thread: { id: 'thread' } } });
    if (message.method === 'turn/start') child.reply({ id: message.id, result: { turn: { id: 'turn' } } });
  });
  const adapter = await createCodex({ candidate, mcp, spawn: wire.spawn, emit() {} }); t.after(() => adapter.close());
  await adapter.send({ text: '看截图', attachments: [img] });
  const input = wire.messages.find(message => message.method === 'turn/start').params.input;
  assert.deepEqual(input[1], { type: 'localImage', path: img.path }); assert.ok(input[0].text.includes(img.path));
});

test('Claude sends native base64 image blocks and explicitly falls back above 5 MiB', async t => {
  const root = fixture(t); const img = image(root); const oversized = image(root, 5 * 1024 * 1024 + 1); const events = [];
  const wire = transport((message, child) => { if (message.type === 'control_request') child.reply({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } }); });
  const adapter = await createClaude({ candidate, mcp, spawn: wire.spawn, emit: event => events.push(event) }); t.after(() => adapter.close());
  await adapter.send({ text: '截图', attachments: [img, oversized] });
  const content = wire.messages.find(message => message.type === 'user').message.content;
  assert.equal(content.length, 2); assert.deepEqual(content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } });
  assert.ok(content[0].text.includes(oversized.path)); assert.ok(events.some(event => event.status === 'attachment_path_only'));
});

for (const imageSupport of [true, false]) test(`OpenCode respects advertised image capability (${imageSupport})`, async t => {
  const root = fixture(t); const img = image(root); const events = [];
  const wire = transport((message, child) => {
    if (message.method === 'initialize') child.reply({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: imageSupport } } } });
    if (message.method === 'session/new') child.reply({ id: message.id, result: { sessionId: 'session' } });
    if (message.method === 'session/prompt') child.reply({ id: message.id, result: { stopReason: 'end_turn' } });
  });
  const adapter = await createOpenCode({ candidate, cwd: root, mcp, spawn: wire.spawn, emit: event => events.push(event) }); t.after(() => adapter.close());
  await adapter.send({ text: '截图', attachments: [img] });
  const prompt = wire.messages.find(message => message.method === 'session/prompt').params.prompt;
  assert.equal(prompt.length, imageSupport ? 2 : 1);
  if (imageSupport) assert.deepEqual(prompt[1], { type: 'image', mimeType: 'image/png', data: png.toString('base64') });
  assert.equal(events.some(event => event.status === 'attachment_path_only'), !imageSupport);
});

test('DSH path-only attachment transport is explicit and preserves literal paths', async t => {
  const root = fixture(t); const img = image(root); const events = [];
  const wire = transport((_message, child) => { child.reply({ type: 'final', text: '已读取', reason: { kind: 'completed' } }); child.emit('close', 0); }, false);
  const adapter = await createDsh({ candidate, cwd: root, mcp, spawn: wire.spawn, emit: event => events.push(event) }); t.after(() => adapter.close());
  await adapter.send({ text: '截图', attachments: [img] });
  assert.ok(wire.messages[0].includes(img.path)); assert.ok(wire.messages[0].includes('截图.png')); assert.ok(events.some(event => event.status === 'attachment_path_only'));
});
