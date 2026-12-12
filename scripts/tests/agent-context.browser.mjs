// Render real shadcn context UI with synthetic client metadata only.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-context'); mkdirSync(output, { recursive: true });
const fixture = `import React,{useState}from'react';import{createRoot}from'react-dom/client';import{AppThemeProvider,usePalettePreferences}from'./src/components/AppThemeProvider';import{useTheme}from'next-themes';import{AgentContextPanel}from'./src/components/agent/AgentContextPanel';
const exact={source:'codex.tokenUsage',observedAt:1794200400000,usedTokens:120,contextWindow:1000,lastRequest:{inputTokens:100,outputTokens:20,totalTokens:120,cacheReadTokens:80,cacheWriteTokens:0},cumulativeUsage:{inputTokens:900,outputTokens:100,totalTokens:1000,cacheReadTokens:800,cacheWriteTokens:0}};
const session={messages:[{id:'u',role:'user',text:'test'},{id:'a',role:'assistant',text:'test',clientModel:'client-confirmed-model',usage:{inputTokens:100,outputTokens:20,totalTokens:120},context:exact}],tools:[{id:'t1',name:'panoon_get_job',status:'complete'},{id:'t2',name:'panoon_get_job',status:'error'},{id:'t3',name:'panoon_download_panoramas',status:'complete'}]};
function Fixture(){const[mode,setMode]=useState('full'),[language,setLanguage]=useState('zh');const{setTheme}=useTheme();const{setPalette}=usePalettePreferences();window.__contextQA={setMode,setLanguage,theme:m=>{setPalette('everforest');setTheme(m)}};const data=mode==='empty'?undefined:mode==='partial'?{...session,messages:[{...session.messages[1],context:{source:'dsh.step_end',lastRequest:exact.lastRequest}}]}:session;return <main style={{maxWidth:960,margin:'0 auto',padding:24}}><AgentContextPanel session={data} language={language}/></main>}createRoot(document.getElementById('root')).render(<AppThemeProvider><Fixture/></AppThemeProvider>);`;
const bundle = await build({ absWorkingDir: root, stdin: { contents: fixture, loader: 'tsx', resolveDir: root }, bundle: true, write: false, format: 'esm', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"development"' }, loader: { '.css': 'empty', '.svg': 'dataurl' } });
const assets = path.join(root, 'dist/assets');
const css = readdirSync(assets).filter(name => /^(?:index|AIIntegrationView)-.*\.css$/.test(name)).map(name => readFileSync(path.join(assets, name), 'utf8')).join('\n') + '\n' + readFileSync(path.join(root, 'src/components/agent/agent-context.css'), 'utf8');
const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>';
const server = createServer((request, response) => { const url = new URL(request.url, 'http://localhost'); if (url.pathname === '/') { response.setHeader('Content-Type', 'text/html'); response.end(html); } else if (url.pathname === '/fixture.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(bundle.outputFiles[0].text); } else if (url.pathname === '/fixture.css') { response.setHeader('Content-Type', 'text/css'); response.end(css); } else { const file = path.join(assets, path.basename(url.pathname)); if (existsSync(file) && /\.woff2$/.test(file)) { response.setHeader('Content-Type', 'font/woff2'); response.end(readFileSync(file)); } else { response.statusCode = 404; response.end(); } } });
let browser, page, passed = false; const checks = [], errors = [];
const record = text => { checks.push(text); console.log('PASS ' + text); };
const metric = key => page.locator('[data-context-metric="' + key + '"]');
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync); assert(executablePath);
  browser = await chromium.launch({ executablePath, headless: true }); page = await browser.newPage({ viewport: { width: 1100, height: 900 }, reducedMotion: 'reduce' }); page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + server.address().port); await page.locator('[data-agent-context-panel]').waitFor();
  assert.equal(await metric('current-inputTokens').textContent(), '100'); assert.equal(await metric('current-cacheReadTokens').textContent(), '80'); assert.equal(await metric('current-cacheWriteTokens').textContent(), '0'); assert.equal(await metric('total').textContent(), '1,000'); assert.equal(await metric('total-cacheReadTokens').textContent(), '800');
  assert.equal(await page.getByRole('progressbar').getAttribute('aria-valuenow'), '12'); assert.equal(await metric('tools').textContent(), '3'); assert.equal(await page.getByRole('row').count(), 3); await page.getByText('client-confirmed-model', { exact: true }).waitFor();
  record('Current request, native cumulative usage, explicit zero cache and tool distribution display distinct exact values');
  await page.evaluate(() => window.__contextQA.setMode('partial')); await page.getByText('容量未报告', { exact: true }).waitFor(); assert.equal(await page.getByRole('progressbar').count(), 0); assert.equal(await metric('total').textContent(), '120'); assert.equal(await metric('total-cacheReadTokens').textContent(), '—');
  record('Partial reports retain known usage and leave capacity/cache totals unknown without a fabricated percentage');
  await page.evaluate(() => window.__contextQA.setMode('empty')); await page.getByText('尚无上下文快照', { exact: true }).waitFor(); assert.equal(await metric('total').textContent(), '—'); assert.equal(await metric('turns').textContent(), '0');
  record('Empty context has truthful unknown usage and zero observed turns');
  await page.evaluate(() => window.__contextQA.setMode('full'));
  for (const [width, height, theme] of [[1100, 900, 'dark'], [390, 844, 'light'], [320, 700, 'dark']]) {
    await page.setViewportSize({ width, height }); await page.evaluate(theme => window.__contextQA.theme(theme), theme); await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme); await page.evaluate(() => document.fonts.ready);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true); await page.screenshot({ path: path.join(output, `context-${width}-${theme}.png`), fullPage: true, animations: 'disabled' });
  }
  for (const language of ['en', 'es', 'ja']) { await page.evaluate(language => window.__contextQA.setLanguage(language), language); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true); }
  record('Official components fit 1100/390/320px, both themes and four languages without horizontal overflow');
  assert.deepEqual(errors, []); passed = true;
} finally { writeFileSync(path.join(output, 'report.json'), JSON.stringify({ passed, checks, errors, realModelCalls: 0, downloads: 0 }, null, 2)); await browser?.close(); await new Promise(resolve => server.close(resolve)); }
