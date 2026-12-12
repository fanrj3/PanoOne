import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { AgentHost, bundledMcpEnvironment } from './host.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(predicate) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await tick(); }
  assert.fail('Expected asynchronous host operation did not finish.');
}
function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'panoone-host-test-'));
  const directory = path.join(root, '私有会话');
  const candidate = { id: 'codex', name: 'Codex', installed: true, available: true, executable: 'C:\\Agent 中文\\codex.exe', args: [], source: 'C:\\Agent 中文\\codex.exe', version: '1.0' };
  const mcp = { command: 'C:\\PanoOne 中文\\panoon.exe', args: ['mcp'], env: { PANOON_SERVICE_URL: 'http://127.0.0.1:8787' } };
  const calls = [];
  const instances = [];
  const extraHosts = [];
  const adapterFactory = async (options) => {
    const instance = {
      options, sends: [], responses: [], cancels: 0, closes: 0,
      async send(input) { this.sends.push(input); },
      async respond(input) { this.responses.push(input); },
      async cancel() { this.cancels++; },
      async close() { this.closes++; },
    };
    instances.push(instance);
    return instance;
  };
  const config = { directory, mcp, discovery: async () => [candidate], adapterFactory, emit: (event) => calls.push(event), ...overrides };
  const host = new AgentHost(config);
  t.after(async () => {
    await Promise.allSettled(extraHosts.map((item) => item.close()));
    await host.close();
    const resolved = path.resolve(root);
    assert.ok(path.basename(resolved).startsWith('panoone-host-test-'));
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  return { host, root, directory, candidate, mcp, instances, calls, config, extraHosts };
}
async function create(host, extra = {}) { return host.request({ action: 'create', agentId: 'codex', ...extra }); }
async function send(host, session, text = '下载研究区街景') { return host.request({ action: 'send', sessionId: session.id, text }); }

test('bundled MCP preserves app-owned state locations across client environment filtering without forwarding identities or credentials', () => {
  const required = {
    PANOON_SERVICE_URL: 'http://127.0.0.1:17887',
    PANOON_DIAGNOSTICS_DIR: 'C:\\App 中文\\diagnostics',
    PANOON_RUNTIME_STATE_DIR: 'C:\\App 中文\\runtime',
    PANOON_AREA_JOB_STATE_FILE: 'C:\\App 中文\\area.json',
    PANOON_DISTRIBUTED_STATE_FILE: 'C:\\App 中文\\distributed.json',
    PANOONE_KERNEL_DIR: 'C:\\App 中文\\kernel',
    LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
    XDG_STATE_HOME: '/home/me/.local/state',
    TEMP:'C:\\App 中文\\temp', TMP: 'C:\\App 中文\\temp',
  };
  const env = bundledMcpEnvironment({ ...required, PANOON_LOG_PROCESS_ID: 'parent-process', CODEX_HOME: 'private-client-home', OPENAI_API_KEY: 'private-test-value', PANOON_PAIRING_CODE: 'private-test-code' });
  assert.deepEqual(env, required);
  assert.deepEqual(bundledMcpEnvironment({}), { PANOON_SERVICE_URL: 'http://127.0.0.1:8787' });
});

test('discovery exposes display metadata and UI cannot inject an executable or bundled MCP', async (t) => {
  const f = fixture(t);
  const candidates = await f.host.request({ action: 'discover' });
  assert.equal(candidates[0].path, f.candidate.source);
  assert.equal(candidates[0].executable, undefined);
  const session = await create(f.host, { executable: 'malicious.exe', args: ['--evil'], mcp: { command: 'evil.exe' } });
  await send(f.host, session);
  await until(() => f.instances[0]?.sends.length);
  assert.equal(f.instances[0].options.candidate.executable, f.candidate.executable);
  assert.deepEqual(f.instances[0].options.mcp, f.mcp);
  assert.ok(!Object.hasOwn(session, 'executable'));
});

test('host rejects unavailable agents and overlapping or empty sends', async (t) => {
  const f = fixture(t);
  await assert.rejects(create(f.host, { agentId: 'unknown', executable: 'evil.exe' }), /agent_unavailable/);
  const session = await create(f.host);
  await assert.rejects(send(f.host, session, ' '), /invalid_prompt_length/);
  await send(f.host, session);
  await assert.rejects(send(f.host, session, 'second'), /turn_in_progress/);
  await until(() => f.instances[0]?.sends.length);
  f.instances[0].options.emit({ type: 'text_delta', text: '正在下载' });
  f.instances[0].options.emit({ type: 'done', status: 'complete' });
  assert.equal(session.messages.at(-1).text, '正在下载');
  assert.equal(session.busy, false);
});

test('each verified service endpoint supersedes an already discovered host without persisting transport data', async (t) => {
  const f = fixture(t);
  await f.host.request({ action: 'discover' });
  await f.host.request({ action: 'list' });
  const session = await create(f.host);
  const endpoint = 'http://127.0.0.1:18799';
  await f.host.request({ action: 'send', sessionId: session.id, text: 'status', _serviceUrl: endpoint });
  await until(() => f.instances[0]?.sends.length);
  assert.equal(f.instances[0].options.mcp.env.PANOON_SERVICE_URL, endpoint);
  assert.equal(f.instances[0].options.mcp.env.PANOON_SERVICE_PINNED, '1');
  assert.equal(f.instances[0].options.sessionKey, session.id);
  f.instances[0].options.emit({ type: 'done', status: 'complete' });
  const saved = fs.readFileSync(path.join(f.directory, `${session.id}.json`), 'utf8');
  assert.ok(!saved.includes('_serviceUrl'));
  assert.ok(!saved.includes('serviceUrl'));
  assert.ok(!saved.includes(endpoint));
  assert.ok(!JSON.stringify(session.messages).includes(endpoint));
  assert.equal(f.mcp.env.PANOON_SERVICE_URL, 'http://127.0.0.1:8787');
});

test('endpoint changes retain native context and legacy namespace while reserving one send during slow teardown', async (t) => {
  const f = fixture(t);
  const session = await create(f.host);
  await f.host.request({ action: 'send', sessionId: session.id, text: 'first', _serviceUrl: 'http://127.0.0.1:18798' });
  await until(() => f.instances[0]?.sends.length);
  const old = f.instances[0];
  old.options.emit({ type: 'session', sessionId: 'precise-native-history' });
  old.options.emit({ type: 'tool', id: 'status', name: 'mcp__panoone-chat-eee8be1c__panoon_status', status: 'complete' });
  old.options.emit({ type: 'done', status: 'complete' });
  let release;
  old.close = () => { old.closes++; return new Promise(resolve => { release = resolve; }); };
  const count = session.messages.length;
  const outcomes = await Promise.allSettled([
    f.host.request({ action: 'send', sessionId: session.id, text: 'continue', _serviceUrl: 'http://127.0.0.1:18799' }),
    f.host.request({ action: 'send', sessionId: session.id, text: 'duplicate', _serviceUrl: 'http://127.0.0.1:18799' }),
  ]);
  assert.equal(outcomes[0].status, 'fulfilled');
  assert.equal(outcomes[1].status, 'rejected');
  assert.match(outcomes[1].reason.message, /turn_in_progress/);
  assert.equal(session.messages.length, count + 2);
  assert.equal(old.closes, 1);
  await until(() => f.instances[1]?.sends.length);
  const current = f.instances[1];
  assert.equal(current.options.sessionId, 'precise-native-history');
  assert.equal(current.sends[0].sessionId, 'precise-native-history');
  assert.equal(current.options.sessionKey, session.id);
  assert.equal(current.options.mcpServerName, 'panoone-chat-eee8be1c');
  assert.equal(current.options.mcp.env.PANOON_SERVICE_URL, 'http://127.0.0.1:18799');
  old.options.emit({ type: 'text_delta', text: 'OLD CONNECTION OUTPUT' });
  old.options.emit({ type: 'done', status: 'cancelled' });
  assert.equal(session.busy, true);
  assert.equal(session.messages.at(-1).text, '');
  release();
  current.options.emit({ type: 'done', status: 'complete' });
  await f.host.request({ action: 'send', sessionId: session.id, text: 'same endpoint', _serviceUrl: 'http://127.0.0.1:18799' });
  await until(() => current.sends.length === 2);
  assert.equal(f.instances.length, 2, 'a healthy adapter with the same endpoint stays connected');
});

test('invalid service endpoints cannot append a message or start an agent', async (t) => {
  const f = fixture(t);
  const session = await create(f.host);
  for (const endpoint of ['https://127.0.0.1:8787', 'http://example.com:8787', 'http://127.0.0.1:8787/path', 'http://user:pass@127.0.0.1:8787', 'http://127.0.0.1:80', 'invalid']) {
    await assert.rejects(f.host.request({ action: 'send', sessionId: session.id, text: 'do not append', _serviceUrl: endpoint }));
    assert.equal(session.messages.length, 0);
    assert.equal(session.busy, false);
  }
  assert.equal(f.instances.length, 0);
});

test('persistent conversations resume their precise native session and recover interrupted or corrupt history', async (t) => {
  const f = fixture(t);
  const session = await create(f.host);
  await send(f.host, session);
  await until(() => f.instances[0]?.sends.length);
  f.instances[0].options.emit({ type: 'session', sessionId: 'native-123' });
  f.instances[0].options.emit({ type: 'text_delta', text: 'partial' });
  f.host.save(session);
  fs.writeFileSync(path.join(f.directory, '11111111-1111-1111-1111-111111111111.json'), '{damaged');
  const restored = new AgentHost(f.config);
  f.extraHosts.push(restored);
  const list = await restored.request({ action: 'list' });
  assert.equal(list.sessions.length, 1);
  assert.equal(list.sessions[0].loaded, false);
  const previous = await restored.request({ action: 'get', sessionId: list.sessions[0].id });
  assert.equal(previous.busy, false);
  assert.equal(previous.error, 'interrupted');
  assert.equal(previous.messages.at(-1).status, 'error');
  assert.deepEqual(previous.permissions, []);
  await send(restored, previous, '继续');
  await until(() => f.instances.length === 2 && f.instances[1].sends.length);
  assert.equal(f.instances[1].options.sessionId, 'native-123');
  assert.equal(f.instances[1].sends[0].sessionId, 'native-123');
  assert.equal(f.instances[1].sends[0].text, '继续');
});

test('permission decisions are scoped to an active request and resolved notifications remove stale prompts', async (t) => {
  const f = fixture(t);
  const session = await create(f.host);
  await send(f.host, session);
  await until(() => f.instances[0]?.sends.length);
  const instance = f.instances[0];
  instance.options.emit({ type: 'permission', requestId: 'permit-1', title: '允许下载？' });
  await assert.rejects(f.host.request({ action: 'respond', sessionId: session.id, requestId: 'other', approved: true }), /permission_not_found/);
  await f.host.request({ action: 'respond', sessionId: session.id, requestId: 'permit-1', approved: true });
  assert.equal(instance.responses[0].approved, true);
  assert.deepEqual(session.permissions, []);
  instance.options.emit({ type: 'permission', requestId: 'permit-2', title: '允许？' });
  instance.options.emit({ type: 'status', status: 'permission_resolved', requestId: 'permit-2' });
  assert.deepEqual(session.permissions, []);
});

test('cancel during adapter startup cannot start the delayed user turn', async (t) => {
  let release;
  let instance;
  const f = fixture(t, { adapterFactory: (options) => new Promise((resolve) => {
    instance = { options, sends: [], closes: 0, async send(input) { this.sends.push(input); }, async cancel() {}, async close() { this.closes++; } };
    release = () => resolve(instance);
  }) });
  const session = await create(f.host);
  await send(f.host, session);
  await until(() => release);
  await f.host.request({ action: 'cancel', sessionId: session.id });
  release();
  await tick(); await tick();
  assert.equal(instance.sends.length, 0);
  assert.equal(session.busy, false);
});

test('cancelled adapter cannot deliver late deltas, permissions or completion into a new turn', async (t) => {
  const f = fixture(t);
  const session = await create(f.host);
  await send(f.host, session);
  await until(() => f.instances[0]?.sends.length);
  const old = f.instances[0];
  await f.host.request({ action: 'cancel', sessionId: session.id });
  await send(f.host, session, 'new request');
  await tick(); await tick();
  old.options.emit({ type: 'text_delta', text: 'LATE OLD TEXT' });
  old.options.emit({ type: 'permission', requestId: 'late', title: 'old' });
  old.options.emit({ type: 'done', status: 'complete' });
  assert.equal(session.messages.at(-1).text, '');
  assert.deepEqual(session.permissions, []);
  assert.equal(session.busy, true);
});

test('two immediate cancels do not wait for an unresponsive old protocol or stop the next turn', async (t) => {
  const instances = [];
  let releaseOld;
  const f = fixture(t, { adapterFactory: async (options) => {
    let release;
    const cancelled = new Promise((resolve) => { release = resolve; });
    const instance = { options, sends: [], cancels: 0, closes: 0,
      async send(input) { this.sends.push(input); },
      async cancel() { this.cancels++; await cancelled; },
      async close() { this.closes++; },
    };
    if (!instances.length) releaseOld = () => {
      options.emit({ type: 'text_delta', text: 'LATE CANCELLED OUTPUT' });
      options.emit({ type: 'done', status: 'cancelled' });
      release();
    };
    instances.push(instance); return instance;
  } });
  const session = await create(f.host);
  await send(f.host, session);
  await until(() => instances[0]?.sends.length);
  const firstCancel = f.host.request({ action: 'cancel', sessionId: session.id });
  const secondCancel = f.host.request({ action: 'cancel', sessionId: session.id });
  let timeout;
  try {
    await Promise.race([
      Promise.all([firstCancel, secondCancel]),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Cancellation waited for the stalled agent protocol.')), 1500); }),
    ]);
  } finally { clearTimeout(timeout); }
  assert.equal(session.busy, false);
  await send(f.host, session, 'new turn after two cancels');
  await until(() => instances.length === 2 && instances[1].sends.length);
  const replyId = session.replyId;
  releaseOld();
  await firstCancel; await secondCancel; await tick(); await tick();
  assert.equal(session.replyId, replyId);
  assert.equal(session.messages.at(-1).text, '');
  assert.equal(session.busy, true);
});

test('large conversation lists contain unloaded summaries and load only the selected history', async (t) => {
  const f = fixture(t);
  const marker = 'PRIVATE-HISTORY-MARKER-';
  const text = marker + 'x'.repeat(2 * 1024 * 1024);
  const sessions = [];
  for (let i = 0; i < 10; i++) {
    const session = await create(f.host);
    session.title = `Study area ${i}`;
    session.messages.push({ id: `message-${i}`, role: 'assistant', text, status: 'complete', createdAt: Date.now() });
    session.tools.push({ id: `tool-${i}`, name: 'panoon_status', output: marker, status: 'complete', createdAt: Date.now() });
    sessions.push(session);
  }
  const listing = await f.host.request({ action: 'list' });
  const serialized = JSON.stringify(listing);
  assert.equal(listing.sessions.length, sessions.length);
  assert.ok(listing.sessions.every((session) => session.loaded === false));
  assert.equal(serialized.includes(marker), false);
  assert.ok(Buffer.byteLength(serialized) < 1024 * 1024, 'List response must stay comfortably below the bridge frame limit.');
  const selected = await f.host.request({ action: 'get', sessionId: sessions[0].id });
  assert.equal(selected.messages[0].text, text);
  assert.equal(selected.tools[0].output, marker);
  await assert.rejects(f.host.request({ action: 'get', sessionId: 'not-a-session' }), /session_not_found/);
});

test('failed adapter send is closed and a retry creates a fresh adapter', async (t) => {
  const instances = [];
  const f = fixture(t, { adapterFactory: async (options) => {
    const instance = { options, closes: 0, async send() { throw new Error('connection_broken'); }, async close() { this.closes++; } };
    instances.push(instance); return instance;
  } });
  const session = await create(f.host);
  await send(f.host, session);
  await until(() => !session.busy);
  assert.equal(session.error, 'connection_broken');
  assert.equal(instances[0].closes, 1);
  await send(f.host, session, 'retry');
  await until(() => !session.busy && instances.length === 2);
  assert.equal(instances.length, 2);
});

test('adapter-emitted done(error) removes the broken connection before one immediate successful retry', async (t) => {
  const instances = [];
  const f = fixture(t, { adapterFactory: async (options) => {
    const first = instances.length === 0;
    const instance = { options, closes: 0,
      async send() {
        if (first) {
          options.emit({ type: 'error', message: 'transport_closed' });
          options.emit({ type: 'done', status: 'error' });
          throw new Error('transport_closed');
        }
        options.emit({ type: 'text_delta', id: 'retry-answer', text: 'Recovered on the first retry.' });
        options.emit({ type: 'done', status: 'complete' });
      },
      async close() {
        this.closes++;
        options.emit({ type: 'text_delta', text: 'LATE CLOSED TRANSPORT' });
        options.emit({ type: 'done', status: 'cancelled' });
      },
    };
    instances.push(instance); return instance;
  } });
  const session = await create(f.host);
  await send(f.host, session);
  await until(() => !session.busy);
  await send(f.host, session, 'retry exactly once');
  await until(() => !session.busy && instances.length === 2);
  assert.equal(instances[0].closes, 1);
  assert.equal(session.messages.at(-1).status, 'complete');
  assert.equal(session.messages.at(-1).text, 'Recovered on the first retry.');
  assert.equal(session.error, '');
});

test('completed turns clear transient adapter errors', async (t) => {
  const f = fixture(t, { adapterFactory: async (options) => ({
    async send() {
      options.emit({ type: 'error', message: 'recoverable_transport_error' });
      options.emit({ type: 'text_delta', text: '完成' });
      options.emit({ type: 'done', status: 'complete' });
    },
    async close() {},
  }) });
  const session = await create(f.host);
  await send(f.host, session, '继续');
  await until(() => !session.busy);
  assert.equal(session.messages.at(-1).status, 'complete');
  assert.equal(session.messages.at(-1).text, '完成');
  assert.equal(session.error, '');
});

test('spawn always disables shell, hides windows and strips structured diagnostic environment', async (t) => {
  let actual;
  const previous = process.env.PANOON_LOG_PATH;
  process.env.PANOON_LOG_PATH = 'private-diagnostic-path';
  t.after(() => { if (previous === undefined) delete process.env.PANOON_LOG_PATH; else process.env.PANOON_LOG_PATH = previous; });
  const f = fixture(t, {
    spawn(command, args, options) { actual = { command, args, options }; const child = new EventEmitter(); child.kill = () => child.emit('close'); return child; },
    adapterFactory: async (options) => {
      options.spawn(options.candidate.executable, ['literal 中文'], { shell: true, windowsHide: false });
      return { async send() {}, async close() {} };
    },
  });
  const session = await create(f.host);
  await send(f.host, session);
  await until(() => actual);
  assert.equal(actual.options.shell, false);
  assert.equal(actual.options.windowsHide, true);
  assert.equal(actual.options.env.PANOON_LOG_PATH, undefined);
  assert.equal(actual.args[0], 'literal 中文');
});

test('settings and history stay in the private host directory and reject unknown materials', async (t) => {
  const f = fixture(t);
  assert.equal((await f.host.request({ action: 'list' })).settings.material, 'pixel');
  const session = await create(f.host);
  await f.host.request({ action: 'settings', material: 'cirrus', directory: 'C:\\elsewhere' });
  await assert.rejects(f.host.request({ action: 'settings', material: 'invalid' }), /invalid_material/);
  assert.ok(fs.existsSync(path.join(f.directory, `${session.id}.json`)));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.directory, 'settings.json'))).material, 'cirrus');
  assert.deepEqual(fs.readdirSync(f.root), ['私有会话']);
  const restored = new AgentHost(f.config);
  f.extraHosts.push(restored);
  assert.equal((await restored.request({ action: 'list' })).settings.material, 'cirrus');
});

test('explicit existing Solid preference remains selected after the new Pixel default', async (t) => {
  const f = fixture(t);
  await f.host.request({ action: 'settings', material: 'solid' });
  const restored = new AgentHost(f.config);
  f.extraHosts.push(restored);
  assert.equal((await restored.request({ action: 'list' })).settings.material, 'solid');
});

test('ordered process records and tool calls bind to exact user turns without reusing client call IDs', async (t) => {
  const f = fixture(t); const session = await create(f.host);
  await send(f.host, session, '第一轮');
  await until(() => f.instances[0]?.sends.length);
  const emit = f.instances[0].options.emit;
  const firstUser = session.messages.find(message => message.role === 'user').id;
  emit({ type: 'process', kind: 'thinking', id: 'summary-1', text: '检查', source: 'codex.reasoning_summary', opaque: { private: 'never-forward' } });
  emit({ type: 'tool', id: 'call-1', name: 'panoon_status', status: 'running', input: {} });
  emit({ type: 'process', kind: 'thinking', id: 'summary-1', text: '服务', append: true, source: 'codex.reasoning_summary' });
  emit({ type: 'tool', id: 'call-1', status: 'completed', output: 'ready' });
  emit({ type: 'status', status: 'running', text: 'client status' });
  emit({ type: 'status', status: 'running', text: 'client status' });
  assert.deepEqual(session.processEvents.map(event => event.kind), ['thinking', 'tool', 'status']);
  assert.equal(session.processEvents[0].text, '检查服务');
  assert.ok(session.processEvents.every(event => event.userMessageId === firstUser));
  assert.equal(session.tools[0].userMessageId, firstUser);
  assert.equal(session.processEvents[1].toolId, session.tools[0].id);
  assert.equal(session.tools[0].name, 'panoon_status');
  assert.equal(session.processEvents[1].status, 'completed');
  assert.ok(!JSON.stringify(session.processEvents).includes('never-forward'));
  const oldToolId = session.tools[0].id;
  emit({ type: 'done', status: 'complete' });
  const count = session.processEvents.length;
  emit({ type: 'status', text: 'idle connection update' });
  assert.equal(session.processEvents.length, count, 'idle statuses cannot be appended to the last completed turn');
  await send(f.host, session, '第二轮');
  await until(() => f.instances[0]?.sends.length === 2);
  emit({ type: 'tool', id: 'call-1', name: 'panoon_jobs', status: 'running' });
  assert.equal(session.tools.length, 2);
  assert.notEqual(session.tools[1].id, oldToolId);
  assert.notEqual(session.tools[1].userMessageId, firstUser);
  assert.equal(session.processEvents.at(-1).userMessageId, session.messages.at(-2).id);
  emit({ type: 'done', status: 'complete' });
  const listing = await f.host.request({ action: 'list' });
  assert.deepEqual(listing.sessions[0].processEvents, []);
  assert.ok(!JSON.stringify(listing).includes('检查服务'));
});

test('process projection bounds individual text, event count and total storage and ignores late cancelled events', async (t) => {
  const f = fixture(t); const session = await create(f.host);
  await send(f.host, session);
  await until(() => f.instances[0]?.sends.length);
  const emit = f.instances[0].options.emit;
  for (let index = 0; index < 360; index++) emit({ type: 'process', kind: 'thinking', id: `summary-${index}`, text: `${index}:` + '研究'.repeat(9000), source: 'codex.reasoning_summary' });
  assert.ok(session.processEvents.length > 0 && session.processEvents.length <= 300);
  assert.ok(session.processEvents.every(event => event.text.length <= 8192));
  assert.ok(session.processEvents.every(event => event.truncated === true));
  assert.ok(Buffer.byteLength(JSON.stringify(session.processEvents)) <= 256 * 1024);
  assert.ok(session.processEvents.at(-1).id.endsWith('summary-359'));
  emit({ type: 'process', kind: 'thinking', id: 'summary-359', text: '完整的最终摘要', source: 'codex.reasoning_summary' });
  assert.equal(session.processEvents.at(-1).truncated, undefined, 'a complete replacement is no longer marked truncated');
  const records = JSON.stringify(session.processEvents);
  await f.host.request({ action: 'cancel', sessionId: session.id });
  emit({ type: 'process', kind: 'thinking', id: 'late', text: 'late cancelled event' });
  assert.equal(JSON.stringify(session.processEvents), records);
});

test('restored process records discard arbitrary objects and stay out of summary-only history', async (t) => {
  const f = fixture(t); const session = await create(f.host);
  session.processEvents = [{ id: 'old', kind: 'thinking', text: 'visible client record', createdAt: Date.now(), opaque: { content: 'private-payload' } }, { id: 'not-displayable', kind: 'raw_reasoning', text: 'private-payload' }];
  f.host.save(session);
  const restored = new AgentHost(f.config); f.extraHosts.push(restored);
  const loaded = await restored.request({ action: 'get', sessionId: session.id });
  assert.equal(loaded.processEvents.length, 1);
  assert.ok(!JSON.stringify(loaded.processEvents).includes('private-payload'));
  assert.equal(loaded.processEvents[0].userMessageId, undefined, 'legacy records are not assigned to an invented turn');
  const listing = await restored.request({ action: 'list' });
  assert.deepEqual(listing.sessions[0].processEvents, []);
});

test('reply process boundaries follow actual protocol order, deduplicate client activity and persist in one assistant message', async (t) => {
  const f = fixture(t); const session = await create(f.host);
  await send(f.host, session);
  await until(() => f.instances[0]?.sends.length);
  const emit = f.instances[0].options.emit;
  emit({ type: 'process', kind: 'thinking', id: 'initial', text: 'initial thought' });
  emit({ type: 'tool', id: 'initial-tool', name: 'panoon_status', status: 'running' });
  emit({ type: 'text_delta', id: 'intro', text: '已确认项目。' });
  assert.equal(session.messages.at(-1).processBreaks, undefined, 'work before the first answer belongs to the turn process row');
  emit({ type: 'process', kind: 'thinking', id: 's1:0', activityId: 's1', text: '检查', append: true });
  emit({ type: 'process', kind: 'thinking', id: 's1:0', activityId: 's1', text: '网络', append: true });
  emit({ type: 'process', kind: 'thinking', id: 's1:1', activityId: 's1', text: '同一思考的另一摘要段' });
  emit({ type: 'tool', id: 'status', name: 'panoon_status', status: 'running' });
  emit({ type: 'tool', id: 'status', status: 'completed', output: 'ready' });
  emit({ type: 'status', status: 'working', text: 'client status is not a thought' });
  emit({ type: 'text_delta', id: 'result', text: '网络可用。' });
  const reply = session.messages.at(-1);
  assert.deepEqual(reply.processBreaks, [{ offset: '已确认项目。'.length, thinkingCount: 1, toolCount: 1 }]);
  emit({ type: 'text_delta', id: 'result', text: '继续准备。' });
  assert.equal(reply.processBreaks.length, 1, 'text deltas never create activity counts');
  emit({ type: 'tool', id: 'status', status: 'completed', output: 'duplicate snapshot' });
  emit({ type: 'tool', id: 'download', name: 'panoon_download', status: 'running' });
  const secondOffset = reply.text.length;
  emit({ type: 'text_delta', id: 'result', text: '任务已创建。' });
  assert.deepEqual(reply.processBreaks.at(-1), { offset: secondOffset, thinkingCount: 0, toolCount: 1 });
  emit({ type: 'done', status: 'complete' });
  assert.equal(session.messages.filter(message => message.role === 'assistant').length, 1);
  const restored = new AgentHost(f.config); f.extraHosts.push(restored);
  const loaded = await restored.request({ action: 'get', sessionId: session.id });
  assert.deepEqual(loaded.messages.at(-1).processBreaks, reply.processBreaks);
  assert.equal(f.host.replyProcess.size, 0);
});

test('rewritten reply prefixes discard uncertain boundaries and legacy history receives no invented activity', async (t) => {
  const f = fixture(t); const session = await create(f.host);
  await send(f.host, session); await until(() => f.instances[0]?.sends.length);
  const emit = f.instances[0].options.emit;
  emit({ type: 'text', id: 'block', text: '先检查项目。' });
  emit({ type: 'tool', id: 'status', name: 'panoon_status', status: 'completed' });
  emit({ type: 'text', id: 'block', text: '先检查项目。然后继续。' });
  assert.equal(session.messages.at(-1).processBreaks.length, 1);
  emit({ type: 'text', id: 'block', text: '客户端替换了原文。' });
  assert.equal(session.messages.at(-1).processBreaks, undefined);
  emit({ type: 'done', status: 'complete' });
  const restored = new AgentHost(f.config); f.extraHosts.push(restored);
  const loaded = await restored.request({ action: 'get', sessionId: session.id });
  assert.equal(loaded.messages.at(-1).processBreaks, undefined);
});
