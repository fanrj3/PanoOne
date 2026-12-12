// Real composer/store, synthetic native boundary; no model, service or download.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createAgentFixtureServer } from './agent-browser-fixture.mjs';
import { agentBoundarySource } from './agent-chat-fixture.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-queued'); mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, 'fixture.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
writeFileSync(path.join(output, 'fixture-mocks.ts'), agentBoundarySource);
writeFileSync(path.join(output, 'fixture.tsx'), `import React from'react';import{createRoot}from'react-dom/client';import'./fixture-mocks';import{AppThemeProvider}from'../../src/components/AppThemeProvider';import{AgentChatView}from'../../src/views/AgentChatView';import{addAgentDraftAttachment}from'../../src/lib/agentChat';import'../../src/styles.css';window.__queueAttach=(key,file)=>addAgentDraftAttachment(key,file);createRoot(document.getElementById('root')).render(<AppThemeProvider><main style={{height:'100dvh'}}><AgentChatView language="zh"/></main></AppThemeProvider>);`);
const mock = path.join(output, 'fixture-mocks.ts'), invoke = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
const server = await createAgentFixtureServer({ root, optimizeDeps: { entries: ['.integration/agent-queued/fixture.html'] }, plugins: [{ resolveId(source, importer) {
  if (source === '@tauri-apps/api/event' || source === '@/lib/invoke' || source === '@/lib/invoke.ts' || source.replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invoke) return mock;
  if (importer && source.startsWith('.') && path.resolve(path.dirname(importer.split('?')[0]), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invoke) return mock;
} }], server: { host: '127.0.0.1', port: 1468, fs: { allow: [root, realpathSync(path.join(root, 'node_modules'))] } } });
let browser, page; const checks = [], errors = []; let passed = false;
const record = text => { checks.push(text); console.log('PASS ' + text); };
try {
  await server.listen(); const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync); assert(executablePath);
  browser = await chromium.launch({ executablePath, headless: true }); page = await browser.newPage({ viewport: { width: 1180, height: 900 }, reducedMotion: 'reduce' }); page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:1468/.integration/agent-queued/fixture.html'); const draft = page.locator('#agent-draft');
  await draft.waitFor(); await page.waitForFunction(() => document.querySelector('.agent-chat-client')?.textContent.includes('Codex'));
  await draft.fill('下载研究区域街景'); await draft.press('Enter'); const stop = page.getByRole('button', { name: '停止回复', exact: true }); await stop.waitFor();
  assert.equal(await draft.isEnabled(), true); assert.equal(await page.getByRole('button', { name: '添加图片或文件' }).isEnabled(), true);
  const id = await page.evaluate(() => window.__agentQA.sessions[0].id);
  await draft.fill('只下载最近一年'); await draft.press('Enter'); await page.getByText('补充已排队（1），当前回复结束后发送。', { exact: true }).waitFor();
  assert.equal(await draft.inputValue(), ''); assert.equal(await stop.isEnabled(), true);
  const queued = await page.evaluate(() => ({ calls: window.__agentQA.calls.filter(c => c.args?.request?.action === 'send').map(c => c.args.request), session: window.__agentQA.sessions[0] }));
  assert.equal(queued.calls.length, 2); assert.equal(queued.calls[1].queueIfBusy, true); assert.equal(queued.session.messages.length, 2); assert.equal(queued.session.queuedMessages[0].text, '只下载最近一年');
  record('Running composer accepts Enter follow-ups, explicitly queues them, clears the submitted draft and keeps stop/attach available');
  await draft.dispatchEvent('compositionstart'); await draft.fill('中文补充'); await draft.press('Enter'); assert((await draft.inputValue()).startsWith('中文补充')); assert.equal((await page.evaluate(() => window.__agentQA.sessions[0])).queuedMessages.length, 1); await draft.dispatchEvent('compositionend');
  await draft.fill('图像保持原始颜色'); await page.getByRole('button', { name: '排队补充消息' }).click(); await page.getByText('补充已排队（2），当前回复结束后发送。', { exact: true }).waitFor();
  await page.getByRole('button', { name: '移除第 1 条补充', exact: true }).click(); await page.waitForFunction(() => window.__agentQA.sessions[0].queuedMessages.length === 1);
  assert.equal(await page.locator('[data-agent-queued-message]').count(), 1);
  assert.equal(await page.locator('[data-agent-queued-message]').textContent(), '图像保持原始颜色');
  await page.evaluate(id => window.__agentQA.finish(id, '第一轮已完成'), id); await page.waitForFunction(() => window.__agentQA.sessions[0].messages.length === 4);
  assert.equal((await page.evaluate(() => window.__agentQA.sessions[0])).messages[2].text, '图像保持原始颜色');
  record('IME confirmation does not submit, per-item removal works during execution and the next turn follows the preserved queue');
  await draft.fill('暂停后仍然保留这条'); await draft.press('Enter'); await page.locator('[data-agent-queued]').waitFor(); await stop.click();
  const resume = page.getByRole('button', { name: '继续发送', exact: true }); await resume.waitFor(); assert.equal(await draft.isEnabled(), true);
  assert.equal((await page.evaluate(() => window.__agentQA.sessions[0])).queuedMessages[0].text, '暂停后仍然保留这条');
  await resume.click(); await stop.waitFor(); assert.equal((await page.evaluate(() => window.__agentQA.sessions[0])).messages[4].text, '暂停后仍然保留这条');
  const resumeCall = await page.evaluate(() => window.__agentQA.calls.filter(c => c.args?.request?.queuedMessageId).at(-1)?.args.request); assert(resumeCall?.queuedMessageId); assert.equal(resumeCall.action, 'send');
  record('Stop pauses and retains queued text; explicit resume uses the native send path instead of silently replaying');
  await page.evaluate(id => { window.__agentQA.sendError = 'history_write_failed'; window.__queueAttach(id, { id: 'a'.repeat(64), name: '研究区.csv', size: 25, mimeType: 'application/octet-stream', kind: 'file' }); }, id);
  await draft.fill('磁盘恢复后再补充'); await draft.press('Enter'); await page.getByText('聊天记录保存失败。请检查磁盘空间和应用数据目录权限。', { exact: true }).waitFor();
  assert.equal(await draft.inputValue(), '磁盘恢复后再补充'); assert.equal(await page.locator('[data-agent-attachment]').count(), 1); await page.evaluate(() => window.__agentQA.sendError = '');
  record('Failed submission retains the text draft and attachment snapshot for retry');
  await page.setViewportSize({ width: 390, height: 780 }); await draft.fill('窄窗补充'); await draft.press('Enter'); await page.locator('[data-agent-queued]').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const group = await page.locator('.agent-composer-group').boundingBox(); for (const label of ['停止回复', '排队补充消息']) { const box = await page.getByRole('button', { name: label, exact: true }).boundingBox(); assert(box.x >= group.x && box.x + box.width <= group.x + group.width + 1); }
  await page.screenshot({ path: path.join(output, 'queued-390.png'), fullPage: true, animations: 'disabled' });
  record('Narrow composer keeps follow-ups and both action buttons within the input boundary');
  assert.deepEqual(errors, []); passed = true;
} finally { writeFileSync(path.join(output, 'report.json'), JSON.stringify({ passed, checks, errors, modelCalls: 0, downloads: 0 }, null, 2)); await browser?.close(); await server.close(); }
