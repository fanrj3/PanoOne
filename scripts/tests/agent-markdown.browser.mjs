// Actual AgentThread/Markdown and official controls; only native URL opening
// and clipboard I/O are mocked. No Agent, model, local service or download runs.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-markdown');
mkdirSync(output, { recursive: true });
const longWindowsPath = 'D:\\Projects\\PanoOne\\街景研究\\' + 'NYC-Downtown-Long-Research-Area-2026\\'.repeat(16) + '最终输出\\panorama-result-2048x1024.jpg';
const markdown = [
  '## 区域扫描计划', '', '**研究范围**：纽约时代广场附近。', '',
  '1. 检查服务', '2. 采集元数据', '   - 保留 PanoID', '   - 核对输出目录', '',
  '- [x] 网络检查', '- [ ] 下载影像', '',
  '> 先扫描，再确认数量。', '',
  '| 项目 | 值 |', '| --- | ---: |', '| 缩放 | 3 |', '| 输出 | `D:\\街景研究\\Times Square` |', '',
  '```json', '{"output":"D:/街景研究/Times Square","zoom":3}', '```', '',
  '内联代码 `panoon_status`，~~已废弃~~。', '',
  '完整输出路径：`' + longWindowsPath + '`。', '',
  '[官方资料](https://example.org/research?area=times%20square&zoom=3)', '',
  '[危险脚本](javascript:alert(1)) [本地文件](file:///C:/Windows/win.ini) [相对路径](/settings)', '',
  '![参考影像](https://no-automatic-images.invalid/tracking.png)', '',
  '<script>window.__markdownXss=1</script><img src="https://no-automatic-images.invalid/html.png" onerror="window.__markdownXss=2">',
].join('\n');
const fixture = `
import React,{useCallback,useState}from'react';import{createRoot}from'react-dom/client';
import{AppThemeProvider,usePalettePreferences}from'./src/components/AppThemeProvider';import{useTheme}from'next-themes';
import{AgentThread}from'./src/components/agent/AgentThread';import{Input}from'./src/components/ui/input';
const history=Array.from({length:140},(_,i)=>({id:'history-'+i,role:i%2?'assistant':'user',text:i%2?'**已完成** 检查街景项目，保持下载状态。':'检查这个街景项目。',createdAt:i,status:'complete'}));
const literal='**用户原文** - 不应该自动改写';
const initial=[...history,{id:'literal',role:'user',text:literal,createdAt:200,status:'complete'},{id:'rich',role:'assistant',text:${JSON.stringify(markdown)},createdAt:201,status:'complete'}];
function Fixture(){const[messages,setMessages]=useState(initial);const[material,setMaterial]=useState('pixel');const[draft,setDraft]=useState('');const{setPalette,setFlavor}=usePalettePreferences();const{setTheme}=useTheme();
 const noop=useCallback(()=>{},[]);window.__markdownCase={setMaterial,setMessages,theme:(palette,mode)=>{setPalette(palette);setFlavor('mocha');setTheme(mode)},stream:text=>setMessages(a=>[...a.filter(m=>m.id!=='stream'),{id:'stream',role:'assistant',text,createdAt:202,status:'streaming'}]),complete:()=>setMessages(a=>a.map(m=>m.id==='stream'?{...m,status:'complete'}:m)),longCode:()=>setMessages(a=>[...a,{id:'wide',role:'assistant',text:'~~~txt\\n'+'long_line_'.repeat(160)+'\\n~~~\\n\\n| PanoID | Output |\\n| --- | --- |\\n| '+'panorama_id_'.repeat(80)+' | '+ 'output_file_'.repeat(80)+' |',createdAt:203,status:'complete'}])};
 return <main style={{height:'100dvh',display:'flex',flexDirection:'column',padding:16,gap:12,minWidth:0}}><section style={{flex:1,minHeight:0,minWidth:0}}><AgentThread messages={messages} material={material} busy={false} language="zh" onDelete={noop} onRegenerate={noop}/></section><Input aria-label="草稿性能检查" value={draft} onChange={e=>setDraft(e.target.value)}/></main>}
createRoot(document.getElementById('root')).render(<AppThemeProvider><Fixture/></AppThemeProvider>);
`;
const assets = path.join(root, 'dist/assets');
const cssFiles = readdirSync(assets).filter(name => /^(?:index|AIIntegrationView)-.*\.css$/.test(name)).sort((a,b)=>Number(b.startsWith('index-'))-Number(a.startsWith('index-')));
assert(cssFiles.some(name=>name.startsWith('index-')), 'Build the frontend first');
const css = cssFiles.map(name=>readFileSync(path.join(assets,name),'utf8')).join('\n') + '\n' + readFileSync(path.join(root,'src/components/agent/agent-markdown.css'),'utf8');
const invokeFile = path.join(root,'src/lib/invoke').replaceAll('\\','/');
const bundle = await build({absWorkingDir:root,stdin:{contents:fixture,loader:'tsx',resolveDir:root},bundle:true,write:false,format:'esm',platform:'browser',jsx:'automatic',define:{'process.env.NODE_ENV':'"development"'},loader:{'.css':'empty'},plugins:[{name:'markdown-test-boundaries',setup(bundler){
  bundler.onResolve({filter:/.*/},({path:source,importer})=>{if(importer&&source.startsWith('.')&&path.resolve(path.dirname(importer),source).replaceAll('\\','/').replace(/\.[jt]sx?$/,'')===invokeFile)return{path:'markdown-native-boundary',namespace:'markdown-native-boundary'}});
  bundler.onLoad({filter:/.*/,namespace:'markdown-native-boundary'},()=>({contents:'export function isTauri(){return window.__markdownDesktop!==false}export async function invoke(command,args){window.__markdownCommands.push({command,args});return null}',loader:'js'}));
  bundler.onLoad({filter:/AgentMarkdown\.tsx$/},({path:file})=>({contents:readFileSync(file,'utf8').replace('const ref = useRef<HTMLDivElement>(null);','window.__markdownRenders=(window.__markdownRenders||0)+1; const ref = useRef<HTMLDivElement>(null);'),loader:'tsx',resolveDir:path.dirname(file)}));
}}]});
const html='<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>';
const server=createServer((request,response)=>{const url=new URL(request.url,'http://localhost');if(url.pathname==='/'){response.setHeader('Content-Type','text/html');response.end(html)}else if(url.pathname==='/fixture.js'){response.setHeader('Content-Type','text/javascript');response.end(bundle.outputFiles[0].text)}else if(url.pathname==='/fixture.css'){response.setHeader('Content-Type','text/css');response.end(css)}else{const name=path.basename(url.pathname);const file=[path.join(assets,name),path.join(root,'src/components/agent/assets',name)].find(file=>existsSync(file));if(file&&/\.(woff2|webp)$/.test(name)){response.setHeader('Content-Type',name.endsWith('woff2')?'font/woff2':'image/webp');response.end(readFileSync(file))}else{response.statusCode=404;response.end()}}});
const checks=[],errors=[],requests=[],pathGeometry=[];let browser,page,passed=false;
const record=text=>{checks.push(text);console.log('PASS '+text)};
const rich=()=>page.locator('[data-agent-row="rich"] .agent-markdown');
const viewport=()=>page.locator('.agent-thread-scroll [data-slot="scroll-area-viewport"]');
try{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const executablePath=process.env.PANOON_BROWSER_PATH||['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);assert(executablePath);
 browser=await chromium.launch({executablePath,headless:true});page=await browser.newPage({viewport:{width:1280,height:820}});page.setDefaultTimeout(10000);
 page.on('pageerror',error=>errors.push(error.message));page.on('request',request=>{if(request.url().includes('no-automatic-images.invalid'))requests.push(request.url())});
 await page.addInitScript(()=>{window.__markdownCommands=[];document.execCommand=command=>{if(command==='copy'){window.__markdownCopy=document.querySelector('textarea[readonly]')?.value;return true}return false}});
 await page.goto(`http://127.0.0.1:${server.address().port}/`);await rich().waitFor();
 assert.equal(await rich().locator('h2').textContent(),'区域扫描计划');assert.equal(await rich().locator('strong').first().textContent(),'研究范围');
 assert.equal(await rich().locator('ol > li').count(),2);assert.equal(await rich().locator('ol ul > li').count(),2);assert.equal(await rich().locator('[data-slot="table"]').count(),1);assert.equal(await rich().locator('[data-slot="table-body"] [data-slot="table-row"]').count(),2);assert.equal(await rich().locator('[data-slot="checkbox"]').count(),2);assert.equal(await rich().locator('[data-slot="checkbox"]:disabled').count(),2);assert.equal(await rich().getByRole('checkbox',{name:'网络检查',exact:true}).getAttribute('aria-checked'),'true');assert.equal(await rich().getByRole('checkbox',{name:'下载影像',exact:true}).getAttribute('aria-checked'),'false');
 assert((await rich().locator('pre code').textContent()).includes('"zoom":3'));assert.equal(await rich().locator('del').textContent(),'已废弃');assert.equal(await page.locator('[data-agent-row="literal"] .agent-message-text').textContent(),'**用户原文** - 不应该自动改写');
 record('Assistant GFM headings, emphasis, nested lists, tables, code, strikeout and read-only task items render; user text stays literal');
 assert.equal(await rich().locator('script,img,iframe,object').count(),0);assert.equal(await rich().locator('a').count(),1);assert.equal(await page.evaluate(()=>window.__markdownXss),undefined);assert.deepEqual(requests,[]);assert.equal(await rich().getByText('参考影像',{exact:true}).count(),1);
 record('Raw HTML, unsafe/relative URLs and automatic image requests are excluded');
 await rich().getByRole('link',{name:'官方资料',exact:true}).click();assert.deepEqual(await page.evaluate(()=>window.__markdownCommands),[{command:'open_external_url',args:{url:'https://example.org/research?area=times%20square&zoom=3'}}]);
 await page.evaluate(()=>window.__markdownDesktop=false);assert.equal(await rich().getByRole('link',{name:'官方资料'}).getAttribute('target'),'_blank');await page.evaluate(()=>window.__markdownDesktop=true);
 record('User-selected HTTPS links use native external opening; browser links keep normal safe anchor behavior');
 await page.locator('[data-agent-row="rich"] .agent-bubble').click({button:'right'});await page.locator('.agent-message-menu[data-state="open"]').getByRole('button',{name:'复制',exact:true}).click();assert.equal(await page.evaluate(()=>window.__markdownCopy),markdown);
 record('Copy preserves the original Markdown source');
 const renders=await page.evaluate(()=>window.__markdownRenders);await page.getByRole('textbox',{name:'草稿性能检查'}).pressSequentially('输入草稿不会重新解析已有的140条历史消息');assert.equal(await page.evaluate(()=>window.__markdownRenders),renders);record('Typing with 140 history messages causes zero Markdown component renders');
 await page.evaluate(()=>window.__markdownCase.stream('## 正在生成\n\n**流式加粗**\n\n```json\n{"zoom":3'));
 const stream=page.locator('[data-agent-row="stream"] .agent-markdown');await stream.locator('strong').waitFor();assert.equal(await stream.locator('h2').textContent(),'正在生成');assert((await stream.locator('pre code').textContent()).includes('{"zoom":3'));
 await page.evaluate(()=>window.__markdownCase.stream('## 正在生成\n\n**流式加粗**\n\n```json\n{"zoom":3}\n```\n\n[完成资料](https://example.org/done)'));
 await stream.getByRole('link',{name:'完成资料'}).waitFor();await page.evaluate(()=>window.__markdownCase.complete());assert((await stream.locator('[data-agent-word]').count())<=64);record('Incomplete code fences and streaming additions remain readable with a bounded reveal tail');
 for(const material of ['solid','cirrus','pixel','aqua','gradient','skeuomorphic']){
  await page.evaluate(material=>window.__markdownCase.setMaterial(material),material);assert.equal(await page.locator('.agent-thread').getAttribute('data-material'),material);assert.equal(await rich().locator('[data-slot="table"]').count(),1);
 }
 record('All six selected bubble materials retain Markdown structure');
 await page.evaluate(()=>window.__markdownCase.setMaterial('pixel'));
 await page.evaluate(()=>window.__markdownCase.longCode());await page.locator('[data-agent-row="wide"] pre').waitFor();
 for(const [width,height,palette,mode]of[[1280,820,'calcite','light'],[390,844,'catppuccin','dark']]){
  await page.setViewportSize({width,height});await page.evaluate(({palette,mode})=>window.__markdownCase.theme(palette,mode),{palette,mode});await page.waitForFunction(({palette,mode})=>document.documentElement.dataset.palette===palette&&document.documentElement.dataset.theme===mode,{palette,mode});
  await viewport().evaluate(e=>{e.scrollTop=e.scrollHeight});const geometry=await page.locator('[data-agent-row="wide"] pre').evaluate(e=>({client:e.clientWidth,scroll:e.scrollWidth,doc:document.documentElement.scrollWidth,view:innerWidth}));assert(geometry.scroll>geometry.client);assert(geometry.doc<=geometry.view+1);const tableGeometry=await page.locator(' [data-agent-row="wide"] [data-slot="table-container"]'.trim()).evaluate(e=>{const r=e.getBoundingClientRect();const clip=e.closest('[data-slot="scroll-area-viewport"]').getBoundingClientRect();return{client:e.clientWidth,scroll:e.scrollWidth,left:r.left,right:r.right,clipLeft:clip.left,clipRight:clip.right}});assert(tableGeometry.scroll>tableGeometry.client,'Wide table must retain local horizontal scrolling');assert(tableGeometry.left>=tableGeometry.clipLeft-1&&tableGeometry.right<=tableGeometry.clipRight+1,'Wide table container must fit the visible message viewport');
  const inlinePath=rich().locator('p > code').filter({hasText:longWindowsPath});await inlinePath.scrollIntoViewIfNeeded();assert.equal(await inlinePath.textContent(),longWindowsPath,'Inline Windows path must preserve every character');
  const pathLayout=await inlinePath.evaluate(e=>{const range=document.createRange();range.selectNodeContents(e);const bounds=e.parentElement.getBoundingClientRect();const clip=e.closest('[data-slot="scroll-area-viewport"]').getBoundingClientRect();const style=getComputedStyle(e);const ancestors=[];for(let node=e.parentElement;node&&node!==document.body;node=node.parentElement){const r=node.getBoundingClientRect();const s=getComputedStyle(node);ancestors.push({tag:node.tagName,className:node.className,slot:node.getAttribute("data-slot"),width:r.width,left:r.left,right:r.right,display:s.display,minWidth:s.minWidth,cssWidth:s.width,overflow:s.overflow})}return{ancestors,rects:Array.from(range.getClientRects()).map(r=>({left:r.left,right:r.right,top:r.top,bottom:r.bottom})),parent:{left:bounds.left,right:bounds.right,width:e.parentElement.clientWidth,scroll:e.parentElement.scrollWidth},clip:{left:clip.left,right:clip.right},fontSize:parseFloat(style.fontSize),textOverflow:style.textOverflow,whiteSpace:style.whiteSpace}});pathGeometry.push({width,palette,...pathLayout});
  const lines=new Set(pathLayout.rects.map(r=>Math.round(r.top)));assert(lines.size>1,`${width}px inline path must wrap over multiple lines`);assert(pathLayout.parent.scroll<=pathLayout.parent.width+1,`${width}px inline path must not overflow its paragraph`);assert(pathLayout.rects.every(r=>r.left>=pathLayout.parent.left-1&&r.right<=pathLayout.parent.right+1),`${width}px path fragments must remain within the paragraph`);assert(pathLayout.rects.every(r=>r.left>=pathLayout.clip.left-1&&r.right<=pathLayout.clip.right+1),`${width}px path fragments must remain inside the visible message viewport, not a clipped oversized ancestor`);assert.notEqual(pathLayout.textOverflow,'ellipsis');
  await page.screenshot({path:path.join(output,`inline-path-${width}-${palette}.png`),fullPage:true});
  await page.locator('[data-agent-row="rich"]').scrollIntoViewIfNeeded();await page.screenshot({path:path.join(output,`markdown-${width}-${palette}.png`),fullPage:true});
 }
 record('Long code/table content scrolls locally without document overflow in light/dark and narrow layouts');
 record('Long Windows inline paths preserve their full text and wrap onto multiple unclipped lines while code fences retain local horizontal scrolling');
 assert.deepEqual(errors,[]);passed=true;
}catch(error){errors.push({message:error.message,stack:error.stack});await page?.screenshot({path:path.join(output,'failure.png'),fullPage:true}).catch(()=>{});throw error}
finally{writeFileSync(path.join(output,'report.json'),JSON.stringify({passed,checks,errors,requests,pathGeometry},null,2));console.log(JSON.stringify({passed,checks,errors,requests,output},null,2));await browser?.close();await new Promise(resolve=>server.close(resolve))}
