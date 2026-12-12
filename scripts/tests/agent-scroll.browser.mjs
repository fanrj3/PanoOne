// Actual message renderer, with a long local fixture; never starts an Agent.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-scroll');
const baseline = process.argv.includes('--baseline');
mkdirSync(output, { recursive: true });
const html = '<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><link rel="stylesheet" href="./fixture.css"></head><body><div id="root"></div><script type="module" src="./fixture.js"></script></body></html>';
writeFileSync(path.join(output, 'fixture.html'), html);
writeFileSync(path.join(output, 'fixture.tsx'), `
import React,{useCallback,useState}from'react';import{createRoot}from'react-dom/client';
import{AppThemeProvider}from'../../src/components/AppThemeProvider';
import{AgentThread}from'../../src/components/agent/AgentThread';import'../../src/styles.css';
import{Collapsible,CollapsibleContent,CollapsibleTrigger}from'../../src/components/ui/collapsible';import{Button}from'../../src/components/ui/button';
const short=new URLSearchParams(location.search).has('short');
const initial=Array.from({length:short?2:100},(_,i)=>({id:'message-'+i,role:i%2?'assistant':'user',text:(i%2?'已核对研究区域、代理和输出目录。任务仍在运行，可在活动页查看进度。':'请下载纽约时代广场附近的街景，并保留位置元数据。').repeat(i%2?12:2),createdAt:i,status:'complete'}));
function Fixture(){const[messages,setMessages]=useState(initial);const[expanded,setExpanded]=useState(true);const renderProcess=useCallback(m=>short&&m.role==='user'?<Collapsible open={expanded} onOpenChange={setExpanded}><CollapsibleTrigger asChild><Button>Toggle QA process</Button></CollapsibleTrigger><CollapsibleContent><div style={{height:1200}}>Long execution process fixture</div></CollapsibleContent></Collapsible>:null,[expanded]);window.__scrollCase={append:()=>setMessages(a=>[...a,{id:'new-message',role:'assistant',text:'新的客户端回复，不应强制将正在查看历史消息的用户拉到底部。',createdAt:101,status:'complete'}])};return <main style={{padding:16}}><div style={{height:600}}><AgentThread messages={messages} material="pixel" busy={false} language="zh" renderProcess={renderProcess} onDelete={id=>setMessages(a=>a.filter(m=>m.id!==id))} onRegenerate={()=>{}}/></div></main>}createRoot(document.getElementById('root')).render(<AppThemeProvider><Fixture/></AppThemeProvider>);
`);
// Bundle the actual components in memory. Reuse the built app CSS rather than
// starting Vite's dependency scanner and watcher for a single browser fixture.
const assets = path.join(root, 'dist/assets');
const stylesheet = readdirSync(assets).find(name => /^index-.*\.css$/.test(name));
assert(stylesheet, 'Build the frontend once before running the scroll test');
const css = readFileSync(path.join(assets, stylesheet), 'utf8') + '\n' + readFileSync(path.join(root, 'src/components/agent/agent-bubbles.css'), 'utf8');
const bundle = await build({ absWorkingDir: root, entryPoints: [path.join(output, 'fixture.tsx')], bundle: true, write: false, format: 'esm', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"development"' }, loader: { '.css': 'empty' } });
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/fixture.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(bundle.outputFiles[0].text); }
  else if (url.pathname === '/fixture.css') { response.setHeader('Content-Type', 'text/css'); response.end(css); }
  else if (url.pathname === '/fixture.html') { response.setHeader('Content-Type', 'text/html'); response.end(html); }
  else {
    const filename = path.basename(url.pathname);
    const font = [path.join(assets, filename), path.join(root, 'src/components/agent/assets', filename)].find(file => /\.woff2$/.test(filename) && existsSync(file));
    if (font) { response.setHeader('Content-Type', 'font/woff2'); response.end(readFileSync(font)); }
    else { response.statusCode = 404; response.end(); }
  }
});
let browser, page;
const errors = [];
const report = { baseline };
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
  browser = await chromium.launch({executablePath,headless:true});
  page = await browser.newPage({viewport:{width:1280,height:820}});
  page.setDefaultNavigationTimeout(120000);
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>{
    window.__paint={frames:0,milliseconds:0,media:0};
    const media=window.matchMedia.bind(window);
    window.matchMedia=(...args)=>{window.__paint.media++;return media(...args)};
    for(const method of ['fillRect','putImageData']){
      const original=CanvasRenderingContext2D.prototype[method];
      CanvasRenderingContext2D.prototype[method]=function(...args){const start=performance.now();const result=original.apply(this,args);if(this.canvas.classList.contains('agent-pixel-plane')){window.__paint.frames++;window.__paint.milliseconds+=performance.now()-start}return result};
    }
  });
  await page.goto(`${baseURL}/fixture.html`,{waitUntil:'domcontentloaded'});
  await page.waitForSelector('.agent-pixel-plane');
  await page.waitForTimeout(1800);
  const reset=()=>page.evaluate(()=>{window.__paint={frames:0,milliseconds:0,media:0}});
  await reset();await page.waitForTimeout(500);
  report.idle=await page.evaluate(()=>({...window.__paint,nodes:document.querySelectorAll('.agent-thread *').length}));
  await page.waitForFunction(()=>{const e=document.querySelector('.agent-thread-scroll [data-slot="scroll-area-viewport"]');return e&&e.scrollHeight>e.clientHeight+1000});
  await reset();
  report.scroll=await page.evaluate(async()=>{
    const viewport=document.querySelector('.agent-thread-scroll [data-slot="scroll-area-viewport"]');
    const durations=[];let previous=performance.now();
    for(let i=0;i<45;i++)await new Promise(resolve=>requestAnimationFrame(now=>{durations.push(now-previous);previous=now;viewport.scrollTop=Math.max(0,viewport.scrollHeight-viewport.clientHeight-i*100);resolve()}));
    const sorted=durations.slice(2).sort((a,b)=>a-b);
    return {...window.__paint,p95FrameMs:sorted[Math.floor(sorted.length*.95)],maxFrameMs:Math.max(...durations.slice(2))};
  });
  await page.waitForTimeout(550);
  const before=await page.locator('[data-slot="scroll-area-viewport"]').evaluate(e=>e.scrollTop);
  assert(before>0,'The fixture must scroll through real message history');
  await page.evaluate(()=>window.__scrollCase.append());await page.waitForTimeout(900);
  const after=await page.locator('[data-slot="scroll-area-viewport"]').evaluate(e=>e.scrollTop);
  report.historyScroll={before,after};
  await reset();await page.waitForTimeout(550);
  report.settled=await page.evaluate(()=>window.__paint);
  await page.emulateMedia({reducedMotion:'reduce'});await page.waitForTimeout(500);
  await reset();await page.waitForTimeout(300);
  report.reducedMotion=await page.evaluate(()=>window.__paint);
  if(!baseline){
    assert.equal(report.idle.frames,0,'Idle pixel faces must stop drawing');
    assert(report.scroll.frames>0,'Scrolling must redraw the pixel faces');
    assert(report.scroll.media<100,'Motion preference must not be queried per cell');
    assert.equal(report.settled.frames,0,'Pixel drawing must settle after a reply');
    assert.equal(report.reducedMotion.frames,0,'Reduced motion must settle');
    assert(Math.abs(after-before)<5,'Incoming replies must preserve a scrolled-up reading position');
    assert(report.idle.nodes<6000,'Completed history should not create one span per Chinese character');
  }
  assert.deepEqual(errors,[]);
  await page.screenshot({path:path.join(output,baseline?'baseline.png':'optimized.png'),fullPage:true});
  if(!baseline){
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.goto(`${baseURL}/fixture.html?short`,{waitUntil:'domcontentloaded'});
    await page.locator('[data-agent-row]').last().waitFor();
    await page.waitForTimeout(700);
    // Keep a pinned thread while the long execution section shrinks beneath it.
    await page.evaluate(()=>document.querySelector('[data-slot="collapsible-trigger"]').click());
    await page.locator('[data-slot="collapsible-content"]').waitFor({state:'hidden'});
    await page.waitForTimeout(1600);
    await page.waitForFunction(()=>[...document.querySelectorAll('[data-agent-row]')].every(e=>Math.abs(new DOMMatrix(getComputedStyle(e).transform).m42)<.5),null,{timeout:6000});
    await page.waitForTimeout(400);
    report.collapse=await page.evaluate(()=>{const viewport=document.querySelector('.agent-thread-scroll [data-slot="scroll-area-viewport"]');const box=viewport.getBoundingClientRect();return {height:viewport.scrollHeight,client:viewport.clientHeight,rows:[...document.querySelectorAll('[data-agent-row]')].map(e=>({top:e.getBoundingClientRect().top,bottom:e.getBoundingClientRect().bottom,offset:new DOMMatrix(getComputedStyle(e).transform).m42})),top:box.top,bottom:box.bottom}});
    assert(report.collapse.rows.every(row=>Math.abs(row.offset)<.5),'Collapsing a process must settle every message spring');
    assert(report.collapse.height<=report.collapse.client+1,'Settled short conversation must not retain transformed scroll overflow');
    assert(report.collapse.rows.every(row=>row.top>=report.collapse.top-1&&row.bottom<=report.collapse.bottom+1),'Both messages must return to the visible viewport');
    await reset();await page.waitForTimeout(350);report.collapse.settled=await page.evaluate(()=>window.__paint);
    assert.equal(report.collapse.settled.frames,0,'The collapsed conversation must stop painting');
    await page.screenshot({path:path.join(output,'collapsed-process-settled.png'),fullPage:true});
  }
} finally {
  writeFileSync(path.join(output,baseline?'baseline.json':'report.json'),JSON.stringify({...report,errors},null,2));
  console.log(JSON.stringify({...report,errors,output},null,2));
  await browser?.close();await new Promise(resolve => server.close(resolve));
}
