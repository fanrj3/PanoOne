// Real Agent UI and native-boundary mock. No CLI, model or download is started.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createAgentFixtureServer } from './agent-browser-fixture.mjs';
import { agentBoundarySource } from './agent-chat-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-model-overview');
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, 'fixture.html'), `<!doctype html><html data-window-chrome="custom"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><style>.qa-shell{display:flex;height:100dvh;min-width:0;overflow:hidden}.qa-aside{flex:0 0 208px;background:var(--sidebar);color:var(--sidebar-foreground);padding:24px 16px}.qa-titlebar{position:fixed;inset:0 0 auto 208px;height:38px;border-bottom:1px solid var(--border);background:var(--background);z-index:10}@media(max-width:767px){.qa-aside{display:none}.qa-titlebar{left:0}}</style></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>`);
writeFileSync(path.join(output, 'fixture-mocks.ts'), agentBoundarySource);
writeFileSync(path.join(output, 'fixture.tsx'), `
import React from 'react';import{createRoot}from'react-dom/client';
import './fixture-mocks';import{AppThemeProvider}from'../../src/components/AppThemeProvider';
import{AIIntegrationView}from'../../src/views/AIIntegrationView';import{addAgentDraftAttachment}from'../../src/lib/agentChat';window.__addDraftFile=addAgentDraftAttachment;import '../../src/styles.css';
const qa=window.__agentQA;const now=Date.now();qa.sessions=[{id:'options-session',agentId:'codex',title:'纽约研究项目',cwd:'D:/研究/纽约',messages:[{id:'u1',role:'user',text:'检查项目',status:'complete',createdAt:now},{id:'a1',role:'assistant',text:'项目可继续处理。',status:'complete',createdAt:now+1}],tools:[],permissions:[],loaded:true,busy:false,createdAt:now,updatedAt:now}];sessionStorage.removeItem('panoone.agent.selected');sessionStorage.setItem('panoone.agent.tab','chat');
createRoot(document.getElementById('root')).render(<AppThemeProvider><div className="qa-shell"><aside className="qa-aside">PanoOne</aside><div className="qa-titlebar"/><main className="workspace" data-slot="workspace" data-agent-workspace="true"><AIIntegrationView language="zh" workspaceContext={{projectName:'纽约',projectPath:'D:/研究/纽约',workspaceRoot:'D:/研究'}}/></main></div></AppThemeProvider>);
`);
const mockFile = path.join(output, 'fixture-mocks.ts');
const invokeFile = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
const server = await createAgentFixtureServer({ root,
  optimizeDeps: { entries: ['.integration/agent-model-overview/fixture.html'] },
  plugins: [{ resolveId(source, importer) {
    if (source === '@tauri-apps/api/event' || source === '@/lib/invoke' || source === '@/lib/invoke.ts' || source.replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
    if (importer && source.startsWith('.') && path.resolve(path.dirname(importer), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
  } }], server: { host: '127.0.0.1', port: 0, fs: { allow: [root, realpathSync(path.join(root, 'node_modules'))] } } });
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'Use an installed browser, without downloading one');

let browser,context,page,passed=false;
const checks=[],errors=[];
const record=name=>{checks.push(name);console.log('PASS '+name)};
async function choose(name){await page.getByRole('button',{name:/^选择模型: /}).click();await page.getByRole('option',{name,exact:true}).click();}
try{
 await server.listen();browser=await chromium.launch({executablePath,headless:true});context=await browser.newContext({viewport:{width:1280,height:820},reducedMotion:'reduce'});
 await context.addInitScript(()=>{localStorage.setItem('panoon.palette.v1','everforest');localStorage.setItem('panoon.theme.v2','dark');localStorage.setItem('panoon.contrast.v1','medium')});
 page=await context.newPage();page.setDefaultTimeout(15000);page.on('pageerror',e=>errors.push(e.message));
 await page.goto('http://127.0.0.1:'+server.address().port+'/.integration/agent-model-overview/fixture.html');
 await page.locator('[data-agent-conversation-overview]').getByRole('tab',{name:'街景数据',exact:true}).waitFor();
 assert.equal(await page.locator('[data-agent-conversation-overview]').getByRole('tab',{name:'街景数据',exact:true}).getAttribute('aria-selected'),'true');
 await page.locator('[data-agent-conversation-overview]').getByRole('tab',{name:'会话',exact:true}).click();
 await page.locator('[data-agent-conversation-overview][aria-busy="false"]').waitFor();
 assert.equal(await page.locator('[data-overview-stat="sessions"] dd').innerText(),'1');
 assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='models').length),0);
 assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='send').length),0);
 await page.screenshot({path:path.join(output,'home-dark.png'),animations:'disabled'});
 record('New conversation shows real host-backed statistics without starting a client or making an inference');
 await page.getByRole('radio',{name:'7 天',exact:true}).click();
 await page.waitForFunction(()=>window.__agentQA.calls.some(c=>c.args?.request?.action==='overview'&&c.args.request.range==='7d'));
 await page.getByRole('tab',{name:'模型',exact:true}).click();await page.locator('[data-agent-conversation-overview]').getByRole('tab',{name:'会话',exact:true}).click();
 await page.locator('#agent-draft').fill('下载纽约的研究区域');await choose('QA Large');
 assert((await page.getByRole('button',{name:/^选择模型: /}).innerText()).includes('QA Large'));
 await page.getByRole('button',{name:'发送消息',exact:true}).click();await page.getByRole('button',{name:'停止回复',exact:true}).waitFor();
 const id=await page.evaluate(()=>window.__agentQA.sessions.at(-1).id);
 assert.equal(await page.evaluate(id=>window.__agentQA.sessions.find(s=>s.id===id).model,id),'qa-large');
 assert.equal(await page.getByRole('button',{name:/^选择模型: /}).isDisabled(),true);
 record('Chosen model reaches create; model selection is locked while the turn is running');
 await page.evaluate(id=>window.__agentQA.finish(id,'已完成测试回复'),id);await page.getByRole('button',{name:'发送消息',exact:true}).waitFor();
 await page.locator('#agent-draft').fill('保留这段草稿');await choose('QA Small');
 assert.equal(await page.evaluate(id=>window.__agentQA.sessions.find(s=>s.id===id).model,id),'qa-small');
 assert.equal(await page.locator('#agent-draft').inputValue(),'保留这段草稿');
 assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='create').length),1);
 assert.equal(await page.evaluate(id=>window.__agentQA.sessions.find(s=>s.id===id).nativeSessionId,id),'native-'+id);
 record('Idle conversation model changes preserve native context, messages and unsent draft');
 await page.evaluate(()=>window.__agentQA.modelChangeError='forced_failure');await choose('QA Large');await page.getByText('模型未更换，请重试。',{exact:true}).waitFor();
 assert((await page.getByRole('button',{name:/^选择模型: /}).innerText()).includes('QA Small'));
 await page.evaluate(()=>window.__agentQA.modelChangeError='');await choose('客户端默认 · QA Small');
 assert.equal(await page.evaluate(id=>window.__agentQA.sessions.find(s=>s.id===id).model,id),null);
 record('Failed changes retain the old model; client-default reset is explicit and recoverable');
 await page.evaluate(id=>{window.__addDraftFile(id,{id:'retained-file',name:'研究范围.geojson',mimeType:'application/geo+json',size:100,kind:'file'});window.__agentQA.patch(id,{error:'test_retry',tools:[]});},id);
 await page.getByRole('button',{name:'重试回复',exact:true}).click();await page.getByRole('button',{name:'停止回复',exact:true}).waitFor();
 assert.equal(await page.locator('#agent-draft').inputValue(),'保留这段草稿');
 await page.getByText('研究范围.geojson',{exact:true}).waitFor();
 await page.evaluate(id=>window.__agentQA.finish(id,'重试已完成'),id);
 record('Retrying an earlier request preserves the next unsent draft and its file attachment');

 await page.getByRole('button',{name:'新建对话',exact:true}).first().click();await page.locator('[data-agent-conversation-overview]').getByRole('tab',{name:'会话',exact:true}).click();await page.locator('[data-agent-conversation-overview][aria-busy="false"]').waitFor();
 await page.getByRole('radio',{name:'全部',exact:true}).click();await page.locator('[data-agent-conversation-overview][aria-busy="false"]').waitFor();await page.evaluate(()=>{window.__agentQA.overviewError='unavailable';const s=window.__agentQA.sessions.find(s=>s.id==='options-session');s.updatedAt=0;window.__agentQA.patch('options-session',{title:'刷新统计测试',busy:true})});await page.getByText('统计暂不可用',{exact:true}).waitFor();await page.evaluate(()=>window.__agentQA.overviewError='');await page.getByRole('button',{name:'重试',exact:true}).click();await page.locator('[data-overview-error]').waitFor({state:'hidden'});await page.waitForFunction(()=>document.querySelector('[data-overview-stat="sessions"] dd')?.textContent==='2');await page.evaluate(()=>window.__agentQA.overviewError='unavailable');await page.getByRole('radio',{name:'7 天',exact:true}).click();await page.getByText('统计暂不可用',{exact:true}).waitFor();
 assert.equal(await page.locator('[data-overview-stat="sessions"] dd').innerText(),'—');
 const beforeCachedRange=await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='overview').length);
 await page.getByRole('radio',{name:'全部',exact:true}).click();await page.getByText('统计暂不可用',{exact:true}).waitFor({state:'hidden'});await page.locator('[data-agent-conversation-overview][aria-busy="false"]').waitFor();
 assert.equal(await page.locator('[data-overview-stat="sessions"] dd').innerText(),'2');
 assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='overview').length),beforeCachedRange,'Returning to the cached range clears the failed range error without another request');
 record('Returning from a failed 7-day range to cached all-time statistics clears the old error and loading state without another request');
 await page.evaluate(()=>window.__agentQA.overviewError='unavailable');await page.getByRole('radio',{name:'30 天',exact:true}).click();await page.getByText('统计暂不可用',{exact:true}).waitFor();
 assert.equal(await page.locator('[data-overview-stat="sessions"] dd').innerText(),'—','A failed new range must not present old totals under the new period');
 await page.evaluate(()=>window.__agentQA.overviewError='');await page.getByRole('button',{name:'重试',exact:true}).click();await page.getByText('统计暂不可用',{exact:true}).waitFor({state:'hidden'});await page.locator('[data-agent-conversation-overview][aria-busy="false"]').waitFor();assert.equal(await page.locator('[data-overview-stat="sessions"] dd').innerText(),'2');
 record('Changing the statistics range never relabels stale totals; failure offers a working retry');
 for(const width of [1280,768,390]){
  await page.setViewportSize({width,height:820});await page.screenshot({path:path.join(output,`home-${width}.png`),animations:'disabled'});
  const geometry=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth,composer:document.querySelector('.agent-composer').getBoundingClientRect().bottom,view:innerHeight}));
  assert(geometry.scroll<=geometry.width+1,JSON.stringify(geometry));assert(geometry.composer<=geometry.view+1,JSON.stringify(geometry));
 }
 await page.evaluate(()=>{localStorage.setItem('panoon.theme.v2','light');window.dispatchEvent(new StorageEvent('storage',{key:'panoon.theme.v2',newValue:'light',storageArea:localStorage}))});
 await page.waitForFunction(()=>document.documentElement.dataset.theme==='light');await page.screenshot({path:path.join(output,'home-light-narrow.png'),animations:'disabled'});
 record('Overview and compact model selector fit wide, intermediate and narrow application layouts in both themes');
 await page.getByRole('tab',{name:'轨迹',exact:true}).click();await page.getByRole('tab',{name:'消息',exact:true}).click();
 assert.deepEqual(errors,[]);passed=true;
} catch(e){if(page)await page.screenshot({path:path.join(output,'failure.png'),fullPage:true}).catch(()=>{});errors.push(String(e.stack||e));throw e;}
finally{writeFileSync(path.join(output,'report.json'),JSON.stringify({passed,checks,errors},null,2));await context?.close();await browser?.close();await server.close();}





