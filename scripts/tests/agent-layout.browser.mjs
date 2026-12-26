// Real Agent page, state and shadcn controls; only the native boundary is fake.
// No local CLI, model, service, download, or user project is started.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { agentBoundarySource } from './agent-chat-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-layout');
mkdirSync(output, { recursive: true });
const assets = path.join(root, 'dist/assets');
const cssFiles = readdirSync(assets).filter(name => /^(?:index|AIIntegrationView)-.*\.css$/.test(name)).sort((a, b) => Number(b.startsWith('index-')) - Number(a.startsWith('index-')));
assert(cssFiles.some(name => name.startsWith('index-')), 'Build the frontend before running this check');
const css = cssFiles.map(name => readFileSync(path.join(assets, name), 'utf8')).join('\n');
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'Use installed Chrome or Edge; this test does not download a browser');
const longTitle = '纽约城市研究项目：街景采集、元数据检查与已有下载任务恢复 '.repeat(8);
const fixture = `
import React,{useState}from'react';import{createRoot}from'react-dom/client';
import{AppThemeProvider,usePalettePreferences}from'./src/components/AppThemeProvider';
import{useTheme}from'next-themes';
import{AIIntegrationView}from'./src/views/AIIntegrationView';
const q=new URLSearchParams(location.search);
const qa=window.__agentQA;
if(!q.has('empty')){
 const now=Date.now();qa.sessions=[
 {id:'session-long',agentId:'codex',title:${JSON.stringify(longTitle)},cwd:'D:/研究/会话工作目录 with spaces',messages:Array.from({length:40},(_,i)=>({id:'long-'+i,role:i%2?'assistant':'user',text:(i%2?'已检查项目、代理和输出目录。现有结果可继续处理，下载任务未重复创建。':'请检查研究区域与数据集状态，并继续已有下载。').repeat(i%2?12:2),createdAt:now+i,status:'complete'})),tools:[],permissions:[],loaded:true,busy:false,createdAt:1,updatedAt:1},
 {id:'session-short',agentId:'claude',title:'维也纳项目检查',cwd:'D:/研究/维也纳',messages:[{id:'short-user',role:'user',text:'检查维也纳项目',createdAt:now+1,status:'complete'},{id:'short-assistant',role:'assistant',text:'项目已打开。',createdAt:now+2,status:'complete'}],tools:[],permissions:[],loaded:true,busy:false,createdAt:2,updatedAt:2}];
 sessionStorage.setItem('panoone.agent.selected','session-long');
}else{qa.sessions=[];sessionStorage.removeItem('panoone.agent.selected')}
sessionStorage.setItem('panoone.agent.tab','chat');
const project={projectName:'城区街景研究',projectPath:'D:/研究/城区项目',workspaceRoot:'D:/研究/PanoOne 工作区'};
function ThemeControl(){const{setTheme}=useTheme();const{setPalette}=usePalettePreferences();window.__agentTheme=(palette,mode)=>{setTheme(mode);setPalette(palette)};return null}
function Fixture(){const[lang,setLang]=useState('zh');window.__agentLanguage=setLang;return <AppThemeProvider><ThemeControl/><div className="qa-shell"><aside className="qa-aside" aria-label="工作区导航">PanoOne</aside><div className="qa-titlebar" aria-hidden="true"/><main className="workspace" data-slot="workspace" data-agent-workspace="true"><AIIntegrationView language={lang} workspaceContext={project} onOpenActivity={()=>{window.__agentActivity=(window.__agentActivity||0)+1}}/></main></div></AppThemeProvider>}
createRoot(document.getElementById('root')).render(<Fixture/>);
`;
const invokeFile = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
const bundle = await build({ absWorkingDir: root, stdin: { contents: fixture, loader: 'tsx', resolveDir: root, sourcefile: 'agent-layout-fixture.tsx' }, bundle: true, write: false, format: 'esm', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"development"' }, loader: { '.css': 'empty', '.svg': 'dataurl' }, plugins: [{ name: 'agent-layout-native-boundary', setup(bundler) {
  bundler.onResolve({ filter: /.*/ }, ({ path: source, importer }) => {
    if (source === '@tauri-apps/api/event' || source === '@/lib/invoke' || source === '@/lib/invoke.ts') return { path: 'qa-boundary', namespace: 'qa-boundary' };
    if (source === '@tauri-apps/plugin-dialog') return { path: 'qa-dialog', namespace: 'qa-dialog' };
    if (!importer || !source.startsWith('.')) return;
    if (path.resolve(path.dirname(importer), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return { path: 'qa-boundary', namespace: 'qa-boundary' };
  });
  bundler.onLoad({ filter: /.*/, namespace: 'qa-boundary' }, () => ({ contents: agentBoundarySource, loader: 'ts', resolveDir: output }));
  bundler.onLoad({ filter: /.*/, namespace: 'qa-dialog' }, () => ({ contents: 'export async function open(){return null}', loader: 'ts' }));
} }] });
const shellCss = '.qa-shell{display:flex;height:100dvh;min-width:0;overflow:hidden}.qa-aside{display:none;flex:0 0 208px;padding:24px 16px;background:var(--sidebar);color:var(--sidebar-foreground)}.qa-titlebar{position:fixed;top:0;left:0;right:0;height:38px;border-bottom:1px solid var(--border);background:var(--background);z-index:10}@media(min-width:768px){.qa-aside{display:block}.qa-titlebar{left:208px}}';
const html = `<!doctype html><html data-window-chrome="custom"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css"><style>${shellCss}</style></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`;
writeFileSync(path.join(output, 'fixture.tsx'), fixture);
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/fixture.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(bundle.outputFiles[0].text); }
  else if (url.pathname === '/fixture.css') { response.setHeader('Content-Type', 'text/css'); response.end(css); }
  else if (url.pathname === '/') { response.setHeader('Content-Type', 'text/html'); response.end(html); }
  else {
    const name = path.basename(url.pathname);
    const file = [path.join(assets, name), path.join(root, 'src/components/agent/assets', name)].find(file => existsSync(file));
    if (file && /\.(woff2|webp|png|jpg)$/.test(name)) { response.setHeader('Content-Type', name.endsWith('.woff2') ? 'font/woff2' : name.endsWith('.webp') ? 'image/webp' : 'image/png'); response.end(readFileSync(file)); }
    else { response.statusCode = 404; response.end(); }
  }
});
const checks = [], geometry = [], errors = [];
let browser, context, page, passed = false;
const record = value => { checks.push(value); console.log('PASS ' + value); };
const draft = () => page.locator('#agent-draft');
const toolbar = () => page.locator('[data-agent-toolbar]');
const sessions = () => page.locator('[data-agent-sessions]');
async function openSessions() { await toolbar().getByRole('button', { name: '会话列表', exact: true }).click(); await sessions().waitFor(); }
async function chooseSession(id) { await openSessions(); await sessions().locator(`[data-agent-session-id="${id}"]`).click(); await sessions().waitFor({ state: 'hidden' }); }
async function openActions() { await toolbar().getByRole('button', { name: '会话选项', exact: true }).click(); await page.locator('[data-agent-actions]').waitFor(); }
async function assertGeometry(label) {
  const value = await page.evaluate(() => {
    const rect = selector => { const e=document.querySelector(selector); if(!e)return null; const b=e.getBoundingClientRect();return {x:b.x,y:b.y,width:b.width,height:b.height,bottom:b.bottom,right:b.right} };
    return { viewport:{width:innerWidth,height:innerHeight}, document:{width:document.documentElement.scrollWidth,height:document.documentElement.scrollHeight}, workspace:rect('[data-agent-workspace]'),toolbar:rect('[data-agent-toolbar]'),composer:rect('.agent-composer'),thread:rect('.agent-chat-conversation'),workspaceScroll:{height:document.querySelector('[data-agent-workspace]').scrollHeight,client:document.querySelector('[data-agent-workspace]').clientHeight} };
  });
  geometry.push({label,...value});
  assert(value.document.width <= value.viewport.width+1, `${label}: document horizontal overflow ${JSON.stringify(value)}`);
  assert(value.document.height <= value.viewport.height+1, `${label}: document vertical overflow ${JSON.stringify(value)}`);
  assert(value.composer.bottom <= value.viewport.height+1 && value.composer.y >= 38, `${label}: composer outside viewport`);
  assert(value.toolbar.height <= (value.viewport.width < 500 ? 110 : 65), `${label}: toolbar consumes unnecessary rows`);
  assert(value.workspaceScroll.height <= value.workspaceScroll.client+1, `${label}: outer workspace scrolls`);
  return value;
}
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath, headless: true });
  context = await browser.newContext({ viewport:{width:1280,height:820}, reducedMotion:'reduce' });
  await context.addInitScript(() => { localStorage.setItem('panoon.palette.v1','everforest');localStorage.setItem('panoon.theme.v2','dark');localStorage.setItem('panoon.contrast.v1','medium'); });
  page = await context.newPage();page.setDefaultTimeout(15000);page.on('pageerror',e=>errors.push(e.message));
  await page.goto(url,{waitUntil:'domcontentloaded'});await draft().waitFor();await page.locator('[data-agent-row]').last().waitFor();
  assert.equal(await page.locator('#agent-conversation').count(),0,'Conversations must not use a select');
  assert.equal(await page.locator('[data-agent-scope]:visible').count(),0,'Scope setup must not crowd chat');
  assert.equal(await page.getByRole('tablist',{name:'Agent 页面',exact:true}).count(),0,'Chat must not retain a separate page-tab row');
  await assertGeometry('desktop-long-history');record('One compact chat toolbar and no persistent session or scope form');

  const before = await page.locator('.agent-composer').boundingBox();
  const scroller = page.locator('.agent-thread-scroll [data-slot="scroll-area-viewport"]');
  await scroller.evaluate(e=>{e.scrollTop=0});await page.waitForTimeout(100);
  const after = await page.locator('.agent-composer').boundingBox();assert(Math.abs(before.y-after.y)<1);
  assert(await scroller.evaluate(e=>e.scrollHeight>e.clientHeight+500));
  record('Long message history scrolls independently while the compact composer stays fixed');

  await draft().fill('保留在第一条会话中的草稿');await openSessions();
  assert.equal(await sessions().getAttribute('data-slot'),'sheet-content');
  assert((await sessions().locator('[data-agent-session-id="session-long"]').getAttribute('aria-current'))==='page');
  const fullName=await sessions().locator('[data-agent-session-id="session-long"]').innerText();assert(fullName.includes(longTitle.trim()));
  await page.keyboard.press('Escape');await sessions().waitFor({state:'hidden'});
  assert.equal(await toolbar().getByRole('button',{name:'会话列表',exact:true}).evaluate(e=>e===document.activeElement),true);
  await chooseSession('session-short');assert.equal(await draft().inputValue(),'');
  await draft().fill('第二条会话草稿');await chooseSession('session-long');assert.equal(await draft().inputValue(),'保留在第一条会话中的草稿');
  record('Official Sheet preserves full long titles, selected session, per-session drafts and Escape focus');

  await page.getByRole('tab',{name:'上下文',exact:true}).click();
  await page.getByText('D:/研究/会话工作目录 with spaces',{exact:true}).waitFor();
  const sends=await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='send').length);
  await page.getByRole('button',{name:'附加当前项目路径',exact:true}).click();assert((await draft().inputValue()).includes('D:/研究/城区项目'));
  assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='send').length),sends);
  await page.getByRole('tab',{name:'消息',exact:true}).click();
  record('Working directory and project attachment remain reachable under Context without implicit sends');

  await page.evaluate(()=>window.__agentQA.patch('session-long',{busy:true}));await page.getByRole('button',{name:'停止回复',exact:true}).waitFor();
  await openActions();assert.equal(await page.locator('[data-agent-actions]').getByRole('button',{name:'删除对话',exact:true}).isDisabled(),true);await page.keyboard.press('Escape');
  const draftBeforeStop=await draft().inputValue();
  await page.getByRole('button',{name:'停止回复',exact:true}).click();
  // The stop control deliberately fires an async IPC request from its event
  // handler.  Wait for the mocked native boundary to publish the terminal
  // session before opening the actions menu; this preserves the production
  // guard that keeps delete disabled while a turn is still busy.
  await page.getByRole('button',{name:'停止回复',exact:true}).waitFor({state:'hidden'});
  assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='cancel').length),1);
  assert.equal(await draft().inputValue(),draftBeforeStop,'Stopping must preserve the unsent draft');
  assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='send').length),0,'Stopping must not submit the unsent draft');
  await openActions();await page.locator('[data-agent-actions]').getByRole('button',{name:'删除对话',exact:true}).click();
  await page.getByRole('alertdialog').waitFor();await page.getByRole('button',{name:'保留',exact:true}).click();
  await page.getByRole('alertdialog').waitFor({state:'hidden'});
  if(await page.locator('[data-agent-actions]').isVisible()) { await page.keyboard.press('Escape');await page.locator('[data-agent-actions]').waitFor({state:'hidden'}); }
  assert(await page.evaluate(()=>window.__agentQA.sessions.some(s=>s.id==='session-long')));
  record('Busy stop and protected delete confirmation remain reachable');

  await openActions();await page.locator('[data-agent-actions]').getByRole('button',{name:'MCP 接入',exact:true}).click();
  await page.getByRole('button',{name:'去内置对话',exact:true}).click();await draft().waitFor();
  await openActions();await page.locator('[data-agent-actions]').getByRole('button',{name:'设置',exact:true}).click();
  await page.getByRole('heading',{name:'本机 Agent',exact:true}).waitFor();await page.getByRole('button',{name:'返回对话',exact:true}).click();await draft().waitFor();
  record('MCP and settings navigation returns to the preserved conversation');

  await toolbar().getByRole('button',{name:'新建对话',exact:true}).click();await page.getByText('工作概况',{exact:true}).waitFor();
  await page.screenshot({path:path.join(output,'chat-empty.png'),fullPage:true});
  await page.getByRole('tab',{name:'上下文',exact:true}).click();await page.locator('#agent-workdir').fill('D:/研究/新会话目录 with spaces');
  assert.equal(await page.locator('#agent-workdir').inputValue(),'D:/研究/新会话目录 with spaces');
  await page.getByRole('tab',{name:'消息',exact:true}).click();
  await chooseSession('session-long');assert((await draft().inputValue()).includes('保留在第一条会话中的草稿'));
  record('New chat reveals a useful empty state and retains existing conversation drafts');

  for(const [width,height,palette,mode] of [[1280,820,'calcite','light'],[960,600,'everforest','dark'],[390,844,'catppuccin','dark']]){
    await page.setViewportSize({width,height});await page.evaluate(({palette,mode})=>window.__agentTheme(palette,mode),{palette,mode});
    await page.waitForFunction(({palette,mode})=>document.documentElement.dataset.palette===palette&&document.documentElement.dataset.theme===mode&&document.documentElement.style.colorScheme===mode,{palette,mode});
    await assertGeometry(`${width}x${height}-${palette}-${mode}`);await page.screenshot({path:path.join(output,`chat-${width}-${palette}.png`),fullPage:true,animations:'disabled'});
    await openSessions();
    await sessions().evaluate(async e=>{await Promise.all(e.getAnimations().map(animation=>animation.finished.catch(()=>{})))});
    const box=await sessions().boundingBox();assert(box&&box.x>=-1&&box.x+box.width<=width+1&&box.y>=-1&&box.y+box.height<=height+1,`Drawer outside ${width}×${height}: ${JSON.stringify(box)}`);
    const rows=await sessions().locator('[data-agent-session-id]').evaluateAll(elements=>elements.map(e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right}}));
    assert(rows.every(row=>row.left>=box.x-1&&row.right<=box.x+box.width+1),`Session titles overflow ${width}px drawer: ${JSON.stringify(rows)}`);
    await page.screenshot({path:path.join(output,`sessions-${width}-${palette}.png`),fullPage:true,animations:'disabled'});
    await page.keyboard.press('Escape');await sessions().waitFor({state:'hidden'});
  }
  record('Light/dark themes at 1280×820, 960×600 and 390×844 keep the composer and drawer in bounds without outer overflow');
  await page.evaluate(()=>{window.__agentQA.permission('session-long','layout-permission');window.__agentQA.patch('session-long',{error:'Agent connection failed. '.repeat(150)})});
  await page.getByRole('button',{name:'拒绝',exact:true}).waitFor();await assertGeometry('390x844-recovery-and-permission');
  await page.getByRole('button',{name:'拒绝',exact:true}).click();await page.evaluate(()=>window.__agentQA.patch('session-long',{error:''}));
  record('Permission and long-error recovery use a bounded notice area without pushing the composer offscreen');
  assert.deepEqual(errors,[]);assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='send').length),0);passed=true;
}catch(error){
  errors.push({phase:'verification',message:error.message,stack:error.stack});
  if(page)try{writeFileSync(path.join(output,'failure-state.json'),JSON.stringify(await page.evaluate(()=>({calls:window.__agentQA.calls,sessions:window.__agentQA.sessions,selected:sessionStorage.getItem('panoone.agent.selected'),draft:document.querySelector('#agent-draft')?.value})),null,2))}catch{}
  if(page)try{await page.screenshot({path:path.join(output,'failure.png'),fullPage:true})}catch{}
  throw error;
}finally{
  writeFileSync(path.join(output,'report.json'),JSON.stringify({passed,checks,geometry,errors},null,2));
  console.log(JSON.stringify({passed,checks,geometry,errors,output},null,2));await browser?.close();await new Promise(resolve=>server.close(resolve));
}
