// Isolated actual AgentThread rendering. No Agent, model, service or download runs.
// Controlled baseline: remove only the outer Thread memo; retain today's message
// renderer and styles. The saved pre-fix motion source is supplied separately.
// --pixel-cache instead compares only the saved pre-cache Pixel renderer.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-performance');
const pixelCache = process.argv.includes('--pixel-cache');
const baselineVisuals = path.join(root, '.integration/agent-visuals-before-mask-cache.tsx');
const baselineMotion = process.argv.find(value => value.startsWith('--baseline-motion='))?.split('=').slice(1).join('=')
  || path.join(root, '.integration/agent-motion-before-compact.ts');
assert(existsSync(pixelCache ? baselineVisuals : baselineMotion), 'Provide the saved pre-fix source for this controlled comparison');
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'Use installed Chrome or Edge; this test does not download browsers');
const assets = path.join(root, 'dist/assets');
const cssFile = readdirSync(assets).find(name => /^index-.*\.css$/.test(name));
assert(cssFile, 'Build the frontend once before running this performance test');
const css = readFileSync(path.join(assets, cssFile), 'utf8') + '\n' + readFileSync(path.join(root, 'src/components/agent/agent-bubbles.css'), 'utf8');
mkdirSync(output, { recursive: true });

let fixture = `
import React,{useCallback,useState}from'react';import{createRoot}from'react-dom/client';
import{AgentThread}from'./src/components/agent/AgentThread';
const initial=Array.from({length:100},(_,i)=>({id:'m'+i,role:i%2?'assistant':'user',text:(i%2?'已核对研究区域、代理和输出目录。任务仍在运行，可在活动页查看进度。':'请下载纽约时代广场附近的街景，并保留位置元数据。').repeat(i%2?12:2),createdAt:i,status:'complete'}));
function Fixture(){const[messages,setMessages]=useState(initial);const[draft,setDraft]=useState('');const remove=useCallback(id=>setMessages(a=>a.filter(m=>m.id!==id)),[]);const regenerate=useCallback(()=>{},[]);window.__perfCase={append:()=>setMessages(a=>[...a,{id:'new',role:'assistant',text:'新的客户端回复，不应将查看历史的用户拉到底部。'.repeat(3),createdAt:101,status:'complete'}])};return <main style={{padding:16}}><input aria-label="Perf draft" value={draft} onChange={e=>setDraft(e.target.value)}/><div style={{height:600}}><AgentThread messages={messages} material={new URLSearchParams(location.search).get('material')||'pixel'} busy={false} language="zh" onDelete={remove} onRegenerate={regenerate}/></div></main>}createRoot(document.getElementById('root')).render(<Fixture/>);`;
if (pixelCache) fixture = fixture.replace("role:i%2?'assistant':'user'", "role:i%6>=3?'assistant':'user'");

async function bundle(baseline) {
  const result = await build({ absWorkingDir: root, stdin: { contents: fixture, loader: 'tsx', resolveDir: root, sourcefile: 'agent-perf-fixture.tsx' }, bundle: true, write: false, format: 'esm', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"development"' }, loader: { '.css': 'empty' }, plugins: [{ name: 'controlled-perf-baseline', setup(bundler) {
    bundler.onLoad({ filter: /[\\/]AgentThread\.tsx$/ }, ({ path: file }) => {
      let contents = readFileSync(file, 'utf8');
      if (baseline && !pixelCache) {
        assert(contents.includes('export const AgentThread = memo(function AgentThread('));
        contents = contents.replace('export const AgentThread = memo(function AgentThread(', 'export function AgentThread(').replace(/\n\}\);\s*$/, '\n}\n');
      }
      contents = contents.replace('const bubble = useRef<HTMLElement>(null);', 'window.__rowRenders=(window.__rowRenders||0)+1; const bubble = useRef<HTMLElement>(null);');
      return { contents, loader: 'tsx', resolveDir: path.dirname(file) };
    });
    if (baseline && !pixelCache) bundler.onLoad({ filter: /[\\/]agent-motion\.ts$/ }, ({ path: file }) => ({ contents: readFileSync(baselineMotion, 'utf8'), loader: 'ts', resolveDir: path.dirname(file) }));
    bundler.onLoad({ filter: /[\\/]agent-visuals\.tsx$/ }, ({ path: file }) => {
      const contents = readFileSync(baseline && pixelCache ? baselineVisuals : file, 'utf8').replace('function inPixelShape(x: number, y: number, shape: PixelShape) {', 'function inPixelShape(x: number, y: number, shape: PixelShape) { window.__shapeChecks=(window.__shapeChecks||0)+1;');
      return { contents, loader: 'tsx', resolveDir: path.dirname(file) };
    });
  } }] });
  return result.outputFiles[0].text;
}
const bundles = { before: await bundle(true), after: await bundle(false) };
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/fixture.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(bundles[url.searchParams.get('variant')]); }
  else if (url.pathname === '/fixture.css') { response.setHeader('Content-Type', 'text/css'); response.end(css); }
  else if (url.pathname === '/') { response.setHeader('Content-Type', 'text/html'); response.end(`<!doctype html><html class="dark" data-theme="dark" data-palette="everforest" data-contrast="medium"><head><meta charset="utf-8"><link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js?variant=${url.searchParams.get('variant')}"></script></body></html>`); }
  else { response.statusCode = 404; response.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const report = { baseline: pixelCache ? 'Current Thread/motion/styles/stable props; only Pixel renderer uses the saved pre-cache source' : 'Current renderer/styles and stable props; only outer Thread memo removed plus saved pre-fix motion', baselineMotion: pixelCache ? baselineVisuals : baselineMotion, cases: [], pixelParity: [] };
let browser;
try {
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const requestFrame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = callback => requestFrame(time => callback(window.__forcedFrameTime ?? time));
    for (const key of ['offsetTop', 'offsetHeight']) {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, key);
      Object.defineProperty(HTMLElement.prototype, key, { ...descriptor, get() { if (this.matches?.('[data-agent-row]')) window.__offsetReads = (window.__offsetReads || 0) + 1; return descriptor.get.call(this); } });
    }
  });
  const cdp = await context.newCDPSession(page); await cdp.send('Performance.enable');
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(item => [item.name, item.value]));
  async function sample(variant, material, action, work) {
    await page.evaluate(() => {
      window.__offsetReads = 0; window.__rowWrites = 0; window.__rowRenders = 0; window.__shapeChecks = 0; window.__long = [];
      window.__ob?.disconnect(); window.__po?.disconnect();
      window.__ob = new MutationObserver(records => window.__rowWrites += records.filter(record => record.type === 'attributes' && record.attributeName === 'style' && record.target.matches?.('[data-agent-row]')).length);
      window.__ob.observe(document.querySelector('.agent-thread'), { attributes: true, subtree: true });
      window.__po = new PerformanceObserver(list => window.__long.push(...list.getEntries().map(entry => entry.duration))); window.__po.observe({ type: 'longtask', buffered: false });
    });
    const before = await metrics(), start = Date.now(); await work(); await page.waitForTimeout(800); const after = await metrics();
    const value = { variant, material, action, elapsedMs: Date.now() - start, ...Object.fromEntries(['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'LayoutCount', 'RecalcStyleCount'].map(key => [key, +(after[key] - before[key]).toFixed(5)])), ...await page.evaluate(() => ({ rowRenders: window.__rowRenders, rowStyleMutations: window.__rowWrites, rowLayoutReads: window.__offsetReads, shapeChecks: window.__shapeChecks, longTaskMs: window.__long })) };
    report.cases.push(value); console.log(JSON.stringify(value));
  }
  for (const variant of ['before', 'after']) for (const material of pixelCache ? ['pixel'] : ['pixel', 'gradient']) {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto(`http://127.0.0.1:${port}/?variant=${variant}&material=${material}`, { waitUntil: 'domcontentloaded' });
    const draft = page.getByRole('textbox', { name: 'Perf draft', exact: true }); await draft.waitFor(); await page.waitForTimeout(1800);
    await sample(variant, material, 'idle', () => page.waitForTimeout(2000));
    if (!pixelCache) { await draft.focus(); await sample(variant, material, 'type108', () => draft.pressSequentially('A streetview task '.repeat(6), { delay: 12 })); }
    await sample(variant, material, 'append', () => page.evaluate(() => window.__perfCase.append()));
    await sample(variant, material, 'scroll30frames', () => page.evaluate(async () => { const viewport = document.querySelector('[data-slot="scroll-area-viewport"]'); for (let i = 0; i < 30; i++) await new Promise(resolve => requestAnimationFrame(() => { viewport.scrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight - i * 100); resolve(); })); }));
    if (pixelCache) {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      for (const [width, scrollTop, palette] of [[1280, 53, 'everforest'], [1280, 53.5, 'everforest'], [1280, 1243.75, 'everforest'], [1024, 54.25, 'everforest'], [1024, 1243.5, 'catppuccin']]) {
        await page.setViewportSize({ width, height: 820 });
        await page.evaluate(({ scrollTop, palette }) => { document.documentElement.dataset.palette = palette; document.documentElement.dataset.flavor = 'mocha'; document.querySelector('[data-slot="scroll-area-viewport"]').scrollTop = scrollTop; }, { scrollTop, palette });
        await page.waitForTimeout(180);
        const pixels = await page.locator('.agent-pixel-plane').evaluate(canvas => { const values = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data; let hash = 2166136261; for (const value of values) hash = Math.imul(hash ^ value, 16777619); return { width: canvas.width, height: canvas.height, hash: hash >>> 0 }; });
        report.pixelParity.push({ variant, viewportWidth: width, scrollTop, palette, state: 'static', ...pixels });
      }
      for (const state of ['dimmed', 'scaled', 'deleting']) {
        await page.evaluate(state => {
          const viewport = document.querySelector('[data-slot="scroll-area-viewport"]');
          viewport.scrollTop = 1243.5;
          const box = viewport.getBoundingClientRect();
          const bubble = [...document.querySelectorAll('[data-pixel-bubble]')].find(element => { const bounds = element.getBoundingClientRect(); return bounds.bottom > box.top && bounds.top < box.bottom; });
          const row = bubble.closest('[data-agent-row]');
          if (state === 'dimmed') row.dataset.dimmed = 'true';
          if (state === 'scaled') bubble.style.transform = 'scale(.9375,.875)';
          if (state === 'deleting') { window.__forcedFrameTime = 5000; row.dataset.deleteAt = '4880'; }
        }, state);
        await page.waitForTimeout(180);
        const pixels = await page.locator('.agent-pixel-plane').evaluate(canvas => { const values = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data; let hash = 2166136261; for (const value of values) hash = Math.imul(hash ^ value, 16777619); return { width: canvas.width, height: canvas.height, hash: hash >>> 0 }; });
        report.pixelParity.push({ variant, viewportWidth: 1024, scrollTop: 1243.5, palette: 'catppuccin', state, ...pixels });
      }
    }
  }
  assert.deepEqual(errors, []);
  for (const material of pixelCache ? [] : ['pixel', 'gradient']) {
    const before = report.cases.find(value => value.variant === 'before' && value.material === material && value.action === 'type108');
    const after = report.cases.find(value => value.variant === 'after' && value.material === material && value.action === 'type108');
    assert(before.rowRenders >= 10000, 'Controlled baseline must exercise transcript rerendering');
    assert.equal(after.rowRenders, 0, 'Stable composer changes must not rerender completed transcript rows');
  }
  if (pixelCache) for (const before of report.pixelParity.filter(value => value.variant === 'before')) {
    const after = report.pixelParity.find(value => value.variant === 'after' && value.viewportWidth === before.viewportWidth && value.scrollTop === before.scrollTop && value.palette === before.palette && value.state === before.state);
    assert.equal(after.hash, before.hash, `Pixel output must match at ${before.viewportWidth}px / scroll ${before.scrollTop} / ${before.palette} / ${before.state}`);
  }
  if (pixelCache) {
    const before = report.cases.find(value => value.variant === 'before' && value.action === 'scroll30frames');
    const after = report.cases.find(value => value.variant === 'after' && value.action === 'scroll30frames');
    assert(after.shapeChecks < before.shapeChecks / 10, 'Stable silhouettes must reuse cached geometry while scrolling');
    assert.equal(report.cases.find(value => value.variant === 'after' && value.action === 'idle').rowRenders, 0);
  }
} finally {
  writeFileSync(path.join(output, pixelCache ? 'pixel-cache-report.json' : 'report.json'), JSON.stringify(report, null, 2));
  await browser?.close(); await new Promise(resolve => server.close(resolve));
}
