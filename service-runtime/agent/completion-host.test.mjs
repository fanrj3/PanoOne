import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentHost } from './host.mjs';

const turn = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) { for (let i = 0; i < 100; i++) { if (predicate()) return; await turn(); } assert.fail('Host operation did not finish'); }
const serviceUrl = 'http://127.0.0.1:18787';
const job = { jobId: '399', state: 'running', total: 10, completed: 2, failed: 0, skippedExisting: 1, percent: 20, outputDir: 'D:\\研究\\结果', serviceUrl };
function fixture(t, readCompletionJob) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'panoone-completion-test-'));
  const hosts = []; const adapters = [];
  const options = { directory: root, mcp: { command: 'never-spawn', args: ['mcp'], env: { PANOON_SERVICE_URL: serviceUrl } }, discovery: async () => [{ id: 'codex', available: true }], readCompletionJob,
    adapterFactory: async options => { const adapter = { options, sends: [], async send(input) { this.sends.push(input); }, async close() {}, async cancel() {} }; adapters.push(adapter); return adapter; } };
  function construct() { const host = new AgentHost(options); clearInterval(host.completionTimer); hosts.push(host); return host; }
  const host = construct();
  t.after(async () => { await Promise.allSettled(hosts.map(host => host.close())); assert.equal(path.dirname(root), os.tmpdir()); assert.ok(path.basename(root).startsWith('panoone-completion-test-')); fs.rmSync(root, { recursive: true, force: true }); });
  return { host, adapters, construct, root };
}
async function start(f) {
  const session = await f.host.request({ action: 'create', agentId: 'codex' });
  await f.host.request({ action: 'send', sessionId: session.id, text: '下载纽约中心研究区街景', _serviceUrl: serviceUrl });
  await until(() => f.adapters[0]?.sends.length);
  return session;
}
function emitJob(f, output = job, id = 'download') { f.adapters[0].options.emit({ type: 'tool', id, name: 'panoone.panoon_download', status: 'complete', output }); }
const terminalJob = { jobId: '399', jobState: 'completed_with_errors', snapshot: { total: 10, completed: 8, failed: 1, cancelled: 1, skippedExisting: 2, percent: 100, outputDir: job.outputDir } };

test('background tracking persists provenance, waits for the active turn and issues exactly one factual report', async t => {
  let reads = 0;
  const f = fixture(t, async (origin, id) => { reads++; assert.equal(origin, serviceUrl); assert.equal(id, '399'); return terminalJob; });
  const session = await start(f); emitJob(f);
  assert.equal(session.completionReports[0].state, 'watching');
  await f.host.pollCompletionReports();
  assert.equal(session.completionReports[0].state, 'ready'); assert.equal(session.messages.length, 2);
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  await until(() => f.adapters[0].sends.length === 2);
  const report = session.completionReports[0];
  assert.equal(report.state, 'reporting'); assert.equal(session.messages.at(-2).origin, 'task_completion');
  assert.equal(session.messages.at(-1).completionReportId, report.id);
  assert.equal(session.title, '下载纽约中心研究区街景');
  assert.match(f.adapters[0].sends[1].text, /Do not create, restart, retry, cancel/);
  assert.match(f.adapters[0].sends[1].text, /"completed":8/);
  assert.match(f.adapters[0].sends[1].text, /"failed":1/);
  const saved = JSON.parse(fs.readFileSync(path.join(f.root, session.id + '.json')));
  assert.equal(saved.completionReports[0].state, 'reporting'); assert.equal(saved.completionReports[0].reportReplyId, session.replyId);
  f.adapters[0].options.emit({ type: 'text', text: '完成8项，其中2项已存在，失败1项，取消1项。' });
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  await f.host.pollCompletionReports(); await turn();
  assert.equal(report.state, 'reported'); assert.equal(f.adapters[0].sends.length, 2); assert.equal(reads, 1);
});

test('Agent failures retain the terminal facts and manual retry only repeats the report', async t => {
  const f = fixture(t, async () => terminalJob); const session = await start(f);
  emitJob(f);
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  await f.host.pollCompletionReports();
  await until(() => f.adapters[0].sends.length === 2);
  f.adapters[0].options.emit({ type: 'done', status: 'error' });
  const report = session.completionReports[0];
  assert.equal(report.state, 'failed'); assert.equal(report.error, 'completion_report_failed');
  await f.host.pollCompletionReports(); assert.equal(f.adapters[0].sends.length, 2);
  await f.host.request({ action: 'retryCompletionReport', sessionId: session.id, reportId: report.id });
  await until(() => f.adapters[1]?.sends.length === 1);
  assert.equal(report.state, 'reporting'); assert.match(f.adapters[1].sends[0].text, /without calling tools/);
  f.adapters[1].options.emit({ type: 'done', status: 'cancelled' });
  assert.equal(report.state, 'failed'); assert.equal(report.error, 'completion_report_cancelled');
});

test('terminal facts already delivered in the current successful reply do not trigger another Agent turn', async t => {
  const f = fixture(t, async () => terminalJob); const session = await start(f);
  emitJob(f, { ...job, state: 'completed_with_errors', completed: 8, failed: 2, percent: 100 });
  f.adapters[0].options.emit({ type: 'text', text: '完成8项，失败2项，结果保存在指定目录。' });
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  await f.host.pollCompletionReports(); await turn();
  assert.equal(session.completionReports[0].state, 'reported'); assert.equal(f.adapters[0].sends.length, 1);
});

test('terminal facts observed before a failed user reply remain manually retryable without an automatic model retry', async t => {
  const f = fixture(t, async () => terminalJob); const session = await start(f);
  emitJob(f, { ...job, state: 'completed', completed: 10, percent: 100 });
  f.adapters[0].options.emit({ type: 'done', status: 'error' });
  await f.host.pollCompletionReports(); await turn();
  assert.equal(session.completionReports[0].state, 'failed'); assert.equal(session.completionReports[0].error, 'completion_report_failed'); assert.equal(f.adapters[0].sends.length, 1);
});

test('an empty successful automatic reply is failed and retryable, including persisted complete-but-empty history', async t => {
  const f = fixture(t, async () => terminalJob); const session = await start(f); emitJob(f);
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  await f.host.pollCompletionReports(); await until(() => f.adapters[0].sends.length === 2);
  f.adapters[0].options.emit({ type: 'text', text: '  \n ' });
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  const report = session.completionReports[0];
  assert.equal(report.state, 'failed'); assert.equal(report.error, 'completion_report_failed');
  await f.host.request({ action: 'retryCompletionReport', sessionId: session.id, reportId: report.id });
  await until(() => f.adapters[0].sends.length === 3);
  session.messages.find(message => message.id === report.reportReplyId).status = 'complete';
  f.host.save(session);
  const restored = f.construct().sessions.get(session.id);
  assert.equal(restored.completionReports[0].state, 'failed'); assert.equal(restored.completionReports[0].error, 'completion_report_interrupted');
  await f.host.pollCompletionReports(); assert.equal(f.adapters[0].sends.length, 3);
});

test('restart resumes watching but never replays an ambiguous in-flight report', async t => {
  const f = fixture(t, async () => terminalJob); const session = await start(f); emitJob(f);
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  f.host.save(session); const restored = f.construct();
  await restored.pollCompletionReports(); await until(() => f.adapters[1]?.sends.length);
  const second = restored.sessions.get(session.id); assert.equal(second.completionReports[0].state, 'reporting');
  const again = f.construct(); const latest = again.sessions.get(session.id);
  assert.equal(latest.completionReports[0].state, 'failed'); assert.equal(latest.completionReports[0].error, 'completion_report_interrupted');
  await again.pollCompletionReports(); assert.equal(f.adapters.length, 2);
});

test('status outages back off without declaring download failure; closing or deleting stops report scheduling', async t => {
  let reads = 0; const f = fixture(t, async () => { reads++; throw new Error('offline'); }); const session = await start(f); emitJob(f);
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  await f.host.pollCompletionReports(); await f.host.pollCompletionReports();
  assert.equal(reads, 1); assert.equal(session.completionReports[0].state, 'watching'); assert.equal(session.completionReports[0].error, 'completion_status_unavailable');
  await f.host.request({ action: 'deleteSession', sessionId: session.id }); await f.host.pollCompletionReports();
  assert.equal(reads, 1); assert.equal(f.adapters[0].sends.length, 1);
  await f.host.close(); await f.host.pollCompletionReports(); assert.equal(reads, 1);
});

test('deleting a conversation reserves it against background reports, new turns and late adapter events', async t => {
  const f = fixture(t, async () => terminalJob); const session = await start(f); emitJob(f);
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  Object.assign(session.completionReports[0], terminalJob, { state: 'ready' });
  let release;
  f.adapters[0].close = () => new Promise(resolve => { release = resolve; });
  const deletion = f.host.request({ action: 'deleteSession', sessionId: session.id });
  assert.equal(f.host.deletingSessions.has(session.id), true);
  await f.host.pollCompletionReports(); await f.host.startCompletionReport(session);
  await assert.rejects(f.host.request({ action: 'send', sessionId: session.id, text: 'must not start' }), /turn_in_progress/);
  assert.equal(f.adapters[0].sends.length, 1);
  release(); await deletion;
  f.adapters[0].options.emit({ type: 'status', text: 'late deleted connection' });
  await turn();
  assert.equal(f.host.sessions.has(session.id), false);
  assert.equal(fs.existsSync(path.join(f.root, session.id + '.json')), false);
  assert.equal(f.host.deletingSessions.has(session.id), false);
});

test('close stops ready report scheduling even when a queued done microtask has not run yet', async t => {
  const f = fixture(t, async () => terminalJob); const session = await start(f); emitJob(f);
  Object.assign(session.completionReports[0], terminalJob, { state: 'ready' });
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  await f.host.close(); await turn(); await f.host.pollCompletionReports();
  assert.equal(f.adapters[0].sends.length, 1); assert.equal(session.completionReports[0].state, 'ready');
});

test('a failed report reservation write never reaches the Agent or silently retries', async t => {
  const f = fixture(t, async () => terminalJob); const session = await start(f); emitJob(f);
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  const save = f.host.save.bind(f.host);
  f.host.save = current => { if (current.completionReports.some(report => ['reporting', 'failed'].includes(report.state))) throw new Error('disk blocked'); save(current); };
  await f.host.pollCompletionReports(); await f.host.pollCompletionReports();
  assert.equal(f.adapters[0].sends.length, 1); assert.equal(session.completionReports[0].state, 'failed'); assert.equal(session.busy, false);
  f.host.save = save;
});

test('safe title migration replaces setup titles and excludes automatic messages without changing meaningful titles', async t => {
  const f = fixture(t, async () => terminalJob); const session = await start(f);
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  session.title = '这是 PanoOne 的只读连接验收'; session.messages.unshift({ role: 'user', text: '这是 PanoOne 的只读连接验收', status: 'complete' });
  f.host.save(session); assert.equal(f.construct().sessions.get(session.id).title, '下载纽约中心研究区街景');
  session.title = '我的街景研究'; f.host.save(session); assert.equal(f.construct().sessions.get(session.id).title, '我的街景研究');
  session.title = '检查 PanoOne 的服务状态、可用工具和网络代理，暂时不要启动下载。';
  session.messages = [{ id: 'setup', role: 'user', text: session.title, status: 'complete' }];
  f.host.save(session); assert.equal(f.construct().sessions.get(session.id).title, '');
});

test('legacy migration watches only the latest user turn with a last confirmed nonterminal job and never reopens known terminal work', async t => {
  const f = fixture(t, async () => terminalJob); const session = await start(f); emitJob(f);
  f.adapters[0].options.emit({ type: 'done', status: 'complete' });
  delete session.completionMigration; delete session.completionReports; f.host.save(session);
  const restored = f.construct().sessions.get(session.id);
  assert.equal(restored.completionReports.length, 1); assert.equal(restored.completionReports[0].state, 'watching'); assert.equal(restored.completionMigration, 1);
  session.tools.push({ ...session.tools[0], id: 'final', output: { ...job, state: 'completed', completed: 10, percent: 100 } });
  f.host.save(session); assert.equal(f.construct().sessions.get(session.id).completionReports.length, 0);
  session.messages.push({ id: 'later-turn', role: 'user', text: '其他问题', status: 'complete' });
  session.tools.pop(); f.host.save(session); assert.equal(f.construct().sessions.get(session.id).completionReports.length, 0);
});
