// Real React views + real src/lib/agentChat.ts. Only native IPC/event transport
// is replaced; no model, agent CLI, or download is invoked by this fixture.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createAgentFixtureServer as createServer } from './agent-browser-fixture.mjs';
import { agentBoundarySource } from './agent-chat-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-chat');
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, 'fixture.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
writeFileSync(path.join(output, 'fixture.tsx'), `
import React,{useState} from 'react';import{createRoot}from'react-dom/client';
import './fixture-mocks';import{AppThemeProvider}from'../../src/components/AppThemeProvider';
import{AgentChatView,AgentSettingsView}from'../../src/views/AgentChatView';
import{Tabs,TabsList,TabsTrigger,TabsContent}from'../../src/components/ui/tabs';
import '../../src/styles.css';
function Fixture(){const[lang,setLang]=useState('en');window.__agentLanguage=setLang;return <AppThemeProvider><main className="mx-auto max-w-6xl p-4"><Tabs defaultValue="chat"><TabsList><TabsTrigger value="chat">QA Chat</TabsTrigger><TabsTrigger value="settings">QA Settings</TabsTrigger></TabsList><TabsContent value="chat" forceMount className="data-[state=inactive]:hidden"><AgentChatView language={lang}/></TabsContent><TabsContent value="settings" forceMount className="data-[state=inactive]:hidden"><AgentSettingsView language={lang}/></TabsContent></Tabs></main></AppThemeProvider>};createRoot(document.getElementById('root')).render(<Fixture/>);
`);
writeFileSync(path.join(output, 'fixture-mocks.ts'), agentBoundarySource);
const mockFile = path.join(output, 'fixture-mocks.ts');
const invokeFile = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
const server = await createServer({ root, cacheDir: path.join(output, 'vite-cache'), logLevel: 'error',
  optimizeDeps: { entries: ['.integration/agent-chat/fixture.html'] },
  plugins: [{ name: 'agent-chat-native-boundary', enforce: 'pre', resolveId(source, importer) {
    if (source === '@tauri-apps/api/event' || source === '@/lib/invoke' || source === '@/lib/invoke.ts' || source.replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
    if (!importer || !source.startsWith('.')) return;
    const resolved = path.resolve(path.dirname(importer.split('?')[0]), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '');
    if (resolved === invokeFile) return mockFile;
  } }], server: { host: '127.0.0.1', port: 1445, strictPort: true, hmr: false, watch: null, fs: { allow: [root, realpathSync(path.join(root, 'node_modules'))] } } });
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'Use the installed Chrome or Edge; do not download a browser');
let browser, context, page;
const results = [], errors = [], metrics = [];
const url = 'http://127.0.0.1:1445/.integration/agent-chat/fixture.html';
const record = (message) => { results.push(message); console.log('PASS '+message); };
const sendCount = () => page.evaluate(() => window.__agentQA.calls.filter(c => c.args?.request?.action === 'send').length);
async function select(locator, label) {
  await locator.click();
  await page.getByRole('listbox').waitFor();
  await page.getByRole('option', { name: label, exact: true }).click();
  await page.getByRole('listbox').waitFor({state:'hidden'});
}
async function chooseConversation(title) {
  await page.getByRole('button', { name: /^(Conversations|会话列表)$/, exact: true }).click();
  const sheet = page.locator('[data-agent-sessions]');
  await sheet.locator('[data-agent-session-id]').filter({ hasText: title }).click();
  await sheet.waitFor({ state: 'hidden' });
}
async function screenshot(name) { await page.screenshot({path:path.join(output,name+'.png'),fullPage:true,animations:'disabled'}); }
try {
  await server.listen();
  browser = await chromium.launch({ executablePath, headless: true });
  context = await browser.newContext({ viewport: {width:1180,height:900}, reducedMotion:'reduce' });
  page = await context.newPage();
  page.setDefaultTimeout(15000); page.setDefaultNavigationTimeout(120000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => {if(m.type()==='error') errors.push(m.text())});
  await context.addInitScript(() => {localStorage.setItem('panoon.palette.v1','everforest');localStorage.setItem('panoon.theme.v2','dark');localStorage.setItem('panoon.contrast.v1','medium')});
  await page.goto(url);
  await page.getByRole('textbox',{name:'Message to agent',exact:true}).waitFor();
  await page.waitForFunction(()=>document.querySelector('.agent-chat-client')?.textContent==='Codex');
  await page.getByRole('tab',{name:'Context',exact:true}).click();
  await page.getByRole('textbox',{name:'Working directory',exact:true}).waitFor();
  assert.equal(await page.locator('#agent-workdir').inputValue(),'D:/研究/PanoOne 工作区');
  await page.getByRole('tab',{name:'Messages',exact:true}).click();
  const draft = page.getByRole('textbox',{name:'Message to agent',exact:true});
  const send = page.getByRole('button',{name:'Send message',exact:true});
  await draft.fill('输入法正在组合');
  await draft.evaluate(el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',isComposing:true,bubbles:true,cancelable:true})));
  assert.equal(await sendCount(),0);
  assert.equal(await draft.inputValue(),'输入法正在组合');
  await draft.press('End');await draft.press('Shift+Enter');
  assert((await draft.inputValue()).includes('\n'));
  assert.equal(await sendCount(),0);
  await draft.fill('检查城市街景项目的状态');
  await send.click();
  await page.getByRole('button',{name:'Stop response',exact:true}).waitFor();
  assert.equal(await sendCount(),1);
  assert.equal(await draft.inputValue(),'');
  const firstId=await page.evaluate(()=>window.__agentQA.sessions[0].id);
  await page.getByText('检查城市街景项目的状态',{exact:true}).first().waitFor();
  record('Real React/state module creates a session and sends through IPC; IME Enter and Shift+Enter do not send');

  await page.evaluate(id=>window.__agentQA.tool(id),firstId);
  await page.evaluate(id=>window.__agentQA.permission(id,'allow-request'),firstId);
  await page.getByText('Download permission allow-request',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Allow once',exact:true}).click();
  await page.getByText('Download permission allow-request',{exact:true}).waitFor({state:'hidden'});
  await page.evaluate(id=>window.__agentQA.permission(id,'deny-request'),firstId);
  await page.getByRole('button',{name:'Deny',exact:true}).click();
  await page.getByText('Download permission deny-request',{exact:true}).waitFor({state:'hidden'});
  const approvals=await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='respond').map(c=>c.args.request));
  assert.equal(approvals[0].requestId,'allow-request');assert.equal(approvals[0].approved,true);
  assert.equal(approvals[1].requestId,'deny-request');assert.equal(approvals[1].approved,false);
  await page.evaluate(id=>window.__agentQA.patch(id,{permissions:[{requestId:'ask-question',kind:'tool',title:'Choose image format',createdAt:Date.now(),details:{toolName:'AskUserQuestion',input:{questions:[{question:'Which image format?',header:'Image format',options:[{label:'JPEG',description:'Smaller files'},{label:'PNG',description:'Lossless files'}]}]}}}]}),firstId);
  const submitAnswers=page.getByRole('button',{name:'Submit answers',exact:true});
  await submitAnswers.waitFor();assert.equal(await submitAnswers.isDisabled(),true);
  await select(page.getByRole('combobox',{name:'Which image format?',exact:true}),'JPEG');
  await submitAnswers.click();
  await submitAnswers.waitFor({state:'hidden'});
  const answer=await page.evaluate(()=>window.__agentQA.calls.find(call=>call.args?.request?.requestId==='ask-question').args.request);
  assert.equal(answer.approved,true);assert.deepEqual(answer.answers,{'Which image format?':'JPEG'});
  record('Claude AskUserQuestion requires a choice and submits string answers keyed by the exact question');
  const firstAnswer='服务已就绪。当前工作区支持项目创建、元数据处理和街景下载。\n可用工具：panoon_status。';
  await page.evaluate(({id,text})=>window.__agentQA.finish(id,text),{id:firstId,text:firstAnswer});
  await page.getByText('服务已就绪。',{exact:false}).first().waitFor();
  await page.getByRole('button',{name:'Send message',exact:true}).waitFor();
  await page.getByRole('tab',{name:/Trajectory/}).click();
  await page.locator('[data-agent-trace-record^="tool:"]').filter({hasText:'panoon_status'}).click();
  await page.getByRole('tab',{name:'Raw',exact:true}).click();
  await page.getByText('"workers": 1',{exact:false}).waitFor();
  await page.getByRole('tab',{name:'Context',exact:true}).click();
  await page.getByText('Client session ID',{exact:true}).waitFor();
  await page.getByText('native-'+firstId,{exact:true}).waitFor();
  await page.getByRole('tab',{name:'Messages',exact:true}).click();
  record('Native snapshots update actual messages, allow/deny permissions, tool inputs/results, and native session context');

  await draft.fill('继续检查网络');await send.click();
  await page.getByRole('button',{name:'Stop response',exact:true}).click();
  await page.getByRole('button',{name:'Send message',exact:true}).waitFor();
  assert(await page.evaluate(()=>window.__agentQA.calls.some(c=>c.args?.request?.action==='cancel')));
  await page.getByRole('button',{name:'New chat',exact:true}).click();
  await draft.fill('第二个研究区域');await send.click();
  const secondId=await page.evaluate(()=>window.__agentQA.sessions.at(-1).id);
  await page.evaluate(id=>window.__agentQA.finish(id,'第二个区域已检查。'),secondId);
  await chooseConversation('检查城市街景项目的状态');
  await page.getByText('服务已就绪。',{exact:false}).first().waitFor();
  assert.equal(await page.getByText('第二个区域已检查。',{exact:true}).count(),0);
  await draft.fill('第一会话的未发送草稿');
  await chooseConversation('第二个研究区域');
  assert.equal(await draft.inputValue(),'','Changing conversations must not send another conversation’s draft');
  await draft.fill('第二会话的未发送草稿');
  await chooseConversation('检查城市街景项目的状态');
  assert.equal(await draft.inputValue(),'第一会话的未发送草稿');
  record('Stop cancels the current turn; conversations and unsent drafts remain isolated when switching');

  await page.getByRole('tab',{name:'QA Settings',exact:true}).click();
  await page.getByText('Conversation appearance',{exact:true}).waitFor();
  await page.locator('[data-agent-setting-row="dsh"]').getByRole('button',{name:'Details DSH',exact:true}).click();
  await page.getByText('DSH headless is restricted',{exact:false}).waitFor();
  await page.getByRole('dialog').getByRole('button',{name:'Done',exact:true}).click();
  const material=page.getByRole('combobox',{name:'Bubble material',exact:true});
  for(const [value,label] of [['solid','Solid'],['cirrus','Cirrus'],['pixel','Pixel'],['aqua','Aqua'],['gradient','Gradient'],['skeuomorphic','Skeuomorphic']]) {
    await select(material,label);
    await page.waitForFunction(expected=>window.__agentQA.settings.material===expected,value);
    await page.getByRole('tab',{name:'QA Chat',exact:true}).click();
    await page.locator('.agent-thread[data-material="'+value+'"]').waitFor();
    await screenshot('material-'+value);
    metrics.push({material:value,...await page.evaluate(()=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,reduced:matchMedia('(prefers-reduced-motion:reduce)').matches,canvases:document.querySelectorAll('canvas').length}))});
    await page.getByRole('tab',{name:'QA Settings',exact:true}).click();
  }
  await page.reload();
  await page.getByRole('tab',{name:'QA Settings',exact:true}).click();
  await page.getByRole('combobox',{name:'Bubble material',exact:true}).getByText('Skeuomorphic',{exact:true}).waitFor();
  record('All six material choices render actual AgentThread and persist through the host settings IPC across reload');

  await page.getByRole('tab',{name:'QA Chat',exact:true}).click();
  await chooseConversation('检查城市街景项目的状态');
  await page.evaluate(()=>window.__agentLanguage('zh'));
  await page.getByRole('textbox',{name:'发给 Agent 的消息',exact:true}).waitFor();
  for(const width of [980,390]){
    await page.setViewportSize({width,height:900});
    await page.waitForTimeout(200);
    const geometry=await page.evaluate(()=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth}));
    assert(geometry.scrollWidth<=geometry.width+1,JSON.stringify(geometry));
    assert.equal(await page.getByRole('textbox',{name:'发给 Agent 的消息',exact:true}).isVisible(),true);
    await screenshot('agent-chat-zh-'+width);
  }
  record('Chinese conversation works at 980px/390px without horizontal document overflow under reduced motion');

  await page.setViewportSize({width:1180,height:900});
  await page.evaluate(()=>window.__agentLanguage('en'));
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.getByRole('tab',{name:'QA Settings',exact:true}).click();
  await select(page.getByRole('combobox',{name:'Bubble material',exact:true}),'Aqua');
  await page.getByRole('tab',{name:'QA Chat',exact:true}).click();
  await draft.fill('Check the next study area');await send.click();
  const moving=await page.evaluate(()=>document.getAnimations().filter(animation=>animation.effect?.target instanceof Element&&animation.effect.target.closest('.agent-thread')).map(animation=>({duration:animation.effect.getComputedTiming().duration,properties:[...new Set(animation.effect.getKeyframes().flatMap(frame=>Object.keys(frame)))].filter(key=>!['offset','computedOffset','easing','composite'].includes(key))})));
  assert(moving.length>0,'Live messages should use material animation when reduced motion is off');
  assert(!moving.some(animation=>animation.properties.some(key=>/^(top|height|margin|width)/.test(key))),JSON.stringify(moving));
  await page.evaluate(({id,text})=>window.__agentQA.finish(id,text),{id:firstId,text:'The next study area is ready. Review the existing project before starting another download.'});
  await page.waitForTimeout(140);
  assert(await page.evaluate(()=>document.getAnimations().some(animation=>animation.effect?.target instanceof Element&&animation.effect.target.closest('.agent-thread'))));
  await page.evaluate(async()=>{await Promise.all(document.getAnimations().filter(animation=>Number.isFinite(Number(animation.effect?.getComputedTiming().endTime))).map(animation=>animation.finished.catch(()=>{})))});
  const deleteId=await page.evaluate(id=>window.__agentQA.sessions.find(s=>s.id===id).messages.find(message=>message.role==='assistant').id,firstId);
  const deletionRow=page.locator('[data-agent-row="'+deleteId+'"]:not([data-departing])');
  await deletionRow.hover();
  await deletionRow.getByRole('button',{name:'Message actions',exact:true}).click();
  await page.getByRole('button',{name:'Delete message',exact:true}).click();await page.getByRole('alertdialog').getByRole('button',{name:'Delete message',exact:true}).click();
  await page.locator('[data-agent-row="'+deleteId+'"]').waitFor({state:'hidden'});
  assert(await page.evaluate(({id,messageId})=>window.__agentQA.calls.some(call=>call.args?.request?.action==='deleteMessage'&&call.args.request.sessionId===id&&call.args.request.messageId===messageId),{id:firstId,messageId:deleteId}));
  const bubble=page.locator('.agent-bubble:not(.agent-bubble-pending)').first();
  await bubble.focus();await page.keyboard.press('Shift+F10');
  await page.getByRole('button',{name:'Copy',exact:true}).waitFor();
  await page.keyboard.press('Escape');
  await screenshot('agent-chat-live-aqua');
  metrics.push({liveMotion:moving});
  record('Live Aqua send/reply uses compositor properties; a middle message deletes through actual IPC and the message menu opens by keyboard');
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.evaluate(()=>window.__agentLanguage('zh'));
  await page.getByRole('button',{name:'新建对话',exact:true}).click();
  const zhDraft=page.getByRole('textbox',{name:'发给 Agent 的消息',exact:true});
  await zhDraft.fill('错误后应保留这条草稿');
  await page.evaluate(()=>{window.__agentQA.createError='agent_unavailable'});
  await page.getByRole('button',{name:'发送消息',exact:true}).click();
  await page.getByText('找不到可用的 Agent。请安装并登录客户端，再重新扫描。',{exact:true}).waitFor();
  assert.equal(await zhDraft.inputValue(),'错误后应保留这条草稿');
  const stateError='initialize: Codex connection closed (1). WARNING: failed to clean up stale arg0 temp dirs: 拒绝访问。 (os error 5) Error: failed to initialize sqlite state runtime under C:\\Users\\researcher\\.codex';
  await page.evaluate(error=>{window.__agentQA.createError=error},stateError);
  await page.getByRole('button',{name:'发送消息',exact:true}).click();
  await page.getByText('Codex 无法初始化本地数据目录。请确认该目录可写，再重试回复；受限的启动环境可能阻止目录访问。',{exact:true}).waitFor();
  assert.equal(await page.getByText(stateError,{exact:true}).isVisible().catch(()=>false),false,'Technical output must be collapsed initially');
  await page.getByRole('button',{name:'错误详情',exact:true}).click();
  await page.getByText(stateError,{exact:true}).waitFor();
  assert.equal(await zhDraft.inputValue(),'错误后应保留这条草稿');
  await page.evaluate(()=>{window.__agentQA.createError='WARNING: failed to clean up stale arg0 temp dirs: os error 5. Error: authentication required'});
  await page.getByRole('button',{name:'发送消息',exact:true}).click();
  await page.getByText('Agent 需要重新认证。请在对应客户端完成登录后重试回复。',{exact:true}).waitFor();
  assert.equal(await page.getByText('Codex 无法初始化本地数据目录。请确认该目录可写，再重试回复；受限的启动环境可能阻止目录访问。',{exact:true}).count(),0,'Nonfatal arg0 warnings must not hide the actual authentication failure');
  record('Codex local-state initialization errors name the local directory problem, preserve the draft, and disclose raw output only on request');
  for (const [code,copy] of [
    ['dsh_model_config_unsupported','无法安全读取 DSH 保存的模型配置。请在 DSH 的模型页面重新选择提供方和默认模型，保存后新建对话重试。'],
    ['dsh_model_config_conflict','DSH 保存的提供方与默认模型配置不完整或互不匹配。请在 DSH 的模型页面确认可用的提供方和默认模型，保存后新建对话重试。'],
    ['dsh_model_config_unavailable','当前 DSH 安装缺少读取既有模型配置所需的插件。请更新或修复 DSH，再返回 PanoOne 重新扫描并新建对话。'],
  ]) {
    await page.evaluate(code=>{window.__agentQA.createError=code+': fixed configuration reason'},code);
    await page.getByRole('button',{name:'发送消息',exact:true}).click();
    await page.getByText(copy,{exact:true}).waitFor();
    assert.equal(await zhDraft.inputValue(),'错误后应保留这条草稿');
    assert.equal(await page.getByText('Agent 需要重新认证。请在对应客户端完成登录后重试回复。',{exact:true}).count(),0);
  }
  await screenshot('agent-dsh-config-recovery-zh');
  record('DSH configuration failures give the matching model or installation recovery without blaming login or discarding the draft');
  await page.evaluate(()=>{window.__agentQA.createError='';window.__agentQA.candidates=window.__agentQA.candidates.map(c=>({...c,available:false}))});
  await page.getByRole('tab',{name:'QA Settings',exact:true}).click();
  await page.locator('[data-agent-settings]').getByRole('button',{name:'重新扫描',exact:true}).click();
  await page.getByRole('tab',{name:'QA Chat',exact:true}).click();
  assert.equal(await page.getByRole('button',{name:'发送消息',exact:true}).isDisabled(),true);
  await screenshot('agent-unavailable-zh');
  record('Unavailable agents disable sending; create failure is localized and preserves the unsent draft');

  await page.reload();
  await page.waitForFunction(()=>window.__agentQA.calls.some(call=>call.args?.request?.action==='discover'));
  const listsBefore=await page.evaluate(()=>window.__agentQA.calls.filter(call=>call.args?.request?.action==='list').length);
  await page.evaluate(()=>window.__agentQA.disconnect());
  const disconnectedAlert=page.locator('[data-agent-chat] [data-slot=alert-description]').filter({hasText:'The chat process disconnected. Reconnect to continue saved conversations.'});
  await disconnectedAlert.waitFor();
  await page.getByRole('button',{name:'Reconnect',exact:true}).click();
  await page.waitForFunction(before=>window.__agentQA.calls.filter(call=>call.args?.request?.action==='list').length>before,listsBefore);
  await disconnectedAlert.waitFor({state:'hidden'});
  await chooseConversation('检查城市街景项目的状态');
  await page.locator('.agent-thread').waitFor();
  record('Disconnect clears readiness and Reconnect reloads saved conversations through the actual initialization state machine');

  await page.goto(url+'?summaries&holdGet');
  await page.waitForFunction(()=>typeof window.__agentQA.releaseGet==='function');
  const summaryDraft=page.getByRole('textbox',{name:'Message to agent',exact:true});
  if(await summaryDraft.isEnabled())await summaryDraft.fill('Wait for saved history before sending');
  assert.equal(await page.getByRole('button',{name:'Send message',exact:true}).isDisabled(),true);
  await summaryDraft.evaluate(el=>el.form?.requestSubmit());
  assert.equal(await sendCount(),0,'Submitting during history hydration must not start a turn');
  await page.evaluate(()=>window.__agentQA.releaseGet());
  await page.locator('.agent-thread [data-agent-row]').first().waitFor();
  assert.equal(await sendCount(),0,'Loading history must not release an implicitly queued send');
  assert(await page.evaluate(id=>window.__agentQA.calls.some(call=>call.args?.request?.action==='get'&&call.args.request.sessionId===id),firstId));
  await page.getByRole('tab',{name:/Trajectory/}).click();
  await page.locator('[data-agent-trace-record^="tool:"]').filter({hasText:'panoon_status'}).waitFor();
  await page.getByRole('tab',{name:'Messages',exact:true}).click();
  record('Summary-only lists hydrate the selected full conversation via get; sending stays blocked until history arrives');

  const sharedQuestion={requestId:'shared-request',kind:'tool',title:'Choose export format',createdAt:Date.now(),details:{toolName:'AskUserQuestion',input:{questions:[{question:'Which image format?',options:[{label:'JPEG'},{label:'PNG'}]}]}}};
  await page.evaluate(({firstId,secondId,permission})=>{window.__agentQA.patch(firstId,{permissions:[permission]});window.__agentQA.patch(secondId,{permissions:[permission]})},{firstId,secondId,permission:sharedQuestion});
  await select(page.getByRole('combobox',{name:'Which image format?',exact:true}),'JPEG');
  await page.waitForFunction(()=>!document.querySelector('[data-agent-permission-allow]')?.disabled);
  assert.equal(await page.getByRole('button',{name:'Submit answers',exact:true}).isDisabled(),false);
  await chooseConversation('第二个研究区域');
  assert.equal(await page.getByRole('button',{name:'Submit answers',exact:true}).isDisabled(),true,'A different session sharing the request ID must start with no selected answer');
  assert(!(await page.getByRole('combobox',{name:'Which image format?',exact:true}).innerText()).includes('JPEG'));
  await select(page.getByRole('combobox',{name:'Which image format?',exact:true}),'PNG');
  await page.getByRole('button',{name:'Submit answers',exact:true}).click();
  const scopedAnswer=await page.evaluate(()=>window.__agentQA.calls.find(call=>call.args?.request?.requestId==='shared-request').args.request);
  assert.equal(scopedAnswer.sessionId,secondId);assert.deepEqual(scopedAnswer.answers,{'Which image format?':'PNG'});
  await chooseConversation('检查城市街景项目的状态');
  assert.equal(await page.getByRole('button',{name:'Submit answers',exact:true}).isDisabled(),true);
  await page.getByRole('button',{name:'Deny',exact:true}).click();
  record('Equal permission request IDs in different conversations keep form answers isolated and target the correct session');

  await page.goto(url+'?browser');
  await page.getByText('Chat with an agent in the desktop app',{exact:true}).first().waitFor();
  assert.equal(await page.evaluate(()=>window.__agentQA.calls.length),0);
  record('Browser-only mode clearly requires desktop and makes no native agent calls');
  assert.deepEqual(errors,[],JSON.stringify(errors));
  writeFileSync(path.join(output,'verification.json'),JSON.stringify({results,metrics,errors},null,2));
  console.log(JSON.stringify({passed:results.length,errors,output},null,2));
} catch(error) {
  if(page)await screenshot('failure').catch(()=>{});
  writeFileSync(path.join(output,'verification.json'),JSON.stringify({results,metrics,errors,failure:String(error.stack||error)},null,2));
  throw error;
} finally {await context?.close();await browser?.close();await server.close()}
