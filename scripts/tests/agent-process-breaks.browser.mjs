// Real AgentThread/Markdown. No model, download or controller is started.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-process-breaks'); mkdirSync(output, { recursive: true });
const intro = '已找到 **时代广场** 项目。';
const answer = '\n\n网络连接正常，可继续下载。';
const ending = '任务已创建，正在等待本机 Worker。';
const fixture = `import React,{useState}from'react';import{createRoot}from'react-dom/client';
import{AppThemeProvider,usePalettePreferences}from'./src/components/AppThemeProvider';import{useTheme}from'next-themes';import{AgentThread}from'./src/components/agent/AgentThread';
const initial=[{id:'user',role:'user',text:'检查时代广场项目，然后准备下载。',createdAt:0,status:'complete'},{id:'reply',role:'assistant',text:${JSON.stringify(intro + answer + ending)},processBreaks:[{offset:${intro.length},thinkingCount:2,toolCount:3},{offset:${(intro + answer).length},thinkingCount:0,toolCount:1}],createdAt:1,status:'streaming'}];
function Fixture(){const[messages,setMessages]=useState(initial);const[material,setMaterial]=useState('pixel');const{setPalette}=usePalettePreferences();const{setTheme}=useTheme();window.__case={setMaterial,setMessages,theme:(mode)=>{setPalette('everforest');setTheme(mode)},replace:(text,processBreaks)=>setMessages(m=>m.map(x=>x.id==='reply'?{...x,text,processBreaks}:x)),complete:()=>setMessages(m=>m.map(x=>({...x,status:'complete'})))};return <main style={{height:'100dvh',display:'flex',padding:20,minWidth:0}}><AgentThread messages={messages} material={material} busy={false} language="zh" onDelete={()=>{}} onRegenerate={()=>{}}/></main>};createRoot(document.getElementById('root')).render(<AppThemeProvider><Fixture/></AppThemeProvider>);`;
const bundle = await build({ absWorkingDir: root, stdin: { contents: fixture, loader: 'tsx', resolveDir: root }, bundle: true, write: false, format: 'esm', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"development"' }, loader: { '.css': 'empty', '.svg': 'dataurl' } });
const assets = path.join(root, 'dist/assets');
const css = readdirSync(assets).filter(name => /^(?:index|AIIntegrationView)-.*\.css$/.test(name)).sort((a,b)=>Number(b.startsWith('index-'))-Number(a.startsWith('index-'))).map(name=>readFileSync(path.join(assets,name),'utf8')).join('\n') + '\n' + readFileSync(path.join(root,'src/components/agent/agent-process-breaks.css'),'utf8');
const html='<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>';
const server=createServer((request,response)=>{const url=new URL(request.url,'http://localhost');if(url.pathname==='/'){response.setHeader('Content-Type','text/html');response.end(html)}else if(url.pathname==='/fixture.js'){response.setHeader('Content-Type','text/javascript');response.end(bundle.outputFiles[0].text)}else if(url.pathname==='/fixture.css'){response.setHeader('Content-Type','text/css');response.end(css)}else{const name=path.basename(url.pathname);const file=[path.join(assets,name),path.join(root,'src/components/agent/assets',name)].find(file=>existsSync(file));if(file&&/\.(woff2|webp)$/.test(name)){response.setHeader('Content-Type',name.endsWith('woff2')?'font/woff2':'image/webp');response.end(readFileSync(file))}else{response.statusCode=404;response.end()}}});
const checks=[],errors=[];let browser,page,passed=false;
const record=text=>{checks.push(text);console.log('PASS '+text)};
const reply=()=>page.locator('[data-agent-row="reply"]');
try {
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const executablePath=process.env.PANOON_BROWSER_PATH||['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);assert(executablePath);
 browser=await chromium.launch({executablePath,headless:true});page=await browser.newPage({viewport:{width:1280,height:820}});page.on('pageerror',error=>errors.push(error.message));
 await page.goto('http://127.0.0.1:'+server.address().port+'/');await reply().waitFor();
 const separators=reply().locator('.agent-response-process-divider');assert.equal(await separators.count(),2);
 assert.equal(await separators.nth(0).getAttribute('aria-label'),'执行 2 次思考，调用 3 次工具');assert.equal(await separators.nth(1).getAttribute('aria-label'),'调用 1 次工具');
 assert.equal(await reply().locator('article').count(),1);assert.equal(await reply().locator('strong').textContent(),'时代广场');
 const order=await reply().locator('.agent-markdown').evaluate(e=>[...e.children].map(n=>n.textContent));
 assert.deepEqual(order,['已找到 时代广场 项目。','执行 2 次思考·调用 3 次工具','网络连接正常，可继续下载。','调用 1 次工具','任务已创建，正在等待本机 Worker。']);
 record('Two factual dividers preserve one assistant reply and appear between the correct output portions');
 const fence='完成准备。\n\n```json\n{"zoom":3,"provider":"google"}\n```\n\n下一步下载。';
 const fenceOffset=fence.indexOf('provider');
 await page.evaluate(({text,offset})=>window.__case.replace(text,[{offset,thinkingCount:1,toolCount:1}]),{text:fence,offset:fenceOffset});
 assert.equal(await reply().locator('pre code').textContent(),'{"zoom":3,"provider":"google"}\n');assert.equal(await separators.count(),1);
 const fenceOrder=await reply().locator('.agent-markdown').evaluate(e=>[...e.children].map(n=>n.tagName));assert.deepEqual(fenceOrder,['P','PRE','DIV','P']);
 record('A boundary inside a Markdown code fence preserves the full fence and renders after its block');
 await page.evaluate(()=>window.__case.replace('旧会话没有过程边界。',undefined));assert.equal(await separators.count(),0);record('Existing history remains unchanged without invented process counts');
 await page.evaluate(({text,processBreaks})=>window.__case.replace(text,processBreaks),{text:intro+answer+ending,processBreaks:[{offset:intro.length,thinkingCount:2,toolCount:3},{offset:(intro+answer).length,thinkingCount:0,toolCount:1}]});
 for(const material of ['solid','cirrus','pixel','aqua','gradient','skeuomorphic']){await page.evaluate(m=>window.__case.setMaterial(m),material);assert.equal(await separators.count(),2)}
 await page.evaluate(()=>window.__case.setMaterial('pixel'));record('All six bubble materials retain factual process boundaries');
 for(const [width,height,mode]of [[1280,820,'light'],[390,844,'dark']]){
  await page.setViewportSize({width,height});await page.evaluate(mode=>window.__case.theme(mode),mode);await page.waitForFunction(mode=>document.documentElement.dataset.theme===mode,mode);
  await page.evaluate(()=>document.fonts.ready);await page.waitForTimeout(700);
  const geom=await reply().evaluate(e=>({right:e.getBoundingClientRect().right,doc:document.documentElement.scrollWidth,width:innerWidth}));assert(geom.doc<=geom.width+1);assert(geom.right<=geom.width);
  await page.screenshot({path:path.join(output,`process-breaks-${width}-${mode}.png`),fullPage:true});
 }
 record('Light and dark layouts keep the separators readable without narrow-screen overflow');
 assert.deepEqual(errors,[]);passed=true;
} catch(error){errors.push({message:error.message,stack:error.stack});await page?.screenshot({path:path.join(output,'failure.png'),fullPage:true}).catch(()=>{});throw error}
finally{writeFileSync(path.join(output,'report.json'),JSON.stringify({passed,checks,errors},null,2));console.log(JSON.stringify({passed,checks,errors,output},null,2));await browser?.close();await new Promise(resolve=>server.close(resolve))}
