// Real shadcn controls with a mocked native boundary. No client/model/download.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createAgentFixtureServer } from './agent-browser-fixture.mjs';
import { agentBoundarySource } from './agent-chat-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-reasoning');
mkdirSync(output, {recursive:true});
function replace(source, before, after) {assert(source.includes(before),before);return source.replace(before,after);}
let boundary = agentBoundarySource;
boundary = replace(boundary,"qa.disconnect=()=>dispatch('agent-chat-disconnected',{});","qa.disconnect=()=>dispatch('agent-chat-disconnected',{});qa.emit=dispatch;");
boundary = replace(boundary,"if(r.action==='create'){","if(r.action==='create'){if(qa.holdCreate)await new Promise(resolve=>qa.releaseCreate=resolve);");
boundary = replace(boundary,"model:r.model||null,title:'',cwd:r.cwd","model:r.model||null,reasoningEffort:r.reasoningEffort||null,title:'',cwd:r.cwd");
boundary = replace(boundary,"s.model=r.model;return publish(s)","s.model=r.model;s.reasoningEffort=null;return publish(s)");
boundary = replace(boundary,"if(r.action==='get'){","if(r.action==='setReasoning'){if(qa.reasoningError)throw new Error(qa.reasoningError);if(s.busy)throw new Error('turn_in_progress');s.reasoningEffort=r.reasoningEffort;return publish(s)}\n if(r.action==='get'){");
boundary = replace(boundary,"if(r.action==='send'){","if(r.action==='send'){if(qa.holdSend)await new Promise(resolve=>qa.releaseSend=resolve);");
boundary = replace(boundary,"s.title=s.title||r.text.slice(0,60);s.busy=true;","s.status='connecting_client';s.title=s.title||r.text.slice(0,60);s.busy=true;");
writeFileSync(path.join(output,'fixture-mocks.ts'),boundary);
writeFileSync(path.join(output,'fixture.html'),`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>`);
writeFileSync(path.join(output,'fixture.tsx'),`
import React from 'react';import{createRoot}from'react-dom/client';import './fixture-mocks';import{AppThemeProvider}from'../../src/components/AppThemeProvider';import{AgentChatView}from'../../src/views/AgentChatView';import '../../src/styles.css';
window.__agentQA.modelCatalog={agentId:'codex',models:[{id:'native',name:'Native model',reasoning:{efforts:[{id:'low'},{id:'high'}],defaultEffort:'low'}},{id:'plain',name:'Plain model',reasoningStatus:'unsupported'},{id:'unknown',name:'Unread model',reasoningStatus:'unknown'}],defaultModel:'native',canSelect:true,source:'client',checkedAt:Date.now()};sessionStorage.removeItem('panoone.agent.selected');sessionStorage.setItem('panoone.agent.client','codex');createRoot(document.getElementById('root')).render(<AppThemeProvider><main className="workspace h-dvh" data-slot="workspace" data-agent-workspace="true"><AgentChatView language="zh" workspaceContext={{projectName:'纽约',projectPath:'D:/研究/纽约',workspaceRoot:'D:/研究'}}/></main></AppThemeProvider>);
`);
const mockFile=path.join(output,'fixture-mocks.ts');
const invokeFile=path.join(root,'src/lib/invoke').replaceAll('\\','/');
const server=await createAgentFixtureServer({root,optimizeDeps:{entries:['.integration/agent-reasoning/fixture.html']},plugins:[{resolveId(source,importer){if(source==='@tauri-apps/api/event'||source==='@/lib/invoke'||source.replaceAll('\\','/').replace(/\.[jt]sx?$/,'')===invokeFile)return mockFile;if(importer&&source.startsWith('.')&&path.resolve(path.dirname(importer),source).replaceAll('\\','/').replace(/\.[jt]sx?$/,'')===invokeFile)return mockFile;}}],server:{host:'127.0.0.1',port:0,fs:{allow:[root,realpathSync(path.join(root,'node_modules'))]}}});
const executablePath=process.env.PANOON_BROWSER_PATH||['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath);
let browser,context,page,passed=false;
const checks=[],errors=[];const record=name=>{checks.push(name);console.log('PASS '+name)};
try{
 await server.listen();browser=await chromium.launch({executablePath,headless:true});context=await browser.newContext({viewport:{width:1280,height:820},reducedMotion:'reduce'});
 await context.addInitScript(()=>{localStorage.setItem('panoon.palette.v1','everforest');localStorage.setItem('panoon.theme.v2','dark');localStorage.setItem('panoon.contrast.v1','medium')});
 page=await context.newPage();page.setDefaultTimeout(15000);page.on('pageerror',e=>errors.push(e.message));
 await page.goto('http://127.0.0.1:'+server.address().port+'/.integration/agent-reasoning/fixture.html');
 await page.locator('#agent-draft').waitFor();
 assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='models').length),0);
 // New conversations reveal their official model toolbar on first activation.
 await page.locator('#agent-draft').click();
 await page.getByRole('button',{name:'读取推理等级',exact:true}).click();
 await page.getByRole('combobox',{name:'选择推理等级',exact:true}).waitFor();
 assert((await page.getByRole('combobox',{name:'选择推理等级',exact:true}).innerText()).includes('客户端默认'));
 await page.getByRole('combobox',{name:'选择推理等级',exact:true}).click();
 assert.equal(await page.getByRole('option').count(),3);await page.getByRole('option',{name:'高',exact:true}).click();
 record('Reasoning is discoverable without automatic client startup; only two declared levels and client default are offered');
 await page.locator('#agent-draft').fill('检查研究区域，保留这段草稿');
 await page.evaluate(()=>{window.__agentQA.holdCreate=true;window.__agentQA.holdSend=true});
 const before=Date.now();await page.getByRole('button',{name:'发送消息',exact:true}).click();await page.getByText('正在准备会话…',{exact:false}).waitFor();assert(Date.now()-before<1800);
 assert.equal(await page.locator('#agent-draft').inputValue(),'检查研究区域，保留这段草稿');
 await page.screenshot({path:path.join(output,'prepare-dark.png'),animations:'disabled'});
 await page.evaluate(()=>window.__agentQA.releaseCreate());await page.waitForFunction(()=>window.__agentQA.calls.some(c=>c.args?.request?.action==='send'));
 const id=await page.evaluate(()=>window.__agentQA.sessions.at(-1).id);assert.equal(await page.evaluate(id=>window.__agentQA.sessions.find(s=>s.id===id).reasoningEffort,id),'high');
 await page.evaluate(id=>window.__agentQA.emit('agent-send-preparation',{sessionId:id,stage:'ready'}),id);await page.getByText('正在连接客户端…',{exact:false}).waitFor();
 await page.evaluate(()=>window.__agentQA.releaseSend());await page.getByRole('button',{name:'停止回复',exact:true}).waitFor();
 await page.getByText('首次连接耗时较长，可停止后重试。',{exact:true}).waitFor();
 assert.equal(await page.getByRole('combobox',{name:'选择推理等级',exact:true}).isDisabled(),true);
 await page.evaluate(id=>window.__agentQA.patch(id,{status:'running'}),id);await page.locator('[data-agent-preparation]').waitFor({state:'hidden'});
 await page.evaluate(id=>window.__agentQA.patch(id,{tools:[{id:'tool',name:'panoon_status',status:'running',createdAt:Date.now()}]}),id);
 await page.locator('.agent-live-status [data-task-motion="delegating"]').waitFor();
 assert.equal(await page.locator('.agent-typing-matrix').count(),0,'Live status replaces the duplicate waiting animation');
 await page.evaluate(id=>{
   const session=window.__agentQA.sessions.find(item=>item.id===id);
   session.messages.at(-1).text='项目已检查';
   window.__agentQA.patch(id,{tools:[]});
 },id);
 await page.locator('.agent-live-status [data-task-motion="writing"]').waitFor();
 await page.evaluate(id=>window.__agentQA.finish(id,'项目已检查。'),id);await page.getByRole('button',{name:'发送消息',exact:true}).waitFor();
 await page.locator('.agent-live-status [data-task-motion]').waitFor({state:'detached'});
 record('Send immediately explains preparation, selected effort reaches create, slow native connection remains stoppable and status clears on actual activity');
 await page.locator('#agent-draft').fill('下一条未发送草稿');await page.evaluate(()=>window.__agentQA.reasoningError='fixture_error');
 await page.getByRole('combobox',{name:'选择推理等级',exact:true}).click();await page.getByRole('option',{name:'低',exact:true}).click();await page.getByText('推理等级未更换，请重试。',{exact:true}).waitFor();
 assert((await page.getByRole('combobox',{name:'选择推理等级',exact:true}).innerText()).includes('高'));assert.equal(await page.locator('#agent-draft').inputValue(),'下一条未发送草稿');
 await page.evaluate(()=>window.__agentQA.reasoningError='');await page.getByRole('combobox',{name:'选择推理等级',exact:true}).click();await page.getByRole('option',{name:'推理：客户端默认',exact:true}).click();assert.equal(await page.evaluate(id=>window.__agentQA.sessions.find(s=>s.id===id).reasoningEffort,id),null);
 record('Failure retains the selected effort and unsent draft; client-default reset is explicit');
 for(const width of [1280,768,390]){await page.setViewportSize({width,height:820});await page.screenshot({path:path.join(output,'reasoning-dark-'+width+'.png'),animations:'disabled'});const g=await page.evaluate(()=>({vw:innerWidth,sw:document.documentElement.scrollWidth,b:document.querySelector('.agent-composer').getBoundingClientRect().bottom}));assert(g.sw<=g.vw+1,JSON.stringify(g));assert(g.b<=821,JSON.stringify(g));}
 await page.evaluate(()=>{localStorage.setItem('panoon.theme.v2','light');window.dispatchEvent(new StorageEvent('storage',{key:'panoon.theme.v2',newValue:'light',storageArea:localStorage}))});await page.waitForFunction(()=>document.documentElement.dataset.theme==='light');await page.screenshot({path:path.join(output,'reasoning-light-390.png'),animations:'disabled'});
 await page.setViewportSize({width:1280,height:820});await page.getByRole('button',{name:/^选择模型: /}).click();await page.getByRole('option',{name:'Plain model',exact:true}).click();await page.waitForFunction(()=>window.__agentQA.sessions.at(-1).model==='plain');await page.getByRole('combobox',{name:'选择推理等级',exact:true}).waitFor({state:'hidden'});await page.getByRole('button',{name:'读取推理等级',exact:true}).waitFor();await page.getByRole('button',{name:'读取推理等级',exact:true}).click();await page.getByText('当前模型未提供可选推理等级，使用客户端默认。',{exact:true}).waitFor();
 record('Official selectors fit dark/light narrow layouts; models without declared levels never receive invented choices');
 await page.getByRole('button',{name:/^选择模型: /}).click();await page.getByRole('option',{name:'Unread model',exact:true}).click();await page.getByRole('button',{name:'读取推理等级',exact:true}).click();await page.getByText('尚未读取到当前模型的推理能力，可重试读取或继续使用客户端默认。',{exact:true}).waitFor();await page.getByRole('button',{name:'读取推理等级',exact:true}).waitFor();
 const unreadBefore=await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='models').length);await page.getByRole('button',{name:'读取推理等级',exact:true}).click();await page.waitForFunction(before=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='models').length>before,unreadBefore);assert.equal(await page.getByText('当前模型未提供可选推理等级，使用客户端默认。',{exact:true}).count(),0);
 record('Unread model capability stays unknown and can be refreshed without claiming unsupported');
 await page.getByRole('button',{name:'新建对话',exact:true}).first().click();await page.locator('#agent-draft').fill('创建失败也保留草稿');await page.evaluate(()=>{window.__agentQA.holdCreate=false;window.__agentQA.holdSend=false;window.__agentQA.createError='fixture_failed'});await page.getByRole('button',{name:'发送消息',exact:true}).click();await page.getByRole('button',{name:'发送消息',exact:true}).waitFor();assert.equal(await page.locator('#agent-draft').inputValue(),'创建失败也保留草稿');assert.equal(await page.locator('[data-agent-preparation]').count(),0);
 record('Failed first send preserves its draft and removes preparation state');
 assert.deepEqual(errors,[]);passed=true;
}catch(e){if(page)await page.screenshot({path:path.join(output,'failure.png'),fullPage:true}).catch(()=>{});errors.push(String(e.stack||e));throw e;}
finally{writeFileSync(path.join(output,'browser-report.json'),JSON.stringify({passed,checks,errors},null,2));await context?.close();await browser?.close();await server.close();}
