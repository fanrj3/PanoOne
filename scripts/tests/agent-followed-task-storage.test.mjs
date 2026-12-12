import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import test from 'node:test';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const options = { entryPoints: [path.resolve('src/lib/followedTasks.ts')], bundle: true, write: false, platform: 'node',
  define: { 'process.env.NODE_ENV': '"test"' } };
const [esm, cjs] = await Promise.all([build({ ...options, format: 'esm' }), build({ ...options, format: 'cjs', platform: 'browser' })]);
const { serializeAgentFollowedTasks: serialize, restoreAgentFollowedTasks: restore, createFollowedTaskStore, MAX_FOLLOWED_TASKS, MAX_ARCHIVED_FOLLOWED_TASKS } = await import(`data:text/javascript;base64,${Buffer.from(esm.outputFiles[0].text).toString('base64')}`);
const service = 'http://127.0.0.1:18787';
const task = (extra = {}) => ({
  id: `agent:${service}/job-one`, source: 'agent', jobId: 'job-one', serverUrl: service,
  name: '街景下载', pairingCode: '', state: 'running', total: 100, completed: 14,
  success: 9, failed: 2, percent: 14, outputDir: 'D:\\Research\\downloaded-images',
  startedAtMillis: 100, updatedAtMillis: 300, agentSnapshotAtMillis: 200,
  progressUpdatedAtMillis: 300, ...extra,
});
const document = tasks => JSON.stringify({ version: 1, tasks });

test('local Agent records round-trip with their service identity and freshness markers', () => {
  const original = task();
  const [restored] = restore(serialize([original]));
  assert.deepEqual(restored, { ...original, refreshFailed: true });
  assert.equal(restored.id, `agent:${restored.serverUrl}/${restored.jobId}`);
  assert.equal(restored.agentSnapshotAtMillis, 200);
  assert.equal(restored.progressUpdatedAtMillis, 300);
});

test('serialization excludes remote follows and clears pairing credentials from Agent entries', () => {
  const remote = task({ id: 'remote-job', source: undefined, serverUrl: 'http://controller.example:8787', pairingCode: 'REMOTE-PAIRING-SECRET' });
  const serialized = serialize([remote, task({ pairingCode: 'UNEXPECTED-AGENT-SECRET' })]);
  assert.equal(serialized.includes('REMOTE-PAIRING-SECRET'), false);
  assert.equal(serialized.includes('UNEXPECTED-AGENT-SECRET'), false);
  assert.equal(serialized.includes('controller.example'), false);
  const parsed = JSON.parse(serialized);
  assert.equal(parsed.tasks.length, 1);
  assert.equal(parsed.tasks[0].pairingCode, '');
  assert.equal(restore(serialized).length, 1);
});

test('restored active snapshots require a refresh and terminal snapshots retain their terminal state', () => {
  for (const state of ['queued', 'running', 'cancelling']) {
    const [restored] = restore(document([task({ state, refreshFailed: false })]));
    assert.equal(restored.state, state);
    assert.equal(restored.refreshFailed, true);
  }
  for (const state of ['completed', 'completed_with_errors', 'failed', 'cancelled', 'interrupted']) {
    const original = task({ state, completed: 100, success: 98, failed: 2, percent: 100 });
    const [restored] = restore(document([{ ...original, refreshFailed: true }]));
    assert.deepEqual(restored, original);
  }
});

test('the regular list retains twenty records and restoration deduplicates identities', () => {
  assert.equal(MAX_FOLLOWED_TASKS, 20);
  const many = Array.from({ length: 27 }, (_, index) => task({ id: `agent:${service}/job-${index}`, jobId: `job-${index}`, updatedAtMillis: 500 - index }));
  assert.equal(JSON.parse(serialize(many)).tasks.length, 20);
  assert.equal(restore(document(many)).length, 20);
  assert.equal(restore(document([task(), task(), task()])).length, 1);
});

test('cancelled tasks use their own history limit and keep the latest cancellation across restart', () => {
  const records = (prefix, count, state, since) => Array.from({ length: count }, (_, index) =>
    task({ id: `agent:${service}/${prefix}-${index}`, jobId: `${prefix}-${index}`, state, updatedAtMillis: since + index }));
  const followed = records('followed', MAX_FOLLOWED_TASKS, 'running', 1000);
  const archived = records('archived', MAX_ARCHIVED_FOLLOWED_TASKS + 2, 'cancelled', 2000);
  const store = createFollowedTaskStore(followed);
  for (const item of archived) store.publish(item);
  assert.equal(store.getSnapshot().length, MAX_FOLLOWED_TASKS + MAX_ARCHIVED_FOLLOWED_TASKS);
  assert.equal(store.getSnapshot().filter(({ state }) => state === 'running').length, MAX_FOLLOWED_TASKS);
  assert.equal(store.getSnapshot().some(({ jobId }) => jobId === 'archived-1'), false);
  store.updateProgress(followed[0].id, { state: 'cancelled' }, 4000);
  const restarted = restore(serialize(store.getSnapshot()));
  assert.deepEqual(restarted.map(({ id }) => id), store.getSnapshot().map(({ id }) => id));
  assert.equal(restarted[0].id, followed[0].id);
  assert.equal(restarted.filter(({ state }) => state === 'cancelled').length, MAX_ARCHIVED_FOLLOWED_TASKS);

  const longPaths = [...followed, ...archived].map((entry) => ({ ...entry, outputDir: '\\'.repeat(4096) }));
  const packed = serialize(longPaths);
  assert.ok(packed.length <= 262144);
  const restored = restore(packed);
  assert.equal(restored.filter(({ state }) => state === 'running').length, MAX_FOLLOWED_TASKS);
  assert.ok(restored.some(({ state }) => state === 'cancelled'));
});

test('corrupt, unsupported and oversized documents recover as an empty store', () => {
  for (const input of [undefined, null, 123, {}, '', 'not json', '{', 'null', '[]', '{}', JSON.stringify({ version: 2, tasks: [task()] }), JSON.stringify({ version: '1', tasks: [task()] }), JSON.stringify({ version: 1, tasks: {} }), document([task()]) + ' '.repeat(262144)]) {
    assert.deepEqual(restore(input), [], String(input).slice(0, 90));
  }
});

test('nonlocal, credentialed, noncanonical and non-origin service URLs are rejected', () => {
  for (const serverUrl of [
    'http://remote.example:18787', 'https://127.0.0.1:18787', 'http://127.0.0.1:80',
    'http://127.0.0.1.example:18787', 'http://user:password@localhost:18787',
    'http://localhost:18787/path', 'http://localhost:18787/?q=1', 'http://localhost:18787/#hash',
    service + '/', ' ' + service, 'file:///D:/output', '', null,
  ]) {
    const candidate = task({ serverUrl, id: `agent:${serverUrl}/job-one` });
    assert.deepEqual(restore(document([candidate])), [], String(serverUrl));
  }
});

test('malicious identities, credentials, states, impossible counters and invalid timestamps are rejected', () => {
  const invalid = [
    { id: `agent:${service}/other-job` }, { jobId: '../escape', id: `agent:${service}/../escape` },
    { source: undefined }, { pairingCode: 'CREDENTIAL' }, { name: '' }, { name: 'line\nbreak' },
    { outputDir: '' }, { outputDir: 'D:\\path\ncommand' }, { state: 'imagined' },
    { total: -1 }, { completed: 101 }, { failed: 15 }, { success: 13 },
    { total: '100' }, { completed: 0.5 }, { success: true }, { percent: -1 }, { percent: 101 },
    { startedAtMillis: -1 }, { updatedAtMillis: -1 }, { startedAtMillis: 0.5 },
    { updatedAtMillis: '300' }, { updatedAtMillis: Number.MAX_SAFE_INTEGER + 1 },
    { agentSnapshotAtMillis: -1 }, { progressUpdatedAtMillis: -1 },
  ];
  for (const extra of invalid) assert.deepEqual(restore(document([task(extra)])), [], JSON.stringify(extra));
});

test('restoration copies only supported fields and strips unknown payloads and forged refresh flags', () => {
  const candidate = task({ state: 'completed', completed: 100, success: 98, failed: 2, percent: 100 });
  const serialized = document([{ ...candidate, accessToken: 'SECRET', arbitrary: { toolResult: 'untrusted' }, refreshFailed: 'not-a-boolean', constructor: { prototype: { polluted: true } } }]);
  const [restored] = restore(serialized);
  assert.deepEqual(restored, candidate);
  assert.equal(Object.hasOwn(restored, 'accessToken'), false);
  assert.equal(Object.hasOwn(restored, 'arbitrary'), false);
  assert.equal(Object.hasOwn(restored, 'constructor'), false);
});

test('identical publish and redundant remove operations do not repeat persistence or subscriber notifications', () => {
  const changes = [], notifications = [];
  const store = createFollowedTaskStore([], items => changes.push(items));
  const unsubscribe = store.subscribe(() => notifications.push(store.getSnapshot()));
  const original = task();
  store.publish(original);
  const before = store.getSnapshot();
  store.publish({ ...original });
  assert.equal(store.getSnapshot(), before);
  assert.equal(changes.length, 1);
  assert.equal(notifications.length, 1);
  store.remove('nonexistent');
  assert.equal(store.getSnapshot(), before);
  assert.equal(changes.length, 1);
  store.remove(original.id);
  assert.equal(store.getSnapshot().length, 0);
  assert.equal(changes.length, 2);
  assert.equal(notifications.length, 2);
  const empty = store.getSnapshot();
  store.remove(original.id);
  assert.equal(store.getSnapshot(), empty);
  assert.equal(changes.length, 2);
  assert.equal(notifications.length, 2);
  unsubscribe();
});

test('unavailable or failing browser storage never interrupts singleton initialization or task tracking', () => {
  for (const mode of ['absent', 'access-denied', 'quota']) {
    const module = { exports: {} };
    const context = { module, exports: module.exports, URL, crypto: webcrypto };
    let reads = 0, writes = 0;
    if (mode !== 'absent') context.window = context;
    if (mode !== 'absent') context.localStorage = {
      getItem(key) {
        if (key === 'panoone.agent-followed-tasks.v1') reads++;
        if (mode === 'access-denied') throw new Error('storage unavailable');
        return null;
      },
      setItem(key) {
        if (key === 'panoone.agent-followed-tasks.v1') writes++;
        throw new Error('storage unavailable');
      },
    };
    assert.doesNotThrow(() => runInNewContext(cjs.outputFiles[0].text, context), mode + ': initialize');
    const store = module.exports.followedTaskStore;
    assert.equal(store.getSnapshot().length, 0);
    assert.doesNotThrow(() => store.publish(task()), mode + ': publish');
    assert.equal(store.getSnapshot().length, 1);
    assert.doesNotThrow(() => store.updateProgress(task().id, { state: 'completed', completed: 100, success: 98, failed: 2, percent: 100 }, 500), mode + ': progress');
    assert.equal(store.getSnapshot()[0].state, 'completed');
    assert.doesNotThrow(() => store.remove(task().id), mode + ': remove');
    assert.equal(store.getSnapshot().length, 0);
    assert.equal(reads, mode === 'absent' ? 0 : 1, mode + ': storage read exercised');
    assert.equal(writes, mode === 'absent' ? 0 : 3, mode + ': failed storage writes exercised');
  }
});

test('the browser singleton restores a saved valid task before any tool or UI is mounted', () => {
  const module = { exports: {} }, keys = [];
  const saved = task();
  const context = {
    module, exports: module.exports, URL, crypto: webcrypto,
    localStorage: {
      getItem(key) { keys.push(key); return serialize([saved]); },
      setItem() { assert.fail('restoring a snapshot must not immediately rewrite storage'); },
    },
  };
  context.window = context;
  runInNewContext(cjs.outputFiles[0].text, context);
  assert.deepEqual(keys, ['panoone.agent-followed-tasks.v1']);
  const restored = JSON.parse(JSON.stringify(module.exports.followedTaskStore.getSnapshot()));
  assert.deepEqual(restored, [{ ...saved, refreshFailed: true }]);
});
