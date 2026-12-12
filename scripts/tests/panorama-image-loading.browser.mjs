// Real PanoramaViewer and Three.js. The unavailable local asset protocol is
// reproduced; only native projection/image IPC and deterministic image data are fixtures.
import assert from "node:assert/strict";
import {existsSync,mkdirSync,writeFileSync} from "node:fs";
import path from "node:path";
import {chromium} from "playwright-core";
import {createServer} from "vite";

const root=process.cwd(),output=path.join(root,".integration","panorama-image-loading");
mkdirSync(output,{recursive:true});
writeFileSync(path.join(output,"fixture.html"),`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><title>Panorama image loading QA</title></head><body><div id="root"></div><script type="module" src="/.integration/panorama-image-loading/fixture.tsx"></script></body></html>`);
writeFileSync(path.join(output,"fixture.tsx"),String.raw`import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {PanoramaViewer} from "../../src/views/PanoramaViewer";
import {AppThemeProvider} from "../../src/components/AppThemeProvider";
import {getI18nResource} from "../../src/i18n";
import "../../src/styles.css";
const params=new URLSearchParams(location.search);
function picture(width:number,height:number,color:string){const canvas=document.createElement("canvas");canvas.width=width;canvas.height=height;const ctx=canvas.getContext("2d")!;ctx.fillStyle=color;ctx.fillRect(0,0,width,height);ctx.fillStyle="#f5cb6c";ctx.fillRect(0,0,width/2,height);return canvas.toDataURL("image/png");}
const fixture=(window as any).__viewerFixture={calls:[],reads:[],reveals:[],pending:[],native:!params.has("web"),projection:params.get("projection")||"panorama",readMode:params.get("readMode")||"success",readError:params.has("limit")?"Preview image is too large (maximum 25 MiB).":"Fixture image cannot be read",holdRead:false,data:picture(Number(params.get("width")||1024),Number(params.get("height")||512),"#327bbd"),otherData:picture(800,400,"#d53c6b")};
const labels={...getI18nResource("en").panoramaViewer,close:"Close",retry:"Retry",openFolder:"Open folder"};
function Fixture(){const[target,setTarget]=useState({path:"D:\\研究数据\\全景影像 #1.jpg",src:params.has("direct")?fixture.data:"http://asset.localhost/D%3A%5C%E7%A0%94%E7%A9%B6%E6%95%B0%E6%8D%AE%5Cpanorama.jpg"});
(window as any).__setViewerTarget=setTarget;return <AppThemeProvider><PanoramaViewer {...target} labels={labels} onClose={()=>{}}/></AppThemeProvider>;}
createRoot(document.getElementById("root")!).render(<Fixture/>);`);
const executablePath=process.env.PANOON_BROWSER_PATH||["C:/Program Files/Google/Chrome/Application/chrome.exe","C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
assert(executablePath,"An installed Chrome or Edge is required");
const server=await createServer({cacheDir:path.join(output,"vite-cache"),logLevel:"error",optimizeDeps:{entries:[".integration/panorama-image-loading/fixture.html"]},server:{host:"127.0.0.1",port:0,strictPort:false,hmr:false,watch:{ignored:["**/.integration/**","**/src-tauri/**","**/build/**"]}}});
let browser,page,context,scenario="initializing";
const errors=[],results=[],evidence=[],assetRequests=[];
async function open(name,query=""){
  await context?.close();scenario=name;
  context=await browser.newContext({viewport:{width:1280,height:820}});page=await context.newPage();
  page.on("pageerror",error=>errors.push({scenario:name,error:error.message}));
  page.on("console",message=>{if(message.type()==="error"&&!message.text().includes("Failed to load resource"))errors.push({scenario:name,error:message.text()});});
  await page.route("http://asset.localhost/**",route=>{assetRequests.push({scenario:name,url:route.request().url()});return route.fulfill({status:404,body:"Asset protocol is not enabled"});});
  await page.route("**/src/lib/invoke.ts*",route=>route.fulfill({contentType:"application/javascript",body:`
export const isTauri=()=>globalThis.__viewerFixture?.native??true;
export async function invoke(command,args){const fixture=globalThis.__viewerFixture;fixture.calls.push({command,args});
if(command==="get_image_projection")return fixture.projection;
if(command==="open_path"){fixture.reveals.push(args.path);return;}
if(command==="read_preview_image"){fixture.reads.push(args.path);const data=args.path.includes("other")?fixture.otherData:fixture.data;
if(fixture.holdRead)await new Promise(resolve=>fixture.pending.push(resolve));
if(fixture.readMode==="error")throw new Error(fixture.readError);return fixture.readMode==="corrupt"?"data:image/png;base64,not-an-image":data;}
throw new Error("Unexpected image fixture command "+command);}` }));
  const address=server.httpServer.address();await page.goto(`http://127.0.0.1:${address.port}/.integration/panorama-image-loading/fixture.html${query}`,{waitUntil:"domcontentloaded"});
  await page.locator(".viewer-panel").waitFor();
  return page;
}
async function ready(width,height){
  await page.locator(".viewer-meta").getByText(new RegExp(`Image: ${width}.*${height}`)).waitFor({timeout:15000});
  assert.equal(await page.getByRole("alert").count(),0);
  assert.equal(await page.locator(".viewer-canvas-wrap").getAttribute("aria-busy"),"false");
}
async function pixels(){return page.locator(".viewer-canvas canvas").evaluate(canvas=>{
  canvas.dispatchEvent(new WheelEvent("wheel",{deltaY:0,cancelable:true}));
  const gl=canvas.getContext("webgl2"),sample=new Uint8Array(4);
  gl.readPixels(Math.floor(canvas.width/2),Math.floor(canvas.height/2),1,1,gl.RGBA,gl.UNSIGNED_BYTE,sample);
  return [...sample];
});}
try{
 await server.listen();browser=await chromium.launch({executablePath,headless:true,args:["--use-gl=angle","--use-angle=swiftshader","--enable-unsafe-swiftshader"]});
 await open("local-panorama-with-unavailable-asset-protocol");
 await ready(1024,512);
 assert.equal(await page.locator(".viewer-canvas canvas").count(),1);
 assert.deepEqual(await page.evaluate(()=>window.__viewerFixture.reads),["D:\\研究数据\\全景影像 #1.jpg"],"The viewer requests the original Windows/CJK path through image IPC");
 const panoramaPixels=await pixels();assert(panoramaPixels[3]===255&&panoramaPixels.slice(0,3).some((value,index)=>Math.abs(value-[16,21,16][index])>25),`The real WebGL canvas contains the image rather than its empty clear color: ${panoramaPixels}`);
 writeFileSync(path.join(output,"native-panorama.png"),Buffer.from(await page.evaluate(()=>window.__viewerFixture.data.split(",")[1]),"base64"));
 await page.screenshot({path:path.join(output,"local-panorama.png"),animations:"disabled"});
 evidence.push({scenario,pixels:panoramaPixels,calls:await page.evaluate(()=>window.__viewerFixture.calls)});
 results.push("local panorama renders real image pixels through native image IPC even when the asset protocol is unavailable, preserving CJK Windows paths");

 await open("local-perspective","?projection=perspective");await ready(1024,512);
 assert.equal(await page.locator(".viewer-canvas img").count(),1);assert.equal(await page.locator(".viewer-canvas canvas").count(),0);
 assert((await page.locator(".viewer-canvas img").getAttribute("src")).startsWith("data:image/png;base64,"));
 results.push("ordinary perspective images use the same readable local source and remain flat images without creating a WebGL scene");

 await open("already-loaded-download-preview","?direct");await ready(1024,512);
 assert.deepEqual(await page.evaluate(()=>window.__viewerFixture.reads),[],"An existing download data URL is reused without a duplicate native image read");
 results.push("an already-loaded download preview reuses its data URL instead of reading the same image twice");

 await open("browser-qa-source","?direct&web");await ready(1024,512);
 assert.deepEqual(await page.evaluate(()=>window.__viewerFixture.calls),[],"Browser QA image sources do not issue unavailable native commands");
 results.push("browser-only image sources keep working without native commands");

 await open("large-panorama-texture-bound","?width=5000&height=2500");await ready(5000,2500);
 await page.locator(".viewer-meta").getByText(/Texture: 4096.*2048/).waitFor();
 assert.equal(await page.locator(".viewer-canvas canvas").count(),1);
 results.push("large decoded panoramas retain source dimensions and the existing 4096-pixel texture bound");

 await open("late-native-read-after-image-switch");await ready(1024,512);
 await page.evaluate(()=>{window.__viewerFixture.holdRead=true;window.__setViewerTarget({path:"D:\\研究数据\\old-pending.jpg",src:"http://asset.localhost/old-pending.jpg"});});
 await page.waitForFunction(()=>window.__viewerFixture.pending.length===1);
 await page.evaluate(()=>{window.__viewerFixture.holdRead=false;window.__setViewerTarget({path:"D:\\研究数据\\other-current.jpg",src:"http://asset.localhost/other-current.jpg"});});
 await ready(800,400);const currentPixels=await pixels();
 await page.evaluate(()=>window.__viewerFixture.pending[0]());
 await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
 await ready(800,400);assert.deepEqual(await pixels(),currentPixels,"A late older image read cannot replace the current panorama texture");
 assert.equal(await page.locator(".viewer-canvas canvas").count(),1,"Switching images disposes the earlier canvas instead of stacking renderers");
 results.push("late local image reads cannot overwrite a newer same-viewer selection or leak duplicate canvases");

 for(const mode of ["error","corrupt"]){
   await open(`native-${mode}`,`?readMode=${mode}`);await page.getByRole("alert").waitFor();assert.equal(await page.locator(".viewer-canvas-wrap").getAttribute("aria-busy"),"false");
   if(mode==="error"){
     assert((await page.getByRole("alert").textContent()).includes("Fixture image cannot be read"),"The original native failure is visible alongside the localized error title");
     await page.getByRole("button",{name:"Open folder",exact:true}).click();
     assert.deepEqual(await page.evaluate(()=>window.__viewerFixture.reveals),["D:\\研究数据\\全景影像 #1.jpg"]);
   }
   await page.evaluate(()=>{window.__viewerFixture.readMode="success";});
   await page.getByRole("button",{name:"Retry",exact:true}).click();await ready(1024,512);
   assert.equal(await page.evaluate(()=>window.__viewerFixture.reads.length),2,"Explicit retry rereads once after the failed attempt");
   assert.equal(await page.locator(".viewer-canvas canvas").count(),1,"Retry cleans up an earlier renderer before replacing it");
 }
 results.push("read failures retain the native reason and original-folder action; corrupt bytes and read failures both recover through one explicit retry without duplicate canvases");
 await open("explicit-native-size-limit","?readMode=error&limit");
 await page.setViewportSize({width:980,height:720});
 const sizeError=page.getByRole("alert");await sizeError.waitFor();
 assert((await sizeError.textContent()).includes("maximum 25 MiB"),"An oversized native image names the actual bounded preview limit");
 const detail=sizeError.locator('[data-slot="alert-description"]');
 assert.equal(await detail.evaluate(element=>getComputedStyle(element).webkitLineClamp),"none","The concrete failure reason remains fully readable");
 const surface=await sizeError.evaluate(element=>({background:getComputedStyle(element).backgroundColor,opacity:getComputedStyle(element).opacity}));
 assert(!/rgba\([^)]*,\s*0(?:\.\d+)?\)/.test(surface.background)&&surface.opacity==="1","The official Alert has an opaque card surface over the panorama");
 const recoveryLayout=await sizeError.evaluate(element=>{const alert=element.getBoundingClientRect(),detail=element.querySelector('[data-slot="alert-description"]').getBoundingClientRect();return {alert:{left:alert.left,right:alert.right,bottom:alert.bottom},detailBottom:detail.bottom,buttons:[...element.querySelectorAll("button")].map(button=>{const rect=button.getBoundingClientRect();return {left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom};})};});
 assert(recoveryLayout.buttons.length===2&&recoveryLayout.buttons.every(button=>button.left>=recoveryLayout.alert.left&&button.right<=recoveryLayout.alert.right&&button.bottom<=recoveryLayout.alert.bottom&&button.top>=recoveryLayout.detailBottom),"At 980px both recovery buttons remain inside the Alert and below the concrete failure reason");
 await page.screenshot({path:path.join(output,"size-limit-recovery.png"),animations:"disabled"});
 results.push("oversized local image failures show the concrete 25 MiB limit with untruncated detail and recovery actions");
 assert.deepEqual(errors,[],"No uncaught image, render or browser console errors");
 assert.deepEqual(assetRequests,[],"Local viewer loading never relies on the disabled asset protocol");
 const report={contract:"panorama-image-loading-v1",passed:results.length,results,evidence,errors,assetRequests,limits:["Actual PanoramaViewer and Three.js render with Chromium software WebGL; native image IPC is mocked.","The test reproduces the disabled asset protocol but does not exercise a native WebView2 permission dialog or real filesystem read."]};
 writeFileSync(path.join(output,"report.json"),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}catch(error){const report={scenario,error:String(error),completed:results,evidence,errors,assetRequests,state:await page?.evaluate(()=>({calls:window.__viewerFixture?.calls,reads:window.__viewerFixture?.reads,meta:document.querySelector(".viewer-meta")?.textContent,alert:document.querySelector('[role="alert"]')?.textContent})).catch(()=>null)};writeFileSync(path.join(output,"failure.json"),JSON.stringify(report,null,2));await page?.screenshot({path:path.join(output,"failure.png"),timeout:5000}).catch(()=>{});console.error(JSON.stringify(report,null,2));throw error;
}finally{await context?.close();await browser?.close();await server.close();}
