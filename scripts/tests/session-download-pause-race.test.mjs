import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

const hookSource = readFileSync(new URL('../../src/views/useSessionDownloadPolling.ts', import.meta.url), 'utf8');
const adapterSource = readFileSync(new URL('../../src/views/sessionDownloadSnapshot.ts', import.meta.url), 'utf8');
const plain = source => source.replace(/^import[^\n]*\n/gm, '').replace(/\bexport\s+/g, '');
const code = ts.transpileModule(plain(adapterSource) + '\n' + plain(hookSource) + '\nglobalThis.runHook = useSessionDownloadPolling;', {
  compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2020 },
}).outputText;
const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

function fixture({ mode = 'local' } = {}) {
  const timers = new Map(); let nextTimer = 0; let reads = 0; let cleanup;
  const oldRead = deferred();
  const snapshot = state => mode === 'distributed'
    ? { jobId: 'job', state, progress: { total: 10, completed: 3, failed: 0, cancelled: 0, queued: 7, leased: 0 }, nodes: [] }
    : { id: 'job', state, total: 10, completed: 3, success: 3, failed: 0, exists: 0 };
  const download = { id: 'download', jobId: 'job', state: 'running', name: 'Synthetic', mode, outputDir: 'D:/fixture/output', serverUrl: 'http://127.0.0.1:8787' };
  const state = { progress: null, errors: [], notices: [], snapshots: [], records: [], active: download, adopted: [], controls: null };
  const update = key => value => { state[key] = typeof value === 'function' ? value(state[key]) : value; };
  const context = vm.createContext({
    useEffect: effect => { cleanup = effect(); },
    invoke: async command => {
      if (command === 'get_job_snapshot' || command === 'get_distributed_job') return ++reads === 1 ? snapshot('running') : oldRead.promise;
      if (command === 'set_download_paused' || command === 'set_distributed_job_paused') return snapshot('paused');
      throw new Error('Unexpected IPC: ' + command);
    },
    isRemoteControllerUrl: () => false,
    followedTaskStore: { updateProgress() { throw new Error('Unexpected remote store write'); } },
    window: { setTimeout: callback => { const id = ++nextTimer; timers.set(id, callback); return id; }, clearTimeout: id => timers.delete(id) },
  });
  vm.runInContext(code, context);
  const workspace = { workspaceDir: 'D:/fixture', manifest: { downloads: [download] } };
  const requestBusy = { current: false };
  context.runHook({ activeDownload: download, desktop: true, text: zh => zh,
    workspaceRef: { current: workspace }, requestBusy,
    request: async (action, extra) => { state.records.push({ action, extra }); return workspace; },
    adoptWorkspace: value => state.adopted.push(value), execute: async operation => { await operation(); return true; },
    launchDownload() {}, onNavigate() {}, snapshotCallback: { current: value => state.snapshots.push(value) },
    controlsCallback: { current: value => { state.controls = value; } },
    setActiveDownload: update('active'), setDownloadProgress: update('progress'),
    setError: value => state.errors.push(typeof value === 'function' ? value('') : value),
    setDownloadNotice: value => state.notices.push(value),
  });
  return { state, oldRead, timers, requestBusy, stop: () => cleanup?.(), nextPoll() { const [id, callback] = timers.entries().next().value; timers.delete(id); void callback(); } };
}

for (const mode of ['local', 'distributed']) {
  for (const failure of ['job_not_found', 'connection closed']) {
    test(`${mode}: an old ${failure} cannot interrupt a confirmed pause`, async () => {
      const qa = fixture({ mode });
      try {
        await flush(); assert.equal(qa.state.progress.state, 'running');
        qa.nextPoll(); await flush();
        await qa.state.controls.setPaused(true);
        assert.equal(qa.state.progress.state, 'paused');
        qa.oldRead.reject(new Error(failure)); await flush(); await flush();
        assert.equal(qa.state.progress.state, 'paused');
        assert.equal(qa.state.active.state, 'running', 'Activity control does not remount the active-download hook');
        assert.equal(qa.state.snapshots.at(-1).state, 'paused');
        assert.deepEqual(qa.state.records, []);
        assert.deepEqual(qa.state.errors, []);
        assert.deepEqual(qa.state.notices, []);
        assert.equal(qa.timers.size, 1, 'A fresh poll is scheduled after rejecting the stale response');
      } finally { qa.stop(); }
    });
  }
}

test('a current missing-job response still records interruption and recovery', async () => {
  const qa = fixture();
  try {
    await flush(); qa.nextPoll(); qa.oldRead.reject(new Error('job_not_found')); await flush(); await flush();
    assert.equal(qa.state.records.length, 1);
    assert.equal(qa.state.records[0].extra.state, 'interrupted');
    assert.equal(qa.state.progress.state, 'interrupted');
    assert.equal(qa.state.active.state, 'interrupted');
    assert.equal(qa.state.notices.length, 1);
    assert.equal(qa.timers.size, 0);
  } finally { qa.stop(); }
});

test('a pause during the missing-job recovery wait prevents a later interruption write', async () => {
  const qa = fixture();
  try {
    await flush(); qa.nextPoll(); qa.requestBusy.current = true;
    qa.oldRead.reject(new Error('job_not_found')); await flush();
    assert.equal(qa.state.records.length, 0, 'Recovery waits for the other workspace request');
    await qa.state.controls.setPaused(true);
    qa.requestBusy.current = false; qa.nextPoll(); await flush(); await flush();
    assert.equal(qa.state.progress.state, 'paused');
    assert.deepEqual(qa.state.records, []);
    assert.equal(qa.state.active.state, 'running');
    assert.equal(qa.timers.size, 1);
  } finally { qa.stop(); }
});
