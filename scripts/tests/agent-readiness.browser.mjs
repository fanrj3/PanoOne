// Real Agent view/readiness Dialog. Native status reads are deterministic;
// no CLI, model, service startup, project creation or download is performed.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createAgentFixtureServer } from './agent-browser-fixture.mjs';
import { agentBoundarySource } from './agent-chat-fixture.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const output=path.join(root,'.integration/agent-readiness');mkdirSync(output,{recursive:true});
const boundary=agentBoundarySource.replace("if(command==='get_mcp_integration_status')return clone(qa.mcpStatus);",`
 if(command==='get_mcp_integration_status'){if(qa.mcpError)throw new Error(qa.mcpError);return clone(qa.mcpStatus)}
 if(command==='check_service_status'){if(qa.serviceError)throw new Error(qa.serviceError);return clone(qa.serviceStatus)}
 if(command==='check_network_connections'){
  if(qa.holdNetwork)await new Promise(resolve=>{qa.releaseNetwork=()=>{qa.holdNetwork=false;resolve(null)}});
  if(qa.networkError)throw new Error(qa.networkError);return clone(qa.networkStatus)
 }
`);
writeFileSync(path.join(output,'fixture-mocks.ts'),boundary);
writeFileSync(path.join(output,'fixture.html'),'<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
writeFileSync(path.join(output,'fixture.tsx'),`
import React from'react';import{createRoot}from'react-dom/client';import'./fixture-mocks';
import{AppThemeProvider}from'../../src/components/AppThemeProvider';import{AIIntegrationView}from'../../src/views/AIIntegrationView';
import'../../src/styles.css';
const qa=window.__agentQA;qa.sessions=[];qa.serviceStatus={ok:false};qa.networkStatus={proxyUrl:'http://fixture-user:fixture-secret@127.0.0.1:7890',results:[{provider:'Google',ok:true},{provider:'Mapillary',ok:false}]};qa.holdNetwork=true;
sessionStorage.setItem('panoone.agent.tab','chat');sessionStorage.removeItem('panoone.agent.selected');
createRoot(document.getElementById('root')).render(<AppThemeProvider><main style={{height:'100dvh',display:'flex',minWidth:0,overflow:'hidden'}}><AIIntegrationView language="zh" workspaceContext={{workspaceRoot:'D:/研究'}}/></main></AppThemeProvider>);
`);
const invokeFile=path.resolve(root,'src/lib/invoke').replaceAll('\\','/');
const server=await createAgentFixtureServer({root,optimizeDeps:{entries:['.integration/agent-readiness/fixture.html']},plugins:[{name:'readiness-native-boundary',resolveId(source,importer){
 if(source==='@tauri-apps/api/event'||source==='@/lib/invoke'||source==='@/lib/invoke.ts'||source.replaceAll('\\','/').replace(/\.[jt]sx?$/,'')===invokeFile)return path.join(output,'fixture-mocks.ts');
 if(!importer||!source.startsWith('.'))return;
 if(path.resolve(path.dirname(importer.split('?')[0]),source).replaceAll('\\','/').replace(/\.[jt]sx?$/,'')===invokeFile)return path.join(output,'fixture-mocks.ts');
}}],server:{host:'127.0.0.1',port:1459,strictPort:true,fs:{allow:[root,realpathSync(path.join(root,'node_modules'))]}}});
const executablePath=process.env.PANOON_BROWSER_PATH||['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);assert(executablePath,'Use an installed browser');
const checks=[],errors=[],snapshots=[];let browser,page,passed=false;
const record=value=>{checks.push(value);console.log('PASS '+value)};
const dialog=()=>page.locator('[data-agent-readiness]');
const retry=()=>dialog().getByRole('button',{name:/重新检查$/});
async function waitChecked(){await page.waitForFunction(()=>document.querySelector('[data-agent-readiness] [aria-busy]')?.getAttribute('aria-busy')==='false')}
async function invariant(){const state=await page.evaluate(()=>({sessions:window.__agentQA.sessions.length,actions:window.__agentQA.calls.filter(c=>c.command==='agent_request').map(c=>c.args.request.action),draft:document.querySelector('#agent-draft')?.value}));assert.equal(state.sessions,0);assert(!state.actions.some(action=>['create','send'].includes(action)));assert.equal(state.draft,'保留原有草稿，不发送给模型');assert.equal(await page.locator('[data-agent-row]').count(),0);return state}
try{
 await server.listen();browser=await chromium.launch({executablePath,headless:true});page=await browser.newPage({viewport:{width:1280,height:820},reducedMotion:'reduce'});page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.message));
 await page.goto('http://127.0.0.1:1459/.integration/agent-readiness/fixture.html');await page.locator('#agent-draft').waitFor();await page.getByText('工作概况',{exact:true}).waitFor();await page.locator('#agent-draft').fill('保留原有草稿，不发送给模型');
 assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.command.startsWith('check_')).length),0,'Checks start only after an explicit action');
 await page.getByRole('button',{name:'运行检查',exact:true}).click();await dialog().waitFor();await page.waitForFunction(()=>document.querySelector('[data-agent-readiness] button:disabled'));assert.equal(await retry().isDisabled(),true);await dialog().getByText('正在检查…',{exact:true}).waitFor();await page.evaluate(()=>window.__agentQA.releaseNetwork());await waitChecked();
 const calls=await page.evaluate(()=>window.__agentQA.calls.filter(c=>['get_mcp_integration_status','check_service_status','check_network_connections'].includes(c.command)));assert.deepEqual(calls.map(c=>c.command).sort(),['check_network_connections','check_service_status','get_mcp_integration_status']);assert.deepEqual(calls.find(c=>c.command==='check_network_connections').args,{config:{mode:'auto',url:''}});assert.equal(calls.find(c=>c.command==='check_service_status').args.serverUrl,'http://127.0.0.1:8787');await invariant();record('Readiness queries bundled tools, local service and network directly; it creates no session or message and preserves the draft');

 const initial=await dialog().innerText();assert(initial.includes('尚未连接'));assert(initial.includes('Mapillary · 连接失败'));assert(initial.includes('Google · 可连接'));assert(initial.includes('http://127.0.0.1:7890'));assert(!initial.includes('fixture-user')&&!initial.includes('fixture-secret'));assert.equal(await dialog().locator('[data-slot="item"]').count(),4);await page.screenshot({path:path.join(output,'readiness-offline.png'),fullPage:true,animations:'disabled'});record('Offline service and failed provider remain separate actionable results, and proxy credentials never appear');

 await page.evaluate(()=>{window.__agentQA.serviceStatus={ok:true};window.__agentQA.networkStatus={proxyUrl:null,results:[{provider:'Google',ok:true},{provider:'Mapillary',ok:true}]}});await retry().click();await waitChecked();const ready=await dialog().innerText();assert(ready.includes('http://127.0.0.1:8787'));assert(ready.includes('直接连接'));assert(!ready.includes('连接失败'));await invariant();record('Retry replaces offline results with current service and network status without sending the draft');

 await page.evaluate(()=>{window.__agentQA.networkError='fixture network failure'});await retry().click();await waitChecked();assert((await dialog().innerText()).includes('网络检查未完成，请重试或在偏好设置检查代理。'));assert((await dialog().innerText()).includes('http://127.0.0.1:8787'));await page.evaluate(()=>{window.__agentQA.networkError=''});await retry().click();await waitChecked();assert(!((await dialog().innerText()).includes('网络检查未完成')));record('A rejected network read does not hide service status and recovers through Check again');

 const serviceReads=await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.command==='check_service_status').length);await page.evaluate(()=>{window.__agentQA.mcpError='fixture missing integration'});await retry().click();await waitChecked();assert((await dialog().innerText()).includes('无法读取状态，请重试或修复安装。'));assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.command==='check_service_status').length),serviceReads,'No service URL is invented after MCP status fails');await page.evaluate(()=>{window.__agentQA.mcpError='';window.__agentQA.serviceError='fixture service failure'});await retry().click();await waitChecked();assert((await dialog().innerText()).includes('尚未连接'));await page.evaluate(()=>{window.__agentQA.serviceError=''});await retry().click();await waitChecked();await invariant();record('Missing MCP status and rejected service checks show recoverable results and never start the service');

 await page.setViewportSize({width:390,height:844});const geometry=await dialog().evaluate(e=>{const r=e.getBoundingClientRect();return{x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:e.clientWidth,scroll:e.scrollWidth,view:innerWidth,height:innerHeight}});snapshots.push(geometry);assert(geometry.x>=0&&geometry.right<=geometry.view+1&&geometry.y>=0&&geometry.bottom<=geometry.height+1);assert(geometry.scroll<=geometry.width+1);await page.screenshot({path:path.join(output,'readiness-390.png'),fullPage:true,animations:'disabled'});await page.keyboard.press('Escape');await dialog().waitFor({state:'hidden'});assert.equal(await page.getByRole('button',{name:'运行检查',exact:true}).evaluate(e=>e===document.activeElement),true);await invariant();
 await page.getByRole('button',{name:'会话选项',exact:true}).click();await page.locator('[data-agent-actions]').getByRole('button',{name:'运行检查',exact:true}).click();await dialog().waitFor();await waitChecked();await invariant();record('The compact menu entry uses the same direct checks; narrow Dialog layout and Escape focus remain usable');
 assert.deepEqual(errors,[]);passed=true;
}catch(error){errors.push({message:error.message,stack:error.stack});if(page)try{await page.screenshot({path:path.join(output,'failure.png'),fullPage:true});writeFileSync(path.join(output,'failure.html'),await page.content());writeFileSync(path.join(output,'failure-state.json'),JSON.stringify(await page.evaluate(()=>({calls:window.__agentQA.calls,hold:window.__agentQA.holdNetwork,release:typeof window.__agentQA.releaseNetwork})),null,2))}catch{}throw error}
finally{writeFileSync(path.join(output,'report.json'),JSON.stringify({passed,checks,errors,snapshots,modelCalls:0,messagesCreated:0,downloads:0},null,2));console.log(JSON.stringify({passed,checks,errors,output},null,2));await browser?.close();await server.close()}
