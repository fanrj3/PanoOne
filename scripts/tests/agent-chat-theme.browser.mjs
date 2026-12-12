// Actual AgentThread, theme provider and Canvas renderers; no native/model calls.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-chat-theme');
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, 'fixture.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
writeFileSync(path.join(output, 'fixture.tsx'), `
import React,{useEffect,useState} from 'react';import{createRoot}from'react-dom/client';
import{useTheme}from'next-themes';
import{AppThemeProvider,usePalettePreferences,useThemeContrast}from'../../src/components/AppThemeProvider';
import{AgentThread}from'../../src/components/agent/AgentThread';
import '../../src/styles.css';
const messages=[{id:'request',role:'user',text:'检查 PanoOne 的服务状态、可用工具和网络代理，暂时不要启动下载。',createdAt:1,status:'complete'},
{id:'answer',role:'assistant',text:'PanoOne 服务已连接。\\n工作目录：D:/研究/街景数据集/纽约/验证项目\\n\\n请先核对研究区域与输出目录，再启动下载。工作目录与路径会跟随当前项目。'.repeat(5),createdAt:2,status:'complete'}];
function Fixture(){const[material,setMaterial]=useState('pixel');const{setTheme}=useTheme();const{setPalette,setFlavor}=usePalettePreferences();const{setContrast}=useThemeContrast();useEffect(()=>{window.__themeCase={setMaterial,setTheme,setPalette,setFlavor,setContrast}},[setTheme,setPalette,setFlavor,setContrast]);return <main className="p-4"><p className="mb-3 text-sm">研究区域与下载任务 · 正文字号参考</p><div className="h-[580px]"><AgentThread messages={messages} material={material} busy={true} language="zh" onDelete={()=>{}} onRegenerate={()=>{}}/></div></main>};createRoot(document.getElementById('root')).render(<AppThemeProvider><Fixture/></AppThemeProvider>);
`);
const server = await createServer({ root, cacheDir: path.join(output, 'vite-cache'), logLevel: 'error',
  optimizeDeps: { entries: ['.integration/agent-chat-theme/fixture.html'] },
  server: { host: '127.0.0.1', port: 1468, strictPort: true, hmr: false, watch: null,
    fs: { allow: [root, realpathSync(path.join(root, 'node_modules'))] } } });
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'An installed Chrome or Edge is required');
const cases = [
  ...['hard','medium','soft'].flatMap(contrast=>[{palette:'everforest',mode:'light',flavor:'mocha',contrast},{palette:'everforest',mode:'dark',flavor:'mocha',contrast}]),
  {palette:'calcite',mode:'light',flavor:'mocha'}, {palette:'calcite',mode:'dark',flavor:'mocha'},
  {palette:'catppuccin',mode:'dark',flavor:'latte'}, {palette:'catppuccin',mode:'dark',flavor:'mocha'},
  {palette:'catppuccin',mode:'dark',flavor:'frappe'}, {palette:'catppuccin',mode:'dark',flavor:'macchiato'},
];
const materials = ['pixel','solid','cirrus','aqua','gradient','skeuomorphic'];
const results = [], errors = [];
let browser, context, page;
async function state() {
  return page.evaluate(() => {
    const thread = document.querySelector('.agent-thread');
    const user = document.querySelector('.agent-bubble[data-role=user]');
    const assistant = document.querySelector('.agent-bubble[data-role=assistant]');
    const read = value => {const e=document.createElement('span');e.hidden=true;e.style.color=value;thread.append(e);const c=document.createElement('canvas');c.width=c.height=1;const ctx=c.getContext('2d');ctx.fillStyle=getComputedStyle(thread).backgroundColor;ctx.fillRect(0,0,1,1);ctx.fillStyle=getComputedStyle(e).color;ctx.fillRect(0,0,1,1);e.remove();return [...ctx.getImageData(0,0,1,1).data].slice(0,3)};
    const luminance = rgb => rgb.map(value=>{const c=value/255;return c<=.04045?c/12.92:((c+.055)/1.055)**2.4}).reduce((sum,c,i)=>sum+c*[.2126,.7152,.0722][i],0);
    const contrast = (a,b) => {const values=[luminance(a),luminance(b)].sort((a,b)=>b-a);return (values[0]+.05)/(values[1]+.05)};
    const paintColors = element => {
      const style=getComputedStyle(element);const image=style.backgroundImage;
      if(image.startsWith('linear-gradient(')){
        const parts=[];let depth=0,start=0;const body=image.slice('linear-gradient('.length,-1);
        for(let i=0;i<body.length;i++){if(body[i]==='(')depth++;else if(body[i]===')')depth--;else if(body[i]===','&&depth===0){parts.push(body.slice(start,i).trim());start=i+1}}
        parts.push(body.slice(start).trim());
        return parts.filter(value=>/^(rgb|hsl|color|oklch|oklab)/.test(value)).map(value=>read(value.replace(/\s+[-.\d]+(?:%|px|rem)$/,'')));
      }
      if(document.querySelector('.agent-thread').dataset.material==='cirrus')return [read(getComputedStyle(element,'::before').backgroundColor)];
      return [read(element.dataset.role==='user'?'var(--primary)':'var(--muted)')];
    };
    const stage = document.querySelector('.agent-thread-stage');
    const canvas = document.querySelector('.agent-pixel-plane');
    let pixel;
    if (canvas) {
      const b=user.getBoundingClientRect(),r=stage.getBoundingClientRect();
      pixel=[...canvas.getContext('2d').getImageData(Math.floor((b.left-r.left+b.width/2)/4),Math.floor((b.top-r.top+b.height/2)/4),1,1).data].slice(0,3);
    }
    return {theme:document.documentElement.dataset.theme,palette:document.documentElement.dataset.palette,flavor:document.documentElement.dataset.flavor,
      background:read(getComputedStyle(thread).backgroundColor),expectedBackground:read('var(--background)'),
      userColor:read(getComputedStyle(user).color),expectedUserColor:read('var(--primary-foreground)'),
      assistantColor:read(getComputedStyle(assistant).color),expectedAssistantColor:read('var(--foreground)'),
      primary:read('var(--primary)'),pixel,font:parseFloat(getComputedStyle(user).fontSize),line:parseFloat(getComputedStyle(user).lineHeight),
      userMinContrast:Math.min(...paintColors(user).map(color=>contrast(color,read(getComputedStyle(user).color)))),
      assistantMinContrast:Math.min(...paintColors(assistant).map(color=>contrast(color,read(getComputedStyle(assistant).color)))),
      width:innerWidth,scrollWidth:document.documentElement.scrollWidth,
      overflow:[...document.querySelectorAll('.agent-message-text')].some(e=>e.scrollWidth>e.clientWidth+1),
      canvasIdentity:canvas?.dataset.qaIdentity};
  });
}
try {
  await server.listen();
  browser = await chromium.launch({ executablePath, headless:true });
  context = await browser.newContext({ viewport:{width:1180,height:800},reducedMotion:'reduce' });
  page = await context.newPage();page.setDefaultTimeout(15000);page.setDefaultNavigationTimeout(120000);
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')errors.push(message.text())});
  await page.goto('http://127.0.0.1:1468/.integration/agent-chat-theme/fixture.html',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>!!window.__themeCase);
  await page.evaluate(()=>document.querySelector('.agent-thread-scroll [data-slot="scroll-area-viewport"]').scrollTop=0);
  await page.waitForTimeout(50);
  for(const variant of cases){
    await page.evaluate(({palette,mode,flavor,contrast='medium'})=>{window.__themeCase.setFlavor(flavor);window.__themeCase.setPalette(palette);window.__themeCase.setTheme(mode);window.__themeCase.setContrast(contrast)},variant);
    const theme=variant.palette==='catppuccin'?(variant.flavor==='latte'?'light':'dark'):variant.mode;
    await page.waitForFunction(({palette,theme})=>document.documentElement.dataset.palette===palette&&document.documentElement.dataset.theme===theme,{palette:variant.palette,theme});
    for(const material of materials){
      await page.evaluate(value=>window.__themeCase.setMaterial(value),material);
      await page.locator('.agent-thread[data-material="'+material+'"]').waitFor();
      await page.waitForTimeout(180);
      const actual=await state();
      assert.deepEqual(actual.background,actual.expectedBackground,JSON.stringify(actual));
      assert.deepEqual(actual.userColor,actual.expectedUserColor,JSON.stringify(actual));
      assert.deepEqual(actual.assistantColor,actual.expectedAssistantColor,JSON.stringify(actual));
      assert.equal(actual.font,14,JSON.stringify(actual));assert.equal(actual.line,22,JSON.stringify(actual));
      assert(actual.userMinContrast>=4.5&&actual.assistantMinContrast>=4.5,JSON.stringify(actual));
      assert(!actual.overflow&&actual.scrollWidth<=actual.width+1,JSON.stringify(actual));
      if(material==='pixel')assert.deepEqual(actual.pixel,actual.primary,JSON.stringify(actual));
      const name=variant.palette+'-'+theme+(variant.palette==='catppuccin'?'-'+variant.flavor:'')+(variant.contrast?'-'+variant.contrast:'')+'-'+material;
      await page.screenshot({path:path.join(output,name+'.png'),fullPage:true,animations:'disabled'});
      results.push({name,...actual});
    }
  }
  await page.evaluate(()=>{window.__themeCase.setMaterial('pixel');window.__themeCase.setPalette('everforest');window.__themeCase.setTheme('light')});
  await page.waitForFunction(()=>document.querySelector('.agent-pixel-plane')&&document.documentElement.dataset.palette==='everforest'&&document.documentElement.dataset.theme==='light');
  await page.waitForTimeout(120);
  await page.evaluate(()=>document.querySelector('.agent-pixel-plane').dataset.qaIdentity='same-canvas');
  const light=await state();
  await page.evaluate(()=>window.__themeCase.setTheme('dark'));
  await page.waitForFunction(()=>document.documentElement.dataset.theme==='dark');
  await page.waitForTimeout(120);
  const dark=await state();
  assert.equal(dark.canvasIdentity,'same-canvas','Theme switching should repaint the existing Canvas');
  assert.notDeepEqual(dark.primary,light.primary);assert.deepEqual(dark.pixel,dark.primary);
  results.push({name:'live-theme-change-same-canvas',light,dark});
  for(const width of [980,390]){
    await page.setViewportSize({width,height:800});await page.waitForTimeout(180);
    const actual=await state();
    assert(!actual.overflow&&actual.scrollWidth<=actual.width+1,JSON.stringify(actual));
    assert.equal(actual.font,14);
    await page.screenshot({path:path.join(output,'pixel-zh-'+width+'.png'),fullPage:true,animations:'disabled'});
    results.push({name:'pixel-narrow-'+width,...actual});
  }
  await page.setViewportSize({width:1180,height:820});
  await page.locator('.agent-thread').evaluate(element=>element.parentElement.style.height='192px');
  await page.waitForTimeout(180);
  const compact=await page.evaluate(()=>{const stage=document.querySelector('.agent-thread-stage');const viewport=stage.querySelector('[data-slot="scroll-area-viewport"]');return {stageHeight:stage.clientHeight,viewportHeight:viewport.clientHeight,scrollHeight:viewport.scrollHeight}});
  assert(compact.stageHeight<=192&&compact.viewportHeight<=192&&compact.scrollHeight>compact.viewportHeight,JSON.stringify(compact));
  results.push({name:'compact-error-layout-retains-scroll',...compact});
  assert.deepEqual(errors,[]);
  writeFileSync(path.join(output,'report.json'),JSON.stringify({passed:results.length,results,errors},null,2));
  console.log(JSON.stringify({passed:results.length,errors,output},null,2));
} catch(error) {
  await page?.screenshot({path:path.join(output,'failure.png'),fullPage:true}).catch(()=>{});
  writeFileSync(path.join(output,'report.json'),JSON.stringify({results,errors,failure:String(error.stack||error)},null,2));throw error;
} finally {await context?.close();await browser?.close();await server.close()}
