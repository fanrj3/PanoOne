// Real Agent view and official shadcn controls, with an isolated native boundary.
// No client, model, service, project or download is started.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createAgentFixtureServer } from './agent-browser-fixture.mjs';
import { agentBoundarySource } from './agent-chat-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-permissions');
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, 'fixture.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
writeFileSync(path.join(output, 'fixture-mocks.ts'), agentBoundarySource.replace("if(r.action==='respond'){s.permissions=", "if(r.action==='respond'){if(qa.respondError)throw new Error(qa.respondError);s.permissions="));
writeFileSync(path.join(output, 'fixture.tsx'), `
import React from 'react';import{createRoot}from'react-dom/client';import './fixture-mocks';
import{AppThemeProvider}from'../../src/components/AppThemeProvider';import{AIIntegrationView}from'../../src/views/AIIntegrationView';import '../../src/styles.css';
const qa=window.__agentQA,now=Date.now();qa.sessions=[{id:'permission-session',agentId:'codex',title:'纽约街景研究',cwd:'D:/研究/纽约',messages:[{id:'u1',role:'user',text:'在已有项目中准备街景下载。',status:'complete',createdAt:now},{id:'a1',role:'assistant',text:'我会先检查已有项目和任务。',status:'streaming',createdAt:now+1}],tools:[],permissions:[],loaded:true,busy:true,createdAt:1,updatedAt:1}];sessionStorage.setItem('panoone.agent.selected','permission-session');sessionStorage.setItem('panoone.agent.tab','chat');
createRoot(document.getElementById('root')).render(<AppThemeProvider><main className="workspace" style={{height:'100dvh',padding:0}} data-agent-workspace="true"><AIIntegrationView language="zh"/></main></AppThemeProvider>);
`);
const mockFile = path.join(output, 'fixture-mocks.ts'), invokeFile = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
const server = await createAgentFixtureServer({ root, optimizeDeps: { entries: ['.integration/agent-permissions/fixture.html'] },
  plugins: [{ resolveId(source, importer) {
    if (source === '@tauri-apps/api/event' || source === '@/lib/invoke' || source === '@/lib/invoke.ts' || source.replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
    if (importer && source.startsWith('.') && path.resolve(path.dirname(importer), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
  } }], server: { host: '127.0.0.1', port: 1457 } });
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'Use an installed browser');
const checks = [], errors = [], motion = [];
let browser, context, page, passed = false;
const record = name => { checks.push(name); console.log('PASS ' + name); };
async function beginArrivalSample() {
  await page.evaluate(() => {
    window.__permissionArrival = [];
    const start = performance.now();
    const tick = () => {
      const element = document.querySelector('.agent-permission-presence');
      const style = element && getComputedStyle(element);
      window.__permissionArrival.push({ t: performance.now() - start, height: element?.getBoundingClientRect().height || 0, opacity: style ? Number(style.opacity) : 0, transform: style?.transform || 'none' });
      if (performance.now() - start < 350) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}
async function verifyArrival(reduced = false) {
  await page.waitForTimeout(380);
  const frames = await page.evaluate(() => window.__permissionArrival);
  const visible = frames.filter(frame => frame.height > 0);
  assert(visible.some(frame => frame.opacity > 0 && frame.opacity < .99), JSON.stringify(frames));
  assert(visible.at(-1).opacity > .99, JSON.stringify(frames));
  if (reduced) assert(visible.every(frame => frame.transform === 'none'), JSON.stringify(frames));
  else assert(visible.some(frame => frame.height < visible.at(-1).height - 5), JSON.stringify(frames));
  motion.push({ phase: 'arrival', reduced, frames });
}
async function request(id, extra = {}) {
  await page.evaluate(({ id, extra }) => window.__agentQA.patch('permission-session', { permissions: [{ requestId:id,title:'Allow the panoone MCP server to run tool "panoon_project_create"?',details:{reason:'创建研究项目，用来保存纽约时代广场的采集结果。',_meta:{codex_approval_kind:'mcp_tool_call',tool_description:'创建项目；已有同名目录不覆盖。',tool_params:{name:'TimesSquare_1km_100m_history',parentDir:'C:/Users/研究员/Documents/PanoOn/workspace'}}},createdAt:Date.now(),...extra}] }), {id,extra});
  await page.locator(`[data-agent-permission="${id}"]`).waitFor();
}
async function sampleApproval(id, reduced = false) {
  await page.evaluate(() => {window.__permissionFrames=[];const start=performance.now();const tick=()=>{const e=document.querySelector('.agent-permission-presence');window.__permissionFrames.push({t:performance.now()-start,height:e?.getBoundingClientRect().height||0,opacity:e?Number(getComputedStyle(e).opacity):0,exiting:e?.hasAttribute('data-exiting')||false});if(performance.now()-start<310)requestAnimationFrame(tick)};requestAnimationFrame(tick)});
  await page.getByRole('button',{name:'仅允许这次',exact:true}).click();
  await page.locator(`[data-agent-permission="${id}"]`).waitFor({state:'detached'});
  await page.waitForTimeout(100);
  const frames = await page.evaluate(()=>window.__permissionFrames); motion.push({reduced,frames});
  const visible=frames.filter(frame=>frame.exiting&&frame.height>0);
  assert(visible.length>0,JSON.stringify(frames));
  assert(visible.some(frame=>frame.opacity<0.99&&frame.opacity>0),JSON.stringify(frames));
  if(!reduced)assert(visible.some(frame=>frame.height<frames[0].height-5),JSON.stringify(frames));
}
try {
  await server.listen();browser=await chromium.launch({executablePath,headless:true});context=await browser.newContext({viewport:{width:1280,height:820},reducedMotion:'no-preference'});
  await context.addInitScript(()=>{localStorage.setItem('panoon.palette.v1','everforest');localStorage.setItem('panoon.theme.v2','dark')});
  page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(12000);
  await page.goto('http://127.0.0.1:1457/.integration/agent-permissions/fixture.html');await page.locator('#agent-draft').waitFor();
  for(const file of ['agent-chat.css','agent-permissions.css'])await page.addStyleTag({content:readFileSync(path.join(root,'src/components/agent',file),'utf8')});
  await beginArrivalSample();await request('readable');await verifyArrival();
  await page.getByText('创建研究项目，用来保存纽约时代广场的采集结果。',{exact:true}).waitFor();
  assert.equal(await page.locator('.agent-permission-json').count(),0);
  assert.equal(await page.locator('.agent-permission-tool').innerText(),'操作\npanoon_project_create');
  await page.screenshot({path:path.join(output,'approval-dark-1280.png')});
  await page.getByRole('button',{name:'请求详情',exact:true}).click();await page.locator('.agent-permission-json').waitFor();
  await page.getByRole('button',{name:'请求详情',exact:true}).click();
  record('The real reason, operation and target folder are readable; raw request JSON stays in official Collapsible details');
  record('New permissions expand into the composer area continuously without moving focus or delaying their controls');
  await page.evaluate(()=>window.__agentQA.respondError='Temporary transport failure');
  await page.getByRole('button',{name:'仅允许这次',exact:true}).click();await page.getByText('未能提交，请重试。',{exact:false}).waitFor();
  assert.equal(await page.locator('[data-agent-permission="readable"]').count(),1);
  assert.equal(await page.getByRole('button',{name:'仅允许这次',exact:true}).isEnabled(),true);
  await page.evaluate(()=>window.__agentQA.respondError='');
  await sampleApproval('readable');
  assert.equal(await page.locator('#agent-draft').evaluate(element=>element===document.activeElement),true);
  assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='respond').length),2);
  record('A failed response preserves its request for retry; successful approval is dispatched immediately and collapses continuously');
  await request('description-only',{details:{_meta:{tool_description:'读取项目并检查状态。',tool_params:{projectPath:'D:/研究/纽约'}}}});
  await page.getByText('客户端未提供执行理由，请核对操作内容。',{exact:true}).waitFor();
  assert.equal(await page.getByText('Agent 提供的理由',{exact:true}).count(),0);
  await page.setViewportSize({width:390,height:844});await page.waitForTimeout(280);await page.screenshot({path:path.join(output,'approval-dark-390.png')});
  assert((await page.evaluate(()=>document.documentElement.scrollWidth))<=390);
  record('Missing reasons are stated honestly; tool descriptions remain labeled, and long project paths fit the narrow viewport');
  await page.emulateMedia({reducedMotion:'reduce'});await sampleApproval('description-only',true);
  await beginArrivalSample();await request('reduced-arrival');await verifyArrival(true);await sampleApproval('reduced-arrival',true);
  record('Reduced motion retains short approval feedback and completes without stranded requests');
  await request('reentry');
  const before=await page.locator('[data-agent-permission="reentry"]').count();assert.equal(before,1);
  await page.evaluate(()=>{const qa=window.__agentQA;const permission=qa.sessions[0].permissions[0];qa.patch('permission-session',{permissions:[]});setTimeout(()=>qa.patch('permission-session',{permissions:[permission]}),50)});
  await page.waitForTimeout(300);assert.equal(await page.locator('[data-agent-permission="reentry"]').count(),1);
  assert.equal(await page.locator('.agent-permission-presence').getAttribute('data-exiting'),null);
  record('A request restored during its exit cancels removal and becomes actionable again');
  await page.evaluate(()=>{const qa=window.__agentQA;const first=qa.sessions[0].permissions[0];qa.patch('permission-session',{permissions:[first,{...first,requestId:'next',createdAt:Date.now()+1}]})});
  await page.locator('[data-agent-permission="next"]').waitFor();
  await page.locator('[data-agent-permission="reentry"] [data-agent-permission-allow]').focus();
  await page.evaluate(()=>{const qa=window.__agentQA;qa.patch('permission-session',{permissions:qa.sessions[0].permissions.filter(p=>p.requestId==='next')})});
  assert.equal(await page.locator('[data-agent-permission="next"] [data-agent-permission-allow]').evaluate(element=>element===document.activeElement),true);
  await page.locator('#agent-draft').focus();
  await page.evaluate(()=>window.__agentQA.patch('permission-session',{permissions:[]}));
  await page.waitForTimeout(120);
  assert.equal(await page.locator('#agent-draft').evaluate(element=>element===document.activeElement),true);
  record('Resolved requests transfer their own focus to the next approval or composer without stealing focus moved elsewhere');
  assert.deepEqual(errors,[]);passed=true;
}catch(error){errors.push(String(error.stack||error));if(page)await page.screenshot({path:path.join(output,'failure.png'),fullPage:true}).catch(()=>{});throw error;}
finally{writeFileSync(path.join(output,'report.json'),JSON.stringify({passed,checks,errors,motion},null,2));await context?.close();await browser?.close();await server.close();}
