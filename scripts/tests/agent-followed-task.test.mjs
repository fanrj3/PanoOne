import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { build } from 'esbuild';

const bundle = await build({ entryPoints: [path.resolve('src/lib/agentFollowedTask.ts')], bundle: true, write: false, platform: 'node', format: 'esm' });
const { createAgentFollowedTask: follow, localAgentServiceUrl: origin } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const wrap = data => ({ structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] });
const tool = (id, name, output, rest = {}) => ({ id, name: `panoone.${name}`, output: wrap(output), status: 'completed', createdAt: 20, userMessageId: 'request-one', ...rest });
const status = (url = 'http://127.0.0.1:18787', rest = {}) => tool('status', 'panoon_status', { serviceUrl: url, health: { ok: true } }, { createdAt: 10, ...rest });
const data = { jobId: 'download-job-one', name: '纽约街景', state: 'running', total: 100, completed: 12, failed: 2, skippedExisting: 3, percent: 14, outputDir: 'D:\\研究\\纽约 影像' };
const download = (rest = {}, output = data) => tool('download', 'panoon_download', output, rest);
const session = tools => ({ id: 'session', agentId: 'dsh', tools, messages: [], cwd: 'D:\\研究', title: '下载', busy: false, permissions: [], createdAt: 1, updatedAt: 20 });

test('worker recovery follows the returned existing download and never invents a task', () => {
  const worker = (extra = {}) => tool('start-worker', 'panoon_start_worker', { registered: true, serviceUrl: 'http://127.0.0.1:18787', job: { ...data, kind: 'download' }, ...extra });
  const result = follow(session([worker()]), 'start-worker');
  assert.equal(result.jobId, data.jobId);
  assert.equal(result.id, 'agent:http://127.0.0.1:18787/' + data.jobId);
  assert.equal(follow(session([worker({ job: undefined })]), 'start-worker'), undefined);
  assert.equal(follow(session([worker({ registered: false })]), 'start-worker'), undefined);
  assert.equal(follow(session([worker({ job: { ...data, kind: 'area' } })]), 'start-worker'), undefined);
});

test('a real same-turn service result follows the actual isolated service port', () => {
  const result = follow(session([status(), download()]), 'download', 30);
  assert.deepEqual(result, { id: 'agent:http://127.0.0.1:18787/' + data.jobId, jobId: data.jobId, name: data.name, source: 'agent', serverUrl: 'http://127.0.0.1:18787', pairingCode: '', state: 'running', total: 100, completed: 14, success: 9, failed: 2, percent: 14, outputDir: data.outputDir, startedAtMillis: 20, updatedAtMillis: 30 });
});

test('the same raw job ID on two services has a distinct follow-store identity', () => {
  const one = follow(session([download({ input: { serverUrl: 'http://127.0.0.1:18787' } })]), 'download');
  const two = follow(session([download({ input: { serverUrl: 'http://127.0.0.1:18788' } })]), 'download');
  assert.notEqual(one.id, two.id);
  assert.equal(one.jobId, two.jobId);
});

test('explicit input local origin and direct output origin work without a prior status', () => {
  for (const call of [download({ input: { serverUrl: 'http://127.0.0.1:18802/' } }), download({ input: JSON.stringify({ serverUrl: 'http://localhost:18788' }) }), download({}, { ...data, serviceUrl: 'http://[::1]:18789' })]) {
    assert(follow(session([call]), 'download'));
  }
});

test('DSH session-namespaced downloads retain the real service and activity identity', () => {
  const call = download({ name: 'mcp__panoone-chat-981702e4__panoon_download' }, { ...data, serviceUrl: 'http://127.0.0.1:18787' });
  const result = follow(session([call]), 'download');
  assert.equal(result.serverUrl, 'http://127.0.0.1:18787');
  assert.equal(result.jobId, data.jobId);
  assert.equal(result.id, 'agent:http://127.0.0.1:18787/' + data.jobId);
});

test('missing service provenance never guesses the default controller', () => {
  assert.equal(follow(session([download()]), 'download'), undefined);
  assert.equal(follow(session([status(), download({ userMessageId: 'request-two' })]), 'download'), undefined);
  assert.equal(follow(session([download(), status()]), 'download'), undefined);
  assert.equal(follow(session([status(undefined, { userMessageId: undefined }), download({ userMessageId: undefined })]), 'download'), undefined);
  assert.equal(follow(session([status(undefined, { createdAt: 40 }), download()]), 'download'), undefined);
});

test('turn IDs provide provenance when older records have no user message ID', () => {
  const result = follow(session([status(undefined, { userMessageId: undefined, turnId: 'turn-one' }), download({ userMessageId: undefined, turnId: 'turn-one' })]), 'download');
  assert.equal(result.serverUrl, 'http://127.0.0.1:18787');
});

test('remote, credentialed and non-origin URLs suppress local follow actions', () => {
  const rejected = ['https://127.0.0.1:18787', 'http://127.0.0.1:80', 'http://127.0.0.1.example:18787', 'http://user:secret@localhost:18787', 'http://localhost:18787/path', 'http://localhost:18787/?query=1', 'http://localhost:18787/#hash', 'http://server:18787', 'file:///D:/output', ' http://localhost:18787', null, ''];
  for (const url of rejected) {
    assert.equal(origin(url), undefined, String(url));
    assert.equal(follow(session([status(), download({ input: { serverUrl: url } })]), 'download'), undefined, String(url));
    assert.equal(follow(session([status(url), download()]), 'download'), undefined, String(url));
  }
});

test('latest failed health or invalid status does not revive an earlier service origin', () => {
  for (const output of [{ health: { ok: false }, serviceUrl: 'http://127.0.0.1:18800' }, { health: { ok: true }, serviceUrl: 'http://remote:18800' }]) {
    assert.equal(follow(session([status(), tool('new-status', 'panoon_status', output, { createdAt: 15 }), download()]), 'download'), undefined);
  }
  assert.equal(follow(session([status(), status(undefined, { id: 'failed-status', status: 'failed', createdAt: 15 }), download()]), 'download'), undefined);
  assert.equal(follow(session([status(), download({ input: '{invalid' })]), 'download'), undefined);
});

test('failed calls, opaque prose and unknown tools never create a follow entry', () => {
  for (const state of ['failed', 'error', 'running', 'interrupted', 'cancelled']) assert.equal(follow(session([status(), download({ status: state })]), 'download'), undefined);
  for (const call of [download({ output: { ...wrap(data), isError: true } }), download({ output: 'done ' + JSON.stringify(data) }), download({ name: 'mcp__other__panoon_download' }), download({ name: 'panoone.panoon_area_scan' })]) assert.equal(follow(session([status(), call]), 'download'), undefined);
});

test('wait follows only a matching download snapshot and retains true task state', () => {
  const wait = (output, rest = {}) => tool('wait', 'panoon_wait', output, rest);
  const output = { kind: 'download', jobId: data.jobId, state: 'running', timedOut: true, snapshot: data };
  assert.equal(follow(session([status(), wait(output)]), 'wait').state, 'running');
  for (const invalid of [{ ...output, kind: 'area' }, { ...output, snapshot: { ...data, jobId: 'another-job' } }, { ...output, snapshot: undefined }]) assert.equal(follow(session([status(), wait(invalid)]), 'wait'), undefined);
});

test('invalid IDs and impossible progress do not become activity snapshots', () => {
  for (const invalid of [{ jobId: '../job' }, { jobId: '' }, { total: -1 }, { completed: 101 }, { skippedExisting: 13 }, { percent: 101 }, { percent: Number.NaN }, { failed: '2' }, { state: 'imagined' }, { outputDir: '' }, { outputDir: 'D:\\output\ncommand' }]) {
    assert.equal(follow(session([status(), download({}, { ...data, ...invalid })]), 'download'), undefined, JSON.stringify(invalid));
  }
});

test('job status from Claude text blocks and zero-count snapshots are accepted', () => {
  const call = tool('job-status', 'panoon_job_status', {}, { input: { serverUrl: 'http://localhost:18787' }, output: [{ type: 'text', text: JSON.stringify({ ...data, total: 0, completed: 0, failed: 0, skippedExisting: 0, percent: 0 }) }] });
  const result = follow(session([call]), 'job-status');
  assert.equal(result.total, 0); assert.equal(result.percent, 0); assert.equal(result.success, 0);
});
