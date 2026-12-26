// Actual SessionMap and Leaflet. Location APIs are audited and tiles are deterministic.
// Map instances are observed by a fixture-side Leaflet factory wrapper, with no product hook.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const root = process.cwd();
const output = path.join(root, ".integration", "session-map-interaction");
const verifyOnly = process.argv.includes("--verify-only");
const mapSource = readFileSync(path.join(root,"src/views/SessionMap.tsx"),"utf8");
assert(!/geolocation|currentMapLocation|locationRequest|locationStatus|locateOnStart/.test(mapSource),"The automatic-location feature is removed from the map source, including its status UI");
assert.match(readFileSync(path.join(root,"src/views/SessionAreaRegion.tsx"),"utf8"),/<SessionMap rememberView=\{false\}/,"Fresh acquisition maps explicitly disable saved-view restoration");
if (!verifyOnly) {
  mkdirSync(output, {recursive:true});
  writeFileSync(path.join(output,"fixture.html"), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><title>Session map interaction QA</title></head><body><div id="root"></div><script type="module" src="/.integration/session-map-interaction/fixture.tsx"></script></body></html>`);
  writeFileSync(path.join(output,"fixture.tsx"), `import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import L from "leaflet";
import {SessionMap} from "../../src/views/SessionMap";
import {AppThemeProvider} from "../../src/components/AppThemeProvider";
import "../../src/styles.css";
import "../../src/views/SessionWorkspace.css";
const state=(window as any).__mapFixture={maps:[],changes:[],renderedProps:null};
const originalMap=L.map;
(L as any).map=(...args:any[])=>{const instance=(originalMap as any)(...args);state.maps.push(instance);return instance;};
const text=(_zh:string,en:string)=>en;
function Fixture(){
 const [props,setProps]=useState({regionGeometry:null,points:[],active:true,editable:false,mode:null,rememberView:false,...(window as any).__initialMapProps});
 const [generation,setGeneration]=useState(0);(window as any).__remountMap=()=>{(window as any).__expectedMapInstances++;setGeneration(current=>current+1);};
 state.renderedProps=props;(window as any).__setMapProps=(next:any)=>setProps(current=>({...current,...next}));
 return <AppThemeProvider><main data-fixture-scroll style={{padding:24,maxWidth:900,margin:"0 auto",height:"100vh",overflow:"auto"}}>
 <button data-fixture-before>Before map</button><section data-fixture-map-region hidden={!props.active} style={{marginTop:16}}>
 <SessionMap key={generation} {...props} text={text} onChange={geometry=>{state.changes.push(geometry);setProps(current=>({...current,regionGeometry:geometry}));}}/>
 </section><button data-fixture-after style={{marginTop:16}}>After map</button><div aria-hidden="true" style={{height:1200}}/>
 </main></AppThemeProvider>;
}
const content=<Fixture/>;
createRoot(document.getElementById("root")!).render((window as any).__strictMapFixture?<React.StrictMode>{content}</React.StrictMode>:content);`);
}

const executablePath = process.env.PANOON_BROWSER_PATH || [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
assert(executablePath,"An installed Chrome or Edge is required; this test does not download a browser");
const errors=[], unexpectedRequests=[], failedRequests=[], results=[], evidence=[];
const blankTile=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1EAAAAASUVORK5CYII=","base64");
const viewKey="panoon.session-map.view.v1";
const newYork=[40.7128,-74.006,12];
const regionGeometry={type:"Polygon",coordinates:[[[-0.16,51.48],[-0.10,51.48],[-0.10,51.54],[-0.16,51.54],[-0.16,51.48]]]};
const points=[[-33.86,151.20],[-33.88,151.23]];
const shape={shapePath:"/fixture/tokyo.geojson",sha256:"fixture",bbox:[139.70,35.65,139.78,35.73],featureCount:1,vertexCount:5,geometry:{type:"FeatureCollection",features:[{type:"Feature",properties:{},geometry:{type:"Polygon",coordinates:[[[139.70,35.65],[139.78,35.65],[139.78,35.73],[139.70,35.73],[139.70,35.65]]]}}]}};
const scenarios=[
  {name:"region",props:{regionGeometry},bounds:[[-0.16,51.48],[-0.10,51.54]]},
  {name:"points",props:{points},bounds:[[151.20,-33.88],[151.23,-33.86]]},
  {name:"shape",props:{shape},bounds:[[139.70,35.65],[139.78,35.73]]},
];
const server=process.env.PANOON_UI_URL ? null : await createServer({
  cacheDir:path.join(output,"vite-cache"),logLevel:"error",
  optimizeDeps:{entries:[".integration/session-map-interaction/fixture.html"]},
  server:{host:"127.0.0.1",port:0,strictPort:false,hmr:false,watch:{ignored:["**/.integration/**","**/src-tauri/**","**/build/**"]}},
});
let browser,currentPage,currentContext,currentScenario="initializing";
const snapshot=page=>page.evaluate(()=>{
  const map=window.__mapFixture.maps.at(-1),element=map.getContainer(),center=map.getCenter();
  const style=getComputedStyle(element);
  return {center:[center.lat,center.lng],zoom:map.getZoom(),wheel:map.scrollWheelZoom.enabled(),focused:element.dataset.focused,
    activeElement:{tag:document.activeElement?.tagName,role:document.activeElement?.getAttribute("role"),label:document.activeElement?.getAttribute("aria-label")},changes:window.__mapFixture.changes.length,locationAudit:window.__locationAudit,
    viewSaved:localStorage.getItem("panoon.session-map.view.v1"),outline:style.outline,outlineStyle:style.outlineStyle,outlineWidth:style.outlineWidth,boxShadow:style.boxShadow,
    bounds:map.getBounds().toBBoxString(),pageScroll:document.querySelector("[data-fixture-scroll]").scrollTop,props:window.__mapFixture.renderedProps};
});
function assertView(view,expected,message){
  assert(Math.abs(view.center[0]-expected[0])<0.002 && Math.abs(view.center[1]-expected[1])<0.002 && view.zoom===expected[2],`${message}: ${JSON.stringify(view)}`);
}
async function waitForMap(page){
  await page.waitForFunction(()=>window.__mapFixture?.maps.length===window.__expectedMapInstances && window.__mapFixture.maps.at(-1)._loaded);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
}
async function settleMap(page){
  await page.evaluate(()=>{window.__mapFixture.settleProbe=null;});
  await page.waitForFunction(()=>{
    const fixture=window.__mapFixture,map=fixture?.maps.at(-1);
    if(!map)return false;
    const center=map.getCenter(),key=[center.lat,center.lng,map.getZoom()].join(":"),now=performance.now();
    if(fixture.settleProbe?.key!==key)fixture.settleProbe={key,since:now};
    return now-fixture.settleProbe.since>=120&&!map._animatingZoom&&!map._panAnim?._inProgress;
  },null,{polling:"raf"});
}
async function openScenario(name,{props={},savedView=null,supported=true,strict=false}={}){
  if(currentPage&&!currentPage.isClosed())await assertNoLocation(currentPage);
  await currentContext?.close();
  currentScenario=name;
  const context=currentContext=await browser.newContext({viewport:{width:1080,height:820},reducedMotion:"reduce"});
  const page=currentPage=await context.newPage();
  page.on("pageerror",error=>errors.push({scenario:name,type:"pageerror",message:error.message}));
  page.on("console",message=>{if(message.type()==="error")errors.push({scenario:name,type:"console",message:message.text()});});
  page.on("requestfailed",request=>failedRequests.push({scenario:name,url:request.url(),error:request.failure()?.errorText}));
  await context.route("**/*",route=>{
    const url=new URL(route.request().url());
    if(url.hostname==="tile.openstreetmap.org")return route.fulfill({contentType:"image/png",body:blankTile});
    if(url.hostname==="127.0.0.1"||url.protocol==="data:")return route.continue();
    unexpectedRequests.push({scenario:name,url:url.href});
    return route.abort("blockedbyclient");
  });
  await context.addInitScript(({props,savedView,supported,viewKey,strict})=>{
    window.__initialMapProps=props;
    window.__strictMapFixture=strict;
    window.__expectedMapInstances=strict?2:1;
    localStorage.removeItem(viewKey);
    if(savedView)localStorage.setItem(viewKey,JSON.stringify(savedView));
    const audit=window.__locationAudit={apiReads:0,currentPositionRequests:0,watchPositionRequests:0,permissionQueries:[]};
    const locationApi={getCurrentPosition(){audit.currentPositionRequests++;throw new Error("Automatic location is forbidden");},watchPosition(){audit.watchPositionRequests++;throw new Error("Location tracking is forbidden");}};
    Object.defineProperty(navigator,"geolocation",{configurable:true,get(){audit.apiReads++;return supported?locationApi:undefined;}});
    const permissionQuery=navigator.permissions.query.bind(navigator.permissions);
    window.__readLocationPermission=()=>permissionQuery({name:"geolocation"}).then(result=>result.state);
    navigator.permissions.query=descriptor=>{audit.permissionQueries.push(descriptor.name);return permissionQuery(descriptor);};
  },{props,savedView,supported,viewKey,strict});
  const address=server?.httpServer?.address();
  const origin=process.env.PANOON_UI_URL || `http://127.0.0.1:${address.port}`;
  await page.goto(`${origin}/.integration/session-map-interaction/fixture.html`,{waitUntil:"domcontentloaded"});
  await waitForMap(page);
  return page;
}
async function assertNoLocation(page){
  assert.deepEqual(await page.evaluate(()=>window.__locationAudit),{apiReads:0,currentPositionRequests:0,watchPositionRequests:0,permissionQueries:[]},"The map never reads location APIs or requests location/permission, including after interactions and activation");
  assert.equal(await page.evaluate(()=>window.__readLocationPermission()),"prompt","The browser location permission remains unrequested");
  assert.equal(await page.locator(".session-map-location").count(),0,"Removed automatic-location status UI is not rendered");
}
async function assertExtent(page,bounds,label){
  assert.equal(await page.evaluate(bounds=>{
    const map=window.__mapFixture.maps.at(-1),view=map.getBounds();
    return bounds.every(([lng,lat])=>view.contains([lat,lng]));
  },bounds),true,`${label} geometry is inside the fitted map bounds`);
  const view=await snapshot(page);
  assert(view.zoom>2,`${label} fits the actual extent instead of the old world overview`);
  return view;
}
try{
  await server?.listen();
  browser=await chromium.launch({executablePath,headless:true});
  let page=await openScenario("empty-acquisition-map");
  assertView(await snapshot(page),newYork,"An empty acquisition map starts in New York at city zoom");
  assert.equal(await page.evaluate(()=>window.__mapFixture.changes.length),0,"The initial city view does not create a collection region");
  await assertNoLocation(page);
  evidence.push({scenario:currentScenario,view:await snapshot(page)});
  results.push("empty acquisition maps open at New York, zoom 12, without drawing or touching location and permission APIs");

  for(const savedView of [[35,100,4],[47.6062,-122.3321,18]]){
    page=await openScenario("old-saved-view-is-ignored",{savedView});
    assertView(await snapshot(page),newYork,"Old saved coordinates cannot replace the acquisition map's New York initial view");
    assert.equal(await page.evaluate(()=>localStorage.getItem("panoon.session-map.view.v1")),JSON.stringify(savedView),"Opening a fresh acquisition map leaves the saved result view untouched");
    evidence.push({scenario:currentScenario,savedView,view:await snapshot(page)});
  }
  results.push("fresh acquisition maps ignore old stored coordinates and do not overwrite the result map's saved view");

  page=await openScenario("location-api-unavailable",{supported:false});
  assertView(await snapshot(page),newYork,"New York requires no location-provider support");
  await assertNoLocation(page);
  results.push("a browser without a location API still opens New York with no location status or recovery delay");

  page=await openScenario("strict-effect-replay",{strict:true,savedView:[35,100,4]});
  assertView(await snapshot(page),newYork,"React effect replay keeps the fresh map in New York");
  assert.equal(await page.locator(".leaflet-container").count(),1,"StrictMode effect replay leaves one live Leaflet container");
  await assertNoLocation(page);
  evidence.push({scenario:currentScenario,view:await snapshot(page)});
  results.push("React StrictMode setup-cleanup replay preserves New York with one live map and no location or permission requests");

  page=await openScenario("inactive-acquisition-map",{props:{active:false},savedView:[35,100,4]});
  assertView(await snapshot(page),newYork,"A hidden fresh map is initialized to New York");
  assert.equal((await snapshot(page)).wheel,false);
  await page.evaluate(()=>window.__setMapProps({active:true}));
  await settleMap(page);
  assertView(await snapshot(page),newYork,"First activation preserves New York");
  for(const active of [false,true]){
    await page.evaluate(active=>window.__setMapProps({active}),active);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  }
  await settleMap(page);
  assertView(await snapshot(page),newYork,"Repeated activation does not reset or relocate the empty map");
  await assertNoLocation(page);
  evidence.push({scenario:currentScenario,view:await snapshot(page)});
  results.push("initially hidden maps and repeated activation preserve New York without wheel capture or location requests");

  page=await openScenario("saved-result-view",{props:{rememberView:true},savedView:[48.8566,2.3522,9]});
  assertView(await snapshot(page),[48.8566,2.3522,9],"A result map retains its saved view");
  await page.getByRole("button",{name:"Zoom in",exact:true}).click();
  await page.waitForFunction(()=>window.__mapFixture.maps.at(-1).getZoom()===10);
  await settleMap(page);
  assert.equal(JSON.parse((await snapshot(page)).viewSaved)[2],10,"Result map movement continues to save its view");
  await page.evaluate(()=>window.__remountMap());await waitForMap(page);
  assertView(await snapshot(page),[48.8566,2.3522,10],"A new result map restores the updated saved view");
  evidence.push({scenario:currentScenario,view:await snapshot(page)});
  results.push("result maps restore their saved view, save later changes and restore those changes on remount without requesting location");

  for(const scenario of scenarios){
    for(const rememberView of [false,true]){
      page=await openScenario(`initial-${scenario.name}-${rememberView?"result":"acquisition"}`,{props:{...scenario.props,rememberView},savedView:[35,100,4]});
      const view=await assertExtent(page,scenario.bounds,scenario.name);
      evidence.push({scenario:currentScenario,view});
    }
  }
  results.push("existing region, result points and imported shape each fit their actual extent ahead of New York and restored coordinates");

  for(const scenario of scenarios){
    page=await openScenario(`loaded-${scenario.name}`);
    assertView(await snapshot(page),newYork,"An empty map starts in New York before its data arrives");
    await page.evaluate(props=>window.__setMapProps(props),scenario.props);
    await settleMap(page);
    evidence.push({scenario:currentScenario,view:await assertExtent(page,scenario.bounds,scenario.name)});
  }
  results.push("region, points and imported shape arriving after mount each replace the empty New York view with their own fitted extent");

  page=await openScenario("manual-pan-and-new-acquisition",{savedView:[48.8566,2.3522,9]});
  const mapElement=page.getByRole("region",{name:"Metadata area map",exact:true});
  const rect=await mapElement.boundingBox();
  await page.mouse.move(rect.x+rect.width*.45,rect.y+rect.height*.5);
  await page.mouse.down();
  await page.mouse.move(rect.x+rect.width*.65,rect.y+rect.height*.6,{steps:12});
  await page.mouse.up();
  await settleMap(page);
  const panned=await snapshot(page);
  evidence.push({scenario:currentScenario,phase:"manual-pan",view:panned});
  assert(Math.abs(panned.center[1]-newYork[1])>0.01,"A real pointer drag moves the map from its initial New York view");
  assert.equal(panned.focused,"true");
  assert.equal(panned.wheel,true);
  assert(panned.boxShadow!=="none"||(panned.outlineStyle!=="none"&&parseFloat(panned.outlineWidth)>0),"The visible focus ring survives Leaflet's inline outline suppression during a real pointer drag");
  if(!verifyOnly)await page.screenshot({path:path.join(output,"map-drag-focused.png"),animations:"disabled"});
  for(const active of [false,true]){
    await page.evaluate(active=>window.__setMapProps({active}),active);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  }
  await settleMap(page);
  assertView(await snapshot(page),[...panned.center,panned.zoom],"Hiding and reopening a mounted map preserves the user's manual pan");
  assert.equal((await snapshot(page)).viewSaved,JSON.stringify([48.8566,2.3522,9]),"Collection-map panning does not overwrite the saved result view");
  await page.evaluate(()=>window.__remountMap());await waitForMap(page);
  assertView(await snapshot(page),newYork,"A newly mounted empty acquisition map returns to New York after an earlier map was panned");
  evidence.push({scenario:currentScenario,remounted:await snapshot(page)});
  results.push("real pointer panning keeps focus and its chosen view across hide/show, leaves stored result coordinates untouched and resets only a new acquisition map to New York");

  page=await openScenario("manual-zoom");
  const zoomBefore=(await snapshot(page)).zoom;
  await page.getByRole("button",{name:"Zoom in",exact:true}).click();
  await page.waitForFunction(zoom=>window.__mapFixture.maps.at(-1).getZoom()>zoom,zoomBefore);
  await settleMap(page);
  const zoomed=await snapshot(page);
  assert.equal(zoomed.zoom,zoomBefore+1,"The Leaflet zoom control retains its ordinary city-zoom increment");
  evidence.push({scenario:currentScenario,view:zoomed});
  results.push("the official Leaflet zoom control changes the initial city zoom normally without changing collection geometry");

  const keyboardViews=[];
  for(const key of ["ArrowRight","+"]){
    page=await openScenario(`keyboard-${key}`);
    const keyboardMap=page.getByRole("region",{name:"Metadata area map",exact:true});
    await keyboardMap.focus();
    const before=await snapshot(page);
    await page.keyboard.press(key);
    await page.waitForFunction(({key,center,zoom})=>{
      const map=window.__mapFixture.maps.at(-1),current=map.getCenter();
      return key==="ArrowRight"?Math.abs(current.lng-center[1])>0.001:map.getZoom()>zoom;
    },{key,center:before.center,zoom:before.zoom});
    await settleMap(page);
    const manuallyChosen=await snapshot(page);
    assert.equal(manuallyChosen.wheel,true,"Keyboard map focus continues to enable scroll-wheel zoom");
    keyboardViews.push({key,before,manuallyChosen});
  }
  evidence.push({scenario:"keyboard-view-priority",views:keyboardViews});
  results.push("keyboard arrow panning and plus-key zoom both retain normal Leaflet behavior and focused map interaction");

  page=await openScenario("polygon-first-vertex",{props:{editable:true,mode:"polygon"}});
  const polygonMap=page.getByRole("region",{name:"Metadata area map",exact:true});
  await polygonMap.click({position:{x:200,y:200}});
  const vertexView=await snapshot(page);
  const draftVertices=await page.evaluate(()=>{
    const map=window.__mapFixture.maps.at(-1),vertices=[];
    map.eachLayer(layer=>{if(layer.options?.dashArray==="5,5"&&typeof layer.getLatLngs==="function")vertices.push(layer.getLatLngs().map(point=>[point.lat,point.lng]));});
    return vertices;
  });
  assert.equal(draftVertices.length,1,"A real polygon click creates its draft preview layer");
  assert.equal(draftVertices[0].length,1,"The scenario has selected exactly one polygon vertex");
  assert.equal(await page.evaluate(()=>window.__mapFixture.changes.length),0,"An unfinished polygon is not prematurely published");
  assertView(await snapshot(page),[...vertexView.center,vertexView.zoom],"Selecting a polygon vertex preserves the map's view");
  assert.equal(await page.getByRole("button",{name:"Finish polygon",exact:true}).isDisabled(),true,"An unfinished polygon cannot be completed before three vertices");
  evidence.push({scenario:currentScenario,vertexView,draftVertices});
  results.push("selecting the first polygon vertex preserves the draft preview and map view without publishing incomplete geometry");

  page=await openScenario("map-focus-wheel-and-page-scroll");
  const region=page.getByRole("region",{name:"Metadata area map",exact:true});
  assert.equal(await region.getAttribute("tabindex"),"0","The map is explicitly keyboard focusable");
  assert.equal(await region.getAttribute("data-focused"),"false");
  const descriptions=await region.evaluate(element=>(element.getAttribute("aria-describedby")||"").split(/\s+/).filter(Boolean).map(id=>document.getElementById(id)?.textContent));
  assert(descriptions.length>0&&descriptions.every(Boolean),"The map references existing interaction guidance");
  assert(descriptions.some(text=>text.includes("Click the map to use the scroll wheel to zoom. Click outside to scroll the page.")));
  assert.equal((await snapshot(page)).wheel,false);
  let bounds=await region.boundingBox();
  await page.mouse.move(bounds.x+bounds.width*.5,bounds.y+bounds.height*.5);
  const unfocusedZoom=(await snapshot(page)).zoom;
  await page.mouse.wheel(0,200);
  await page.waitForFunction(()=>document.querySelector("[data-fixture-scroll]").scrollTop>0);
  assert.equal((await snapshot(page)).zoom,unfocusedZoom,"An unfocused map leaves wheel zoom off while the page scrolls");
  await page.evaluate(()=>{document.querySelector("[data-fixture-scroll]").scrollTop=0;});
  await page.waitForFunction(()=>document.querySelector("[data-fixture-scroll]").scrollTop===0);
  bounds=await region.boundingBox();
  await page.mouse.click(bounds.x+bounds.width*.5,bounds.y+bounds.height*.5);
  await page.waitForFunction(()=>document.querySelector(".session-map").dataset.focused==="true");
  const focused=await snapshot(page);
  assert.equal(focused.wheel,true,"Pointer focus activates map wheel zoom");
  assert.equal(await region.evaluate(element=>element===document.activeElement),true,"Pointer interaction gives the map a real DOM focus");
  assert(focused.boxShadow!=="none"||(focused.outlineStyle!=="none"&&parseFloat(focused.outlineWidth)>0),`Focused map has a visible focus ring: ${JSON.stringify(focused)}`);
  assert(await region.evaluate(element=>(element.getAttribute("aria-describedby")||"").split(/\s+/).some(id=>document.getElementById(id)?.textContent?.includes("The map is focused. Scroll to zoom. Click outside or press Escape to scroll the page."))));
  await page.mouse.wheel(0,-200);
  await page.waitForFunction(zoom=>window.__mapFixture.maps.at(-1).getZoom()>zoom,focused.zoom);
  await settleMap(page);
  assert.equal(await page.evaluate(()=>document.querySelector("[data-fixture-scroll]").scrollTop),0,"A focused map consumes the wheel without scrolling its page");
  await page.locator("[data-fixture-before]").click();
  await page.waitForFunction(()=>document.querySelector(".session-map").dataset.focused==="false");
  assert.equal((await snapshot(page)).wheel,false,"Clicking outside releases wheel capture");
  evidence.push({scenario:currentScenario,unfocusedZoom,focused,afterOutside:await snapshot(page)});
  if(!verifyOnly)await page.screenshot({path:path.join(output,"map-unfocused.png"),animations:"disabled"});
  results.push("unfocused maps allow page scrolling; pointer focus enables wheel zoom and a visible ring, updates linked guidance, and outside pointer interaction releases capture");

  await region.focus();
  await page.waitForFunction(()=>document.querySelector(".session-map").dataset.focused==="true");
  await page.locator("[data-fixture-after]").focus();
  await page.waitForFunction(()=>document.querySelector(".session-map").dataset.focused==="false");
  assert.equal((await snapshot(page)).wheel,false,"Focus moving outside the map releases wheel zoom without a pointer");
  await page.getByRole("button",{name:"Zoom in",exact:true}).focus();
  await page.waitForFunction(()=>document.querySelector(".session-map").dataset.focused==="true");
  await page.keyboard.press("Escape");
  await page.waitForFunction(()=>document.querySelector(".session-map").dataset.focused==="false");
  assert.equal((await snapshot(page)).wheel,false);
  assert.equal(await region.evaluate(element=>element.contains(document.activeElement)),false,"Escape also blurs a focused map control so it cannot reactivate focus immediately");
  results.push("keyboard focusout and Escape from a Leaflet control both release wheel capture; Escape removes focus from the map subtree");

  page=await openScenario("keyboard-focus-preserves-drawing",{props:{editable:true,mode:"polygon"}});
  const drawingMap=page.getByRole("region",{name:"Metadata area map",exact:true});
  const finish=page.getByRole("button",{name:"Finish polygon",exact:true});
  assert.equal(await finish.isDisabled(),true);
  await page.locator("[data-fixture-before]").focus();
  let mapReached=false;
  for(let index=0;index<12;index++){
    await page.keyboard.press("Tab");
    if(await drawingMap.evaluate(element=>element===document.activeElement)){mapReached=true;break;}
  }
  assert.equal(mapReached,true,"The map itself is reachable through the ordinary Tab sequence");
  assert.equal((await snapshot(page)).wheel,true);
  assert.equal(await drawingMap.getAttribute("data-focused"),"true");
  assert.equal(await finish.isDisabled(),true,"Keyboard focus does not add polygon vertices");
  assert.equal(await page.evaluate(()=>window.__mapFixture.changes.length),0,"Keyboard focus does not change the study geometry");
  if(!verifyOnly)await page.screenshot({path:path.join(output,"map-keyboard-focused.png"),animations:"disabled"});
  await page.keyboard.press("Escape");
  await page.waitForFunction(()=>document.querySelector(".session-map").dataset.focused==="false");
  assert.equal(await finish.isVisible(),true,"Escape releases map focus without cancelling the current drawing mode");
  assert.equal(await finish.isDisabled(),true);
  assert.equal(await page.evaluate(()=>window.__mapFixture.changes.length),0);
  await drawingMap.focus();
  await page.evaluate(()=>window.__setMapProps({active:false}));
  await page.waitForFunction(()=>document.querySelector(".session-map").dataset.focused==="false");
  assert.equal((await snapshot(page)).wheel,false,"Hiding an active keyboard-focused map releases wheel capture");
  results.push("Tab focus enables map interaction without adding vertices or changing drawing mode; Escape and hiding the map release focus without geometry edits");

  await assertNoLocation(page);
  assert.deepEqual(errors,[],"The real map emits no page or console errors");
  assert.deepEqual(unexpectedRequests,[],"Only local assets and stubbed tile requests are made");
  const expectedTileAborts=failedRequests.filter(request=>request.url.startsWith("https://tile.openstreetmap.org/")&&request.error==="net::ERR_ABORTED");
  const unexpectedFailures=failedRequests.filter(request=>!expectedTileAborts.includes(request));
  assert.deepEqual(unexpectedFailures,[],"Only obsolete stubbed Leaflet tile requests may be aborted during movement or teardown");
  const report={contract:"session-map-interaction-browser-v2",passed:results.length,results,evidence,errors,unexpectedRequests,failedRequests,expectedTileAborts,unexpectedFailures,
    limits:["Real SessionMap and Leaflet run in Chromium; browser location API access and permission queries are audited and remote tiles are stubbed.","Native WebView2, real remote tiles and collection operations are not exercised. No browser location permission is granted or requested."]};
  if(!verifyOnly)writeFileSync(path.join(output,"report.json"),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report));
}catch(error){
  const diagnostics={scenario:currentScenario,error:String(error),completed:results,evidence,errors,unexpectedRequests,failedRequests,
    map:await currentPage?.evaluate(()=>{
      const state=window.__mapFixture,map=state?.maps.at(-1);
      return {html:document.querySelector(".session-map")?.outerHTML,center:map?map.getCenter():null,zoom:map?.getZoom(),locationAudit:window.__locationAudit,props:state?.renderedProps};
    }).catch(()=>"unavailable")};
  if(!verifyOnly){writeFileSync(path.join(output,"failure.json"),JSON.stringify(diagnostics,null,2));await currentPage?.screenshot({path:path.join(output,"failure.png"),timeout:5000}).catch(()=>{});}
  console.error(JSON.stringify(diagnostics,null,2));throw error;
}finally{await currentContext?.close();await browser?.close();await server?.close();}
