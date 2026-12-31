// Real Agent composer/process and state; the native transport is a fixture.
// This test never starts an agent, model, service, download, or native build.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createAgentFixtureServer as createServer } from './agent-browser-fixture.mjs';
import { agentBoundarySource } from './agent-chat-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-composer');
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, 'fixture.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><style>main{max-width:1050px;margin:auto;padding:16px}</style></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
writeFileSync(path.join(output, 'fixture-mocks.ts'), agentBoundarySource);
writeFileSync(path.join(output, 'fixture.tsx'), `
import React from 'react';import{createRoot}from'react-dom/client';import{useTheme}from'next-themes';
import './fixture-mocks';import{AppThemeProvider,usePalettePreferences}from'../../src/components/AppThemeProvider';
import{AgentChatView}from'../../src/views/AgentChatView';import{setBubbleMaterial}from'../../src/lib/agentChat';import '../../src/styles.css';
function Fixture(){const{setTheme}=useTheme();const{setPalette,setFlavor}=usePalettePreferences();window.__composerAppearance=({palette,theme,flavor})=>{setPalette(palette);setTheme(theme);if(flavor)setFlavor(flavor)};window.__composerMaterial=setBubbleMaterial;return <main><AgentChatView language="zh"/></main>};createRoot(document.getElementById('root')).render(<AppThemeProvider><Fixture/></AppThemeProvider>);
`);
const mockFile = path.join(output, 'fixture-mocks.ts');
const invokeFile = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
const server = await createServer({ root, cacheDir: path.join(output, 'vite-cache'), logLevel: 'error',
  optimizeDeps: { entries: ['.integration/agent-composer/fixture.html'] },
  plugins: [{ name: 'agent-composer-native-boundary', enforce: 'pre', resolveId(source, importer) {
    if (source === '@tauri-apps/api/event' || source === '@/lib/invoke' || source === '@/lib/invoke.ts' || source.replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
    if (!importer || !source.startsWith('.')) return;
    if (path.resolve(path.dirname(importer.split('?')[0]), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
  } }], server: { host: '127.0.0.1', port: 1453, strictPort: true, hmr: false, watch: null, fs: { allow: [root, realpathSync(path.join(root, 'node_modules'))] } } });
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'Use an installed browser; do not download a browser');
const results = [], errors = [], metrics = [];
const record = message => { results.push(message); console.log('PASS ' + message); };
let browser, context, page;
const url = 'http://127.0.0.1:1453/.integration/agent-composer/fixture.html';
const sendCount = () => page.evaluate(() => window.__agentQA.calls.filter(call => call.args?.request?.action === 'send').length);
const geometry = () => page.locator('#agent-draft').evaluate(input => {
  const group = input.closest('[data-slot="input-group"]');
  const style = getComputedStyle(input);
  return { input: input.getBoundingClientRect().height, group: group.getBoundingClientRect().height,
    scrollHeight: input.scrollHeight, clientHeight: input.clientHeight, overflowY: style.overflowY,
    scrollbarWidth: getComputedStyle(input, '::-webkit-scrollbar').width,
    scrollbarButton: getComputedStyle(input, '::-webkit-scrollbar-button').display,
    attachmentCenterOffset: (() => { const button = group.querySelector('.agent-composer-attach button')?.getBoundingClientRect(); const box = group.getBoundingClientRect(); return button ? button.y + button.height / 2 - box.y - box.height / 2 : null; })(),
    fontSize: style.fontSize, background: getComputedStyle(group).backgroundColor,
    documentWidth: document.documentElement.scrollWidth, viewport: innerWidth };
});
const screenshot = name => page.screenshot({ path: path.join(output, name + '.png'), fullPage: true, animations: 'disabled' });
try {
  await server.listen();
  browser = await chromium.launch({ executablePath, headless: true });
  context = await browser.newContext({ viewport: { width: 1180, height: 900 }, reducedMotion: 'reduce' });
  await context.addInitScript(() => { localStorage.setItem('panoon.palette.v1', 'everforest'); localStorage.setItem('panoon.theme.v2', 'dark'); });
  page = await context.newPage();
  page.setDefaultTimeout(15000); page.setDefaultNavigationTimeout(120000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(url);
  // The fixture bundles production components from source. Read current scoped
  // rules too, so this check does not require a separate application build.
  await page.addStyleTag({ content: readFileSync(path.join(root, 'src/components/agent/agent-chat.css'), 'utf8') });
  const draft = page.locator('#agent-draft'); const send = page.getByRole('button', { name: '发送消息', exact: true });
  await draft.waitFor();
  await page.waitForFunction(() => document.querySelector('.agent-chat-client')?.textContent.includes('Codex'));
  const empty = await geometry(); metrics.push({ state: 'empty', ...empty });
  assert(empty.group >= 43 && empty.group <= 45, JSON.stringify(empty));
  assert.equal(empty.fontSize, '14px');
  assert.equal(await draft.getAttribute('rows'), '1');
  assert.equal(await page.locator('.agent-composer [data-align="block-end"]').count(), 0);
  await page.locator('.agent-prompt-examples').getByRole('button', {name: '检查数据'}).click();
  assert.match(await draft.inputValue(), /重复影像/);
  assert.equal(await sendCount(), 0, 'Suggested tasks only fill the draft');
  await draft.fill('');
  await draft.click();
  await page.waitForFunction(() => document.querySelector('#agent-draft')?.closest('[data-slot="input-group"]').getBoundingClientRect().height >= 67);
  await page.waitForTimeout(100);
  const expanded = await geometry(); metrics.push({ state: 'expanded', ...expanded });
  assert(expanded.group >= 67 && expanded.group <= 69, JSON.stringify(expanded));
  assert(Math.abs(expanded.attachmentCenterOffset) <= 1, 'The attachment button must be vertically centered in the expanded input');
  assert.equal(expanded.overflowY, 'hidden', 'An empty expanded composer must not show a placeholder scrollbar');
  await draft.evaluate(input => input.placeholder = 'Describe your study area, data source, and desired output…');
  assert((await geometry()).scrollHeight <= (await geometry()).clientHeight + 1, 'The two-line English placeholder must fit inside the expanded input');
  await screenshot('expanded-empty-no-scrollbar');
  await draft.fill('第一行\n第二行\n第三行');
  const medium = await geometry(); metrics.push({ state: 'multiline', ...medium });
  assert(medium.input > expanded.input + 5 && medium.input < 130, JSON.stringify(medium));
  await draft.fill(Array.from({ length: 35 }, (_, index) => `第 ${index + 1} 行：检查研究区已有的街景项目与下载任务。`).join('\n'));
  const long = await geometry(); metrics.push({ state: 'long', ...long });
  assert(long.input >= 219 && long.input <= 221, JSON.stringify(long));
  assert(long.scrollHeight > long.clientHeight && long.overflowY === 'auto', JSON.stringify(long));
  assert.equal(long.scrollbarWidth, '4px'); assert.equal(long.scrollbarButton, 'none');
  assert(Math.abs(long.attachmentCenterOffset) <= 1, 'The attachment button stays centered when the input grows');
  await screenshot('long-themed-scrollbar');
  await draft.evaluate(input => { input.scrollTop = input.scrollHeight; });
  assert((await draft.evaluate(input => input.scrollTop)) > 0);
  await draft.fill('单行内容');
  assert((await geometry()).group >= 67 && (await geometry()).group <= 69);
  await screenshot('compact-empty-theme');
  record('Official InputGroupTextarea starts in a 44px pill, expands to 68px, grows to 220px, scrolls internally and shrinks after deletion');

  await draft.dispatchEvent('compositionstart', { data: '中文' });
  await draft.evaluate(input => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })));
  assert.equal(await sendCount(), 0);
  await draft.dispatchEvent('compositionend', { data: '中文' });
  await draft.evaluate(input => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true })));
  assert.equal(await sendCount(), 0);
  await draft.press('End'); await draft.press('Shift+Enter');
  assert((await draft.inputValue()).includes('\n')); assert.equal(await sendCount(), 0);
  await draft.fill('检查当前街景项目与任务状态'); await draft.press('Enter');
  await page.getByRole('button', { name: '停止回复', exact: true }).waitFor();
  assert.equal(await sendCount(), 1); assert.equal(await draft.inputValue(), '');
  assert((await geometry()).group <= 43);
  const id = await page.evaluate(() => window.__agentQA.sessions[0].id);
  await page.evaluate(id => window.__agentQA.finish(id, '项目已检查。请核对客户端记录后开始下一步。'), id);
  await send.waitFor();
  record('Composition events, keyCode 229 and Shift+Enter preserve drafts; ordinary Enter sends once and resets the composer');

  const userId = await page.evaluate(id => window.__agentQA.sessions.find(session => session.id === id).messages[0].id, id);
  await page.evaluate(({ id, userId }) => window.__agentQA.patch(id, { processEvents: [
    { id: 'start', userMessageId: userId, kind: 'status', status: 'turn_start', createdAt: Date.now() },
    { id: 'thinking', userMessageId: userId, kind: 'thinking', source: 'codex.reasoning_summary', text: '先检查现有项目与网络设置，再确认下载范围。这里只展示客户端提供的摘要。', createdAt: Date.now() + 1 },
    { id: 'end', userMessageId: userId, kind: 'status', status: 'turn_end', createdAt: Date.now() + 2 },
  ] }), { id, userId });
  const process = page.locator('[data-agent-process="' + userId + '"]');
  await process.getByRole('button', { name: /^执行过程/ }).click();
  await process.getByRole('button', { name: '查看内容 · 思考记录 · Codex', exact: true }).click();
  const hierarchy = await process.evaluate(element => {
    const body = element.querySelector('.agent-process-body');
    const detail = element.querySelector('.agent-process-thought > [data-slot="collapsible-content"]');
    const state = element.querySelector('.agent-process-state');
    return { border: getComputedStyle(body).borderInlineStartWidth, indent: getComputedStyle(body).paddingInlineStart,
      detailBorder: getComputedStyle(detail).borderInlineStartWidth, detailIndent: getComputedStyle(detail).paddingInlineStart,
      stateHeight: state.getBoundingClientRect().height, gap: getComputedStyle(element.querySelector('.agent-process-records')).gap };
  });
  metrics.push({ state: 'process-hierarchy', ...hierarchy });
  assert.equal(hierarchy.border, '1px'); assert.equal(hierarchy.detailBorder, '1px');
  assert.equal(hierarchy.indent, '12px'); assert.equal(hierarchy.detailIndent, '12px');
  assert(hierarchy.stateHeight < 32, JSON.stringify(hierarchy)); assert.equal(hierarchy.gap, '4px');
  assert.equal(await sendCount(), 1);
  await screenshot('process-hierarchy-everforest');
  record('Execution records and expanded client detail have theme border rails, nested indentation and compact status rows without a model request');

  const backgrounds = [];
  for (const appearance of [{ palette: 'everforest', theme: 'dark' }, { palette: 'calcite', theme: 'light' }, { palette: 'catppuccin', theme: 'dark', flavor: 'mocha' }]) {
    await page.evaluate(appearance => window.__composerAppearance(appearance), appearance);
    await page.waitForFunction(palette => document.documentElement.dataset.palette === palette, appearance.palette);
    await page.waitForTimeout(80);
    const measured = await geometry(); backgrounds.push(measured.background); metrics.push({ state: 'theme', ...appearance, ...measured });
    assert(!['rgb(255, 255, 255)', 'rgba(0, 0, 0, 0)'].includes(measured.background), JSON.stringify(measured));
    await screenshot('composer-' + appearance.palette);
  }
  assert.equal(new Set(backgrounds).size, 3);
  for (const material of ['solid', 'cirrus', 'pixel', 'aqua', 'gradient', 'skeuomorphic']) {
    await page.evaluate(material => window.__composerMaterial(material), material);
    await page.locator('.agent-thread[data-material="' + material + '"]').waitFor();
  }
  record('Composer background follows Everforest, Calcite and Catppuccin; all six bubble materials remain available');

  await page.setViewportSize({ width: 390, height: 650 });
  await draft.fill(Array.from({ length: 30 }, () => '窄窗口的多行输入').join('\n'));
  const narrow = await geometry(); metrics.push({ state: 'narrow', ...narrow });
  assert(narrow.input >= 179 && narrow.input <= 181, JSON.stringify(narrow));
  assert(narrow.documentWidth <= narrow.viewport + 1, JSON.stringify(narrow));
  await send.scrollIntoViewIfNeeded();
  const buttonBox = await send.boundingBox(); assert(buttonBox.x >= 0 && buttonBox.x + buttonBox.width <= 391);
  await screenshot('composer-narrow-long');
  await draft.fill('');
  metrics.push({state:'narrow-empty',...await geometry(),...await draft.evaluate(input=>({fieldSizing:getComputedStyle(input).fieldSizing,inlineHeight:input.style.height,empty:input.value==='',placeholderShown:input.matches(':placeholder-shown')}))});
  // Filling dispatches React input; wait for its draft render and the browser's
  // field-sizing layout before measuring, as on the earlier shrink check.
  await page.waitForFunction(() => {
    const input = document.querySelector('#agent-draft');
    return input?.value === '' && input.closest('[data-slot="input-group"]').getBoundingClientRect().height <= 43;
  });
  assert((await geometry()).group <= 43);
  record('390px/650px view uses the 180px cap, preserves internal scrolling and keeps send reachable without horizontal overflow');
  assert.deepEqual(errors, []);
  writeFileSync(path.join(output, 'report.json'), JSON.stringify({ passed: results.length, results, errors, metrics }, null, 2));
  console.log(JSON.stringify({ output, passed: results.length, errors, metrics }, null, 2));
} catch (error) {
  if (page) await screenshot('failure').catch(() => {});
  writeFileSync(path.join(output, 'report.json'), JSON.stringify({ passed: results.length, results, errors, metrics, failure: String(error.stack || error) }, null, 2));
  throw error;
} finally { await context?.close(); await browser?.close(); await server.close(); }
