import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { build } from 'esbuild';

const bundled = await build({ entryPoints: [path.resolve('src/lib/agentToolResults.ts')], bundle: true, write: false, platform: 'node', format: 'esm' });
const { summarizeAgentTool: summarize, isLocalAgentResultPath: localPath } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
const tool = (name, output, extra = {}) => ({ id: 'test-tool', name, status: 'completed', output, createdAt: Date.now(), ...extra });
const windows = { platform: 'windows' };
const payload = { workspaceDir: 'D:\\研究\\纽约项目', project: { id: 'project-one', name: '纽约项目' }, revision: 'raw-1', summary: { count: 2500 } };
const callResult = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
const fact = (result, label) => result.facts.find(item => item.label === label)?.value;

test('starting a registered local worker summarizes the existing queue without inventing a new job', () => {
  const result = summarize(tool('panoone.panoon_start_worker', callResult({ registered: true, summary: { online: 1 }, workers: [{ id: 'local' }], job: { jobId: 'existing-399', state: 'queued', total: 399, completed: 0, failed: 0, skippedExisting: 0, percent: 0, outputDir: 'D:\\研究\\已有项目' } })), windows);
  assert.equal(result.name, 'panoon_start_worker');
  assert.equal(fact(result, 'workerRegistered'), true);
  assert.equal(fact(result, 'onlineWorkers'), 1);
  assert.equal(result.jobId, 'existing-399');
  assert.equal(fact(result, 'total'), 399);
});

test('Codex MCP structured content produces a project summary from output only', () => {
  const result = summarize(tool('panoone.panoon_project_create', callResult(payload), { input: { parentDir: 'D:\\different', name: 'input-name' } }), windows);
  assert.equal(result.name, 'panoon_project_create');
  assert.equal(fact(result, 'project'), '纽约项目');
  assert.equal(fact(result, 'records'), 2500);
  assert.deepEqual(result.paths, [{ kind: 'project', path: payload.workspaceDir }]);
});

test('Claude text-block and OpenCode flattened text results use the same real MCP data', () => {
  for (const output of [[{ type: 'text', text: JSON.stringify(payload) }], JSON.stringify(payload), [{ type: 'content', content: { type: 'text', text: JSON.stringify(payload) } }]]) {
    const result = summarize(tool('mcp__panoone__panoon_project_open', output), windows);
    assert.equal(fact(result, 'project'), payload.project.name);
    assert.equal(result.paths[0].path, payload.workspaceDir);
  }
});

test('DSH per-conversation PanoOne namespace keeps the same semantic summary', () => {
  for (const suffix of ['981702e4', '0123456789abcdef', '0123456789abcdef012']) for (const prefix of [`mcp__panoone-chat-${suffix}__`, `panoone-chat-${suffix}.`, `panoone-chat-${suffix}/`, `panoone-chat-${suffix}:`]) {
    const result = summarize(tool(`${prefix}panoon_status`, callResult({ health: { ok: true }, serviceUrl: 'http://127.0.0.1:18787' })));
    assert.equal(result.name, 'panoon_status');
    assert.equal(fact(result, 'health'), true);
    assert.equal(fact(result, 'service'), 'http://127.0.0.1:18787');
  }
  for (const name of ['mcp__panoone-chat-other__panoon_status', 'mcp__other-chat-981702e4__panoon_status', 'mcp__panoone-chat-0123456__panoon_status', 'mcp__panoone-chat-0123456789abcdef0123__panoon_status', 'panoone-chat-0123456.panoon_status', 'panoone-chat-0123456789abcdef0123/panoon_status', 'panoone-chat-981702zz:panoon_status', 'mcp__panoone-chat-981702e4__panoon_status_other']) {
    assert.equal(summarize(tool(name, callResult({ health: { ok: true } }))).name, undefined);
  }
});

test('DSH direct structured download results distinguish completed call from running job', () => {
  const result = summarize(tool('mcp__panoone__panoon_download', { jobId: 'download-1', state: 'running', total: 5000, completed: 400, failed: 3, skippedExisting: 10, percent: 8.26, outputDir: 'D:\\研究\\影像' }), windows);
  assert.equal(result.status, 'completed');
  assert.equal(fact(result, 'taskState'), 'running');
  assert.equal(result.jobId, 'download-1');
  assert.equal(fact(result, 'total'), 5000);
  assert.equal(fact(result, 'percent'), 8.26);
  assert.equal(result.paths[0].kind, 'output');
});

test('MCP isError wins over adapter completed status and suppresses all success actions', () => {
  const output = { ...callResult(payload), isError: true, _meta: { panoonError: { code: 'NOT_FOUND' } } };
  const result = summarize(tool('panoon_project_open', output), windows);
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.facts, []);
  assert.deepEqual(result.paths, []);
  assert.equal(result.jobId, undefined);
});

test('failed, interrupted and in-progress calls never turn stale output into a confirmed result', () => {
  for (const status of ['failed', 'error', 'inProgress', 'in_progress', 'running', 'interrupted', 'cancelled']) {
    const result = summarize(tool('panoon_project_create', callResult(payload), { status }), windows);
    assert.deepEqual(result.facts, []);
    assert.deepEqual(result.paths, []);
  }
});

test('unknown tools, other MCP servers, prose and malformed output stay raw without inferred facts', () => {
  for (const name of ['command', 'other.panoon_project_create', 'mcp__other__panoon_project_create', 'panoon_project_create_fake']) {
    const result = summarize(tool(name, payload), windows);
    assert.equal(result.name, undefined);
    assert.deepEqual(result.facts, []);
    assert.deepEqual(result.paths, []);
  }
  for (const output of ['Project created: ' + JSON.stringify(payload), '{broken', '', null]) {
    assert.deepEqual(summarize(tool('panoon_project_create', output), windows).paths, []);
  }
});

test('input paths and missing output fields never become generated files or navigation actions', () => {
  const result = summarize(tool('panoon_project_create', {}, { input: { workspaceDir: payload.workspaceDir, outputDir: 'D:\\imaginary' } }), windows);
  assert.deepEqual(result.facts, []);
  assert.deepEqual(result.paths, []);
  const incomplete = summarize(tool('panoon_download', { outputDir: 'D:\\not-confirmed' }), windows);
  assert.deepEqual(incomplete.paths, []);
  assert.equal(incomplete.jobId, undefined);
});

test('only absolute local paths for this platform produce directory actions', () => {
  const rejected = ['https://example.com/result', 'file:///D:/result', 'javascript:alert(1)', '\\\\server\\share', '\\\\?\\C:\\device', '//server/share', 'relative/output', '../output', 'D:\\a\\..\\b', 'D:\\out" & calc.exe', 'D:\\out; calc.exe', 'D:\\out\ncalc.exe', 'cmd /c start calc.exe', 'D:\\out:stream', ' D:\\out'];
  for (const value of rejected) {
    assert.equal(localPath(value, 'windows'), false, value);
    const result = summarize(tool('panoon_project_open', { ...payload, workspaceDir: value }), windows);
    assert.deepEqual(result.paths, [], value);
  }
  assert.equal(localPath('D:\\科研 城区\\影像', 'windows'), true);
  assert.equal(localPath('/home/user/images', 'posix'), true);
  assert.equal(localPath('/home/user/images', 'windows'), false);
  assert.equal(localPath('D:\\images', 'posix'), false);
});

test('remote controller output paths are displayed but never opened as local directories', () => {
  const output = { jobId: 'remote-job', state: 'completed', outputDir: 'D:\\images', total: 3, completed: 3 };
  for (const serverUrl of ['https://server.example', 'http://127.0.0.1.example:8787', 'invalid', 'http://user:secret@localhost:8787']) {
    const result = summarize(tool('panoon_job_status', output, { input: { serverUrl } }), windows);
    assert.equal(fact(result, 'output'), 'D:\\images');
    assert.deepEqual(result.paths, []);
  }
  assert.equal(summarize(tool('panoon_job_status', output, { input: { serverUrl: 'http://127.0.0.1:8787' } }), windows).paths.length, 1);
});

test('wait results retain actual task state and time-out without declaring a completed job', () => {
  const result = summarize(tool('panoon_wait', callResult({ kind: 'download', jobId: 'job-one', state: 'running', timedOut: true, snapshot: { jobId: 'job-one', state: 'running', total: 30, completed: 7, percent: 23.3, outputDir: 'D:\\images' } })), windows);
  assert.equal(result.timedOut, true);
  assert.equal(fact(result, 'taskState'), 'running');
  assert.equal(fact(result, 'completed'), 7);
  const mismatched = summarize(tool('panoon_wait', { kind: 'download', jobId: 'one', state: 'running', snapshot: { jobId: 'two', outputDir: 'D:\\wrong' } }), windows);
  assert.deepEqual(mismatched.paths, []);
});

test('area results keep saved-file and exact/truncated meanings separate from total scope completion', () => {
  const result = summarize(tool('panoon_area_result', callResult({ jobId: 'area-one', checkedLocations: 500, uniquePanoIds: 450, successResults: 490, errorResults: 10, savedPath: 'D:\\研究\\result.json', countsExact: true, truncated: true })), windows);
  assert.equal(result.partial, true);
  assert.equal(fact(result, 'panoIds'), 450);
  assert.deepEqual(result.paths, [{ kind: 'saved', path: 'D:\\研究\\result.json' }]);
  assert.equal(fact(result, 'taskState'), undefined);
});

test('service health false, zero counts and missing values remain truthful', () => {
  const service = summarize(tool('panoon_status', callResult({ health: { ok: false }, version: '0.6.0' })), windows);
  assert.equal(fact(service, 'health'), false);
  const result = summarize(tool('panoon_job_status', { jobId: 'empty', state: 'running', total: 0, completed: 0, failed: -1, skippedExisting: '0', percent: 101 }), windows);
  assert.equal(fact(result, 'total'), 0);
  assert.equal(fact(result, 'completed'), 0);
  assert.equal(fact(result, 'failed'), undefined);
  assert.equal(fact(result, 'skipped'), undefined);
  assert.equal(fact(result, 'percent'), undefined);
});

test('prepared project download retains prepared state and never claims images were downloaded', () => {
  const result = summarize(tool('panoon_project_prepare_download', callResult({ ...payload, download: { state: 'prepared', count: 2500, inputPath: 'D:\\研究\\ids.txt', outputDir: 'D:\\研究\\images' } })), windows);
  assert.equal(fact(result, 'preparedCount'), 2500);
  assert.equal(fact(result, 'taskState'), 'prepared');
  assert.equal(fact(result, 'completed'), undefined);
  assert.equal(result.jobId, undefined);
  assert.equal(result.paths.some(item => item.path.endsWith('ids.txt')), false);
});

test('oversized JSON and deeply nested envelopes do not cause unbounded parsing', () => {
  const oversized = JSON.stringify({ ...payload, extra: 'x'.repeat(262144) });
  assert.deepEqual(summarize(tool('panoon_project_create', oversized), windows).facts, []);
  let output = payload;
  for (let index = 0; index < 12; index++) output = { structuredContent: output };
  assert.deepEqual(summarize(tool('panoon_project_create', output), windows).paths, []);
});
