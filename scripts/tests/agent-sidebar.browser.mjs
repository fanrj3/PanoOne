// Real AppSidebar + Agent page. Native IPC is deterministic; no CLI, model or download runs.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { agentBoundarySource } from './agent-chat-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-sidebar');
mkdirSync(output, { recursive: true });
const assets = path.join(root, 'dist/assets');
const cssFiles = readdirSync(assets).filter(name => /^(?:index|AIIntegrationView)-.*\.css$/.test(name)).sort((a,b) => Number(b.startsWith('index-')) - Number(a.startsWith('index-')));
assert(cssFiles.some(name => name.startsWith('index-')), 'Build frontend first');
// Append the current composition CSS so this test may run while the next native build is pending.
const css = cssFiles.map(name => readFileSync(path.join(assets, name), 'utf8')).join('\n') + '\n' + readFileSync(path.join(root, 'src/components/agent/agent-chat.css'), 'utf8');
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'Use an installed browser');
const fixture = `
import React from 'react';import{createRoot}from'react-dom/client';
import{AppThemeProvider}from'./src/components/AppThemeProvider';
import{TooltipProvider}from'./src/components/ui/tooltip';
import{SidebarProvider,SidebarInset,SidebarTrigger}from'./src/components/ui/sidebar';
import{AppSidebar}from'./src/views/AppChrome';
import{AIIntegrationView}from'./src/views/AIIntegrationView';
import{useAgentChat}from'./src/lib/agentChat';import resource from'./src/i18n/locales/zh.json';
const qa=window.__agentQA;const now=Date.now();
qa.sessions=Array.from({length:50},(_,i)=>({id:'session-'+i,agentId:i%2?'claude':'codex',title:'研究项目 '+i+'：纽约城市街景、元数据检查与下载恢复 '+('长标题与研究区域 '.repeat(i===0?12:2)),cwd:'D:/研究/项目 '+i,messages:[{id:'u-'+i,role:'user',text:'检查研究项目 '+i,createdAt:now+i,status:'complete'},{id:'a-'+i,role:'assistant',text:'项目可以继续处理。',createdAt:now+i+1,status:'complete'}],tools:[],permissions:[],loaded:true,busy:false,createdAt:1000-i,updatedAt:1000-i}));
sessionStorage.setItem('panoone.agent.selected','session-0');sessionStorage.setItem('panoone.agent.tab','chat');
function State(){window.__agentState=useAgentChat();return null}
function Fixture(){return <AppThemeProvider><SidebarProvider className="app-shell" style={{'--sidebar-width':'208px','--sidebar-width-icon':'64px'}}><div className="desktop-titlebar" aria-hidden="true"/><AppSidebar activeView="ai" resource={resource} activeProfileLabel="均衡" provider="google" sourceSizeMode="manual" mapillaryImageSize="2048" zoom={3} workers={16} jpegQuality={95} preloads={{}} onNavigate={()=>{}} workspaceName="城市研究" workspacePath="D:/研究" onChooseWorkspaceRoot={()=>{}} onOpenWorkspaceFolder={()=>{}} onResetWorkspaceRoot={()=>{}}/><SidebarInset className="workspace" data-slot="workspace" data-agent-workspace="true"><AIIntegrationView language="zh" navigation={<SidebarTrigger className="md:hidden" aria-label="主导航"/>} workspaceContext={{workspaceRoot:'D:/研究'}}/></SidebarInset><State/></SidebarProvider></AppThemeProvider>}
createRoot(document.getElementById('root')).render(<TooltipProvider><Fixture/></TooltipProvider>);
`;
const invokeFile = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
const boundary = agentBoundarySource.replace("if(r.action==='deleteSession'){", "if(r.action==='deleteSession'){if(qa.deleteError)throw new Error(qa.deleteError);");
const bundle = await build({absWorkingDir:root,stdin:{contents:fixture,loader:'tsx',resolveDir:root,sourcefile:'agent-sidebar-fixture.tsx'},bundle:true,write:false,format:'esm',platform:'browser',jsx:'automatic',define:{'process.env.NODE_ENV':'"development"'},loader:{'.css':'empty','.svg':'dataurl'},plugins:[{name:'native-boundary',setup(bundler){
  bundler.onResolve({filter:/.*/},({path:source,importer})=>{
    if(source==='@tauri-apps/api/event'||source==='@/lib/invoke'||source==='@/lib/invoke.ts')return{path:'qa-boundary',namespace:'qa-boundary'};
    if(source==='@tauri-apps/plugin-dialog')return{path:'qa-dialog',namespace:'qa-dialog'};
    if(!importer||!source.startsWith('.'))return;
    if(path.resolve(path.dirname(importer),source).replaceAll('\\','/').replace(/\.[jt]sx?$/,'')===invokeFile)return{path:'qa-boundary',namespace:'qa-boundary'};
  });
  bundler.onLoad({filter:/.*/,namespace:'qa-boundary'},()=>({contents:boundary,loader:'ts',resolveDir:output}));
  bundler.onLoad({filter:/.*/,namespace:'qa-dialog'},()=>({contents:'export async function open(){return null}',loader:'ts'}));
}}]});
const html='<!doctype html><html data-window-chrome="custom"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>';
writeFileSync(path.join(output,'fixture.tsx'),fixture);
const server=createServer((request,response)=>{
  const url=new URL(request.url,'http://localhost');
  if(url.pathname==='/fixture.js'){response.setHeader('Content-Type','text/javascript');response.end(bundle.outputFiles[0].text)}
  else if(url.pathname==='/fixture.css'){response.setHeader('Content-Type','text/css');response.end(css)}
  else if(url.pathname==='/'){response.setHeader('Content-Type','text/html');response.end(html)}
  else{const file=path.join(assets,path.basename(url.pathname));if(existsSync(file)&&/\.(woff2|png|webp)$/.test(file)){response.end(readFileSync(file))}else{response.statusCode=404;response.end()}}
});
const checks=[],geometry=[],animationFrames=[],errors=[];let browser,page,passed=false;
const record=value=>{checks.push(value);console.log('PASS '+value)};
const rows=()=>page.locator('[data-agent-sessions]');
const row=id=>page.locator('[data-agent-session-id="'+id+'"]');
const deletion=id=>row(id).locator('..').locator('.agent-session-delete');
const draft=()=>page.locator('#agent-draft');
const confirm=()=>page.locator('[data-agent-delete-confirm]');
const opener=()=>page.locator('[data-agent-toolbar]').getByRole('button',{name:'会话列表',exact:true});
async function finishMotion(locator){await locator.evaluate(async e=>{await Promise.all(e.getAnimations().map(a=>a.finished.catch(()=>{})))})}
async function openDrawer(label){
 await page.evaluate(()=>{window.__drawerFrames=[];window.__watchDrawer=true;const sample=()=>{const pane=document.querySelector('[data-agent-sessions]'),overlay=document.querySelector('[data-slot="sheet-overlay"]'),main=document.querySelector('[data-agent-workspace]');if(pane&&overlay&&main){const d=pane.getBoundingClientRect(),o=overlay.getBoundingClientRect(),m=main.getBoundingClientRect();window.__drawerFrames.push({paneLeft:d.left,overlayLeft:o.left,mainLeft:m.left,paneRight:d.right,top:d.top,overlayTop:o.top,mainTop:m.top})}if(window.__watchDrawer)requestAnimationFrame(sample)};requestAnimationFrame(sample)});
 await opener().click();await rows().waitFor();await finishMotion(rows());
 const frames=await page.evaluate(()=>{window.__watchDrawer=false;return window.__drawerFrames});animationFrames.push({label,frames});assert(frames.length>0,label+' has sampled animation frames');assert(frames.every(f=>f.paneLeft>=f.mainLeft-1&&f.overlayLeft>=f.mainLeft-1),label+' drawer or overlay crossed the primary navigation during entry');
}
async function closeDrawer(){
 await page.evaluate(()=>{window.__drawerFrames=[];window.__watchDrawer=true;const sample=()=>{const pane=document.querySelector('[data-agent-sessions]'),overlay=document.querySelector('[data-slot="sheet-overlay"]'),main=document.querySelector('[data-agent-workspace]');if(pane&&overlay&&main){const d=pane.getBoundingClientRect(),o=overlay.getBoundingClientRect(),m=main.getBoundingClientRect();window.__drawerFrames.push({paneLeft:d.left,overlayLeft:o.left,mainLeft:m.left})}if(window.__watchDrawer)requestAnimationFrame(sample)};requestAnimationFrame(sample)});
 await page.keyboard.press('Escape');await rows().waitFor({state:'hidden'});const frames=await page.evaluate(()=>{window.__watchDrawer=false;return window.__drawerFrames});animationFrames.push({label:'dismiss',frames});assert(frames.every(f=>f.paneLeft>=f.mainLeft-1&&f.overlayLeft>=f.mainLeft-1),'Drawer or overlay crossed primary navigation during exit');await page.waitForFunction(()=>document.querySelector('[data-agent-sessions-trigger]')===document.activeElement||document.activeElement?.getAttribute('aria-label')==='会话列表');
}
async function chooseSession(id){await openDrawer('choose-'+id);await row(id).click();await rows().waitFor({state:'hidden'})}
async function openActions(){await page.locator('[data-agent-toolbar]').getByRole('button',{name:'会话选项',exact:true}).click();await page.locator('[data-agent-actions]').waitFor()}
async function geometryCheck(label){
 const value=await page.evaluate(()=>{const rect=s=>{const e=document.querySelector(s);if(!e)return null;const r=e.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height,bottom:r.bottom,right:r.right,client:e.clientHeight,scroll:e.scrollHeight}};return{width:innerWidth,height:innerHeight,document:{width:document.documentElement.scrollWidth,height:document.documentElement.scrollHeight},sessions:rect('[data-agent-sessions]'),overlay:rect('[data-slot="sheet-overlay"]'),list:rect('.agent-session-list'),main:rect('[data-agent-workspace]'),composer:rect('.agent-composer'),sidebar:rect('[data-slot="sidebar-inner"]')}});
 geometry.push({label,...value});assert(value.document.width<=value.width+1,label+' document horizontal overflow');assert(value.document.height<=value.height+1,label+' outer vertical scroll');assert(value.composer.bottom<=value.height+1,label+' composer clipped');
 if(value.sessions){assert(value.sessions.bottom<=value.height+1,label+' sessions exceed viewport');assert(value.sessions.x>=-1&&value.sessions.right<=value.width+1,label+' sessions exceed window width');assert(Math.abs(value.sessions.x-value.main.x)<1,label+' drawer must anchor to workspace left');assert(Math.abs(value.overlay.x-value.main.x)<1,label+' overlay must leave navigation uncovered');assert(Math.abs(value.overlay.y-value.main.y)<1,label+' overlay must leave titlebar uncovered');assert(Math.abs(value.sessions.y-value.main.y)<1,label+' drawer must anchor below titlebar');assert(value.list.client>=96,label+' history must leave at least two conversation rows visible');assert(value.list.scroll>value.list.client+100,label+' long history does not scroll independently')}
 return value;
}
try{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 browser=await chromium.launch({executablePath,headless:true});
 const context=await browser.newContext({viewport:{width:1280,height:820},reducedMotion:'no-preference'});page=await context.newPage();page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.message));
 await page.goto('http://127.0.0.1:'+server.address().port,{waitUntil:'domcontentloaded'});await draft().waitFor();
 assert.equal(await rows().count(),0,'Conversations remain in a drawer, not the primary navigation');assert.equal(await page.locator('[data-agent-sidebar-host]').count(),0);await openDrawer('1280-expanded-entry');
 assert.equal(await rows().getAttribute('data-slot'),'sheet-content');assert.equal(await row('session-0').getAttribute('aria-current'),'page');assert((await row('session-0').getAttribute('title')).length>100);const desktop=await geometryCheck('1280x820-expanded-208px');assert(Math.abs(desktop.sessions.x-208)<1);await page.screenshot({path:path.join(output,'drawer-1280-expanded.png'),fullPage:true,animations:'disabled'});await closeDrawer();record('Desktop uses an official drawer starting at 208px; overlay and entry animation leave primary navigation uncovered, while 50 long titles scroll independently');

 await draft().fill('第一条会话草稿');await chooseSession('session-1');await draft().fill('第二条会话草稿');await chooseSession('session-0');assert.equal(await draft().inputValue(),'第一条会话草稿');await openDrawer('delete-cancel');
 await deletion('session-0').click();await confirm().waitFor();await confirm().getByRole('button',{name:'保留',exact:true}).click();await confirm().waitFor({state:'hidden'});assert.equal(await deletion('session-0').evaluate(e=>e===document.activeElement),true);assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='deleteSession').length),0);record('Canceling delete keeps the conversation and draft and returns focus to its own action inside the drawer');

 await page.evaluate(()=>window.__agentQA.patch('session-2',{busy:true}));await page.waitForFunction(()=>document.querySelector('[data-agent-session-id="session-2"]').parentElement.querySelector('.agent-session-delete').getAttribute('aria-disabled')==='true');assert.equal(await deletion('session-2').isDisabled(),true);await page.evaluate(()=>window.__agentQA.patch('session-2',{busy:false}));await deletion('session-2').click();await page.evaluate(()=>window.__agentQA.patch('session-2',{busy:true}));await page.waitForFunction(()=>document.querySelector('[data-agent-delete-confirm] button:last-child')?.disabled);assert.equal(await confirm().getByRole('button',{name:'删除对话',exact:true}).isDisabled(),true);await confirm().getByRole('button',{name:'保留',exact:true}).click();await page.evaluate(()=>window.__agentQA.patch('session-2',{busy:false}));record('Running conversations cannot be deleted from the list or from an already open confirmation');

 await page.evaluate(()=>{window.__agentQA.deleteError='fixture delete failed'});await deletion('session-0').click();await confirm().getByRole('button',{name:'删除对话',exact:true}).click();await confirm().getByRole('alert').waitFor();assert.equal(await confirm().isVisible(),true);assert.equal(await row('session-0').count(),1);assert.equal(await draft().inputValue(),'第一条会话草稿');await page.evaluate(()=>{window.__agentQA.deleteError=''});await confirm().getByRole('button',{name:'删除对话',exact:true}).click();await confirm().waitFor({state:'hidden'});assert.equal(await row('session-0').count(),0);assert.equal(await page.evaluate(()=>window.__agentState.drafts['session-0']),undefined);assert.equal(await page.evaluate(()=>window.__agentState.drafts['session-1']),'第二条会话草稿');await row('session-1').click();await rows().waitFor({state:'hidden'});assert.equal(await draft().inputValue(),'第二条会话草稿');record('Failed deletion stays in the confirmation for retry; success removes only that session and its draft');

 await page.locator('.sidebar-main-trigger').click();await page.waitForFunction(()=>document.querySelector('[data-slot="sidebar"][data-collapsible="icon"]'));await page.locator('[data-slot="sidebar-gap"]').evaluate(async e=>{await Promise.all(e.getAnimations().map(a=>a.finished.catch(()=>{})))});await openDrawer('1280-collapsed-entry');const collapsed=await geometryCheck('1280x820-collapsed-64px');assert(Math.abs(collapsed.sessions.x-64)<1);await page.screenshot({path:path.join(output,'drawer-1280-collapsed.png'),fullPage:true,animations:'disabled'});await closeDrawer();assert.equal(await page.locator('[data-slot="sidebar"][data-collapsible="icon"]').count(),1,'Opening conversations must not expand the primary navigation');await page.locator('.sidebar-main-trigger').click();await page.locator('[data-slot="sidebar-gap"]').evaluate(async e=>{await Promise.all(e.getAnimations().map(a=>a.finished.catch(()=>{})))});record('With primary navigation collapsed the drawer and overlay start at 64px and Escape restores focus without expanding navigation');

 await page.setViewportSize({width:960,height:600});await openDrawer('960x600-entry');const compact=await geometryCheck('960x600-expanded');assert(Math.abs(compact.sessions.x-208)<1);await page.screenshot({path:path.join(output,'drawer-960x600.png'),fullPage:true,animations:'disabled'});record('At 960×600 the drawer keeps its history scrollable and all controls within the workspace');

 await page.setViewportSize({width:390,height:844});await page.waitForFunction(()=>Math.abs(document.querySelector('[data-agent-sessions]').getBoundingClientRect().left)<1);await finishMotion(rows());assert.equal(await page.getByRole('dialog').count(),1);assert.equal(await page.locator('[data-mobile="true"]').count(),0,'Conversation drawer does not open the primary mobile navigation');const mobile=await geometryCheck('390x844-resized-open-drawer');assert(Math.abs(mobile.sessions.x)<1);await page.screenshot({path:path.join(output,'drawer-390.png'),fullPage:true,animations:'disabled'});await deletion('session-3').click();await confirm().waitFor();await confirm().getByRole('button',{name:'保留',exact:true}).click();await confirm().waitFor({state:'hidden'});assert.equal(await deletion('session-3').evaluate(e=>e===document.activeElement),true);await row('session-3').click();await rows().waitFor({state:'hidden'});assert.equal(await page.evaluate(()=>sessionStorage.getItem('panoone.agent.selected')),'session-3');assert.equal(await opener().evaluate(e=>e===document.activeElement),true);await openDrawer('390-entry');await closeDrawer();record('Resizing an open drawer to 390px moves its edge to 0; mobile deletion, selection and Escape preserve the expected focus with one Sheet');

 await page.setViewportSize({width:1280,height:820});await openActions();await page.locator('[data-agent-actions]').getByRole('button',{name:'MCP 接入',exact:true}).click();await page.getByRole('button',{name:'去内置对话',exact:true}).waitFor();assert.equal(await rows().count(),0);await page.getByRole('button',{name:'去内置对话',exact:true}).click();await draft().waitFor();await openActions();await page.locator('[data-agent-actions]').getByRole('button',{name:'设置',exact:true}).click();await page.getByRole('heading',{name:'本机 Agent',exact:true}).waitFor();assert.equal(await rows().count(),0);await page.getByRole('button',{name:'返回对话',exact:true}).click();await openDrawer('return-to-chat');assert.equal(await row('session-3').getAttribute('aria-current'),'page');await closeDrawer();record('MCP and settings do not show a conversation drawer, and returning preserves the selected conversation');
 assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='send').length),0);assert.deepEqual(errors,[]);passed=true;
}catch(error){errors.push({message:error.message,stack:error.stack});if(page)try{await page.screenshot({path:path.join(output,'failure.png'),fullPage:true});writeFileSync(path.join(output,'failure.html'),await page.content())}catch{}throw error}
finally{writeFileSync(path.join(output,'report.json'),JSON.stringify({passed,checks,geometry,animationFrames,errors,modelCalls:0,downloads:0},null,2));console.log(JSON.stringify({passed,checks,errors,output},null,2));await browser?.close();await new Promise(resolve=>server.close(resolve))}
