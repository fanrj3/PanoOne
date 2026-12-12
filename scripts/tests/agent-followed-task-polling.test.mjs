import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents: `export { createFollowedTaskStore } from "./src/lib/followedTasks";
      export { agentFollowedTaskProgress, startAgentFollowedTaskPolling } from "./src/lib/agentFollowedTaskPolling";`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const { createFollowedTaskStore, agentFollowedTaskProgress, startAgentFollowedTaskPolling } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const task = (extra = {}) => ({ id: 'job-1234', source: 'agent', name: 'Agent download', serverUrl: 'http://127.0.0.1:18787', pairingCode: '', state: 'running', total: 10, completed: 2, success: 2, failed: 0, percent: 20, outputDir: 'D:/study/test', startedAtMillis: 1, updatedAtMillis: 1, ...extra });
const snapshot = (extra = {}) => ({ jobId: 'job-1234', state: 'running', progress: { total: 10, completed: 4, failed: 1, cancelled: 1, skippedExisting: 1, ...extra } });
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
class Clock {
  next = 0; timers = new Map();
  setTimeout = (callback) => { this.timers.set(++this.next, callback); return this.next; };
  clearTimeout = id => this.timers.delete(id);
  tick() { const current = [...this.timers.values()]; this.timers.clear(); current.forEach(callback => callback()); }
}
class Visibility {
  visibilityState = 'visible'; listeners = new Set();
  addEventListener = (_, fn) => this.listeners.add(fn);
  removeEventListener = (_, fn) => this.listeners.delete(fn);
  change(value) { this.visibilityState = value; this.listeners.forEach(fn => fn()); }
}
const environment = (items = [task()]) => ({ store: createFollowedTaskStore(items), clock: new Clock(), visibility: new Visibility() });

test('controller counts keep successful, failed, cancelled and skipped images distinct', () => {
  assert.deepEqual(agentFollowedTaskProgress(snapshot(), 'job-1234'), { state: 'running', total: 10, completed: 6, success: 3, failed: 1, percent: 60, refreshFailed: false });
  assert.equal(agentFollowedTaskProgress(snapshot(), 'different-job'), undefined);
  assert.equal(agentFollowedTaskProgress({ ...snapshot(), progress: { total: 10, completed: 11, failed: 0, cancelled: 0 } }, 'job-1234'), undefined);
  assert.equal(agentFollowedTaskProgress({ ...snapshot(), progress: { total: 10, completed: 2, failed: 0, cancelled: 0, skippedExisting: 3 } }, 'job-1234'), undefined);
});

test('Agent polling reads its exact service, leaves remote follows alone and stops on terminal state', async () => {
  const env = environment([task(), task({ id: 'remote-job', source: undefined, serverUrl: 'http://remote:8787' })]);
  const calls = [];
  const stop = startAgentFollowedTaskPolling({ ...env, read: async (url, id) => { calls.push([url, id]); return { ...snapshot({ completed: 10, failed: 0, cancelled: 0 }), state: 'completed' }; } });
  await flush();
  assert.deepEqual(calls, [['http://127.0.0.1:18787', 'job-1234']]);
  assert.equal(env.store.getSnapshot()[0].state, 'completed');
  assert.equal(env.store.getSnapshot()[1].state, 'running');
  assert.equal(env.clock.timers.size, 0);
  assert.equal(env.visibility.listeners.size, 0);
  stop();
});

test('temporary status failure keeps last download state and recovery clears the stale marker', async () => {
  const env = environment(); let fail = true;
  const stop = startAgentFollowedTaskPolling({ ...env, read: async () => { if (fail) throw new Error('offline'); return snapshot(); } });
  await flush();
  assert.equal(env.store.getSnapshot()[0].refreshFailed, true);
  assert.equal(env.store.getSnapshot()[0].state, 'running');
  assert.equal(env.store.getSnapshot()[0].completed, 2);
  fail = false; env.clock.tick(); await flush();
  assert.equal(env.store.getSnapshot()[0].refreshFailed, false);
  assert.equal(env.store.getSnapshot()[0].completed, 6);
  stop();
});

test('hidden pages do not read or accept in-flight snapshots and visible pages resume', async () => {
  const env = environment(); env.visibility.change('hidden'); let calls = 0; let finish;
  const stop = startAgentFollowedTaskPolling({ ...env, read: () => { calls++; return new Promise(resolve => { finish = resolve; }); } });
  await flush(); assert.equal(calls, 0);
  env.visibility.change('visible'); await flush(); assert.equal(calls, 1);
  env.visibility.change('hidden'); finish(snapshot()); await flush();
  assert.equal(env.store.getSnapshot()[0].completed, 2);
  assert.equal(env.clock.timers.size, 0);
  env.visibility.change('visible'); await flush(); assert.equal(calls, 2);
  finish(snapshot()); await flush(); assert.equal(env.store.getSnapshot()[0].completed, 6);
  stop(); assert.equal(env.visibility.listeners.size, 0);
});

test('unmount and a replaced service prevent late responses from mutating another task', async () => {
  const env = environment(); let finish;
  const stop = startAgentFollowedTaskPolling({ ...env, read: () => new Promise(resolve => { finish = resolve; }) });
  await flush();
  env.store.publish(task({ serverUrl: 'http://127.0.0.1:18788' }));
  finish(snapshot()); await flush();
  assert.equal(env.store.getSnapshot()[0].completed, 2);
  env.clock.tick(); await flush(); stop(); finish(snapshot()); await flush();
  assert.equal(env.store.getSnapshot()[0].completed, 2);
  assert.equal(env.clock.timers.size, 0);
});

test('malformed snapshots mark progress unavailable without claiming the download failed', async () => {
  const env = environment();
  const stop = startAgentFollowedTaskPolling({ ...env, read: async () => ({ ...snapshot(), jobId: 'wrong-job' }) });
  await flush();
  assert.equal(env.store.getSnapshot()[0].state, 'running');
  assert.equal(env.store.getSnapshot()[0].refreshFailed, true);
  stop();
});

test('service-scoped Agent entries with the same raw job id never overwrite one another', async () => {
  const left = task({ id: 'agent:http://127.0.0.1:18787/job-1234', jobId: 'job-1234' });
  const right = task({ id: 'agent:http://127.0.0.1:18788/job-1234', jobId: 'job-1234', serverUrl: 'http://127.0.0.1:18788' });
  const env = environment([left]); env.store.publish(right);
  assert.equal(env.store.getSnapshot().length, 2);
  const calls = [];
  const stop = startAgentFollowedTaskPolling({ ...env, read: async (url, id) => { calls.push([url,id]); return snapshot({ completed: url.endsWith('18787') ? 4 : 6 }); } });
  await flush();
  assert.deepEqual(calls.sort(), [['http://127.0.0.1:18787','job-1234'],['http://127.0.0.1:18788','job-1234']]);
  assert.equal(env.store.getSnapshot().find(item=>item.id===left.id).completed, 6);
  assert.equal(env.store.getSnapshot().find(item=>item.id===right.id).completed, 8);
  stop();
});

test('a read started before cancel cannot restore running, but a terminal result still ends it', async () => {
  const env = environment(); let finish;
  const stop = startAgentFollowedTaskPolling({ ...env, read: () => new Promise(resolve=>{finish=resolve}) });
  await flush(); env.store.updateProgress('job-1234',{state:'cancelling'}); finish(snapshot()); await flush();
  assert.equal(env.store.getSnapshot()[0].state,'cancelling');
  env.clock.tick(); await flush(); finish({...snapshot({completed:4,failed:0,cancelled:6}),state:'cancelled'}); await flush();
  assert.equal(env.store.getSnapshot()[0].state,'cancelled');
  assert.equal(env.clock.timers.size,0);
  stop();
});

test('pause and resume responses survive older in-flight status reads, then polling reconciles', async () => {
  const env = environment(); let finish;
  const stop = startAgentFollowedTaskPolling({ ...env, read: () => new Promise(resolve => { finish = resolve; }) });
  await flush();
  env.store.updateProgress('job-1234', { state: 'paused', completed: 3, success: 3 }, 20);
  finish(snapshot({ completed: 2, failed: 0, cancelled: 0 })); await flush();
  assert.equal(env.store.getSnapshot()[0].state, 'paused');
  assert.equal(env.store.getSnapshot()[0].completed, 3);
  env.clock.tick(); await flush();
  env.store.updateProgress('job-1234', { state: 'running' }, 21);
  finish({ ...snapshot({ completed: 3, failed: 0, cancelled: 0 }), state: 'paused' }); await flush();
  assert.equal(env.store.getSnapshot()[0].state, 'running');
  env.clock.tick(); await flush();
  finish({ ...snapshot({ completed: 10, failed: 0, cancelled: 0 }), state: 'completed' }); await flush();
  assert.equal(env.store.getSnapshot()[0].state, 'completed');
  assert.equal(env.clock.timers.size, 0);
  stop();
});
