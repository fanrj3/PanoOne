// Real AgentThread + Radix Popover, with local messages only; no Agent/model calls.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-message-menu');
const geometryOnly = process.argv.includes('--geometry-only');
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, 'fixture.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
writeFileSync(path.join(output, 'fixture.tsx'), `
import React,{useState}from'react';import{createRoot}from'react-dom/client';
import{AppThemeProvider}from'../../src/components/AppThemeProvider';
import{AgentThread}from'../../src/components/agent/AgentThread';import'../../src/styles.css';
const initial=Array.from({length:32},(_,i)=>({id:'message-'+i,role:i%2?'assistant':'user',text:(i%2?'已核对研究区域、代理与输出目录。任务仍在运行，可以查看活动页中的下载进度。':'请下载研究区域内的街景，保留影像位置与元数据。').repeat(i%2?3:2),createdAt:i,status:'complete'}));
function Fixture(){const[material,setMaterial]=useState('pixel');window.__menuCase={setMaterial};return <main style={{height:'100vh',display:'grid',gridTemplateColumns:'208px minmax(0,1fr)',padding:12,gap:12}}><aside>侧边栏 · 菜单位置验收</aside><section style={{minHeight:0,minWidth:0}}><AgentThread messages={initial} material={material} busy={false} language="zh" onDelete={()=>{}} onRegenerate={()=>{}}/></section></main>};createRoot(document.getElementById('root')).render(<AppThemeProvider><Fixture/></AppThemeProvider>);
`);
const server = await createServer({root,cacheDir:path.join(output,'vite-cache'),logLevel:'error',optimizeDeps:{entries:['.integration/agent-message-menu/fixture.html']},server:{host:'127.0.0.1',port:1474,strictPort:true,hmr:false,watch:null,fs:{allow:[root,realpathSync(path.join(root,'node_modules'))]}}});
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'Use an installed Chrome or Edge; do not download a test browser');
let browser, page;
const errors = [], results = [];
const menu = () => page.locator('.agent-message-menu[data-state="open"]');
const viewport = () => page.locator('.agent-thread-scroll [data-slot="scroll-area-viewport"]');
async function closeMenu(focusTarget) {
  const content = await menu().elementHandle();
  await page.keyboard.press('Escape');
  await menu().waitFor({state:'hidden'});
  await page.waitForFunction(element=>!element?.isConnected,content,{timeout:3000});
  if (focusTarget) await page.waitForFunction(element => element === document.activeElement,await focusTarget.elementHandle(),{timeout:3000});
}
async function positioned(label, anchor, material) {
  await menu().waitFor();
  await page.waitForFunction(()=>{const dialog=document.querySelector('.agent-message-menu[data-state="open"]');return dialog?.contains(document.activeElement)},{},{timeout:3000});
  await page.waitForFunction(() => {
    const element=document.querySelector('.agent-message-menu[data-state="open"]');
    if(!element)return false;const rect=element.getBoundingClientRect();return rect.width>0&&rect.x>8&&rect.y>8;
  });
  const box = await menu().boundingBox(), view = page.viewportSize();
  assert(box && box.x >= 10 && box.y >= 10 && box.x + box.width <= view.width - 10 && box.y + box.height <= view.height - 10, label+' stays in viewport '+JSON.stringify({box,view}));
  const dx = Math.max(anchor.x - (box.x+box.width), box.x - anchor.x, 0);
  const dy = Math.max(anchor.y - (box.y+box.height), box.y - anchor.y, 0);
  assert(dx <= 32 && dy <= 32, label+' remains adjacent to its anchor '+JSON.stringify({box,anchor,dx,dy}));
  assert.equal(await menu().getAttribute('data-material'), material);
  assert(await menu().getByRole('button',{name:'复制',exact:true}).isVisible());
  const paint = await menu().evaluate(element => ({radius:getComputedStyle(element).borderRadius,background:getComputedStyle(element).backgroundColor,backdrop:getComputedStyle(element).backdropFilter}));
  if(material==='pixel') assert.equal(paint.radius,'0px');
  if(material==='cirrus') assert(paint.backdrop.includes('blur('));
  results.push({label,width:view.width,material,box,anchor,paint});
  console.log('PASS '+view.width+' '+material+' '+label);
}
async function visibleArticle() {
  const id = await page.evaluate(() => {
    const viewport=document.querySelector('.agent-thread-scroll [data-slot="scroll-area-viewport"]').getBoundingClientRect();
    return [...document.querySelectorAll('.agent-bubble')].find(element=>{const rect=element.getBoundingClientRect();return rect.top>viewport.top+40&&rect.bottom<viewport.bottom-60})?.closest('[data-agent-row]')?.getAttribute('data-agent-row');
  });
  assert(id,'History contains a fully visible message');
  return page.locator('[data-agent-row="'+id+'"] .agent-bubble');
}
try {
  await server.listen();
  browser=await chromium.launch({executablePath,headless:true});
  page=await browser.newPage({viewport:{width:1280,height:820},reducedMotion:'reduce'});
  page.setDefaultTimeout(12000);page.setDefaultNavigationTimeout(120000);
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')errors.push(message.text())});
  await page.route('**/*',route=>new URL(route.request().url()).origin==='http://127.0.0.1:1474'?route.continue():route.fulfill({status:204,body:''}));
  await page.addInitScript(()=>{localStorage.setItem('panoon.palette.v1','everforest');localStorage.setItem('panoon.theme.v2','dark');localStorage.setItem('panoon.contrast.v1','medium')});
  await page.goto('http://127.0.0.1:1474/.integration/agent-message-menu/fixture.html',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>!!window.__menuCase,undefined,{timeout:60000});
  for(const width of [1280,980]) {
    await page.setViewportSize({width,height:width===1280?820:760});
    await viewport().evaluate(element=>{element.scrollTop=(element.scrollHeight-element.clientHeight)*.48});
    await page.waitForTimeout(100);
    const article=await visibleArticle();
    const rect=await article.boundingBox();
    const point={x:rect.x+Math.min(85,rect.width/2),y:rect.y+Math.min(30,rect.height/2)};
    await page.mouse.click(point.x,point.y,{button:'right'});
    await positioned('Right click after history scroll',point,'pixel');
    if(!geometryOnly) await page.screenshot({path:path.join(output,'right-click-'+width+'.png'),animations:'disabled'});
    await closeMenu(article);
    await article.focus();
    await page.keyboard.press('Shift+F10');
    const keyboardRect=await article.boundingBox();
    const keyboardPoint={x:keyboardRect.x+((await article.getAttribute('data-role'))==='user'?keyboardRect.width:0),y:keyboardRect.y+keyboardRect.height};
    await positioned('Shift+F10',keyboardPoint,'pixel');
    await closeMenu(article);
    await article.focus();
    await page.keyboard.press('ContextMenu');
    await positioned('ContextMenu key',keyboardPoint,'pixel');
    await closeMenu(article);
    const button=article.locator('..').getByRole('button',{name:'消息操作',exact:true});
    await button.click();
    const buttonRect=await button.boundingBox();
    await positioned('Three dot button',{x:buttonRect.x+buttonRect.width/2,y:buttonRect.y+buttonRect.height},'pixel');
    await closeMenu(button);
    await viewport().evaluate(element=>{element.scrollTop=element.scrollHeight});
    await page.waitForTimeout(80);
    const edge=page.locator('[data-agent-row="message-30"] .agent-bubble');
    await edge.scrollIntoViewIfNeeded();
    const edgeRect=await edge.boundingBox();
    const edgePoint={x:edgeRect.x+edgeRect.width-8,y:edgeRect.y+edgeRect.height-8};
    await page.mouse.click(edgePoint.x,edgePoint.y,{button:'right'});
    await positioned('Right and bottom collision',edgePoint,'pixel');
    if(!geometryOnly) await page.screenshot({path:path.join(output,'edge-'+width+'.png'),animations:'disabled'});
    await closeMenu(edge);
  }
  for(const material of ['solid','cirrus','pixel','aqua','gradient','skeuomorphic']) {
    await page.evaluate(material=>window.__menuCase.setMaterial(material),material);
    await page.locator('.agent-thread[data-material="'+material+'"]').waitFor();
    await viewport().evaluate(element=>{element.scrollTop=(element.scrollHeight-element.clientHeight)*.5});
    await page.waitForTimeout(80);
    if(material==='gradient') {
      const geometry=await page.evaluate(()=>{
        const content=document.querySelector('.agent-thread-content'),top=content.getBoundingClientRect().top;
        return {height:content.offsetHeight,paintHeight:parseFloat(content.style.getPropertyValue('--thread-height')),rows:[...content.querySelectorAll('.agent-bubble')].map(bubble=>({top:bubble.getBoundingClientRect().top-top,paintTop:parseFloat(bubble.style.getPropertyValue('--top')),height:bubble.offsetHeight,paintHeight:parseFloat(bubble.style.getPropertyValue('--bubble-height'))}))};
      });
      assert.equal(geometry.paintHeight,geometry.height,'Batched gradient layout retains the measured thread height');
      assert(geometry.rows.every(row=>Math.abs(row.top-row.paintTop)<1&&row.height===row.paintHeight),'Batched gradient positions retain every message offset and height');
    }
    const article=await visibleArticle(),rect=await article.boundingBox();
    const point={x:rect.x+rect.width/2,y:rect.y+rect.height/2};
    await page.mouse.click(point.x,point.y,{button:'right'});
    await positioned('Material retains menu paint',point,material);
    await closeMenu(article);
  }
  assert.deepEqual(errors,[]);
} finally {
  writeFileSync(path.join(output,'report.json'),JSON.stringify({results,errors},null,2));
  console.log(JSON.stringify({cases:results.length,errors,output},null,2));
  await browser?.close();await server.close();
}
