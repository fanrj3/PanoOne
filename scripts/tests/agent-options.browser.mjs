// Real Agent UI and native-boundary mock. No CLI, model or download is started.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createAgentFixtureServer } from './agent-browser-fixture.mjs';
import { agentBoundarySource } from './agent-chat-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-options');
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, 'fixture.html'), `<!doctype html><html data-window-chrome="custom"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><style>.qa-shell{display:flex;height:100dvh;min-width:0;overflow:hidden}.qa-aside{flex:0 0 208px;background:var(--sidebar);color:var(--sidebar-foreground);padding:24px 16px}.qa-titlebar{position:fixed;inset:0 0 auto 208px;height:38px;border-bottom:1px solid var(--border);background:var(--background);z-index:10}@media(max-width:767px){.qa-aside{display:none}.qa-titlebar{left:0}}</style></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>`);
writeFileSync(path.join(output, 'fixture-mocks.ts'), agentBoundarySource);
writeFileSync(path.join(output, 'fixture.tsx'), `
import React from 'react';import{createRoot}from'react-dom/client';
import './fixture-mocks';import{AppThemeProvider}from'../../src/components/AppThemeProvider';
import{AIIntegrationView}from'../../src/views/AIIntegrationView';import '../../src/styles.css';
const qa=window.__agentQA;const now=Date.now();qa.sessions=[{id:'options-session',agentId:'codex',title:'纽约研究项目',cwd:'D:/研究/纽约',messages:[{id:'u1',role:'user',text:'检查项目',status:'complete',createdAt:now},{id:'a1',role:'assistant',text:'项目可继续处理。',status:'complete',createdAt:now+1}],tools:[],permissions:[],loaded:true,busy:false,createdAt:now,updatedAt:now}];sessionStorage.setItem('panoone.agent.selected','options-session');sessionStorage.setItem('panoone.agent.tab','chat');
createRoot(document.getElementById('root')).render(<AppThemeProvider><div className="qa-shell"><aside className="qa-aside">PanoOne</aside><div className="qa-titlebar"/><main className="workspace" data-slot="workspace" data-agent-workspace="true"><AIIntegrationView language="zh" workspaceContext={{projectName:'纽约',projectPath:'D:/研究/纽约',workspaceRoot:'D:/研究'}}/></main></div></AppThemeProvider>);
`);
const mockFile = path.join(output, 'fixture-mocks.ts');
const invokeFile = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
const server = await createAgentFixtureServer({ root,
  optimizeDeps: { entries: ['.integration/agent-options/fixture.html'] },
  plugins: [{ resolveId(source, importer) {
    if (source === '@tauri-apps/api/event' || source === '@/lib/invoke' || source === '@/lib/invoke.ts' || source.replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
    if (importer && source.startsWith('.') && path.resolve(path.dirname(importer), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
  } }], server: { host: '127.0.0.1', port: 1453, fs: { allow: [root, realpathSync(path.join(root, 'node_modules'))] } } });
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'Use an installed browser, without downloading one');
let browser, context, page, passed = false;
const checks = [], transitions = [], errors = [];
const record = name => { checks.push(name); console.log('PASS ' + name); };
async function openOptions() {
  await page.getByRole('button', { name: '会话选项', exact: true }).click();
  await page.locator('[data-agent-actions]').waitFor();
  // Wait for the opening animation before recording closing/navigation frames.
  await page.waitForFunction(() => { const e=document.querySelector('[data-agent-actions]');return e&&getComputedStyle(e).opacity==='1'&&e.getBoundingClientRect().width>100; });
}
async function sampleNavigation(destination) {
  await openOptions();
  const anchor = await page.locator('[data-agent-actions]').boundingBox();
  await page.evaluate(() => {
    window.__optionFrames=[];window.__optionRecording=true;
    const sample=()=>{if(!window.__optionRecording)return;const e=document.querySelector('[data-agent-actions]');if(e){const b=e.getBoundingClientRect();const s=getComputedStyle(e);window.__optionFrames.push({t:performance.now(),x:b.x,y:b.y,width:b.width,height:b.height,opacity:Number(s.opacity),display:s.display,state:e.dataset.state});}requestAnimationFrame(sample)};requestAnimationFrame(sample);
  });
  await page.locator('[data-agent-actions]').getByRole('button', { name: destination, exact: true }).click();
  await page.locator('[data-agent-actions]').waitFor({ state: 'hidden' });
  await page.getByRole('tab', { name: destination, exact: true }).waitFor();
  await page.waitForTimeout(150);
  const frames = await page.evaluate(() => { window.__optionRecording=false;return window.__optionFrames; });
  const visibleFrames = frames.filter(f => f.display !== 'none' && f.opacity > 0.005 && f.width > 0 && f.height > 0);
  const jumped = visibleFrames.filter(f => f.x < Math.min(20, anchor.x / 2) || f.y < 0 || Math.abs(f.x - anchor.x) > 60 || Math.abs(f.y - anchor.y) > 60);
  const reducedMotion=await page.evaluate(()=>matchMedia('(prefers-reduced-motion: reduce)').matches);
  transitions.push({ destination, reducedMotion, viewport:page.viewportSize(), anchor, frames, jumped });
  assert.equal(await page.getByRole('tab', { name: destination, exact: true }).getAttribute('aria-selected'), 'true');
  assert.equal(await page.getByRole('tab', { name: destination, exact: true }).evaluate(e => e === document.activeElement), true, destination+' target must receive focus after the popup closes');
  await page.getByRole('button', { name: destination === '设置' ? '返回对话' : '去内置对话', exact: true }).click();
  await page.locator('#agent-draft').waitFor();
  assert.equal(await page.locator('#agent-draft').inputValue(), '保留的研究请求草稿');
}
try {
  await server.listen();browser=await chromium.launch({executablePath,headless:true});
  context=await browser.newContext({viewport:{width:1280,height:820},reducedMotion:'no-preference'});
  await context.addInitScript(()=>{localStorage.setItem('panoon.palette.v1','calcite');localStorage.setItem('panoon.theme.v2','light');});
  page=await context.newPage();page.setDefaultTimeout(15000);page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:1453/.integration/agent-options/fixture.html');await page.locator('.agent-message-text').last().waitFor();
  await page.locator('#agent-draft').fill('保留的研究请求草稿');
  for(const destination of ['设置','MCP 接入'])for(let i=0;i<2;i++)await sampleNavigation(destination);
  assert(transitions.every(t=>t.frames.length>0),'Closing transitions must have recorded actual frames');
  const jumps=transitions.flatMap(t=>t.jumped.map(frame=>({destination:t.destination,...frame})));
  assert.equal(jumps.length,0,'Visible options menu must retain its anchored position while navigating; observed '+jumps.length+' displaced frames');
  record('Normal-motion settings/MCP transitions never move a visible menu to the window origin; target focus and drafts remain intact');
  await page.emulateMedia({reducedMotion:'reduce'});await page.setViewportSize({width:390,height:844});
  await sampleNavigation('设置');await sampleNavigation('MCP 接入');
  assert(transitions.every(t=>t.jumped.length===0),'Reduced-motion navigation must also retain the menu anchor');
  record('Reduced-motion navigation at 390px still closes the popup, reaches its target and preserves the draft');
  await openOptions();await page.locator('[data-agent-actions]').getByRole('button',{name:'工作目录与上下文',exact:true}).click();await page.locator('[data-agent-scope]').waitFor();await page.locator('[data-agent-actions]').waitFor({state:'hidden'});
  assert.equal(await page.getByRole('tab',{name:'上下文',exact:true}).getAttribute('aria-selected'),'true');
  record('Directory/context action remains reachable');
  await page.getByRole('tab',{name:'消息',exact:true}).click();await openOptions();await page.locator('[data-agent-actions]').getByRole('button',{name:'删除对话',exact:true}).click();await page.getByRole('alertdialog').waitFor();await page.getByRole('button',{name:'保留',exact:true}).click();await page.getByRole('alertdialog').waitFor({state:'hidden'});await page.keyboard.press('Escape');await page.locator('[data-agent-actions]').waitFor({state:'hidden'});
  assert(await page.evaluate(()=>window.__agentQA.sessions.some(s=>s.id==='options-session')));assert.equal(await page.locator('#agent-draft').inputValue(),'保留的研究请求草稿');
  record('Delete confirmation can be cancelled without removing the conversation or draft');
  assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='send').length),0);assert.deepEqual(errors,[]);passed=true;
  await page.screenshot({path:path.join(output,'ready.png'),fullPage:true});
}catch(error){errors.push({phase:'verification',message:error.message,stack:error.stack});if(page)await page.screenshot({path:path.join(output,'failure.png'),fullPage:true}).catch(()=>{});}
finally{writeFileSync(path.join(output,'report.json'),JSON.stringify({passed,checks,transitions,errors},null,2));console.log(JSON.stringify({passed,checks,transitionCounts:transitions.map(t=>({destination:t.destination,reducedMotion:t.reducedMotion,frames:t.frames.length,jumped:t.jumped.length})),errors,output},null,2));await browser?.close();await server.close();process.exitCode=passed?0:1;}
