// Actual StartView + PreferencesView; only unrelated native diagnostics are mocked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { inflateSync } from 'node:zlib';

function transparentCornerAlphas(png) {
  let offset=8,width,height,color;const chunks=[];
  while(offset<png.length){const size=png.readUInt32BE(offset),kind=png.toString('ascii',offset+4,offset+8),data=png.subarray(offset+8,offset+8+size);if(kind==='IHDR'){width=data.readUInt32BE(0);height=data.readUInt32BE(4);color=data[9];assert.equal(data[8],8)}if(kind==='IDAT')chunks.push(data);offset+=size+12;}
  assert.equal(color,6,'Transparent screenshot must use RGBA pixels');const stride=width*4,raw=inflateSync(Buffer.concat(chunks)),pixels=Buffer.alloc(stride*height);
  const paeth=(a,b,c)=>{const p=a+b-c,pa=Math.abs(p-a),pb=Math.abs(p-b),pc=Math.abs(p-c);return pa<=pb&&pa<=pc?a:pb<=pc?b:c};
  for(let y=0;y<height;y++){const filter=raw[y*(stride+1)];assert(filter<=4);for(let x=0;x<stride;x++){const a=x>=4?pixels[y*stride+x-4]:0,b=y?pixels[(y-1)*stride+x]:0,c=y&&x>=4?pixels[(y-1)*stride+x-4]:0,add=filter===0?0:filter===1?a:filter===2?b:filter===3?Math.floor((a+b)/2):paeth(a,b,c);pixels[y*stride+x]=(raw[y*(stride+1)+x+1]+add)&255}}
  return [[0,0],[width-1,0],[0,height-1],[width-1,height-1]].map(([x,y])=>pixels[(y*width+x)*4+3]);
}

const root = process.cwd(), output = path.resolve('.integration/startup-appearance');
fs.mkdirSync(output, { recursive: true });
const source = `import React,{useState}from'react';import{createRoot}from'react-dom/client';
import{AppThemeProvider}from'./src/components/AppThemeProvider';import{StartView,StartBusyOverlay}from'./src/views/StartView';
import{PreferencesView}from'./src/views/PreferencesView';import{defaultConfig}from'./src/lib/appStorage';import{getI18nResource}from'./src/i18n';
const settings=location.pathname==='/settings',q=new URLSearchParams(location.search),language=q.get('language')||'en';
function Fixture(){const[config,setConfig]=useState(defaultConfig),[profiles,setProfiles]=useState({activeProfileId:'balanced',savedProfiles:[]}),[busy,setBusy]=useState(false);window.__startupQA={setBusy};return <AppThemeProvider>{settings?<main style={{padding:24}}><PreferencesView config={config} progressOverlayEnabled normalizedWorkers={16} unknownTemplateTokens={[]} profileState={profiles} language={language} languageBusy={false} areaCalibrationCount={0} preferencesLabels={getI18nResource(language).preferences} onSetProfileState={setProfiles} onSetConfig={setConfig} onShowToast={()=>{}} onSelectLanguage={()=>{}} onClearAreaCalibration={()=>{}}/></main>:<div className="start-window-shell"><div className="start-window-content"><StartView language={language} disabled={busy} recentProjects={[{name:'Study area',path:'D:/Study',openedAt:Date.now()}]} onNewProject={()=>{}} onOpenProject={()=>{}} onOpenProjectFile={()=>{}} onOpenRecentProject={()=>{}} onRemoveRecentProject={()=>{}} onShowError={()=>{}}/></div>{busy&&<StartBusyOverlay label="Opening project"/>}</div>}</AppThemeProvider>}createRoot(document.getElementById('root')).render(<Fixture/>);`;
const bundle = await build({ absWorkingDir: root, stdin: { contents: source, loader: 'tsx', resolveDir: root }, bundle: true, write: false,
  format: 'esm', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"development"', __PANOON_BUILD_ID__: '"startup-appearance-qa"' },
  loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl' }, plugins: [{ name: 'native-boundary', setup(builder) {
    builder.onResolve({ filter: /RuntimeDiagnosticsPanel$/ }, () => ({ path: 'diagnostics', namespace: 'qa' }));
    builder.onLoad({ filter: /.*/, namespace: 'qa' }, () => ({ contents: 'export function RuntimeDiagnosticsPanel(){return null}', loader: 'js' }));
  } }] });
const assetRoot = path.join(root, 'dist/assets');
const css = fs.readdirSync(assetRoot).filter(name => /^(?:index|StartWindow|PreferencesView)-.*\.css$/.test(name)).sort((a,b) => Number(b.startsWith('index-'))-Number(a.startsWith('index-'))).map(name => fs.readFileSync(path.join(assetRoot,name),'utf8')).join('\n')
  + '\n' + fs.readFileSync(path.join(root,'src/views/StartView.css'),'utf8');
const server = createServer((request,response) => {
  const url = new URL(request.url,'http://localhost');
  if (['/start','/settings','/seed'].includes(url.pathname)) { response.setHeader('Content-Type','text/html'); response.end(`<!doctype html><html${url.pathname==='/start'?' data-window="start"':''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div>${url.pathname==='/seed'?'':'<script type="module" src="/fixture.js"></script>'}</body></html>`); }
  else if (url.pathname==='/fixture.js') { response.setHeader('Content-Type','text/javascript');response.end(bundle.outputFiles[0].text); }
  else if (url.pathname==='/fixture.css') { response.setHeader('Content-Type','text/css');response.end(css); }
  else { const file=url.pathname.startsWith('/startup/')?path.join(root,'public',url.pathname):path.join(assetRoot,path.basename(url.pathname));
    if(!fs.existsSync(file)||!fs.statSync(file).isFile()){response.statusCode=404;response.end();return;}
    const size=fs.statSync(file).size,range=/^bytes=(\d+)-(\d*)$/.exec(request.headers.range||'');
    response.setHeader('Content-Type',file.endsWith('.mp4')?'video/mp4':file.endsWith('.webp')?'image/webp':file.endsWith('.woff2')?'font/woff2':'application/octet-stream');
    response.setHeader('Accept-Ranges','bytes');
    if(range){const start=Number(range[1]),end=Math.min(size-1,range[2]?Number(range[2]):size-1);response.statusCode=206;response.setHeader('Content-Range',`bytes ${start}-${end}/${size}`);response.setHeader('Content-Length',end-start+1);fs.createReadStream(file,{start,end}).pipe(response);}
    else{response.setHeader('Content-Length',size);fs.createReadStream(file).pipe(response);}
  }
});
let browser,passed=false;const checks=[],errors=[];
const record=value=>{checks.push(value);console.log('PASS '+value)};
try{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`;
 const executablePath=process.env.PANOON_BROWSER_PATH||['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync);assert(executablePath);
 browser=await chromium.launch({executablePath,headless:true});const context=await browser.newContext({viewport:{width:900,height:600},reducedMotion:'no-preference'});
 const start=await context.newPage();start.on('pageerror',e=>errors.push(e.message));await start.goto(base+'/seed');
 await start.evaluate(()=>localStorage.setItem('panoon.startup-animation.v1','false'));
 let videoRequests=0;start.on('request',request=>{if(request.url().endsWith('/startup/earth-loop.mp4'))videoRequests++});
 await start.goto(base+'/start');await start.locator('.start-earth-poster').evaluate(img=>img.decode());
 await start.waitForTimeout(500);assert.equal(videoRequests,0);assert.equal(await start.locator('video').evaluate(v=>v.paused),true);
 record('Saved disabled startup renders its still frame without loading or playing video');
 const settings=await context.newPage();settings.on('pageerror',e=>errors.push(e.message));await settings.goto(base+'/settings');
 await settings.locator('[aria-controls$="-appearance"]').click();
 const toggle=settings.getByRole('switch',{name:'Startup background animation',exact:true});await toggle.waitFor();assert.equal(await toggle.getAttribute('aria-checked'),'false');
 await toggle.click();await start.waitForFunction(()=>!document.querySelector('video').paused&&document.querySelector('video').currentTime>0.1);
 const videoIdentity=await start.locator('video').evaluate(v=>{v.dataset.identity='same';return v.currentTime});assert(videoIdentity>0);
 await start.evaluate(()=>window.__startupQA.setBusy(true));assert.equal(await start.locator('video').count(),1);assert.equal(await start.locator('video').getAttribute('data-identity'),'same');
 record('Official settings Switch starts the same video across windows; project loading retains its mounted media');
 await toggle.click();await start.waitForFunction(()=>document.querySelector('video').paused);await settings.reload();await settings.locator('[aria-controls$="-appearance"]').click();assert.equal(await toggle.getAttribute('aria-checked'),'false');
 record('Disabling immediately pauses the other window and persists after settings reload');
 const geometry=await start.evaluate(()=>{const style=e=>getComputedStyle(e),probe=document.createElement('i');document.body.append(probe);const baseline={};for(const name of ['lg','md','xl']){probe.className='rounded-'+name;baseline[name]=style(probe).borderTopLeftRadius}probe.remove();return {baseline,rootFont:style(document.documentElement).fontSize,radius:style(document.querySelector('.start-window-shell')).borderTopLeftRadius,curve:style(document.querySelector('.start-window-shell')).cornerShape,card:style(document.querySelector('.start-busy-card')).borderTopLeftRadius,backgrounds:[document.documentElement,document.body,document.getElementById('root'),document.querySelector('.start-window-shell')].map(e=>style(e).backgroundColor)}});
 assert.equal(geometry.radius,'32px');assert.equal(geometry.card,'16px');assert(geometry.backgrounds.every(value=>value==='rgba(0, 0, 0, 0)'),JSON.stringify(geometry));
 const capture=await start.screenshot({path:path.join(output,'startup-corners.png'),omitBackground:true});assert.deepEqual(transparentCornerAlphas(capture),[0,0,0,0]);
 const pixels=await start.evaluate(async()=>{return [...[[0,0],[899,0],[0,599],[899,599]]].map(([x,y])=>document.elementFromPoint(x,y)?.className)});assert(pixels.every(value=>!String(value).includes('start-earth')));
 record('32px outer and 16px panel tokens keep transparent root/shell and clean cropped corners');
 await start.evaluate(()=>window.__startupQA.setBusy(false));await start.getByRole('button',{name:/Recent projects/}).click();
 await start.waitForFunction(()=>getComputedStyle(document.querySelector('.start-recent-item button')).borderTopLeftRadius==='4px');
 const inner=await start.locator('.start-recent-item').evaluate(e=>({radius:getComputedStyle(e).borderTopLeftRadius,padding:getComputedStyle(e).paddingLeft,button:getComputedStyle(e.querySelector('button')).borderTopLeftRadius}));assert.deepEqual(inner,{radius:'16px',padding:'12px',button:'4px'});
 record('Nested recent-project controls share the panel center: 16px outer minus 12px inset equals 4px inner');
 await settings.evaluate(()=>localStorage.removeItem('panoon.startup-animation.v1'));await start.waitForFunction(()=>!document.querySelector('video').paused);
 await start.emulateMedia({reducedMotion:'reduce'});await start.waitForFunction(()=>document.querySelector('video').paused);assert.equal(await start.locator('.start-earth-background').getAttribute('data-state'),'poster');
 record('Missing preference defaults on; system reduced motion still overrides playback');
 for(const language of ['zh','es','ja']){
   await settings.goto(base+'/settings?language='+language);
   await settings.locator('[aria-controls$="-appearance"]').click();
   await settings.locator('.appearance-preferences').getByRole('switch').first().waitFor();
 }
 assert.deepEqual(errors,[]);passed=true;console.log(JSON.stringify({geometry,inner,videoRequests}));
}finally{fs.writeFileSync(path.join(output,'report.json'),JSON.stringify({passed,checks,errors,realModelCalls:0,downloads:0},null,2));await browser?.close();await new Promise(resolve=>server.close(resolve));server.closeAllConnections();}
