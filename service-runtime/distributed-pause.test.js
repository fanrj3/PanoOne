import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDistributedJob } from './distributed/jobs.js';
import { authorizeDistributedControllerRequest, handleDistributedRequest } from './distributed/handler.js';
import { cancelDistributedJob, distributedJobSnapshot, leaseDistributedGroup, leaseDistributedTask, requeueExpiredDistributedLeases, setDistributedJobPaused } from './distributed/tasks.js';
import { createDistributedSessionStore } from './distributed-session-store.js';
import { createServer } from './server.js';
import { listenOnFetchablePort } from './listen-support.mjs';

let next = 0;
// Legacy distributed jobs carry Mapillary images only since M5 (F-065).
const makeJob = () => createDistributedJob({ panoids: ['1', '2', '3'], payload: { provider: 'mapillary' }, options: { outputDir: 'unused-pause-test', nodeCount: 1 } }, () => `dist_pause_${++next}`, () => `task_pause_${++next}`, 1000);
const worker = () => ({ nodeId: `node_pause_${++next}`, features: [], providers: ['mapillary'], capacity: { maxWorkers: 1 } });

test('paused jobs stop all assignment modes and resume the same job without changing progress', () => {
  const job = makeJob(), jobs = new Map([[job.jobId, job]]), node = worker();
  assert.equal(setDistributedJobPaused(job, true, 1001), true);
  assert.equal(setDistributedJobPaused(job, true, 1002), false);
  assert.equal(job.state, 'paused');
  assert.equal(leaseDistributedTask(jobs, [], node, 1003, {}), null);
  assert.equal(leaseDistributedGroup(jobs, node, 1004), null);
  assert.equal(setDistributedJobPaused(job, false, 1005), true);
  assert.equal(job.state, 'queued');
  const leased = leaseDistributedTask(jobs, [], node, 1006, {});
  assert.equal(leased.task.jobId, job.jobId);
  assert.equal(distributedJobSnapshot(job, 1006).progress.total, 3);
});

test('pause releases prefetched group tasks while retaining in-flight images and expired leases stay paused', () => {
  const job = makeJob(), jobs = new Map([[job.jobId, job]]), node = worker();
  const group = leaseDistributedGroup(jobs, node, 1001);
  assert.equal(group.tasks.length, 3);
  job.tasks[0].startedAtMillis = 1002;
  const originalLease = job.tasks[0].lease;
  setDistributedJobPaused(job, true, 1003);
  assert.equal(job.state, 'pausing');
  assert.equal(job.tasks[0].lease, originalLease);
  assert.equal(job.tasks[1].state, 'queued');
  assert.equal(job.tasks[1].lease, null);
  assert.equal(leaseDistributedGroup(jobs, node, 1004), null);
  requeueExpiredDistributedLeases(jobs, [], originalLease.expiresAtMillis + 1);
  assert.equal(job.state, 'paused');
  assert.equal(distributedJobSnapshot(job, 1005).progress.leased, 0);
  setDistributedJobPaused(job, false, 1006);
  assert.equal(leaseDistributedGroup(jobs, node, 1007).tasks.length, 3);
});

test('pause survives checkpoint restore and cancellation from paused remains terminal', () => {
  const job = makeJob(), jobs = new Map([[job.jobId, job]]);
  const stateFile = join(mkdtempSync(join(tmpdir(), 'panoone-pause-')), 'state.json');
  const store = createDistributedSessionStore(stateFile, jobs);
  leaseDistributedTask(jobs, [], worker(), 1001, {});
  setDistributedJobPaused(job, true, 1002);
  store.persist(true);
  const restored = new Map(); createDistributedSessionStore(stateFile, restored);
  const recovered = restored.get(job.jobId);
  assert.equal(recovered.state, 'paused');
  assert.equal(recovered.pauseRequested, true);
  assert(recovered.tasks.every(task => task.state === 'queued'));
  cancelDistributedJob(recovered, new Map(), 1003);
  assert.equal(recovered.state, 'cancelled');
  assert.equal(setDistributedJobPaused(recovered, false, 1004), false);
  assert.equal(distributedJobSnapshot(recovered, 1004).progress.cancelled, 3);
});

test('task pause and resume are local controller actions even for a paired remote contributor', () => {
  const remote = { headers: {} };
  assert.equal(authorizeDistributedControllerRequest(remote, 'private', () => false).status, 403);
  assert.equal(authorizeDistributedControllerRequest({ headers: { 'x-panoon-pairing-code': 'wrong' } }, 'private', () => false).status, 403);
  assert.equal(authorizeDistributedControllerRequest({ headers: { 'x-panoon-pairing-code': 'private' } }, 'private', () => false).status, 403);
  assert.equal(authorizeDistributedControllerRequest(remote, 'private', () => true), null);
});

test('HTTP grouped in-flight result completes while paused, persists and resumes remaining tasks', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'panoone-pause-http-'));
  const stateFile = join(directory, 'distributed.json');
  const server = createServer({ distributedPairingCode: 'PAUSE-TEST', areaJobStateFile: join(directory, 'area.json'), distributedStateFile: stateFile });
  context.after(async () => { await server.shutdownAreaJobs(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${await listenOnFetchablePort(server)}`;
  const post = async (path, body = {}, token) => {
    const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'x-panoon-node-token': token } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
  const node = (await post('/v1/distributed/workers/register', { pairingCode: 'PAUSE-TEST', version, protocolVersion: 'p3.2', providers: ['google', 'mapillary'], capacity: { maxWorkers: 1 } })).body;
  const created = await post('/v1/distributed/jobs', { panoids: ['11', '12'], payload: { provider: 'mapillary' }, options: { outputDir: join(directory, 'images'), nodeCount: 1 } });
  assert.equal(created.status, 201);
  const jobId = created.body.jobId, jobPath = `/v1/distributed/jobs/${jobId}`;
  const group = (await post(`/v1/distributed/workers/${node.nodeId}/groups/lease`, {}, node.nodeToken)).body.group;
  const input = await (await fetch(base + group.inputPath, { headers: { 'x-panoon-node-token': node.nodeToken } })).json();
  const [first, second] = input.tasks;
  const taskPath = id => `/v1/distributed/workers/${node.nodeId}/tasks/${id}`;
  assert.equal((await post(taskPath(first.taskId) + '/start', { leaseId: first.leaseId }, node.nodeToken)).status, 200);
  const paused = await post(jobPath + '/pause');
  assert.equal(paused.body.state, 'pausing');
  assert.equal(paused.body.progress.leased, 1);
  assert.equal((await post(taskPath(second.taskId) + '/start', { leaseId: second.leaseId }, node.nodeToken)).status, 409);
  const result = await post(taskPath(first.taskId) + '/result', { leaseId: first.leaseId, status: 'failed', error: 'fixture: no network used' }, node.nodeToken);
  assert.equal(result.status, 202);
  assert.equal(result.body.job.state, 'paused');
  assert.equal(result.body.job.progress.failed, 1);
  const resumed = await post(jobPath + '/resume');
  assert.equal(resumed.body.jobId, jobId);
  assert.equal(resumed.body.progress.failed, 1);
  assert.equal(resumed.body.progress.queued, 1);
  const saved = JSON.parse(readFileSync(stateFile, 'utf8')).jobs.find(job => job.jobId === jobId);
  assert.equal(saved.pauseRequested, false);
  assert.equal((await post(jobPath + '/cancel')).body.state, 'cancelled');
  assert.equal((await post(jobPath + '/resume')).status, 409);
});

test('a full output volume pauses uploads and preserves the failed lease for resume', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'panoone-full-output-'));
  const job = makeJob(), node = { ...worker(), nodeToken: 'test-slot' };
  job.options.outputDir = directory;
  const jobs = new Map([[job.jobId, job]]);
  const [first] = leaseDistributedGroup(jobs, node, 1001).tasks;
  job.tasks[0].startedAtMillis = 1002;
  const checkpoint = join(directory, 'queue.json');
  createDistributedSessionStore(checkpoint, jobs).persist(true);

  const write = fsPromises.writeFile;
  context.mock.method(fsPromises, 'writeFile', (path, ...args) => {
    if (String(path).includes('.panoon-upload-')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return write(path, ...args);
  });
  const statfs = fs.statfsSync;
  let full = true;
  context.mock.method(fs, 'statfsSync', (path, ...args) => path === directory && full ? { bavail: 0 } : statfs(path, ...args));
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); rmSync(directory, { recursive: true, force: true }); });

  const request = (method, pathname) => {
    const request = Readable.from([Buffer.from('fixture')]);
    request.method = method;
    request.headers = { 'x-panoon-node-token': node.nodeToken, 'x-panoon-lease-id': first.leaseId };
    return handleDistributedRequest({ request, url: new URL(pathname, 'http://localhost'), jobs,
      workers: new Map([[node.nodeId, node]]), tasks: [], now: () => 1003, isLoopback: () => true });
  };
  const upload = await request('PUT', '/v1/distributed/workers/' + node.nodeId + '/tasks/' + first.taskId + '/artifacts/image.jpg');
  assert.equal(upload.status, 507);
  assert.equal(upload.forceCheckpoint, true);
  assert.equal(job.state, 'paused');
  assert.equal(job.pauseReason, 'output_disk_full');
  assert.equal(distributedJobSnapshot(job, 1003).progress.queued, 3);
  assert.equal(distributedJobSnapshot(job, 1003).progress.failed, 0);

  const restored = new Map();
  createDistributedSessionStore(checkpoint, restored);
  assert.equal(restored.get(job.jobId).state, 'paused');
  assert.equal(restored.get(job.jobId).pauseReason, 'output_disk_full');
  const resumePath = '/v1/distributed/jobs/' + job.jobId + '/resume';
  assert.equal((await request('POST', resumePath)).status, 507);
  full = false;
  assert.equal((await request('POST', resumePath)).status, 202);
  assert.equal(job.pauseReason, undefined);
  assert.equal(leaseDistributedGroup(jobs, node, 1004).tasks.length, 3);
});
