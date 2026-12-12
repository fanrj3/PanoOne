// Actual consumer components; only operations discovery IPC is a fixture.
import assert from "node:assert/strict";
import {existsSync,mkdirSync,writeFileSync} from "node:fs";
import path from "node:path";
import {chromium} from "playwright-core";
import {createServer} from "vite";
const artifacts=path.resolve(".integration/select-business");mkdirSync(artifacts,{recursive:true});
writeFileSync('.integration/select-business.html','<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/.integration/select-business.tsx"></script></body></html>');
writeFileSync('.integration/select-business.tsx',`import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {AppThemeProvider} from '../src/components/AppThemeProvider';import {QuickWorkspace} from '../src/views/QuickWorkspace';import {SessionImportRegion} from '../src/views/SessionImportRegion';import {GsvCollectionControls} from '../src/views/GsvCollectionControls';import {MapillarySourceSettings} from '../src/views/MapillarySourceSettings';import {defaultConfig} from '../src/lib/appStorage';import {DEFAULT_GSV_COLLECTION_SETTINGS} from '../src/models/metadataSession';import '../src/styles.css';
const text=(zh,en)=>en, noop=()=>{};
function Fixture(){const[config,setConfig]=useState(defaultConfig),[panel,setPanel]=useState({provider:'google',paths:[],parentDir:'',name:'test',columns:['value:','none','影像 列'],map:{}}),[settings,setSettings]=useState(DEFAULT_GSV_COLLECTION_SETTINGS),[distance,setDistance]=useState(100),[history,setHistory]=useState(true),[outdoor,setOutdoor]=useState(true);window.__selectState={panel,settings,config};return <AppThemeProvider><main style={{padding:16,height:'100vh',overflow:'auto'}}><section data-testid="quick"><QuickWorkspace activeView="metadata" language="en" config={config} onSetConfig={setConfig} serviceUrl="http://127.0.0.1:1" onBeforeFetch={async()=>{}} onShowError={noop} onNavigate={noop} downloadViewProps={null}/></section><section data-testid="import" className="session-workspace"><SessionImportRegion importPanel={panel} setImportPanel={setPanel} busy={false} execute={async fn=>{await fn();return true}} applyInputImport={async()=>{}} text={text}/></section><section data-testid="gsv" className="session-workspace"><GsvCollectionControls text={text} settings={settings} setSettings={setSettings} distance={distance} setDistance={setDistance} includeHistory={history} setIncludeHistory={setHistory} outdoorOnly={outdoor} setOutdoorOnly={setOutdoor}/></section><section data-testid="mapillary"><MapillarySourceSettings config={config} onSetConfig={setConfig} language="en"/></section></main></AppThemeProvider>}createRoot(document.getElementById('root')).render(<Fixture/>);`);
const server=await createServer({server:{host:'127.0.0.1',port:1427,strictPort:true,watch:{ignored:['**/src-tauri/**','**/.integration/**']}}});await server.listen();
const executablePath=process.env.PANOON_BROWSER_PATH||['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const browser=await chromium.launch({executablePath,headless:true});const context=await browser.newContext({viewport:{width:900,height:900},reducedMotion:'reduce'});context.setDefaultNavigationTimeout(120000);
const page=await context.newPage(),errors=[],results=[];page.on('pageerror',e=>errors.push(e.message));
await page.route('**/src/lib/invoke.ts*',route=>route.fulfill({contentType:'application/javascript',body:`export const isTauri=()=>true;export async function invoke(command,args){if(command==='metadata_request'&&args.request.action==='operations')return {operations:[{name:'sample',labels:['采样','Sample','Sample','Sample'],defaults:{name:'sample'},fields:[]}]};throw new Error('Unexpected fixture IPC '+command);}`}));
async function pick(trigger,label){await trigger.click();await page.getByRole('option',{name:label,exact:true}).click();}
try{
 await page.goto('http://127.0.0.1:1427/.integration/select-business.html');
 const action=page.getByTestId('quick').getByRole('combobox',{name:'Processing operation',exact:true});
 for(let count=1;count<=2;count++){await pick(action,'Sample');assert.equal(await page.locator('.quick-step').count(),count);assert.match(await action.textContent(),/Add a processing step/);assert(await action.evaluate(el=>document.activeElement===el));}
 results.push('same operation can be added twice and retains placeholder/focus');
 const column=page.getByTestId('import').getByRole('combobox',{name:'Image ID *',exact:true});
 for(const raw of ['value:','none','影像 列']){await pick(column,raw);assert.equal(await page.evaluate(()=>window.__selectState.panel.map.id),raw);}
 await pick(column,'—');assert.equal(await page.evaluate(()=>window.__selectState.panel.map.id),'');results.push('arbitrary column names round-trip and mapping clears');
 const mode=page.getByTestId('gsv').getByRole('combobox',{name:'Collection mode',exact:true});await pick(mode,'Sample point collection');
 const radius=page.getByTestId('gsv').getByRole('combobox',{name:'Search radius',exact:true});await pick(radius,/^0\.5 ×/);assert.equal(await page.evaluate(()=>window.__selectState.settings.radiusMultiplier),.5);results.push('numeric selection writes a number to the business model');
 assert.deepEqual(errors,[]);await page.screenshot({path:path.join(artifacts,'consumers.png'),fullPage:true});writeFileSync(path.join(artifacts,'report.json'),JSON.stringify({results,errors},null,2));console.log(JSON.stringify({results,errors}));
}finally{await browser.close();await server.close();}
