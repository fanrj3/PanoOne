// Exercise the real SessionWorkspace with only the native boundary stubbed.
// No user project is read, changed, selected implicitly, or downloaded.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/session-project-empty');
mkdirSync(output, { recursive: true });
const assets = path.join(root, 'dist/assets');
const css = readdirSync(assets).filter(name => name.endsWith('.css')).map(name => readFileSync(path.join(assets, name), 'utf8')).join('\n');
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'Use installed Chrome or Edge; no browser download is required');
const fixture = `
import React,{useState}from'react';import{createRoot}from'react-dom/client';
import{AppThemeProvider}from'./src/components/AppThemeProvider';
import{TooltipProvider}from'./src/components/ui/tooltip';
import{SessionWorkspace}from'./src/views/SessionWorkspace';
import{DownloadCurrentItem}from'./src/views/DownloadCurrentItem';
import{createDownloadRuntimeStore}from'./src/models/downloadSnapshot';
const runtimeStore=createDownloadRuntimeStore();
import{defaultConfig}from'./src/lib/appStorage';
import{workerConnectionStore}from'./src/lib/workersSetup';
import{useMapillaryCredential}from'./src/hooks/useMapillaryCredential';
const qa=window.__projectQA={calls:[],nextPath:null,failOpen:false,delay:0};
localStorage.setItem('panoon.metadata.session.v1','D:/fixture/unselected-old-project');
const setup={nodeMode:'local',controllerPort:8787,nodeName:'fixture',pairedControllers:[]};
function Fixture(){useMapillaryCredential();const[view,setView]=useState('metadata');const[config,setConfig]=useState(defaultConfig);const[workerSetup,setWorkerSetup]=useState(setup);const[selection,setSelection]=useState({id:'',path:'',mode:false});
qa.navigate=setView;qa.select=(path)=>setSelection({id:crypto.randomUUID(),path,mode:true});qa.lock=(locked)=>workerConnectionStore.update(locked?[{serverUrl:'http://example.test:8787',nodeName:'remote',pid:1,startedAtMillis:1,command:''}]:[]);
return <AppThemeProvider><TooltipProvider><main style={{height:'100vh',overflow:'auto',padding:24}}><SessionWorkspace activeView={view} sourcePlugins={null} coreOperationsAvailable config={config} onSetConfig={setConfig} onRenamePaths={()=>{}} activeProfileId='custom' profileOptions={[]} onSelectProfile={()=>{}} language='zh' serviceUrl='http://127.0.0.1:8787' controllerUrl='http://127.0.0.1:8787' initialWorkspaceDir={selection.path} projectSelectionId={selection.id} projectModeEnabled={selection.mode} workersSetup={workerSetup} onSetWorkersSetup={setWorkerSetup} onBeforeFetch={async()=>{}} onNavigate={setView} onDownloadSnapshot={runtimeStore.update} onDownloadControls={()=>{}} externalDownload={<div data-external-download>外部 ID 清单下载</div>} downloadFeedback={(jobId)=>jobId&&qa.previewFixture?<DownloadCurrentItem key={jobId} runtimeStore={runtimeStore} language="zh" stageLabels={{download:'下载'}}/>:null}/></main></TooltipProvider></AppThemeProvider>}
createRoot(document.getElementById('root')).render(<Fixture/>);
`;
const boundary = `
export const isTauri=()=>true;export const convertFileSrc=(path)=>path;
export async function listen(){return()=>{}};export async function emit(){};
export async function invoke(command,args){const qa=window.__projectQA;qa.calls.push({command,args});
if(command==='get_mapillary_credential_status')return qa.credentialStatus??'present';
if(command==='save_mapillary_token'){qa.credentialStatus=args.token?'present':'absent';return null;}
if(command==='create_session_distributed_download')return 'distributed-mapillary-job';
if(command==='get_distributed_job')return {jobId:args.jobId,state:'running',previewImagePath:'D:/fixture/distributed.jpg',
 progress:{total:2,completed:1,failed:0,cancelled:0,queued:1,leased:0,bytesCompleted:5242880,rateBytesPerSecond:1048576}};
if(command==='get_job_snapshot')return {id:args.jobId,state:'completed',total:2,completed:2,success:2,failed:0,exists:0};
if(command==='resolve_network_proxy')return {proxyUrl:''};
if(command==='read_preview_image')return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ZcAAAAASUVORK5CYII=';
if(command==='kernel_request'){
 if(args.path==='/v2/sources')return {status:200,body:{sources:[
  {namespace:'gsv',displayName:'Google Street View',capabilities:{discover:{region:['Polygon']},assets:['image']}},
  ...(qa.mapillaryMode==='disabled'?[]:[{namespace:'mapillary',displayName:'Mapillary',capabilities:{discover:{region:['Polygon']},assets:['image']}}]),
 ]}};
 if(args.path==='/v2/postprocessors')return {status:200,body:{postprocessors:[]}};
 if(args.path==='/v2/credentials/mapillary/accessToken/check'){
  await new Promise(resolve=>setTimeout(resolve,150));
  return {status:200,body:{status:qa.credentialCheck??'valid'}};
 }
 if(args.path.endsWith('/acquisitions')){
  qa.task={id:args.body.taskId,type:'acquisition',state:'running',progress:{total:2,completed:1,success:1,failed:0,exists:0}};
 }
 const taskMatch=args.path.match(/^[/]v2[/]tasks[/]([^/]+)/);
 if(!qa.task||(taskMatch&&taskMatch[1]!==qa.task.id))return {status:404,body:{error:{code:'task_not_found'}}};
 if(args.path.endsWith('/pause'))qa.task.state='paused';
 if(args.path.endsWith('/resume')||args.path.endsWith('/retry'))qa.task.state='running';
 return {status:200,body:structuredClone(qa.task)};
}
if(command==='take_project_workspace')return null;
if(command==='get_node_runtime_status')return {controllerRunning:false,lanSharingEnabled:false,workers:[],lanUrls:[]};
if(command==='list_project_directory')return [];
if(command==='metadata_progress')return {};
if(command==='metadata_request'){
 if(args.request.action==='operations')return {operations:[]};
 if(args.request.action==='session_open'){
  if(qa.metadataBusy) {
   if(!args.waitForIdle) throw new Error('已有元信息任务正在运行');
   await new Promise(resolve=>setTimeout(resolve,qa.metadataBusy));
  }
  await new Promise(resolve=>setTimeout(resolve,qa.delay));
  if(qa.failOpen)throw new Error('测试项目无法读取，请重新选择项目目录。');
  const provider=qa.mapillaryMode?'mapillary':'google';
  const mapillaryFields=[['geometry','json'],['width','number'],['height','number'],['is_pano','boolean']];
  if(qa.mapillaryMode!=='incomplete')mapillaryFields.push(['thumb_2048_url','string']);
  const fields=provider==='mapillary'?mapillaryFields.map(([key,type])=>({key,types:{[type]:1},count:2,examples:[]})):[];
  const workspace={workspaceDir:args.request.workspaceDir,provider,revision:qa.acquisitionMode?'fixture-revision':'',batchId:'',summary:{count:qa.acquisitionMode?2:0,uniqueImages:qa.acquisitionMode?2:0,sequenceCount:0,missingCoordinates:0,missingDates:0},manifest:{id:qa.acquisitionMode?'acquisition-project':'fixture-project',name:'已选择的研究项目',status:'ready',batches:[],rawRevisions:[],revisions:[],downloads:[]},operations:[],recipe:[],fields,points:[],rows:[],columns:[]};
  if(args.request.workspaceDir==='D:/fixture/download-history'){
   workspace.manifest.id='download-history';
   workspace.manifest.name='纽约街区示例';
   workspace.batchId='bounds';
   workspace.report=[];
   workspace.page=1;
   workspace.pageSize=100;
   workspace.summary.missingDates=2;
   workspace.rows=[{source_id:'first',longitude:-73.99041431558454,latitude:40.741027,capture_type:'current'},
    {source_id:'second',longitude:-73.990312,latitude:40.740983,capture_type:'current'}];
   workspace.operations=[
    {name:'deduplicate',label:'按影像 ID 去重',fields:[],defaults:{name:'deduplicate'},operationSource:{kind:'builtin'}},
    {name:'filter_year',label:'按年份筛选',fields:[{key:'years',label:'拍摄年份',type:'list',itemType:'integer'}],defaults:{name:'filter_year',years:[2025]}},
    {name:'filter_by_interval',label:'空间聚类抽样',fields:[{key:'interval',label:'距离参数',type:'number',min:1}],defaults:{name:'filter_by_interval',interval:50}},
    {name:'custom_demo',label:'自定义操作示例',fields:[],defaults:{name:'custom_demo'},operationSource:{kind:'module'}},
   ];
   workspace.points=[[40.741027,-73.990414],[40.740983,-73.990312]];
   workspace.manifest.batches=[{id:'bounds',provider,name:'复测',source:{kind:'import'},summary:workspace.summary}];
   workspace.manifest.rawRevisions=[{id:workspace.revision,batchId:'bounds',name:'原始元信息 002',provider,summary:workspace.summary}];
   workspace.manifest.downloads=[{id:'past',provider,name:'已完成的任务',state:'completed',outputDir:'D:/fixture/download-history/downloads/old/images',
     createdAt:'2026-12-31T11:19:00',snapshot:{total:78,completed:78,success:78,failed:0,exists:0}}];
  }
  if(qa.acquisitionMode) qa.workspace=workspace;
  return workspace;
 }
 if(args.request.action==='session_preview')return {after:1,report:[],hitPoints:[],elapsedMs:2};
 if(args.request.action==='session_process')return structuredClone(qa.workspace);
 if(args.request.action==='session_prepare_download'){
  const p4=args.request.acquisitionExecution==='p4';
  const provider=qa.workspace.provider;
  const name=args.request.name||(p4?'P4 离线采集':'本机离线采集');
  const id=String(qa.workspace.manifest.downloads.length+1).padStart(32,'0');
  const download={id,name,revision:args.request.revision,provider,mode:args.request.mode,serverUrl:args.request.serverUrl,config:args.request.config,engine:args.request.engine,acquisitionExecution:args.request.acquisitionExecution,state:args.request.queue?'queued':'prepared',inputPath:'D:/fixture/input.txt',outputDir:'D:/fixture/'+name,...(provider==='mapillary'?{imageSubdir:'images/mapillary',metadataFile:'D:/fixture/input.json'}:{})};
  qa.workspace.manifest.downloads.push(download);
  return structuredClone({...qa.workspace,download});
 }
 if(args.request.action==='session_record_download'){
  Object.assign(qa.workspace.manifest.downloads.find(item=>item.id===args.request.downloadId),args.request);
  return structuredClone(qa.workspace);
 }
 throw new Error('Unexpected metadata action: '+args.request.action);
}return null;}
`;
const invokeFile = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
const bundle = await build({ absWorkingDir: root, stdin:{contents:fixture,loader:'tsx',resolveDir:root,sourcefile:'session-project-empty-fixture.tsx'},bundle:true,write:false,format:'esm',platform:'browser',jsx:'automatic',define:{'process.env.NODE_ENV':'"development"'},loader:{'.css':'empty','.svg':'dataurl'},plugins:[{name:'project-boundary',setup(bundler){
 bundler.onResolve({filter:/.*/},({path:source,importer})=>{
  if(source==='@tauri-apps/api/event'||source==='@/lib/invoke'||source==='@/lib/invoke.ts')return{path:'boundary',namespace:'boundary'};
  if(source==='@tauri-apps/plugin-dialog')return{path:'dialog',namespace:'dialog'};
  if(importer&&source.startsWith('.')&&path.resolve(path.dirname(importer),source).replaceAll('\\','/').replace(/\.[jt]sx?$/,'')===invokeFile)return{path:'boundary',namespace:'boundary'};
 });
 bundler.onLoad({filter:/.*/,namespace:'boundary'},()=>({contents:boundary,loader:'ts',resolveDir:root}));
 bundler.onLoad({filter:/.*/,namespace:'dialog'},()=>({contents:'export async function open(){return window.__projectQA.nextPath}export async function save(){return null}',loader:'ts'}));
}}]});
const html='<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>';
const server=createServer((request,response)=>{const url=new URL(request.url,'http://localhost');if(url.pathname==='/fixture.js'){response.setHeader('Content-Type','text/javascript');response.end(bundle.outputFiles[0].text)}else if(url.pathname==='/fixture.css'){response.setHeader('Content-Type','text/css');response.end(css)}else if(url.pathname==='/'){response.setHeader('Content-Type','text/html');response.end(html)}else{response.statusCode=404;response.end()}});
const checks=[],errors=[];let browser;const record=text=>{checks.push(text);console.log('PASS '+text)};
try{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 browser=await chromium.launch({executablePath,headless:true});
 const page=await browser.newPage({viewport:{width:1280,height:820},reducedMotion:'reduce'});page.on('pageerror',error=>{errors.push(error.message);console.error(error.stack)});page.setDefaultTimeout(10000);
 const url='http://127.0.0.1:'+server.address().port;
 await page.route('**/*', route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
 await page.goto(url);await page.locator('.session-empty-project').waitFor();
 assert.equal(await page.locator('.session-empty-project').getAttribute('data-slot'),'empty');
 assert.equal(await page.evaluate(()=>window.__projectQA.calls.filter(c=>c.command==='metadata_request'||c.command==='take_project_workspace').length),0);
 await page.evaluate(()=>{localStorage.setItem('panoon.metadata.session.v1','D:/fixture/agent-created-project');window.dispatchEvent(new StorageEvent('storage',{key:'panoon.metadata.session.v1',newValue:'D:/fixture/agent-created-project'}))});
 await page.waitForTimeout(100);assert.equal(await page.evaluate(()=>window.__projectQA.calls.filter(c=>c.command==='metadata_request'||c.command==='take_project_workspace').length),0);record('Quick mode shows official Empty and never adopts stale or Agent-created projects');
 await page.screenshot({path:path.join(output,'metadata-empty-desktop.png')});
 await page.locator('.session-empty-project').getByRole('button',{name:'新建项目',exact:true}).click();await page.locator('.session-workspace[data-view="area"]').waitFor();assert.equal(await page.locator('.session-empty-project:visible').count(),0);assert.equal(await page.evaluate(()=>window.__projectQA.calls.filter(c=>c.args?.request?.action==='session_create').length),0);record('New project opens collection configuration without creating an empty project');
 await page.evaluate(()=>window.__projectQA.navigate('metadata'));await page.locator('.session-empty-project').waitFor();
 await page.evaluate(()=>window.__projectQA.lock(true));assert.equal(await page.locator('.session-empty-project').getByRole('button',{name:'新建项目',exact:true}).isDisabled(),true);assert.equal(await page.locator('.session-empty-project').getByRole('button',{name:'打开项目',exact:true}).isDisabled(),true);await page.evaluate(()=>window.__projectQA.lock(false));record('Remote Worker lock disables both project-changing entry points');
 await page.evaluate(()=>Object.assign(window.__projectQA,{nextPath:'D:/fixture/selected-project',failOpen:true,delay:250}));await page.locator('.session-empty-project').getByRole('button',{name:'打开项目',exact:true}).click();await page.locator('.session-project-loading').waitFor();assert.equal(await page.locator('.session-empty-project:visible').count(),0);const notice=page.locator('#session-error-notice');await notice.waitFor();assert((await notice.innerText()).includes('请重新选择项目目录'));assert.equal(await page.getByRole('dialog').count(),0);await page.screenshot({path:path.join(output,'project-open-error.png')});await notice.getByRole('button',{name:'关闭提示',exact:true}).click();await notice.waitFor({state:'hidden'});await page.locator('.session-empty-project').waitFor();record('Failed explicit opening reports its error in the page and returns to usable project actions');
 await page.setViewportSize({width:390,height:844});await page.screenshot({path:path.join(output,'metadata-empty-narrow.png')});assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
 await page.evaluate(()=>window.__projectQA.navigate('download'));await page.locator('.session-empty-project').waitFor();assert.equal(await page.locator('[data-external-download]:visible').count(),0);await page.locator('.session-empty-project').getByRole('button',{name:'从外部清单下载',exact:true}).click();await page.locator('[data-external-download]').waitFor();await page.locator('.session-empty-project').waitFor();await page.screenshot({path:path.join(output,'download-external-narrow.png')});record('Download keeps external ID input one click away from the project entry points');
 // Simulate a provider whose settings arrive after the first frame of the disclosure.
 const trigger=page.locator('#session-external-download-trigger');
 await trigger.click();
 await page.locator('[data-external-download]').waitFor({state:'hidden'});
 await page.locator('main').evaluate(main=>{
   main.dataset.slot='workspace';
   const header=document.createElement('header');
   header.dataset.slot='topbar';
   header.style.cssText='position:sticky;top:0;height:68px;z-index:20';
   main.prepend(header);
   main.scrollTop=0;
 });
 await trigger.click();
 await page.locator('[data-external-download]').evaluate(async element=>{
   await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
   element.style.height='740px';
 });
 await page.waitForFunction(()=>{
   const top=document.getElementById('session-external-download-trigger').getBoundingClientRect().top;
   const bottom=document.querySelector('main > header').getBoundingClientRect().bottom;
   return top>=bottom && top-bottom<=6;
 },undefined,{timeout:2500});
 await page.locator('main').evaluate(main=>{
   main.firstElementChild.remove();
   delete main.dataset.slot;
   main.scrollTop=0;
 });
 record('After lazy provider settings load the external download heading clears the sticky workspace header');
 await page.evaluate(()=>window.__projectQA.navigate('metadata'));await page.evaluate(()=>Object.assign(window.__projectQA,{failOpen:false,delay:0}));await page.locator('.session-empty-project').getByRole('button',{name:'打开项目',exact:true}).click();await page.getByText('已选择的研究项目',{exact:true}).first().waitFor();assert.equal(await page.locator('.session-empty-project').count(),0);record('A successful explicit open replaces Empty with the selected project and its input controls');
 await page.reload();await page.locator('.session-empty-project').waitFor();
 await page.evaluate(()=>{
  window.__projectQA.metadataBusy=400;
  window.__projectQA.select('D:/fixture/start-selected-project');
 });
 await page.locator('.session-project-loading').waitFor();
 await page.getByText('已选择的研究项目',{exact:true}).first().waitFor();
 assert.equal(await page.evaluate(()=>window.__projectQA.calls.filter(c=>c.args?.request?.action==='session_open').at(-1).args.request.workspaceDir),'D:/fixture/start-selected-project');
 assert.equal(await page.locator('#session-error-notice').count(),0);
 await page.evaluate(()=>{
  window.__projectQA.failOpen=true;
  window.__projectQA.select('D:/fixture/failed-replacement-project');
 });
 await page.locator('#session-error-notice').waitFor();
 await page.getByText('已选择的研究项目',{exact:true}).first().waitFor();
 assert.equal(await page.evaluate(()=>localStorage.getItem('panoon.metadata.session.v1')),'D:/fixture/start-selected-project');
 assert.equal(await page.locator('.session-empty-project:visible').count(),0);
 await page.evaluate(()=>Object.assign(window.__projectQA,{failOpen:false,metadataBusy:0}));
 record('Project handoff waits for metadata activity and retains the open project if a replacement fails');
 assert.deepEqual(errors,[]);writeFileSync(path.join(output,'result.json'),JSON.stringify({checks,errors},null,2));console.log(checks.length+' project empty-state checks passed');
 const originalSize=page.viewportSize();
 await page.setViewportSize({width:1024,height:700});
 await page.evaluate(()=>{
  window.__projectQA.acquisitionMode=true;
  window.__projectQA.select('D:/fixture/download-history');
  window.__projectQA.navigate('metadata');
 });
 const inspection=page.locator('.metadata-inspection');
 const cells=inspection.locator('[aria-busy] tbody tr');
 await cells.nth(1).waitFor();
 assert.equal(await page.locator('.session-project-path:visible').count(),0);
 assert.equal(await page.locator('.metadata-flow-disclosure [data-slot="collapsible-trigger"]').getAttribute('aria-expanded'),'false');
 const rect=await cells.nth(1).boundingBox();
 assert(rect.y+rect.height<700,'Both data rows should fit without scrolling on a desktop');
 assert.equal(await cells.first().locator('td').count(),4);
 assert.match(await cells.first().innerText(),/-73\.990414\s/);
 const original=inspection.getByRole('checkbox',{name:'显示原始字段值'});
 await original.click();
 assert.equal(await cells.first().locator('td').count(),10);
 assert.match(await cells.first().innerText(),/-73\.99041431558454/);
 await original.click();
 const position=await cells.first().boundingBox();
 await inspection.getByRole('button',{name:'查看地图'}).click();
 await page.locator('.session-map-popover .leaflet-container').waitFor();
 assert.deepEqual(await cells.first().boundingBox(),position);
 await page.getByRole('button',{name:'关闭地图'}).click();
 await page.locator('.session-map-popover').waitFor({state:'detached'});
 const nodes=page.locator('[data-flow-node]');
 const inspector=page.locator('.flow-inspector');
 const nodeOrder=()=>nodes.evaluateAll(items=>items.map(item=>item.dataset.operation));
 const closeEditor=async()=>{await inspector.locator('[data-node-close]').click();await inspector.waitFor({state:'detached'})};
 const addNode=async(index,name)=>{
  await page.locator('[data-flow-insert]').nth(index).click();
  const search=page.locator('.flow-picker-search input');
  await search.fill(name);
  await search.press('Enter');
  await inspector.waitFor();
 };
 assert.equal(await nodes.count(),0);
 await page.getByRole('button',{name:'按影像 ID 去重',exact:true}).click();
 await page.getByRole('button',{name:'预览完整流程'}).waitFor();
 await page.getByRole('button',{name:'移除步骤 1'}).click();
 await page.getByRole('button',{name:'确认移除'}).click();
 await nodes.first().waitFor({state:'detached'});
 await page.getByRole('button',{name:'添加节点',exact:true}).click();
 await page.locator('[data-flow-operation="custom_demo"]').waitFor({state:'attached'});
 await page.keyboard.press('Escape');
 await page.locator('.flow-picker-surface').waitFor({state:'detached'});
 assert.equal(await nodes.count(),0);
 await addNode(0,'deduplicate');
 await closeEditor();
 await addNode(1,'filter_by_interval');
 await page.locator('#metadata-step-1-interval').fill('23');
 await closeEditor();
 await addNode(1,'按年份筛选');
 await page.locator('#metadata-step-1-years').fill('2024,2025');
 await closeEditor();
 assert.deepEqual(await nodeOrder(),['deduplicate','filter_year','filter_by_interval']);
 await page.locator('[data-metadata-submit]').click();
 const years=page.locator('#metadata-step-1-years');
 await page.locator('#metadata-step-1-years-error').waitFor();
 assert(await years.evaluate(input=>document.activeElement===input));
 assert.equal(await page.evaluate(()=>window.__projectQA.calls.some(c=>c.args?.request?.action==='session_process')),false);
 await years.fill('[2024,2025]');
 await closeEditor();
 await nodes.last().click();
 assert.equal(await page.locator('#metadata-step-2-interval').inputValue(),'23');
 await inspector.getByRole('button',{name:'复制节点'}).click();
 await page.locator('#metadata-step-3-interval').fill('40');
 await inspector.getByRole('button',{name:'向前移动节点 4'}).click();
 assert.equal(await page.locator('#metadata-step-2-interval').inputValue(),'40');
 await inspector.getByRole('button',{name:'移除步骤 3'}).click();
 await inspector.getByRole('button',{name:'确认移除'}).click();
 await inspector.waitFor({state:'detached'});
 await nodes.nth(1).press('Alt+ArrowLeft');
 assert.deepEqual(await nodeOrder(),['filter_year','deduplicate','filter_by_interval']);
 const grip=await page.locator('[data-flow-grip]').last().boundingBox();
 const target=await nodes.first().boundingBox();
 await page.mouse.move(grip.x+grip.width/2,grip.y+grip.height/2);
 await page.mouse.down();
 await page.mouse.move(target.x-16,target.y+target.height/2,{steps:14});
 await page.locator('[data-drop=true]').waitFor();
 await page.mouse.up();
 assert.deepEqual(await nodeOrder(),['filter_by_interval','filter_year','deduplicate']);
 const expected=[{name:'filter_by_interval',interval:23},{name:'filter_year',years:[2024,2025]},{name:'deduplicate'}];
 await page.getByRole('button',{name:'预览完整流程'}).click();
 await page.waitForFunction(()=>window.__projectQA.calls.some(c=>c.args?.request?.action==='session_preview'));
 const sentSteps=action=>page.evaluate(action=>window.__projectQA.calls.findLast(c=>c.args?.request?.action===action).args.request.steps,action);
 assert.deepEqual(await sentSteps('session_preview'),expected);
 await page.locator('[data-metadata-submit]').click();
 await nodes.first().waitFor({state:'detached'});
 assert.deepEqual(await sentSteps('session_process'),expected);
 record('Flow nodes insert at any gap, retain values after validation, copy independently, reorder with keys or drag, and preview and run in the displayed order');
 await addNode(0,'deduplicate');
 await closeEditor();
 const headerAdd=page.locator('[data-flow-append]');
 const choosePosition=async index=>{
  await page.getByRole('combobox',{name:'插入位置'}).click();
  await page.getByRole('option').nth(index).click();
 };
 await headerAdd.click();
 await page.getByRole('checkbox',{name:'连续添加'}).click();
 const flowPicker=page.locator('.flow-picker-surface');
 const draftOrder=['deduplicate'];
 for(let i=0;i<16;i++){
  const name=i%2?'deduplicate':'filter_by_interval';
  await flowPicker.locator('[data-flow-operation="'+name+'"]').click();
  draftOrder.push(name);
 }
 await flowPicker.getByRole('button',{name:'完成',exact:true}).click();
 assert.deepEqual(await nodeOrder(),draftOrder);
 const viewport=page.locator('.flow-viewport');
 assert(await viewport.evaluate(el=>el.scrollTop>0 && el.scrollWidth<=el.clientWidth+1));
 assert(await page.locator('[data-direction=down] [data-flow-insert]').count()>=2);
 await headerAdd.click();
 await choosePosition(3);
 await page.getByRole('checkbox',{name:'连续添加'}).click();
 for(const name of ['filter_year','custom_demo'])await flowPicker.locator('[data-flow-operation="'+name+'"]').click();
 await flowPicker.getByRole('button',{name:'完成',exact:true}).click();
 draftOrder.splice(2,0,'filter_year','custom_demo');
 assert.deepEqual(await nodeOrder(),draftOrder);
 assert.equal(await viewport.evaluate(el=>el.scrollTop),0);
 await page.locator('[data-metadata-submit]').click();
 await nodes.first().waitFor({state:'detached'});
 assert.deepEqual((await sentSteps('session_process')).map(step=>step.name),draftOrder);
 record('Long flows wrap within the viewport and can append or continuously insert several operations in order');
 await inspection.locator('[data-metadata-download]').click();
 record('Compact metadata layout keeps results visible, toggles complete raw data, previews the map in place and opens downloads');
 const form=page.locator('.session-download-form');
 const history=page.locator('.session-download-history');
 await history.getByText('已完成的任务').waitFor();
 assert.equal(await page.locator('.session-download-columns').getAttribute('data-split'),'false');
 assert.match(await history.innerText(),/78 条记录/);
 assert.match(await form.innerText(),/2 条记录/);
 const setupBox=await form.boundingBox(), historyBox=await history.boundingBox();
 assert(historyBox.y >= setupBox.y+setupBox.height && historyBox.width > setupBox.width*0.9);
 const download=page.locator('[data-download-submit]');
 const before=await download.boundingBox();
 assert(before.y+before.height<700);
 assert.equal(await page.locator('.session-download-map').count(),0);
 await form.getByRole('button',{name:'查看点位'}).click();
 await page.locator('.session-download-map .leaflet-container').waitFor();
 assert.deepEqual(await download.boundingBox(),before);
 await page.keyboard.press('Escape');
 await page.locator('.session-download-map').waitFor({state:'detached'});
 await history.getByRole('button',{name:'打开文件夹'}).click();
 assert.equal(await page.evaluate(()=>window.__projectQA.calls.findLast(call=>call.command==='open_path')?.args.path),'D:/fixture/download-history/downloads/old/images');
 await page.setViewportSize({width:390,height:844});
 assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
 await page.setViewportSize(originalSize);
 record('History uses a separate full-width row, keeps its own counts and output folder, and the map popover leaves the launch control in place');
 await page.evaluate(()=>{
  window.__projectQA.acquisitionMode=true;
  window.__projectQA.select('D:/fixture/acquisition-project');
  window.__projectQA.navigate('download');
 });
 await history.waitFor({state:'detached'});
 await page.locator('.session-download-form').getByRole('button',{name:'开始下载',exact:true}).click();
 const pause=page.getByRole('button',{name:'暂停下载',exact:true});
 await pause.waitFor();
 await page.getByText('1 / 2',{exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>window.__projectQA.calls.find(call=>call.args?.path?.endsWith('/acquisitions')).args.body.revision),'fixture-revision');
 assert.equal(await page.evaluate(()=>window.__projectQA.calls.find(call=>call.args?.path?.endsWith('/acquisitions')).args.body.execution.mode),'local');
 await pause.click();
 await page.locator('.session-card-region[data-followed]').getByRole('button',{name:'继续下载',exact:true}).click();
 await pause.waitFor();
 await page.evaluate(()=>Object.assign(window.__projectQA.task,{state:'completed_with_errors',progress:{total:2,completed:2,success:1,failed:1,exists:0}}));
 await page.getByRole('button',{name:'重试失败项',exact:true}).click();
 await pause.waitFor();
 assert.equal(await page.evaluate(()=>window.__projectQA.calls.filter(call=>call.args?.path?.endsWith('/acquisitions')).length),1);
 assert.ok(await page.evaluate(()=>window.__projectQA.calls.some(call=>call.args?.path?.endsWith('/retry'))));
 await page.evaluate(()=>Object.assign(window.__projectQA.task,{state:'completed',progress:{total:2,completed:2,success:2,failed:0,exists:0},result:{manifestPath:'D:/fixture/output/download_manifest.csv',failed:0}}));
 await pause.waitFor({state:'hidden'});
 assert.ok(await page.evaluate(()=>window.__projectQA.calls.some(call=>call.args?.request?.snapshot?.manifestPath?.endsWith('download_manifest.csv'))));
 record('Saved project acquisition runs through launch, progress, pause, resume, retry and manifest recording');
 await page.getByRole('radio',{name:/^远程执行器/}).click();
 await page.getByRole('button',{name:'开始下载',exact:true}).click();
 await pause.waitFor();
 const submissions=()=>page.evaluate(()=>window.__projectQA.calls.filter(call=>call.args?.path?.endsWith('/acquisitions')).map(call=>call.args.body));
 const [,p4]=await submissions();
 assert.equal(p4.execution.mode,'p4');
 assert.equal(p4.revision,'fixture-revision');
 assert.equal(await page.evaluate(()=>window.__projectQA.workspace.manifest.downloads.at(-1).acquisitionExecution),'p4');
 await page.screenshot({path:path.join(output,'project-p4-narrow.png')});
 assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
 await page.evaluate(()=>{delete window.__projectQA.task});
 await page.getByRole('button',{name:'继续下载',exact:true}).click();
 await pause.waitFor();
 const [, , restarted]=await submissions();
 assert.equal(restarted.execution.mode,'p4');
 assert.equal(restarted.taskId,p4.taskId);
 record('P4 project download queues with its saved mode and restarts from history with the same task ID and mode');
 await page.evaluate(()=>window.__projectQA.navigate('area'));
 await page.getByRole('combobox',{name:'数据源',exact:true}).click();
 await page.getByRole('option',{name:'Mapillary',exact:true}).click();
 const credential=page.getByLabel('Mapillary 访问令牌',{exact:true});
 await credential.waitFor();
 await page.getByText('已保存在系统凭据管理器',{exact:true}).waitFor();
 assert.equal(await credential.inputValue(),'');
 const verify=page.getByRole('button',{name:'检查已保存令牌',exact:true});
 const checkCalls=()=>page.evaluate(()=>window.__projectQA.calls.filter(call=>call.args?.path?.endsWith('/accessToken/check')).length);
 assert.equal(await checkCalls(),0);
 await credential.fill('offline-fixture-token');
 assert.equal(await verify.isDisabled(),true);
 await page.getByRole('button',{name:'保存令牌',exact:true}).click();
 await page.waitForFunction(()=>window.__projectQA.calls.some(({command,args})=>command==='save_mapillary_token'&&args.token==='offline-fixture-token'));
 await credential.waitFor();
 assert.equal(await credential.inputValue(),'');
 await verify.click();
 await page.getByText('正在检查已保存令牌…',{exact:true}).waitFor();
 assert.equal(await verify.isDisabled(),true);
 await page.getByText('Mapillary 已接受此令牌',{exact:true}).waitFor();
 assert.equal(await checkCalls(),1);
 await page.evaluate(()=>{window.__projectQA.credentialCheck='invalid'});
 await verify.click();
 await page.getByText('Mapillary 拒绝了此令牌。请保存新令牌。',{exact:true}).waitFor();
 await page.screenshot({path:path.join(output,'mapillary-token-check-narrow.png')});
 assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
 await page.setViewportSize({width:1280,height:820});
 await page.screenshot({path:path.join(output,'mapillary-token-check-desktop.png')});
 await page.setViewportSize({width:390,height:844});
 await page.getByRole('button',{name:'清除已保存令牌',exact:true}).click();
 const clearDialog=page.getByRole('alertdialog');await clearDialog.waitFor();assert.equal(await page.getByText('尚未保存令牌',{exact:true}).count(),0,'Clearing the saved token asks first');
 await clearDialog.getByRole('button',{name:'清除令牌',exact:true}).click();
 await page.getByText('尚未保存令牌',{exact:true}).waitFor();
 await verify.waitFor({state:'hidden'});
 assert.equal(await page.evaluate(()=>window.__projectQA.calls.some(({command})=>command==='load_mapillary_token')),false);
 record('Mapillary shows saved-token checks only on request, updates the inline status, and clears the result with the token');
 for (const [mode, execution] of [['ready','auto'],['incomplete','auto'],['ready','local'],['disabled','auto']]) {
  await page.reload();
  await page.locator('.session-empty-project').waitFor();
  await page.evaluate((fixtureMode)=>{
   const qa=window.__projectQA;
   qa.mapillaryMode=fixtureMode;
   qa.acquisitionMode=true;
   qa.select('D:/fixture/mapillary-'+fixtureMode);
   qa.navigate('download');
  },mode);
  if(mode!=='disabled') {
   const localChoice=page.getByRole('radio',{name:'只在本机下载'});
   await localChoice.waitFor();
   assert.equal(await page.getByRole('radio',{name:'自动（推荐）'}).getAttribute('aria-checked'),'true');
   if(execution==='local')await localChoice.click();
  }
  await page.locator('.session-download-form').getByRole('button',{name:'开始下载',exact:true}).click();
  if(mode==='disabled') {
   // Without its source plugin the download refuses to start and points to the plugin page.
   const notice=page.locator('#session-error-notice');
   await notice.getByText('此数据源当前不可用',{exact:false}).waitFor();
   assert(!(await notice.innerText()).includes('Error:'),'The notice shows the message without the Error: prefix');
   await page.screenshot({path:path.join(output,'download-error-notice.png')});
   assert.deepEqual(await submissions(),[]);
   assert.equal(await page.evaluate(()=>window.__projectQA.calls.some(call=>call.command==='create_session_distributed_download')),false);
   continue;
  }
  try {
   await page.waitForFunction(()=>window.__projectQA.calls.some(call=>call.args?.path?.endsWith('/acquisitions')||call.command==='create_session_distributed_download'),null,{timeout:5000});
  } catch {
   const diagnostics=await page.evaluate(()=>({
    calls:window.__projectQA.calls.map(({command,args})=>[command,args?.request?.action??args?.path]),
    errors:[...document.querySelectorAll('[role=alert],[role=dialog]')].map(item=>item.textContent),
   }));
   assert.fail(JSON.stringify({mode,...diagnostics}));
  }
  if(execution==='local') {
   const [body]=await submissions();
   assert.equal(body.execution.mode,'local');
   assert.equal(body.acquireSettings.imageSubdir,'images/mapillary');
   assert.equal(body.acquireSettings.imageSize,'2048');
   await page.evaluate(()=>{
    window.__projectQA.previewFixture=true;
    Object.assign(window.__projectQA.task.progress,{previewImagePath:'D:/fixture/first.jpg',bytesPerSecond:1048576,bytesWritten:5242880});
   });
   const preview=page.locator('.download-current-image');
   await page.waitForFunction(()=>document.querySelector('.download-current-image')?.naturalWidth>0);
   await page.getByText(/1\.00 MB\/s/).waitFor();
   assert.equal(await preview.getAttribute('alt'),'first.jpg');
   await page.evaluate(()=>{window.__projectQA.task.progress.previewImagePath='D:/fixture/intermediate.jpg'});
   await page.waitForFunction(()=>window.__projectQA.calls.filter(call=>call.args?.path?.startsWith('/v2/tasks/')).length>=3);
   assert.equal(await preview.getAttribute('alt'),'first.jpg');
   await page.evaluate(()=>{window.__projectQA.task.progress.previewImagePath='D:/fixture/latest.jpg'});
   await page.getByRole('img',{name:'latest.jpg',exact:true}).waitFor();
   assert.deepEqual(await page.evaluate(()=>window.__projectQA.calls.filter(call=>call.command==='read_preview_image').map(call=>call.args.path)),
    ['D:/fixture/first.jpg','D:/fixture/latest.jpg']);
   await page.screenshot({path:path.join(output,'mapillary-sampled-preview.png')});

   await page.getByLabel('下载任务名称',{exact:true}).fill('第二个下载');
   await page.getByRole('radio',{name:/^远程执行器/}).click();
   await page.getByRole('button',{name:'加入下载队列',exact:true}).click();
   const queued=history.getByRole('listitem').filter({hasText:'第二个下载'});
   await queued.getByText('等待下载',{exact:true}).waitFor();
   assert.equal((await submissions()).length,1);
   assert.ok(await pause.isVisible());
   await page.getByLabel('下载任务名称',{exact:true}).fill('移除的下载');
   await page.getByRole('button',{name:'加入下载队列',exact:true}).click();
   const removed=history.getByRole('listitem').filter({hasText:'移除的下载'});
   await removed.getByRole('button',{name:'移出队列',exact:true}).click();
   await removed.getByText('已准备',{exact:true}).waitFor();

   await page.evaluate(()=>{window.__projectQA.task.state='completed'});
   await page.waitForFunction(()=>window.__projectQA.calls.filter(call=>call.args?.path?.endsWith('/acquisitions')).length===2);
   const [,next]=await submissions();
   assert.equal(next.execution.mode,'p4');
   assert.equal(next.revision,'fixture-revision');
   assert.match(next.output.directory,/第二个下载$/);
   assert.ok(await page.evaluate(()=>window.__projectQA.calls.some(call=>call.args?.request?.state==='completed')));
   record('Mapillary samples the latest saved image and advances the persisted project queue in order');
  } else {
   assert.deepEqual(await submissions(),[]);
   const preparation=await page.evaluate(()=>window.__projectQA.calls.find(call=>call.args?.request?.action==='session_prepare_download')?.args.request);
   assert.equal(preparation.mode,'distributed');
   const distributed=await page.evaluate(()=>window.__projectQA.calls.find(call=>call.command==='create_session_distributed_download').args);
   assert.equal(distributed.config.mapillary.imageSubdir,'images/mapillary');
   assert.equal(distributed.config.mapillary.imageSize,'2048');
   await page.evaluate(()=>{window.__projectQA.previewFixture=true});
   await page.getByRole('img',{name:'distributed.jpg',exact:true}).waitFor();
   await page.getByText(/1\.00 MB\/s/).waitFor();
  }
  // Every new desktop download checks the source plugin before choosing an engine.
  assert.equal(await page.evaluate(()=>window.__projectQA.calls.some(call=>call.args?.path==='/v2/sources')),true);
 }
 record('Mapillary defaults to the controller queue with LAN closed, offers local acquisition explicitly, and requires its source plugin');
 assert.deepEqual(errors,[]);
 writeFileSync(path.join(output,'result.json'),JSON.stringify({checks,errors},null,2));
}finally{if(browser)await browser.close();await new Promise(resolve=>server.close(resolve));server.closeAllConnections();}
