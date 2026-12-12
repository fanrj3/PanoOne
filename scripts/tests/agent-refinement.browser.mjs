// Real Agent entry/chat/settings components and state. Only the native boundary
// is replaced. No agent CLI, model, service, user files, or download is used.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createAgentFixtureServer as createServer } from './agent-browser-fixture.mjs';
import { agentBoundarySource } from './agent-chat-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-refinement');
mkdirSync(output, { recursive: true });
// Explicit fixture CSS is deliberate: .integration is ignored by Tailwind's
// scanner, so fixture-only utility strings would silently omit the sidebar.
writeFileSync(path.join(output, 'fixture.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><style>.qa-shell{display:grid;height:100dvh;min-width:0;grid-template-columns:1fr}.qa-aside{display:none;background:var(--sidebar);border-right:1px solid var(--border)}.qa-main{display:flex;min-width:0;min-height:0;height:100dvh;overflow:hidden;flex-direction:column;padding:0 16px}.qa-main>[data-agent-page-id]{min-height:0;flex:1}.qa-header{display:flex;align-items:center;flex:0 0 96px;border-bottom:1px solid var(--border)}.qa-header h1{font-size:24px;font-weight:600}@media(min-width:640px){.qa-main{padding-left:24px;padding-right:24px}}@media(min-width:768px){.qa-shell{grid-template-columns:208px minmax(0,1fr)}.qa-aside{display:block}}</style></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
writeFileSync(path.join(output, 'fixture-mocks.ts'), agentBoundarySource);
writeFileSync(path.join(output, 'fixture.tsx'), `
import React,{useState} from 'react';import{createRoot}from'react-dom/client';
import './fixture-mocks';import{AppThemeProvider}from'../../src/components/AppThemeProvider';
import{AIIntegrationView}from'../../src/views/AIIntegrationView';import '../../src/styles.css';
import{followedTaskStore}from'../../src/lib/followedTasks';window.__agentFollowedTasks=()=>followedTaskStore.getSnapshot();window.__agentUpdateFollowedTask=(id,progress)=>followedTaskStore.updateProgress(id,progress);
const project={projectName:'城区街景研究',projectPath:'D:/研究/城区项目',workspaceRoot:'D:/研究/PanoOne 工作区'};
function Fixture(){const[lang,setLang]=useState('zh');window.__agentLanguage=setLang;return <AppThemeProvider><div className="qa-shell"><aside aria-hidden="true" className="qa-aside"/><main className="qa-main"><header className="qa-header"><h1>Agent</h1></header><AIIntegrationView language={lang} workspaceContext={project} onOpenActivity={()=>{window.__agentActivity=(window.__agentActivity||0)+1}}/></main></div></AppThemeProvider>};createRoot(document.getElementById('root')).render(<Fixture/>);
`);
const mockFile = path.join(output, 'fixture-mocks.ts');
const invokeFile = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
const server = await createServer({ root, cacheDir: path.join(output, 'vite-cache'), logLevel: 'error',
  optimizeDeps: { entries: ['.integration/agent-refinement/fixture.html'] },
  plugins: [{ name: 'agent-refinement-native-boundary', enforce: 'pre', resolveId(source, importer) {
    if (source === '@tauri-apps/api/event' || source === '@/lib/invoke' || source === '@/lib/invoke.ts' || source.replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
    if (!importer || !source.startsWith('.')) return;
    const resolved = path.resolve(path.dirname(importer.split('?')[0]), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '');
    if (resolved === invokeFile) return mockFile;
  } }], server: { host: '127.0.0.1', port: 1447, strictPort: true, hmr: false, watch: null, fs: { allow: [root, realpathSync(path.join(root, 'node_modules'))] } } });
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'Use an installed browser; do not download a test browser');
const url = 'http://127.0.0.1:1447/.integration/agent-refinement/fixture.html';
const results = [], errors = [], metrics = [];
let browser, context, page;
const record = message => { results.push(message); console.log('PASS ' + message); };
const outer = () => page.getByRole('tablist', { name: 'Agent 页面', exact: true });
async function openPage(name) {
  if (await outer().isVisible()) {
    await outer().getByRole('tab', { name, exact: true }).click();
  } else if (name !== '对话') {
    await page.getByRole('button', { name: '会话选项', exact: true }).click();
    await page.locator('[data-agent-actions]').getByRole('button', { name, exact: true }).click();
  }
  if (name === '对话') await page.locator('#agent-draft').waitFor();
}
async function openConversations() {
  await page.getByRole('button', { name: '会话列表', exact: true }).click();
  await page.locator('[data-agent-sessions]').waitFor();
}
async function chooseConversation(title) {
  await openConversations();
  const sheet = page.locator('[data-agent-sessions]');
  await sheet.locator('[data-agent-session-id]').filter({ hasText: title }).click();
  await sheet.waitFor({ state: 'hidden' });
}
const sendCount = () => page.evaluate(() => window.__agentQA.calls.filter(call => call.args?.request?.action === 'send').length);
async function select(locator, name) {
  await locator.click();
  await page.getByRole('listbox').waitFor();
  await page.getByRole('option', { name, exact: true }).click();
  await page.getByRole('listbox').waitFor({ state: 'hidden' });
}
async function screenshot(name) { await page.screenshot({ path: path.join(output, name + '.png'), fullPage: true, animations: 'disabled' }); }
async function assertNoOverflow(label) {
  const geometry = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth, height: innerHeight }));
  assert(geometry.scrollWidth <= geometry.width + 1, label + ' ' + JSON.stringify(geometry));
  metrics.push({ label, ...geometry });
}
async function assertButtonInViewport(button, label) {
  await button.scrollIntoViewIfNeeded();
  const box = await button.boundingBox();
  const view = page.viewportSize();
  assert(box && box.x >= -1 && box.x + box.width <= view.width + 1 && box.y >= -1 && box.y + box.height <= view.height + 1, label + ' ' + JSON.stringify({ box, view }));
}
try {
  await server.listen();
  browser = await chromium.launch({ executablePath, headless: true });
  context = await browser.newContext({ viewport: { width: 1280, height: 820 }, reducedMotion: 'reduce', permissions: ['clipboard-read', 'clipboard-write'] });
  await context.addInitScript(() => {
    localStorage.setItem('panoon.palette.v1', 'everforest');
    localStorage.setItem('panoon.theme.v2', 'dark');
    localStorage.setItem('panoon.contrast.v1', 'medium');
  });
  page = await context.newPage();
  page.setDefaultTimeout(15000); page.setDefaultNavigationTimeout(120000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(url);
  await page.locator('#agent-draft').waitFor();
  await page.waitForFunction(() => document.querySelector('.agent-chat-client')?.textContent.includes('Codex'));
  assert.equal(Math.round((await page.locator('.qa-aside').boundingBox()).width), 208, 'The desktop fixture must reserve the actual sidebar column');
  assert.equal(await page.getByRole('tab', { name: '消息', exact: true }).getAttribute('aria-selected'), 'true');
  assert.equal(await outer().count(), 0, 'Chat toolbar replaces the outer page tabs');
  assert.equal(await sendCount(), 0);
  record('First visit opens built-in chat directly, with discovered clients and no implicit model request');

  await openPage('设置');
  await page.getByRole('heading', { name: '本机 Agent', exact: true }).waitFor();
  await page.reload();
  assert.equal(await outer().getByRole('tab', { name: '设置', exact: true }).getAttribute('aria-selected'), 'true');
  await page.evaluate(() => sessionStorage.setItem('panoone.agent.tab', 'connection'));
  await page.reload();
  assert.equal(await outer().getByRole('tab', { name: 'MCP 接入', exact: true }).getAttribute('aria-selected'), 'true');
  await page.getByRole('button', { name: '去内置对话', exact: true }).click();
  await page.locator('#agent-draft').waitFor();
  await page.evaluate(() => sessionStorage.setItem('panoone.agent.tab', 'invalid-tab'));
  await page.reload();
  await page.locator('#agent-draft').waitFor();
  assert.equal(await outer().count(), 0);
  record('Saved settings/connection choices survive reload, invalid state falls back to chat, and external setup offers a direct chat route');

  await page.getByRole('tab', { name: '上下文', exact: true }).click();
  const directory = page.getByRole('textbox', { name: '工作目录', exact: true });
  await directory.fill('D:/研究/另一个会话目录');
  await page.getByText('当前工作台项目', { exact: true }).waitFor();
  await page.getByText('D:/研究/城区项目', { exact: true }).waitFor();
  await page.getByRole('tab', { name: '消息', exact: true }).click();
  const draft = page.getByRole('textbox', { name: '发给 Agent 的消息', exact: true });
  await draft.fill('检查城区项目和已有下载任务');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  const firstId = await page.evaluate(() => window.__agentQA.sessions[0].id);
  await page.evaluate(id => window.__agentQA.finish(id, '项目检查已完成，请核对工具返回值。'), firstId);
  await page.getByRole('tab', { name: '上下文', exact: true }).click();
  await page.getByText('工作目录', { exact: true }).waitFor();
  await page.getByText('D:/研究/另一个会话目录', { exact: true }).first().waitFor();
  const sendsBeforeAttach = await sendCount();
  await page.getByRole('button', { name: '附加当前项目路径', exact: true }).click();
  assert.equal(await page.getByRole('tab', { name: '消息', exact: true }).getAttribute('aria-selected'), 'true');
  assert((await draft.inputValue()).includes('D:/研究/城区项目'));
  assert.equal(await sendCount(), sendsBeforeAttach, 'Attaching a project path must only edit the draft');
  await draft.fill('保留在 Codex 会话的未发送草稿');
  await openConversations();
  await select(page.locator('[data-agent-sessions] #agent-client'), 'Claude Code');
  await page.locator('[data-agent-sessions]').waitFor({ state: 'hidden' });
  assert.equal(await draft.inputValue(), '', 'A new agent must not inherit another conversation draft');
  await chooseConversation('检查城区项目和已有下载任务');
  assert.equal(await draft.inputValue(), '保留在 Codex 会话的未发送草稿');
  assert((await page.locator('.agent-chat-client').innerText()).includes('Codex'));
  await page.getByRole('tab', { name: '消息', exact: true }).click();
  record('Context separates the conversation directory from the workbench project; path attachment edits only the draft and the conversation Sheet preserves client/draft isolation');

  const projectPayload = { workspaceDir: 'D:\\研究\\城区项目', project: { id: 'project-1', name: '城区项目' }, totals: { batches: 1, revisions: 2, downloads: 1 }, revision: 'revision-1', summary: {} };
  const observedAt = Date.now();
  const downloadOutput = { jobId: 'job-1', state: 'running', total: 100, completed: 12, failed: 1, skippedExisting: 0, percent: 13, outputDir: 'D:\\研究\\影像' };
  const tools = [
    { id: 'service-status', name: 'panoone.panoon_status', output: { serviceUrl: 'http://127.0.0.1:18787', health: { ok: true } }, status: 'completed', createdAt: observedAt - 1 },
    { id: 'project-created', name: 'panoone.panoon_project_create', input: { workspaceDir: 'D:\\研究\\input-only' }, output: { content: [{ type: 'text', text: JSON.stringify(projectPayload) }], structuredContent: projectPayload }, status: 'completed', createdAt: Date.now() },
    { id: 'download-job', name: 'panoone.panoon_download', output: downloadOutput, status: 'completed', createdAt: observedAt },
    { id: 'remote-job', name: 'panoone.panoon_download', input: { serverUrl: 'http://10.0.0.4:8787' }, output: { ...downloadOutput, jobId: 'remote-1' }, status: 'completed', createdAt: observedAt + 1 },
    { id: 'incomplete-job', name: 'panoone.panoon_job_status', output: { jobId: 'incomplete-1', state: 'running', outputDir: 'D:\\研究\\影像' }, status: 'completed', createdAt: observedAt + 2 },
    { id: 'failed-job', name: 'panoone.panoon_download', output: { isError: true, structuredContent: { ...downloadOutput, jobId: 'failed-1' } }, status: 'completed', createdAt: observedAt + 3 },
    { id: 'failed-project', name: 'panoone.panoon_project_create', output: { isError: true, structuredContent: { workspaceDir: 'D:\\研究\\must-not-open', project: { name: '虚假的成功项目' } }, content: [{ type: 'text', text: 'permission_denied' }] }, status: 'completed', createdAt: Date.now() },
    { id: 'unknown-tool', name: 'other.unknown_tool', output: { workspaceDir: 'D:\\研究\\unknown-output', project: { name: '未知输出' } }, status: 'completed', createdAt: Date.now() },
  ];
  const firstUserId = await page.evaluate(id => window.__agentQA.sessions.find(item => item.id === id).messages.find(message => message.role === 'user').id, firstId);
  const groupedTools = tools.map(tool => ({ ...tool, userMessageId: firstUserId }));
  const processEvents = [
    { id: 'phase-start', userMessageId: firstUserId, kind: 'status', status: 'turn_start', createdAt: Date.now() },
    { id: 'thinking-summary', userMessageId: firstUserId, kind: 'thinking', source: 'codex.reasoning_summary', text: '客户端提供的摘要：先核对已有项目，再检查下载任务。', createdAt: Date.now() + 1 },
    { id: 'project-event', userMessageId: firstUserId, kind: 'tool', toolId: 'project-created', createdAt: Date.now() + 2 },
    { id: 'download-event', userMessageId: firstUserId, kind: 'tool', toolId: 'download-job', createdAt: Date.now() + 3 },
  ];
  await page.evaluate(({ id, tools, processEvents }) => window.__agentQA.patch(id, { tools, processEvents }), { id: firstId, tools: groupedTools, processEvents });
  const process = page.locator('[data-agent-process="' + firstUserId + '"]');
  const processToggle = process.getByRole('button', { name: /^执行过程/ });
  assert.equal(await processToggle.getAttribute('aria-expanded'), 'false');
  const sendsBeforeProcess = await sendCount();
  await processToggle.click();
  await process.getByRole('button', { name: '查看内容 · 思考记录 · Codex', exact: true }).waitFor();
  await process.getByRole('button', { name: '查看内容 · 思考记录 · Codex', exact: true }).click();
  assert((await process.innerText()).includes('客户端提供的摘要：先核对已有项目，再检查下载任务。'));
  await process.getByText('未归组记录：旧记录或过程已超出保留范围，未推断原始顺序。', { exact: true }).waitFor();
  assert.equal(await sendCount(), sendsBeforeProcess, 'Inspecting recorded client process must never submit a model request');
  await screenshot('process-expanded-zh');
  assert.deepEqual(await page.evaluate(() => window.__agentFollowedTasks()), []);
  await process.locator('[data-agent-tool-id="download-job"]').getByRole('button', { name: '查看活动', exact: true }).click();
  const processTask = await page.evaluate(() => window.__agentFollowedTasks()[0]);
  assert.equal(processTask.id, 'agent:http://127.0.0.1:18787/job-1');
  assert.equal(processTask.jobId, 'job-1');
  assert.equal(processTask.source, 'agent');
  assert.equal(processTask.serverUrl, 'http://127.0.0.1:18787');
  assert.equal(processTask.outputDir, 'D:\\研究\\影像');
  assert.equal(processTask.completed, 13);
  assert.equal(processTask.success, 12);
  assert.equal(processTask.failed, 1);
  assert.equal(processTask.pairingCode, '');
  await page.evaluate(id => window.__agentUpdateFollowedTask(id, { state: 'completed_with_errors', completed: 100, success: 99, failed: 1, percent: 100 }), processTask.id);
  await processToggle.click();
  assert.equal(await processToggle.getAttribute('aria-expanded'), 'false');
  record('Each turn keeps recorded client process collapsed by default; explicitly opening the client summary or retained tool records does not invoke the model or invent missing ordering');
  await page.getByRole('tab', { name: /工具轨迹/ }).click();
  const created = page.locator('[data-agent-tool-id="project-created"]');
  await created.getByText('城区项目', { exact: true }).waitFor();
  await created.getByRole('button', { name: '打开项目目录', exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.__agentQA.calls.filter(call => call.command === 'open_path').map(call => call.args.path)), ['D:\\研究\\城区项目']);
  await created.getByRole('button', { name: '查看详情 panoone.panoon_project_create', exact: true }).click();
  await created.getByText('"workspaceDir": "D:', { exact: false }).waitFor();
  const job = page.locator('[data-agent-tool-id="download-job"]');
  await job.getByText('job-1', { exact: true }).waitFor();
  await job.getByRole('button', { name: '查看活动', exact: true }).click();
  assert.equal(await page.evaluate(() => window.__agentActivity), 2);
  assert.equal(await page.evaluate(() => window.__agentFollowedTasks().length), 1, 'Repeated process/trace navigation must reuse the same followed job');
  const latestTask = await page.evaluate(() => window.__agentFollowedTasks()[0]);
  assert.equal(latestTask.state, 'completed_with_errors', 'Reopening an old tool result must not overwrite a newer completed task');
  assert.equal(latestTask.percent, 100);
  for (const id of ['remote-job', 'incomplete-job']) {
    assert.equal(await page.locator('[data-agent-tool-id="' + id + '"]').getByRole('button', { name: '查看活动', exact: true }).count(), 0, 'Remote or incomplete outputs must not offer an untrackable Activity action');
    assert.deepEqual(await page.evaluate(() => window.__agentFollowedTasks().map(task => task.id)), ['agent:http://127.0.0.1:18787/job-1'], 'Remote or incomplete outputs must not invent a local followed task');
  }
  assert.equal(await page.locator('[data-agent-tool-id="failed-job"]').getByRole('button', { name: '查看活动', exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => window.__agentQA.calls.filter(call => call.command === 'ensure_local_service').length), 0, 'Following an Agent task must not switch the workbench controller');
  record('Process and tool-trace Activity actions follow the confirmed same-turn 18787 job once; remote, failed and incomplete outputs cannot fabricate a local task or switch controllers');
  const failed = page.locator('[data-agent-tool-id="failed-project"]');
  await failed.getByText('调用失败', { exact: true }).waitFor();
  assert.equal(await failed.getByRole('button', { name: /打开.*目录/ }).count(), 0);
  assert.equal(await failed.getByText('虚假的成功项目', { exact: true }).count(), 0);
  assert.equal(await page.locator('[data-agent-tool-id="unknown-tool"]').getByRole('button', { name: /打开.*目录|查看活动/ }).count(), 0);
  await screenshot('tool-results-zh');
  record('Known real outputs produce readable summaries and explicit navigation; raw evidence remains available while failed or unknown outputs cannot fabricate success or open actions');

  await page.getByRole('tab', { name: '上下文', exact: true }).click();
  await page.getByText('客户端会话 ID', { exact: true }).waitFor();
  await openPage('设置');
  const duplicates = await page.evaluate(() => {
    const counts = new Map();
    for (const element of document.querySelectorAll('[id]')) counts.set(element.id, (counts.get(element.id) || 0) + 1);
    return [...counts].filter(([, count]) => count > 1);
  });
  assert.deepEqual(duplicates, [], 'Hidden context and settings must not duplicate material control IDs');
  const material = page.getByRole('combobox', { name: '气泡材质', exact: true });
  const materialId = await material.getAttribute('id');
  assert(materialId && await page.locator('label').evaluateAll((labels, id) => labels.some(label => label.htmlFor === id), materialId));
  await material.focus(); await page.keyboard.press('ArrowDown');
  await page.getByRole('listbox').waitFor(); await page.keyboard.press('Escape');
  assert.equal(await material.evaluate(element => document.activeElement === element), true);
  record('Visiting both context and settings keeps IDs unique and preserves labelled, keyboard-operable material selection');

  for (const view of [{ width: 1280, height: 820, name: 'desktop' }, { width: 980, height: 680, name: 'compact-desktop' }, { width: 390, height: 900, name: 'narrow' }, { width: 640, height: 410, name: '200-percent-equivalent' }]) {
    await page.setViewportSize({ width: view.width, height: view.height });
    await openPage('对话');
    await page.getByRole('tab', { name: '消息', exact: true }).click();
    await assertNoOverflow('chat-' + view.name);
    await assertButtonInViewport(page.getByRole('button', { name: '发送消息', exact: true }), 'composer-' + view.name);
    await screenshot('chat-' + view.name);
    await openPage('MCP 接入');
    await page.getByRole('button', { name: '复制 Agent 连接提示词', exact: true }).waitFor();
    await assertNoOverflow('connection-' + view.name);
    await assertButtonInViewport(page.getByRole('button', { name: '复制 Agent 连接提示词', exact: true }), 'copy-' + view.name);
    await screenshot('connection-' + view.name);
  }
  record('Chat and external setup fit desktop, compact, narrow and 200%-equivalent CSS viewports; composer and primary copy remain reachable without horizontal overflow');

  await page.setViewportSize({ width: 1280, height: 820 });
  await openPage('对话');
  await page.getByRole('button', { name: '新建对话', exact: true }).click();
  await page.evaluate(() => { sessionStorage.setItem('panoone.agent.client', 'codex'); sessionStorage.removeItem('panoone.agent.selected'); });
  await page.goto(url + '?unavailable');
  await page.waitForFunction(() => window.__agentQA.calls.some(call => call.args?.request?.action === 'discover'));
  assert.equal(await page.getByRole('button', { name: '发送消息', exact: true }).isDisabled(), true);
  assert(!(await page.locator('[data-agent-chat]').innerText()).includes('MCP 会自动接入当前会话'), 'Unavailable clients must not promise automatic connection');
  await page.getByRole('button', { name: '登录与恢复说明', exact: true }).click();
  await page.locator('[data-agent-chat]').getByText('codex login', { exact: true }).waitFor();
  await screenshot('agent-unavailable-recovery');
  record('Unavailable installed clients expose recovery instead of an automatic-connection promise and cannot submit a request');

  assert.deepEqual(errors, []);
  const report = { passed: results.length, results, errors, metrics, fixture: 'Actual AIIntegrationView, chat/settings/thread and official primitives in a shell-sized test column; native IPC only is mocked. 200% equivalent means 640×410 CSS viewport for a 1280×820 display; no live native or screen-reader claim.' };
  writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ output, ...report }, null, 2));
} catch (error) {
  if (page) await screenshot('failure').catch(() => {});
  writeFileSync(path.join(output, 'report.json'), JSON.stringify({ passed: results.length, results, errors, metrics, failure: String(error.stack || error) }, null, 2));
  throw error;
} finally { await context?.close(); await browser?.close(); await server.close(); }
