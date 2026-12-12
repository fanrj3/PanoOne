// Real Agent view, thread, Markdown and store. Only native IPC/events are
// replaced; this test never invokes a model, controller, Worker or download.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createAgentFixtureServer } from './agent-browser-fixture.mjs';
import { agentBoundarySource } from './agent-chat-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-completion-reports'); mkdirSync(output, { recursive: true });
const secret = 'INTERNAL_COMPLETION_PROMPT_DO_NOT_RENDER_' + 'Observed validated facts, do not call tools. '.repeat(100);
const report = { id: 'agent:http://127.0.0.1:18787/qa-download-001', jobId: 'qa-download-001', serviceUrl: 'http://127.0.0.1:18787', state: 'failed', jobState: 'completed_with_errors', snapshot: { total: 10, completed: 8, failed: 1, cancelled: 1, skippedExisting: 2, percent: 100, outputDir: 'D:/研究/街景' }, updatedAt: 1000, error: 'completion_report_failed' };
const session = { id: 'qa-report-session', agentId: 'codex', title: '纽约街景研究', cwd: 'D:/研究/工作区', loaded: true, busy: false, tools: [], permissions: [], processEvents: [], completionReports: [report], createdAt: 900, updatedAt: 1000,
  messages: [{ id: 'research-request', role: 'user', text: '下载纽约研究区街景', status: 'complete', createdAt: 901 }, { id: 'submitted-response', role: 'assistant', text: '下载任务已提交。', status: 'complete', createdAt: 902 }] };
const boundary = agentBoundarySource.replace("if(r.action==='respond')", `if(r.action==='retryCompletionReport'){
  if(s.busy)throw new Error('turn_in_progress');
  const report=s.completionReports.find((item:any)=>item.id===r.reportId);if(!report||report.state!=='failed')throw new Error('completion_report_not_retryable');
  report.state='reporting';report.error=undefined;s.busy=true;
  const userId='auto-user-'+(++counter),replyId='auto-reply-'+(++counter);
  report.reportUserMessageId=userId;report.reportReplyId=replyId;
  s.messages.push({id:userId,role:'user',origin:'task_completion',completionReportId:report.id,text:${JSON.stringify(secret)},status:'complete',createdAt:++clock},{id:replyId,role:'assistant',origin:'task_completion',completionReportId:report.id,text:'',status:'streaming',createdAt:++clock});
  return publish(s)
 }
 if(r.action==='respond')`) + `
export async function open(){return null}
export function getCurrentWebview(){return {onDragDropEvent:async()=>()=>{}}}
`;
writeFileSync(path.join(output, 'fixture-mocks.ts'), boundary);
writeFileSync(path.join(output, 'fixture.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
writeFileSync(path.join(output, 'fixture.tsx'), `import React from'react';import{createRoot}from'react-dom/client';import'./fixture-mocks';import{AppThemeProvider,usePalettePreferences}from'../../src/components/AppThemeProvider';import{useTheme}from'next-themes';import{AgentChatView}from'../../src/views/AgentChatView';import{useAgentChat}from'../../src/lib/agentChat';
function Fixture(){window.__agentState=useAgentChat();const{setTheme}=useTheme();const{setPalette}=usePalettePreferences();window.__appearance=(mode)=>{setPalette('everforest');setTheme(mode)};return <main data-agent-workspace style={{height:'100dvh',padding:16,overflow:'hidden'}}><AgentChatView language="zh" workspaceContext={{workspaceRoot:'D:/研究/工作区'}}/></main>}createRoot(document.getElementById('root')).render(<AppThemeProvider><Fixture/></AppThemeProvider>);`);
const mockFile = path.join(output, 'fixture-mocks.ts');
const invokeFile = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
const server = await createAgentFixtureServer({ root, optimizeDeps: { entries: ['.integration/agent-completion-reports/fixture.html'] },
  plugins: [{ name: 'completion-report-native-boundary', resolveId(source, importer) {
    if (['@tauri-apps/api/event', '@tauri-apps/plugin-dialog', '@tauri-apps/api/webview', '@/lib/invoke', '@/lib/invoke.ts'].includes(source) || source.replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
    if (importer && source.startsWith('.') && path.resolve(path.dirname(importer.split('?')[0]), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
  } }], server: { host: '127.0.0.1', port: 1471 } });
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync); assert(executablePath);
const checks = [], errors = [], metrics = []; let browser, page, passed = false;
const record = text => { checks.push(text); console.log('PASS ' + text); };
const notices = () => page.locator('[data-agent-completion-report]');
const retry = () => page.getByRole('button', { name: '重试汇报', exact: true });
const screenshot = name => page.screenshot({ path: path.join(output, name + '.png'), fullPage: true, animations: 'disabled' });
async function patch(changes) { await page.evaluate(({ id, changes }) => window.__agentQA.patch(id, changes), { id: session.id, changes }); }
try {
  await server.listen(); browser = await chromium.launch({ executablePath, headless: true });
  page = await browser.newPage({ viewport: { width: 1280, height: 820 }, reducedMotion: 'reduce' }); page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(session => { localStorage.setItem('panoone.agent-chat.qa-host', JSON.stringify({ sessions: [session], settings: { material: 'pixel' }, counter: 0 })); localStorage.setItem('panoon.palette.v1', 'everforest'); localStorage.setItem('panoon.theme.v2', 'dark'); }, session);
  await page.goto('http://127.0.0.1:1471/.integration/agent-completion-reports/fixture.html');
  await page.waitForFunction(() => window.__agentState.ready);
  await page.getByRole('button', { name: '会话列表', exact: true }).click();
  await page.locator(`[data-agent-session-id="${session.id}"]`).click();
  await page.locator('[data-agent-sessions]').waitFor({ state: 'hidden' });
  await notices().waitFor();
  await notices().getByText('任务已结束，Agent 汇报未完成。', { exact: true }).waitFor();
  assert.equal(await retry().isEnabled(), true);
  record('A failed terminal report shows a truthful completion notice and an enabled report-only retry');
  await screenshot('failed-desktop');

  await patch({ busy: true, completionReports: [{ ...report, state: 'ready', error: undefined }] });
  await notices().getByText('任务已结束，当前回复结束后自动汇报。', { exact: true }).waitFor();
  assert.equal(await retry().count(), 0);
  assert.equal(await page.evaluate(() => window.__agentQA.calls.filter(call => call.args?.request?.action === 'retryCompletionReport').length), 0);
  record('A ready report waits behind the active response without offering a duplicate retry or sending another turn');
  await screenshot('ready-desktop');

  await patch({ busy: true, completionReports: [report] }); await retry().waitFor(); assert.equal(await retry().isDisabled(), true);
  await patch({ busy: false }); await page.locator('#agent-draft').fill('保留这段研究草稿');
  const before = await page.evaluate(() => window.__agentQA.calls.length);
  await retry().click();
  const marker = page.locator('.agent-task-completion-marker'); await marker.waitFor();
  const newCalls = await page.evaluate(before => window.__agentQA.calls.slice(before), before);
  assert.deepEqual(newCalls.map(call => [call.command, call.args.request?.action]), [['agent_request', 'retryCompletionReport']]);
  assert.equal(newCalls[0].args.request.reportId, report.id); assert.equal(newCalls[0].args.request.sessionId, session.id);
  assert.equal(newCalls[0].args.request.text, undefined); assert.equal(newCalls[0].args.request.attachments, undefined);
  assert.equal(await page.locator('#agent-draft').inputValue(), '保留这段研究草稿');
  assert.equal(await retry().count(), 0);
  record('Retry sends only retryCompletionReport with the exact report ID, preserves the draft, and disables repeat submission while reporting');

  assert.equal(await marker.getAttribute('role'), 'status');
  assert.equal(await marker.getAttribute('data-role'), null);
  assert.equal(await marker.locator('article, [aria-haspopup]').count(), 0);
  assert.equal(await page.locator('.agent-message-row[data-role="user"]').count(), 1);
  assert.equal(await marker.textContent(), '下载任务已结束，正在汇报结果。');
  assert.equal((await page.locator('body').textContent()).includes('INTERNAL_COMPLETION_PROMPT_DO_NOT_RENDER'), false);
  record('The internal completion prompt becomes a compact system status marker, never a user bubble or visible long prompt');

  const markdown = '## 下载结果\n\n**成功：8**\n\n| 项目 | 数量 |\n| --- | --- |\n| 已存在 | 2 |\n| 失败 | 1 |\n| 取消 | 1 |\n\n输出：`D:/研究/街景`\n\n- 保留已完成文件\n- 检查失败记录\n\n```text\nPANOON DONE\n```';
  await page.evaluate(({ id, text }) => window.__agentQA.finish(id, text), { id: session.id, text: markdown });
  await patch({ completionReports: [{ ...report, state: 'reported', error: undefined }] });
  const reply = page.locator('.agent-message-row[data-role="assistant"]').last();
  await reply.locator('h2').waitFor(); assert.equal(await reply.locator('h2').textContent(), '下载结果');
  assert.equal(await reply.locator('strong').textContent(), '成功：8');
  assert.equal(await reply.getByRole('table').count(), 1); assert.equal(await reply.locator('tbody tr').count(), 3);
  assert.equal(await reply.locator('li').count(), 2); assert.equal(await reply.locator('pre code').textContent(), 'PANOON DONE\n');
  assert.equal(await reply.locator('code').filter({ hasText: 'D:/研究/街景' }).count(), 1);
  assert.equal(await notices().count(), 0); assert.equal(await marker.count(), 1);
  record('An automatic assistant reply retains normal heading, emphasis, table, list, inline path and fenced-code Markdown rendering');

  for (const [width, height, mode] of [[1280, 820, 'dark'], [390, 844, 'light']]) {
    await page.setViewportSize({ width, height }); await page.evaluate(mode => window.__appearance(mode), mode);
    await page.waitForFunction(mode => document.documentElement.dataset.theme === mode, mode); await page.evaluate(() => document.fonts.ready);
    const box = await page.locator('.agent-composer').evaluate(element => { const rect = element.getBoundingClientRect(); return { right: rect.right, bottom: rect.bottom, documentWidth: document.documentElement.scrollWidth }; });
    metrics.push({ width, height, mode, ...box }); assert(box.right <= width + 1); assert(box.bottom <= height + 1); assert(box.documentWidth <= width + 1);
    await screenshot('reported-' + width + '-' + mode);
  }
  record('System completion status and Markdown reports fit dark desktop and light 390px layouts without composer overflow');
  assert.deepEqual(errors, []); passed = true;
} catch (error) {
  errors.push({ message: error.message, stack: error.stack }); await screenshot('failure').catch(() => {}); throw error;
} finally {
  writeFileSync(path.join(output, 'report.json'), JSON.stringify({ passed, checks, errors, metrics, realModelCalls: 0, downloads: 0 }, null, 2)); console.log(JSON.stringify({ passed, checks, errors, output }, null, 2));
  await browser?.close(); await server.close();
}
