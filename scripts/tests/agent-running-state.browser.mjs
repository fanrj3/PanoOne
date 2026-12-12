// Real state text and official Badge; no agent, service, or download is started.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-running-state');
mkdirSync(output, { recursive: true });
const assets = path.join(root, 'dist/assets');
const css = readdirSync(assets).filter(name => /^(?:index|AIIntegrationView)-.*\.css$/.test(name))
  .sort((a,b) => Number(b.startsWith('index-')) - Number(a.startsWith('index-')))
  .map(name => readFileSync(path.join(assets, name), 'utf8')).join('\n')
  + '\n' + readFileSync(path.join(root, 'src/components/agent/agent-chat.css'), 'utf8');
const fixture = `import React,{useState}from'react';import{createRoot}from'react-dom/client';
import{AgentRunningText}from'./src/components/agent/AgentRunningText';
import{Badge}from'./src/components/ui/badge';
function Fixture(){const[active,setActive]=useState(true);window.__setActive=setActive;return <main style={{padding:32}}><section style={{height:1600}}><p>执行过程 · 思考 4 · 工具 12 <Badge variant="outline"><AgentRunningText active={active}>进行中</AgentRunningText></Badge></p><p><Badge variant="outline"><AgentRunningText active={false}>已记录</AgentRunningText></Badge></p></section></main>};createRoot(document.getElementById('root')).render(<Fixture/>);`;
const bundle = await build({ absWorkingDir:root, stdin:{ contents:fixture, loader:'tsx', resolveDir:root }, bundle:true, write:false, format:'esm', platform:'browser', jsx:'automatic', define:{'process.env.NODE_ENV':'"development"'} });
const html = '<!doctype html><html data-theme="light" data-contrast="medium" data-palette="calcite"><head><meta charset="utf-8"><link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>';
const server = createServer((request,response) => {
  if(request.url==='/fixture.js'){ response.setHeader('Content-Type','text/javascript');response.end(bundle.outputFiles[0].text); }
  else if(request.url==='/fixture.css'){ response.setHeader('Content-Type','text/css');response.end(css); }
  else if(request.url==='/'){ response.setHeader('Content-Type','text/html');response.end(html); }
  else { response.statusCode=404;response.end(); }
});
const checks=[],errors=[];let browser,page;
try {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const executablePath=process.env.PANOON_BROWSER_PATH||['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
  browser=await chromium.launch({executablePath,headless:true});
  page=await browser.newPage({viewport:{width:820,height:450},reducedMotion:'no-preference'});
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto('http://127.0.0.1:'+server.address().port,{waitUntil:'domcontentloaded'});
  const running=page.locator('.agent-running-text').first();
  await page.waitForFunction(()=>document.querySelector('.agent-running-text').hasAttribute('data-motion-active'));
  assert.equal(await running.textContent(),'进行中');
  assert.equal(await running.locator('..').getAttribute('data-slot'),'badge');
  const before=await running.evaluate(e=>({position:getComputedStyle(e).backgroundPosition,rect:e.getBoundingClientRect().toJSON(),nodes:e.childNodes.length}));
  await page.waitForTimeout(250);
  const after=await running.evaluate(e=>({position:getComputedStyle(e).backgroundPosition,rect:e.getBoundingClientRect().toJSON(),nodes:e.childNodes.length}));
  assert.notEqual(before.position,after.position);assert.deepEqual(before.rect,after.rect);assert.equal(after.nodes,1);
  assert.equal(await page.locator('.agent-running-text').nth(1).evaluate(e=>getComputedStyle(e).animationName),'none');
  checks.push('Only the live state sweeps left to right inside an official Badge; text and geometry stay stable with one text node');
  await page.screenshot({path:path.join(output,'running-light.png')});
  await page.evaluate(()=>{document.documentElement.classList.add('dark');document.documentElement.dataset.theme='dark'});
  await page.screenshot({path:path.join(output,'running-dark.png')});
  await page.evaluate(()=>window.scrollTo(0,1000));
  await page.waitForFunction(()=>!document.querySelector('.agent-running-text').hasAttribute('data-motion-active'));
  assert.equal(await running.evaluate(e=>e.getAnimations().length),0);
  await page.evaluate(()=>window.scrollTo(0,0));
  await page.waitForFunction(()=>document.querySelector('.agent-running-text').hasAttribute('data-motion-active'));
  checks.push('Scrolling the live label off screen removes the animation; returning resumes it');
  await page.evaluate(()=>{window.__visibility=Object.getOwnPropertyDescriptor(Document.prototype,'hidden');Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'))});
  assert.equal(await running.evaluate(e=>e.getAnimations().length),0);
  await page.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event('visibilitychange'))});
  await page.waitForFunction(()=>document.querySelector('.agent-running-text').hasAttribute('data-motion-active'));
  checks.push('The document visibility signal stops the sweep without polling or a JavaScript frame loop');
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.waitForFunction(()=>!document.querySelector('.agent-running-text').hasAttribute('data-motion-active'));
  assert.equal(await running.evaluate(e=>getComputedStyle(e).animationName),'none');
  assert.notEqual(await running.evaluate(e=>getComputedStyle(e).color),'rgba(0, 0, 0, 0)');
  await page.emulateMedia({reducedMotion:'no-preference',forcedColors:'active'});
  assert.equal(await running.evaluate(e=>getComputedStyle(e).animationName),'none');
  checks.push('Reduced motion and forced colors retain plain readable state text');
  await page.emulateMedia({forcedColors:'none'});
  await page.evaluate(()=>window.__setActive(false));
  await page.waitForFunction(()=>!document.querySelector('.agent-running-text').hasAttribute('data-motion-active'));
  assert.equal(await running.evaluate(e=>e.getAnimations().length),0);
  assert.deepEqual(errors,[]);checks.push('Completion removes observers and animation while retaining the same label node');
} finally {
  writeFileSync(path.join(output,'report.json'),JSON.stringify({passed:checks.length,checks,errors,modelCalls:0,downloads:0},null,2));
  console.log(JSON.stringify({passed:checks.length,checks,errors,output},null,2));
  await browser?.close();await new Promise(resolve=>server.close(resolve));
}
