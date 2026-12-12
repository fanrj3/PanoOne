import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AgentHost } from './host.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(context, adapterFactory) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'panoone-close-host-'));
  const host = new AgentHost({ directory, mcp: {}, discovery: async () => [{ id: 'codex', available: true }], adapterFactory });
  context.after(async () => { await host.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { host, directory };
}

test('closing saves the partial reply and queued prompt before waiting for adapter teardown', async context => {
  let release;
  const stopped = new Promise(resolve => { release = resolve; });
  const { host, directory } = fixture(context, async options => ({
    async send() { options.emit({ type: 'text', text: '已得到的部分结果' }); },
    async close() { await stopped; },
  }));
  const session = await host.request({ action: 'create', agentId: 'codex' });
  await host.request({ action: 'send', sessionId: session.id, text: '下载研究区域' });
  for (let i = 0; i < 20 && !host.adapters.size; i++) await tick();
  await host.request({ action: 'send', sessionId: session.id, text: '补充的范围', queueIfBusy: true });
  const closing = host.close();
  const saved = JSON.parse(fs.readFileSync(path.join(directory, session.id + '.json'), 'utf8'));
  assert.equal(saved.busy, false);
  assert.equal(saved.status, 'cancelled');
  assert.equal(saved.messages.at(-1).status, 'cancelled');
  assert.equal(saved.messages.at(-1).text, '已得到的部分结果');
  assert.equal(saved.queuedMessages[0].text, '补充的范围');
  assert.equal(saved.queuePaused, true);
  await assert.rejects(host.request({ action: 'send', sessionId: session.id, text: 'cannot append after saving' }), /agent_app_closing/);
  assert.equal(host.close(), closing, 'simultaneous close requests share one save');
  release();
  await closing;
});

test('a real save failure rejects close without stopping adapters, and explicit retry saves history', async context => {
  let closed = 0;
  const { host, directory } = fixture(context, async () => ({ async send() {}, async close() { closed++; } }));
  const session = await host.request({ action: 'create', agentId: 'codex' });
  await host.request({ action: 'send', sessionId: session.id, text: '保持原始请求' });
  for (let i = 0; i < 20 && !host.adapters.size; i++) await tick();
  const blockedTemporary = path.join(directory, session.id + '.json.tmp');
  fs.mkdirSync(blockedTemporary);
  await assert.rejects(host.close(), error => ['EISDIR', 'EACCES', 'EPERM'].includes(error.code));
  assert.equal(closed, 0, 'history is saved before terminating any CLI');
  fs.rmdirSync(blockedTemporary);
  await host.close();
  assert.equal(closed, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(directory, session.id + '.json'), 'utf8'));
  assert.equal(saved.messages[0].text, '保持原始请求');
  assert.equal(saved.busy, false);
});

test('an adapter that finishes initialization after close cannot send or mutate the saved turn', async context => {
  let release, sendCount = 0, closeCount = 0;
  const initialized = new Promise(resolve => { release = resolve; });
  const { host, directory } = fixture(context, async () => {
    await initialized;
    return { async send() { sendCount++; }, async close() { closeCount++; } };
  });
  const session = await host.request({ action: 'create', agentId: 'codex' });
  await host.request({ action: 'send', sessionId: session.id, text: 'connecting request' });
  await tick();
  await host.close();
  const before = fs.readFileSync(path.join(directory, session.id + '.json'), 'utf8');
  release();
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(sendCount, 0);
  assert.equal(closeCount, 1);
  assert.equal(fs.readFileSync(path.join(directory, session.id + '.json'), 'utf8'), before);
});

test('private stdio shutdown acknowledges only after normal history save and exits without a model', async context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'panoone-close-stdio-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const child = spawn(process.execPath, [fileURLToPath(new URL('./host.mjs', import.meta.url))], {
    env: { ...process.env, PANOON_AGENT_HISTORY_DIR: directory }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  context.after(() => { if (child.exitCode === null) child.kill(); });
  let output = '', errors = '';
  child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { errors += chunk; });
  const completed = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  child.stdin.write(JSON.stringify({ id: 42, request: { action: 'shutdown' } }) + '\n');
  assert.equal(await completed, 0, errors);
  assert.deepEqual(JSON.parse(output), { id: 42, result: { saved: true } });
  assert.equal(errors, '');
});
