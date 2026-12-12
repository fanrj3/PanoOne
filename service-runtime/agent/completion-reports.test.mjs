import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { completionFromTool, conversationTitle, genericConversationTitle, localOrigin, readJob, restoreCompletionReport } from './completion-reports.mjs';

const summary = { jobId: '399', state: 'running', total: 10, completed: 3, failed: 1, skippedExisting: 1, percent: 40, outputDir: 'D:\\研究\\影像', serviceUrl: 'http://127.0.0.1:18787' };
const tool = (extra = {}) => ({ id: 'tool-1', name: 'mcp__panoone-chat-0123456789abcdef__panoon_download', userMessageId: 'turn-1', status: 'complete', input: {}, output: summary, ...extra });
const parsed = extra => { const current = tool(extra); return completionFromTool({ tools: [current] }, current); };

test('only complete bundled download tool results with validated local provenance become watchers', () => {
  const result = parsed();
  assert.equal(result.jobId, '399');
  assert.equal(result.id, 'agent:http://127.0.0.1:18787/399');
  assert.equal(result.snapshot.completed, 3);
  assert.equal(result.snapshot.skippedExisting, 1);
  for (const extra of [
    { name: 'shell' }, { name: 'mcp__other__panoon_download' }, { status: 'running' }, { status: 'error' },
    { output: `result: ${JSON.stringify(summary)}` }, { output: { isError: true, structuredContent: summary } },
    { input: '{broken' }, { input: { serverUrl: 'http://remote.example:8787' } },
    { output: { ...summary, serviceUrl: 'http://127.0.0.1:18787/path' } },
    { output: { ...summary, completed: 100 } }, { output: { ...summary, skippedExisting: 4 } },
    { output: { ...summary, percent: -1 } }, { output: { ...summary, outputDir: 'bad\npath' } },
  ]) assert.equal(parsed(extra), undefined, JSON.stringify(extra));
  assert.equal(parsed({ output: { content: [{ type: 'text', text: JSON.stringify(summary) }] } }).jobId, '399');
});

test('wait and registered worker results preserve nested job identity; status origin uses the latest same-turn check', () => {
  assert.equal(parsed({ name: 'panoone.panoon_wait', output: { kind: 'download', jobId: '399', snapshot: summary, serviceUrl: summary.serviceUrl } }).jobId, '399');
  assert.equal(parsed({ name: 'panoon_wait', output: { kind: 'download', jobId: 'different', snapshot: summary, serviceUrl: summary.serviceUrl } }), undefined);
  assert.equal(parsed({ name: 'panoon_start_worker', output: { registered: true, job: { kind: 'download', ...summary }, serviceUrl: summary.serviceUrl } }).jobId, '399');
  assert.equal(parsed({ name: 'panoon_start_worker', output: { registered: false, job: { kind: 'download', ...summary }, serviceUrl: summary.serviceUrl } }), undefined);
  const current = tool({ output: { ...summary, serviceUrl: undefined } }); delete current.output.serviceUrl;
  const status = tool({ id: 'status', name: 'panoon_status', output: { health: { ok: true }, serviceUrl: summary.serviceUrl } });
  assert.equal(completionFromTool({ tools: [status, current] }, current).serviceUrl, summary.serviceUrl);
  assert.equal(completionFromTool({ tools: [status, { ...status, output: { health: { ok: false } } }, current] }, current), undefined);
  assert.equal(completionFromTool({ tools: [{ ...status, userMessageId: 'old' }, current] }, current), undefined);
});

test('restored reports project validated snapshots and reject remote or mismatched persisted origins', () => {
  const record = { ...parsed(), state: 'watching', updatedAt: 123, secret: 'ignored' };
  const restored = restoreCompletionReport({ ...record, snapshot: { ...record.snapshot, arbitrary: 'ignored' } });
  assert.equal(restored.secret, undefined);
  assert.equal(restored.snapshot.arbitrary, undefined);
  assert.equal(restoreCompletionReport({ ...record, serviceUrl: 'http://example.com:8787' }), undefined);
  assert.equal(restoreCompletionReport({ ...record, id: 'wrong' }), undefined);
  assert.equal(restoreCompletionReport({ ...record, snapshot: { ...record.snapshot, failed: -1 } }), undefined);
  assert.equal(localOrigin('http://127.0.0.1:80'), undefined);
});

test('direct status reads bypass proxies, reject mismatched IDs and never issue mutation requests', async t => {
  const requests = [];
  let id = '399';
  const server = http.createServer((req, res) => { requests.push([req.method, req.url]); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ jobId: id, state: 'completed_with_errors', progress: { total: 10, completed: 8, failed: 1, cancelled: 1, skippedExisting: 2 }, options: { outputDir: summary.outputDir } })); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const result = await readJob(origin, '399');
  assert.equal(result.jobState, 'completed_with_errors'); assert.equal(result.snapshot.cancelled, 1); assert.equal(result.snapshot.percent, 100);
  id = '400'; await assert.rejects(readJob(origin, '399'));
  assert.deepEqual(requests, [['GET', '/v1/distributed/jobs/399'], ['GET', '/v1/distributed/jobs/399']]);
});

test('titles skip setup checks and automatic prompts, use actual requests and preserve meaningful titles', () => {
  const user = text => ({ role: 'user', text });
  assert.equal(conversationTitle([user('这是 PanoOne 的只读连接验收，请检查工具'), user('请检查服务状态和网络'), { ...user('自动报告'), origin: 'task_completion' }, user('请帮我下载纽约市中心2公里范围的街景，保存到 D:\\output')]), '下载纽约市中心2公里范围的街景');
  assert.equal(conversationTitle([user('请检查网络后下载维也纳街景')]), '检查网络后下载维也纳街景');
  assert.equal(conversationTitle([user('只读连接验收')]), '');
  assert.equal(genericConversationTitle('这是 PanoOne 只读连接验收'), true);
  assert.equal(genericConversationTitle('维也纳中心街景研究'), false);
  assert.equal(conversationTitle([user('下载某研究区域')]), '下载某研究区域');
  const legacy = '检查 PanoOne 的服务状态、可用工具和网络代理，暂时不要启动下载。';
  const english = 'Check PanoOne service status, available tools and network proxy without starting a download.';
  assert.equal(conversationTitle([user(legacy), user('现在进度如何'), user('请下载纽约街景')]), '下载纽约街景');
  assert.equal(conversationTitle([user(english), user('请采集维也纳街景数据集')]), '采集维也纳街景数据集');
  assert.equal(conversationTitle([user('检查网络后下载纽约街景')]), '检查网络后下载纽约街景');
  assert.equal(conversationTitle([user('现在进度如何'), user('请下载研究区影像')]), '下载研究区影像');
  assert.equal(genericConversationTitle(legacy), true);
  assert.equal(genericConversationTitle(english), true);
  assert.equal(genericConversationTitle('现在进度如何'), true);
  assert.equal(genericConversationTitle('检查网络后下载纽约街景'), false);
});
