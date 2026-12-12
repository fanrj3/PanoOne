import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { build } from 'esbuild';

// Bundle both exports together, so imports of the store resolve to one module.
// Every test supplies its own store; no app state, service, or Agent is started.
const bundle = await build({
  stdin: {
    contents: "export { syncAgentFollowedTasks } from './src/lib/agentFollowedTask'; export { createFollowedTaskStore } from './src/lib/followedTasks';",
    resolveDir: path.resolve('.'),
    sourcefile: 'agent-followed-task-sync-test-entry.ts',
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
});
const { syncAgentFollowedTasks: sync, createFollowedTaskStore } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const service = 'http://127.0.0.1:18787';
const jobId = 'dist_download_one';
const storeId = (url = service, job = jobId) => `agent:${url}/${job}`;
const snapshot = (extra = {}) => ({
  total: 100, completed: 12, failed: 2, cancelled: 0, skippedExisting: 3,
  percent: 14, outputDir: 'D:\\Research\\downloaded-images', name: '街景下载', ...extra,
});
const tool = (extra = {}, data = {}) => {
  const output = { jobId, state: 'running', serviceUrl: service, ...snapshot(), ...data };
  return {
    id: 'download-tool', name: 'panoone.panoon_download', input: {},
    output: { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output },
    status: 'completed', createdAt: 100, completedAt: 120, userMessageId: 'user-one', turnId: 'turn-one', ...extra,
  };
};
const report = (extra = {}, progress = {}) => ({
  id: storeId(), serviceUrl: service, jobId, jobState: 'cancelled', state: 'reported',
  snapshot: snapshot({ cancelled: 86, percent: 100, ...progress }), updatedAt: 300, ...extra,
});
const session = (extra = {}) => ({
  id: 'session-one', agentId: 'codex', title: '下载街景', cwd: 'D:\\Research',
  messages: [], tools: [], completionReports: [], permissions: [], busy: false,
  createdAt: 1, updatedAt: 400, ...extra,
});

test('a completed trusted MCP download automatically registers without rendering or clicking a tool card', () => {
  const store = createFollowedTaskStore();
  sync(session({ tools: [tool()] }), store);
  const [task] = store.getSnapshot();
  assert.equal(store.getSnapshot().length, 1);
  assert.equal(task.id, storeId());
  assert.equal(task.jobId, jobId);
  assert.equal(task.source, 'agent');
  assert.equal(task.serverUrl, service);
  assert.equal(task.outputDir, snapshot().outputDir);
  assert.equal(task.state, 'running');
  assert.equal(task.completed, 14);
  assert.equal(task.success, 9);
});

test('streaming synchronization never reads irrelevant shell or unknown-namespace outputs', () => {
  let outputReads = 0;
  const irrelevant = [
    { id: 'shell', name: 'shell_command', status: 'completed' },
    { id: 'remote', name: 'mcp__unrelated__panoon_download', status: 'completed' },
    { id: 'incomplete', name: 'panoone.panoon_download', status: 'running' },
  ].map(value => ({ ...value, createdAt: 50, userMessageId: 'user-one', get output() { outputReads++; throw Error('irrelevant output read'); } }));
  const health = { id: 'health', name: 'panoone.panoon_status', status: 'completed', createdAt: 10, userMessageId: 'user-one', output: { health: { ok: true }, serviceUrl: service } };
  const download = tool();
  delete download.output.structuredContent.serviceUrl;
  download.output.content[0].text = JSON.stringify(download.output.structuredContent);
  const history = session({ tools: [health, ...irrelevant, download] });
  const store = createFollowedTaskStore();
  for (let update = 0; update < 12; update++) sync(history, store);
  assert.equal(outputReads, 0);
  assert.equal(store.getSnapshot()[0].serverUrl, service);
});

test('candidate prefilter retains both completion spellings and exact generated PanoOne namespaces', () => {
  for (const status of ['complete', 'completed']) for (const name of [
    'panoon_download', 'panoone.panoon_download', 'panoone/panoon_download', 'panoone:panoon_download',
    'mcp__panoone__panoon_download', 'mcp__panoone-chat-1234abcd__panoon_download',
    'mcp__panoone-chat-123456789abcdef0123__panoon_download',
    'panoone-chat-123456789abcdef0123.panoon_download',
  ]) {
    const store = createFollowedTaskStore();
    sync(session({ tools: [tool({ name, status })] }), store);
    assert.equal(store.getSnapshot().length, 1, status + ':' + name);
  }
  for (const name of ['mcp__other__panoon_download', 'mcp__panoone-chat-1234567__panoon_download', 'mcp__panoone-chat-123456789abcdef01234__panoon_download', 'prefix.panoone.panoon_download']) {
    const store = createFollowedTaskStore();
    sync(session({ tools: [tool({ name })] }), store);
    assert.equal(store.getSnapshot().length, 0, name);
  }
});

test('a newer validated terminal report wins over an older running tool and includes cancelled work in processed totals', () => {
  const store = createFollowedTaskStore();
  sync(session({ tools: [tool()], completionReports: [report()] }), store);
  const [task] = store.getSnapshot();
  assert.equal(task.state, 'cancelled');
  assert.equal(task.total, 100);
  assert.equal(task.completed, 100);
  assert.equal(task.success, 9);
  assert.equal(task.failed, 2);
  assert.equal(task.percent, 100);
});

test('summary sessions with empty tools restore saved reports, independent of report delivery state', () => {
  for (const state of ['ready', 'reporting', 'reported', 'failed']) {
    const store = createFollowedTaskStore();
    sync(session({ loaded: false, tools: [], completionReports: [report({ state })] }), store);
    assert.equal(store.getSnapshot().length, 1, state);
    assert.equal(store.getSnapshot()[0].state, 'cancelled', state);
  }
  const store = createFollowedTaskStore();
  sync(session({ loaded: false, completionReports: [report({ state: 'watching', jobState: 'running' }, { cancelled: 0, percent: 14 })] }), store);
  assert.equal(store.getSnapshot()[0].state, 'running');
});

test('the same raw job on two services remains two independently scoped tasks', () => {
  const secondService = 'http://127.0.0.1:18788';
  const store = createFollowedTaskStore();
  sync([
    session({ tools: [tool()] }),
    session({ id: 'session-two', tools: [tool({ id: 'second-tool' }, { serviceUrl: secondService })] }),
  ], store);
  assert.deepEqual(new Set(store.getSnapshot().map(task => task.id)), new Set([storeId(), storeId(secondService)]));
  assert.equal(store.getSnapshot().every(task => task.jobId === jobId), true);
});

test('duplicate synchronization does not notify subscribers or persistence callbacks', () => {
  let changes = 0;
  let notifications = 0;
  const store = createFollowedTaskStore([], () => changes++);
  const unsubscribe = store.subscribe(() => notifications++);
  const history = session({ tools: [tool()] });
  sync(history, store);
  assert.equal(changes, 1);
  assert.equal(notifications, 1);
  const before = store.getSnapshot();
  sync(history, store);
  sync([structuredClone(history)], store);
  assert.equal(store.getSnapshot(), before);
  assert.equal(changes, 1);
  assert.equal(notifications, 1);
  unsubscribe();
});

test('stale tool and report history cannot replace a newer terminal polling result', () => {
  const store = createFollowedTaskStore();
  const history = session({ tools: [tool()] });
  sync(history, store);
  store.updateProgress(storeId(), { state: 'completed', total: 100, completed: 100, success: 97, failed: 0, percent: 100 }, 1000);
  const before = store.getSnapshot();
  sync(history, store);
  sync(session({ completionReports: [report({ state: 'watching', jobState: 'running' }, { cancelled: 0, percent: 14 })] }), store);
  assert.equal(store.getSnapshot(), before);
  assert.equal(store.getSnapshot()[0].state, 'completed');
  assert.equal(store.getSnapshot()[0].completed, 100);
});

test('stale saved running snapshots cannot undo a newer pending cancellation', () => {
  const store = createFollowedTaskStore();
  const history = session({ tools: [tool()] });
  sync(history, store);
  store.updateProgress(storeId(), { state: 'cancelling' }, 1000);
  const before = store.getSnapshot();
  sync(history, store);
  sync(session({ completionReports: [report({ state: 'watching', jobState: 'running' }, { cancelled: 0, percent: 14 })] }), store);
  assert.equal(store.getSnapshot(), before);
  assert.equal(store.getSnapshot()[0].state, 'cancelling');
});

test('tool and session order do not let an older running observation overwrite a terminal report', () => {
  const running = session({ tools: [tool()], updatedAt: 200 });
  const finished = session({ id: 'session-finished', completionReports: [report()], updatedAt: 400 });
  for (const histories of [[finished, running], [running, finished]]) {
    const store = createFollowedTaskStore();
    sync(histories, store);
    assert.equal(store.getSnapshot().length, 1);
    assert.equal(store.getSnapshot()[0].state, 'cancelled');
  }
});

test('malformed and remote completion reports never register an Activity task', () => {
  const bad = [
    report({ serviceUrl: 'http://remote.example:18787', id: 'agent:http://remote.example:18787/' + jobId }),
    report({ serviceUrl: 'https://127.0.0.1:18787', id: 'agent:https://127.0.0.1:18787/' + jobId }),
    report({ serviceUrl: 'http://user:secret@localhost:18787', id: 'agent:http://user:secret@localhost:18787/' + jobId }),
    report({ serviceUrl: service + '/path', id: `agent:${service}/path/${jobId}` }),
    report({ id: storeId(service, 'different-job') }),
    report({ jobId: '../escape', id: `agent:${service}/../escape` }),
    report({ state: 'imagined' }),
    report({ jobState: 'imagined' }),
    report({ state: 'watching' }),
    report({ state: 'reported', jobState: 'running' }),
    report({ snapshot: undefined }),
    report({}, { completed: -1 }),
    report({}, { completed: 101, cancelled: 0 }),
    report({}, { cancelled: 87 }),
    report({}, { skippedExisting: 13 }),
    report({}, { failed: '2' }),
    report({}, { percent: 101 }),
    report({}, { outputDir: '' }),
  ];
  for (const candidate of bad) {
    const store = createFollowedTaskStore();
    sync(session({ completionReports: [candidate] }), store);
    assert.equal(store.getSnapshot().length, 0, JSON.stringify(candidate));
  }
});

test('failed, running, opaque, remote and unknown tool results are not auto-followed', () => {
  const candidates = [
    tool({ status: 'failed' }), tool({ status: 'running' }),
    tool({ output: 'finished ' + JSON.stringify({ jobId, ...snapshot() }) }),
    tool({ name: 'mcp__unrelated__panoon_download' }),
    tool({}, { serviceUrl: 'http://remote.example:18787' }),
    tool({ output: { isError: true, structuredContent: { jobId, ...snapshot(), state: 'running', serviceUrl: service } } }),
  ];
  for (const candidate of candidates) {
    const store = createFollowedTaskStore();
    sync(session({ tools: [candidate] }), store);
    assert.equal(store.getSnapshot().length, 0, candidate.name + ':' + candidate.status);
  }
});

test('synchronization preserves existing remote follows and does not remove them on an empty summary', () => {
  const remote = {
    id: 'remote-existing', name: 'Remote Worker download', serverUrl: 'http://controller.example:8787',
    pairingCode: 'saved-pairing-code', state: 'running', total: 20, completed: 5, success: 5,
    failed: 0, percent: 25, outputDir: '/nas/study', startedAtMillis: 1, updatedAtMillis: 2,
  };
  const store = createFollowedTaskStore([remote]);
  sync(session({ tools: [tool()] }), store);
  assert.equal(store.getSnapshot().find(task => task.id === remote.id), remote);
  assert.equal(store.getSnapshot().length, 2);
  sync([], store);
  assert.equal(store.getSnapshot().find(task => task.id === remote.id), remote);
  assert.equal(store.getSnapshot().length, 2);
});
