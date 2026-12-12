import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { collectDownloadSources, createDownloadOverviewReader, readDownloadOverview } from './download-overview.mjs';
import { AgentHost } from './host.mjs';

const serviceUrl = 'http://127.0.0.1:18787';
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'panoone-download-overview-'));
  t.after(async () => { const absolute = path.resolve(root); assert.equal(path.dirname(absolute), path.resolve(os.tmpdir())); assert(path.basename(absolute).startsWith('panoone-download-overview-')); await fs.rm(absolute, { recursive: true, force: true }); });
  const write = async (file, value) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, typeof value === 'object' && !Buffer.isBuffer(value) ? JSON.stringify(value) : value); return file; };
  const project = async (name, downloads = []) => { const directory = path.join(root, name); await write(path.join(directory, 'session.json'), { version: 3, id: name, name, batches: [], downloads }); return directory; };
  const image = async (directory, name = randomUUID() + '.jpg', size = 40) => { const data = Buffer.alloc(size); data.set([255, 216, 255]); return write(path.join(directory, name), data); };
  return { root, write, project, image };
}
const projectTool = (directory, id = path.basename(directory)) => ({ status: 'complete', name: 'mcp__panoone__panoon_project_prepare_download', output: { structuredContent: { workspaceDir: directory, project: { id } } } });
const jobTool = (directory, jobId = 'job-one', state = 'completed', extra = {}) => ({ status: 'complete', name: 'mcp__panoone__panoon_download', createdAt: 100, completedAt: 200, input: { serverUrl: serviceUrl }, output: { jobId, state, total: 100, completed: 100, failed: 0, skippedExisting: 100, outputDir: directory, ...extra } });

test('empty selected project retains older verified project outputs and counts actual image bytes once', async t => {
  const f = await fixture(t); const current = await f.project('当前空项目'); const old = await f.project('历史项目', [{ id: 'download', name: '历史街景', state: 'prepared', outputDir: 'downloads/images' }]);
  const output = path.join(old, 'downloads/images'); await f.image(output, 'one.jpg', 100); await f.image(output, 'two.jpg', 120);
  await f.write(path.join(output, 'invalid.jpg'), 'not an image'); await f.write(path.join(output, 'notes.txt'), 'do not count'); await f.image(path.join(output, 'depth_maps'), 'depth.png');
  const sessions = [{ tools: [projectTool(old), jobTool(output), jobTool(output), jobTool(output)] }];
  const result = await readDownloadOverview(sessions, { workspaceDirs: [current, current] });
  assert.deepEqual(result.totals, { images: 2, bytes: 220, projects: 2, datasets: 1 }); assert.equal(result.complete, true);
  assert.equal(result.tasks.total, 1); assert.equal(result.tasks.source, 'recorded'); assert.equal(result.recent[0].name, '历史街景'); assert.equal(result.recent[0].state, 'completed');
  assert.equal(result.recent[0].outputDir, output); assert(result.recent[0].updatedAt > 0); assert(result.sources.historyPaths.includes(old));
});

test('only verified complete MCP results identify output paths; prose, shells, remote and malformed waits do not', async t => {
  const f = await fixture(t); const output = path.join(f.root, 'untrusted-output'); await f.image(output);
  const base = jobTool(output);
  const remote = { ...base, input: { serverUrl: 'https://external.example' } };
  const malformedWait = { ...base, name: 'panoon_wait', output: { kind: 'download', jobId: 'wrong', snapshot: base.output } };
  const sessions = [{ messages: [{ role: 'assistant', text: output }], cwd: output, tools: [{ ...base, name: 'shell' }, { ...base, status: 'failed' }, { ...base, truncated: true }, remote, malformedWait] }];
  const sources = collectDownloadSources(sessions); assert.equal(sources.outputs.size, 0); assert.equal(sources.projects.size, 0);
  const result = await readDownloadOverview(sessions); assert.equal(result.totals.images, null); assert.equal(result.totals.bytes, null); assert.equal(result.tasks.total, 0);
});

test('missing historical output stays unknown with explicit partial state instead of fabricated zero', async t => {
  const f = await fixture(t); const current = await f.project('empty'); const missing = path.join(f.root, 'deleted-output');
  const result = await readDownloadOverview([{ tools: [jobTool(missing)] }], { workspaceDirs: [current] });
  assert.equal(result.totals.images, null); assert.equal(result.totals.bytes, null); assert.equal(result.complete, false); assert(result.partialReasons.includes('source_missing')); assert.equal(result.sources.unavailable, 1);
});

test('declared project outputs that are missing, malformed or denied stay unknown rather than zero', async t => {
  const f = await fixture(t);
  for (const [name, outputDir] of [['missing', 'downloads/missing'], ['escape', '../outside'], ['invalid', null]]) {
    const project = await f.project(name, [{ outputDir }]);
    const result = await readDownloadOverview([], { workspaceDirs: [project] });
    assert.equal(result.totals.projects, 1); assert.equal(result.totals.images, null, name); assert.equal(result.totals.bytes, null, name); assert.equal(result.complete, false, name);
  }
  const empty = await f.project('verified-empty'); const result = await readDownloadOverview([], { workspaceDirs: [empty] }); assert.equal(result.totals.images, 0); assert.equal(result.totals.bytes, 0); assert.equal(result.complete, true);
});

test('hardlinks, overlapping outputs and repeated retries do not inflate the on-disk image or byte totals', async t => {
  const f = await fixture(t); const output = path.join(f.root, 'output'); const file = await f.image(output, 'original.jpg', 80); const nested = path.join(output, 'nested'); await fs.mkdir(nested); await fs.link(file, path.join(nested, 'linked.jpg'));
  const result = await readDownloadOverview([{ tools: [jobTool(output), jobTool(output, 'retry'), jobTool(nested, 'nested')] }]);
  assert.equal(result.totals.images, 1); assert.equal(result.totals.bytes, 80); assert.equal(result.tasks.total, 3); assert.equal(result.complete, true);
  assert.equal(result.recent.length, 2); assert(result.recent.every(output => output.images === 1 && output.bytes === 80));
});

test('workspace discovery inspects one level and rejects escaped manifest paths and directory junctions', async t => {
  const f = await fixture(t); const outside = path.join(f.root, 'outside'); await f.image(outside);
  const workspace = path.join(f.root, 'workspace'); const project = path.join(workspace, 'valid'); await fs.mkdir(project, { recursive: true });
  await f.write(path.join(project, 'session.json'), { version: 3, id: 'valid', batches: [], downloads: [{ outputDir: '../../outside' }] });
  const deep = path.join(workspace, 'wrapper', 'deep'); await f.write(path.join(deep, 'session.json'), { version: 3, id: 'deep', batches: [], downloads: [] });
  const link = path.join(project, 'linked'); await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  const result = await readDownloadOverview([{ tools: [jobTool(link)] }], { workspaceDirs: [workspace] });
  assert.equal(result.totals.projects, 1); assert.equal(result.totals.images, null); assert.equal(result.totals.datasets, 0); assert(result.partialReasons.includes('output_path_invalid')); assert.equal(result.complete, false);
  assert.equal((await fs.readdir(outside)).length, 1);
});

test('matching local runtime checkpoint updates job state but another port or output cannot supersede it', async t => {
  const f = await fixture(t); const output = path.join(f.root, 'output'); await f.image(output);
  const runtime = path.join(f.root, 'runtime'); const file = path.join(runtime, 'mcp', '18787', 'area-jobs', 'distributed-jobs.json');
  await f.write(file, { version: 1, jobs: [{ jobId: 'job-one', state: 'failed', options: { outputDir: output }, updatedAtMillis: 500 }] });
  const result = await readDownloadOverview([{ tools: [jobTool(output)] }], { environment: { PANOON_RUNTIME_STATE_DIR: runtime } });
  assert.equal(result.tasks.failed, 1); assert.equal(result.tasks.completed, 0); assert.equal(result.tasks.source, 'checkpoint'); assert.equal(result.tasks.updatedAt, 500); assert.equal(result.recent[0].state, 'failed');
  const wrong = path.join(f.root, 'wrong-port.json'); await f.write(wrong, { version: 1, jobs: [{ jobId: 'job-one', state: 'queued', options: { outputDir: output } }] });
  const scoped = await readDownloadOverview([{ tools: [jobTool(output)] }], { environment: { PANOON_DISTRIBUTED_STATE_FILE: wrong, PANOON_SERVICE_URL: 'http://127.0.0.1:18888' } });
  assert.equal(scoped.tasks.completed, 1); assert.equal(scoped.tasks.queued, 0); assert.equal(scoped.tasks.source, 'recorded');
  await f.write(file, { version: 1, jobs: [{ jobId: 'job-one', state: 'running', options: { outputDir: output }, updatedAtMillis: 100 }] });
  const stale = await readDownloadOverview([{ tools: [jobTool(output)] }], { environment: { PANOON_RUNTIME_STATE_DIR: runtime } }); assert.equal(stale.tasks.completed, 1); assert.equal(stale.tasks.running, 0); assert.equal(stale.tasks.updatedAt, 200);
});

test('native output checkpoints provide task records without using completed arrays as image counts', async t => {
  const f = await fixture(t); const project = await f.project('native', [{ outputDir: 'images' }]); const output = path.join(project, 'images'); await f.image(output, 'only.jpg', 70);
  await f.write(path.join(output, '.panoon/tasks/local.checkpoint.json'), { schemaVersion: 2, jobId: 'local', taskType: 'image-download', state: 'completed', completed: ['a', 'b', 'c'], skippedExisting: ['d'], config: { outputDir: output }, updatedAtMillis: 600 });
  const result = await readDownloadOverview([], { workspaceDirs: [project] }); assert.equal(result.totals.images, 1); assert.equal(result.totals.bytes, 70); assert.equal(result.tasks.total, 1); assert.equal(result.tasks.completed, 1); assert.equal(result.tasks.source, 'checkpoint');
});

test('file/time limits return explicit lower bounds, and cache coalesces refresh requests', async t => {
  const f = await fixture(t); const output = path.join(f.root, 'output'); await f.image(output); await f.image(output); await f.image(output);
  const sessions = [{ id: 'session', updatedAt: 1, tools: [jobTool(output)] }];
  const partial = await readDownloadOverview(sessions, { limits: { files: 1 } }); assert.equal(partial.complete, false); assert.equal(partial.totals.images, 1); assert(partial.partialReasons.includes('file_limit'));
  const timed = await readDownloadOverview(sessions, { limits: { durationMs: 0 } }); assert.equal(timed.totals.images, null); assert(timed.partialReasons.includes('time_limit'));
  const reader = createDownloadOverviewReader(); const [a, b] = await Promise.all([reader(sessions), reader(sessions, { refresh: true })]); assert.strictEqual(a, b);
  await f.image(output); assert.strictEqual(await reader(sessions), a); assert.equal((await reader(sessions, { refresh: true })).totals.images, 4);
});

test('AgentHost exposes full-history download overview without discovery, service or adapter invocation', async t => {
  const f = await fixture(t); const output = path.join(f.root, 'output'); await f.image(output);
  const directory = path.join(f.root, 'history'); await fs.mkdir(directory); const id = randomUUID(); await f.write(path.join(directory, id + '.json'), { id, messages: [], tools: [jobTool(output)] });
  const host = new AgentHost({ directory, mcp: { env: {} }, discovery: async () => { throw new Error('must not discover'); }, adapterFactory: () => { throw new Error('must not launch'); } });
  try {
    const before = await fs.readFile(path.join(directory, id + '.json'));
    const result = await host.request({ action: 'downloadOverview' }); assert.equal(result.totals.images, 1); assert.equal(result.tasks.total, 1); assert.deepEqual(await fs.readFile(path.join(directory, id + '.json')), before);
  } finally { await host.close(); }
});

const scanSnapshot = (images, reasons = [], geographyReasons = [], generatedAt = 1000) => ({
  generatedAt, scope: 'known_local_outputs', complete: reasons.length === 0, partialReasons: reasons,
  totals: { images, bytes: images === null ? null : images * 40, projects: 1, datasets: 1 },
  tasks: { total: 0 }, recent: [], sources: { workspacePaths: [], historyPaths: [], checkedOutputs: 1, unavailable: 0 },
  geography: { locatedImages: images, unlocatedImages: 0, complete: geographyReasons.length === 0, partialReasons: geographyReasons, cells: [] },
});

test('geography receives a fresh bounded budget after inventory expires, without loosening metadata limits', async t => {
  let observed;
  const f = await fixture(t); const output = path.join(f.root, 'expired-output'); await f.image(output);
  const before = performance.now();
  const geographyLimits = { bytes: 128, rows: 1, fileBytes: 64, sources: 1 };
  const result = await readDownloadOverview([{ tools: [jobTool(output)] }], { limits: { durationMs: 0 }, geographyDurationMs: 500,
    geographyLimits, geographyReader: async (outputs, images, options) => {
      observed = options;
      return { locatedImages: 0, unlocatedImages: images, complete: false, partialReasons: options.partialReasons, cells: [] };
    } });
  assert(result.partialReasons.includes('time_limit'));
  assert(observed.deadline >= before + 500, 'The geography deadline must start after inventory, not at its expired deadline');
  assert(observed.deadline <= performance.now() + 500);
  assert.strictEqual(observed.limits, geographyLimits, 'Metadata caps must not expand to compensate for cold IO');
  await readDownloadOverview([], { geographyDurationMs: 60000, geographyReader: async (_, images, options) => {
    assert(options.deadline <= performance.now() + 2500, 'The independent geography budget must remain bounded');
    return { locatedImages: 0, unlocatedImages: images, complete: false, partialReasons: options.partialReasons, cells: [] };
  } });
});

test('one cold-read recheck is coalesced, preserves explicit scope and publishes coordinates from the warm scan', async () => {
  const sessions = [{ id: 'cold', updatedAt: 1 }];
  const workspaceDirs = [path.resolve('known-project')];
  let calls = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const observed = [];
  const reader = createDownloadOverviewReader({ marker: 'read-only-environment' }, { now: () => 1000,
    read: async (history, options) => {
      calls++; observed.push(options); assert.strictEqual(history, sessions);
      if (calls === 1) { await gate; return scanSnapshot(676, ['time_limit', 'outputs_unchecked'], ['time_limit', 'geography_time_limit', 'unlocated_images']); }
      return scanSnapshot(1217);
    } });
  const first = reader(sessions, { workspaceDirs });
  const second = reader(sessions, { workspaceDirs, refresh: true });
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.strictEqual(a, b); assert.equal(calls, 2);
  assert.equal(a.totals.images, 1217); assert.equal(a.geography.locatedImages, 1217);
  assert.deepEqual(observed[0].workspaceDirs, workspaceDirs);
  assert.deepEqual(observed[1], observed[0], 'Recheck must use the same explicit roots and environment');
  assert.strictEqual(await reader(sessions, { workspaceDirs }), a);
});

test('a resource-limited recheck keeps one stronger measured partial without merging coordinate counts', async () => {
  const first = scanSnapshot(1217, [], ['geography_time_limit', 'unlocated_images']);
  first.geography.locatedImages = 520; first.geography.unlocatedImages = 697;
  first.geography.cells = [{ id: 'measured', images: 520 }];
  let calls = 0;
  const reader = createDownloadOverviewReader({}, { now: () => 1000, read: async () => {
    if (++calls === 1) return first;
    const retry = scanSnapshot(676, ['time_limit'], ['time_limit', 'geography_time_limit', 'unlocated_images']);
    retry.geography.locatedImages = 0; retry.geography.unlocatedImages = 676; return retry;
  } });
  const result = await reader([]);
  assert.equal(calls, 2); assert.strictEqual(result, first);
  assert.equal(result.totals.images, 1217); assert.equal(result.geography.locatedImages, 520);
  assert.equal(result.geography.cells.reduce((total, cell) => total + cell.images, 0), 520);
});

test('a cold-read recheck cannot expand onto a newly mutated conversation source', async () => {
  const original = path.resolve('original-verified-output'), later = path.resolve('later-verified-output');
  const sessions = [{ id: 'changing-history', updatedAt: 1, tools: [jobTool(original)] }];
  let calls = 0;
  const reader = createDownloadOverviewReader({}, { now: () => 1000, read: async (_, options) => {
    calls++;
    const paths = [...options.sources.outputs.values()].map(output => output.path);
    if (calls <= 2) assert.deepEqual(paths, [original], 'The recheck must remain on its original explicit outputs');
    else assert.deepEqual(paths, [later], 'A later revision may inspect its own newly verified output');
    if (calls === 1) {
      sessions[0].tools = [jobTool(later)]; sessions[0].updatedAt = 2;
      return scanSnapshot(null, ['time_limit'], ['time_limit', 'inventory_unknown']);
    }
    return scanSnapshot(calls);
  } });
  assert.equal((await reader(sessions)).totals.images, 2);
  assert.equal((await reader(sessions)).totals.images, 3);
  assert.equal(calls, 3);
});

test('resource-only refresh cannot replace a complete same-revision snapshot, but deletion and missing evidence can', async () => {
  let calls = 0, mode = 'full', clock = 1000;
  const sessions = [{ id: 'same-scope', updatedAt: 1 }];
  const read = async () => {
    calls++;
    if (mode === 'full') return scanSnapshot(1217, [], [], clock);
    if (mode === 'time') return scanSnapshot(676, ['time_limit', 'outputs_unchecked'], ['time_limit', 'geography_time_limit', 'unlocated_images'], clock);
    if (mode === 'file') return scanSnapshot(300, ['file_limit'], ['file_limit', 'unlocated_images'], clock);
    if (mode === 'deleted') return scanSnapshot(40, [], [], clock);
    if (mode === 'missing') return scanSnapshot(null, ['source_missing'], ['source_missing', 'inventory_unknown'], clock);
    throw new Error('scan_failed');
  };
  const reader = createDownloadOverviewReader({}, { read, now: () => clock });
  const initial = await reader(sessions); mode = 'time'; clock++;
  const kept = await reader(sessions, { refresh: true });
  assert.equal(calls, 3, 'Only one recheck is allowed, even when it is still time limited');
  assert.equal(kept.totals.images, 1217); assert.equal(kept.geography.locatedImages, 1217);
  assert.equal(kept.generatedAt, initial.generatedAt, 'A retained measurement must not claim a new generation time');
  assert(kept.refreshPartialReasons.includes('geography_time_limit'));
  mode = 'file'; const fileLimited = await reader(sessions, { refresh: true });
  assert.equal(calls, 4, 'A hard file cap must not be retried with larger limits');
  assert.equal(fileLimited.totals.images, 1217); assert(fileLimited.refreshPartialReasons.includes('file_limit'));
  mode = 'deleted'; const deleted = await reader(sessions, { refresh: true });
  assert.equal(deleted.totals.images, 40); assert.equal(deleted.refreshPartialReasons, undefined);
  mode = 'missing'; const missing = await reader(sessions, { refresh: true });
  assert.equal(missing.totals.images, null); assert(missing.partialReasons.includes('source_missing'));
  mode = 'time'; const partialAfterMissing = await reader(sessions, { refresh: true });
  assert.equal(partialAfterMissing.totals.images, 676, 'A real missing-source result must invalidate the older complete baseline');
});

test('refresh failure retains committed cache, and a new history revision never inherits the old total', async () => {
  let fail = false, calls = 0;
  const reader = createDownloadOverviewReader({}, { now: () => 1000, read: async () => {
    calls++; if (fail) throw new Error('scan_failed');
    return calls === 1 ? scanSnapshot(1217) : scanSnapshot(null, ['time_limit'], ['time_limit', 'inventory_unknown']);
  } });
  const sessions = [{ id: 'revision', updatedAt: 1 }];
  const committed = await reader(sessions); fail = true;
  await assert.rejects(reader(sessions, { refresh: true }), /scan_failed/);
  assert.strictEqual(await reader(sessions), committed); assert.equal(calls, 2);
  fail = false; const next = await reader([{ id: 'revision', updatedAt: 2 }]);
  assert.equal(next.totals.images, null); assert.equal(next.refreshPartialReasons, undefined);
  assert.equal(calls, 4);
});

test('a real complete refresh observes removed image files instead of keeping a monotonic total', async t => {
  const f = await fixture(t); const output = path.join(f.root, 'removed-output');
  await f.image(output, 'keep.jpg'); const removed = await f.image(output, 'remove.jpg');
  const sessions = [{ id: 'disk-deletion', updatedAt: 1, tools: [jobTool(output)] }];
  const reader = createDownloadOverviewReader();
  assert.equal((await reader(sessions)).totals.images, 2);
  await fs.unlink(removed);
  const current = await reader(sessions, { refresh: true });
  assert.equal(current.totals.images, 1); assert.equal(current.complete, true);
  assert.equal(current.refreshPartialReasons, undefined);
});
