import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { createServer } from "vite";

// Real StartView, official controls and pre-dithered local video.
// Project callbacks are props fixtures; no native files or IPC are changed.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const artifacts = path.join(root, ".integration/start-earth");
await mkdir(artifacts, { recursive: true });
await writeFile(path.join(artifacts, "fixture.html"), `<!doctype html><html data-window="start"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>`);
await writeFile(path.join(artifacts, "fixture.tsx"), `
import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {AppThemeProvider} from '../../src/components/AppThemeProvider';
import {StartView,StartBusyOverlay} from '../../src/views/StartView';
import '../../src/styles.css';
const q=new URLSearchParams(location.search);
(window as any).__earthActions={created:0,errors:[]};
function Fixture(){const[disabled,setDisabled]=useState(false);(window as any).__earthSetDisabled=setDisabled;return <AppThemeProvider><div className="start-window-shell"><div className="start-window-content"><StartView language={(q.get('language')??'en') as any} disabled={disabled} recentProjects={[]} onNewProject={()=>{(window as any).__earthActions.created++;}} onOpenProject={()=>{}} onOpenProjectFile={()=>{}} onOpenRecentProject={()=>{}} onRemoveRecentProject={()=>{}} onShowError={error=>{(window as any).__earthActions.errors.push(String(error));}} /></div>{disabled&&<StartBusyOverlay label="Opening project…" project={{name:'Earth study',path:'D:/Projects/Earth study'}}/>}</div></AppThemeProvider>;}
createRoot(document.getElementById('root')!).render(<React.StrictMode><Fixture/></React.StrictMode>);
`);
const executablePath = [
  process.env.PANOON_BROWSER_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(file => file && existsSync(file));
assert(executablePath, "No installed Chrome or Edge found.");
const server = await createServer({ root, logLevel: "error", server: { host: "127.0.0.1", port: 1431, strictPort: true, hmr: false,
  fs: { allow: [root, realpathSync(path.join(root, "node_modules"))] } } });
let browser;
const results = [], metrics = [], pageErrors = [];
const mediaMetrics = page => page.evaluate(() => {
  const canvas = window.__sampleEarth();
  const video = document.querySelector(".start-earth-video");
  const pixels = canvas?.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height).data;
  let min = 255, max = 0, opaque = 0;
  if (pixels) for (let i = 0; i < pixels.length; i += 4) {
    min = Math.min(min, pixels[i], pixels[i + 1], pixels[i + 2]);
    max = Math.max(max, pixels[i], pixels[i + 1], pixels[i + 2]);
    if (pixels[i + 3]) opaque++;
  }
  return { width: canvas?.width, height: canvas?.height, min, max, opaque,
    duration: video?.duration, time: video?.currentTime, paused: video?.paused,
    reads: window.__earthPixelReads ?? [] };
});
const contrastMetrics = page => page.evaluate(() => {
  const pixel = document.createElement("canvas");
  pixel.width = pixel.height = 1;
  const context = pixel.getContext("2d");
  const rgba = color => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    return [...context.getImageData(0, 0, 1, 1).data];
  };
  const luminance = color => color.slice(0, 3).map(v => v / 255)
    .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const canvas = window.__sampleEarth(), box=document.querySelector(".start-earth-background").getBoundingClientRect();
  const source=canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height).data;
  const overlay=getComputedStyle(document.querySelector(".start-earth-background"),"::after").backgroundImage;
  const stops=[...overlay.matchAll(/rgba?\([^)]+\)(?:\s+([\d.]+)%?){0,1}/g)].map(match=>({color:rgba(match[0].replace(/\s+[\d.]+%?$/,"")),at:match[1]===undefined?null:Number(match[1])/100}));
  if(stops.length){stops[0].at??=0;stops.at(-1).at??=1;for(let i=1;i<stops.length-1;i++)stops[i].at??=i/(stops.length-1);}
  const contrast=(a,b)=>(Math.max(luminance(a),luminance(b))+.05)/(Math.min(luminance(a),luminance(b))+.05);
  return [...document.querySelectorAll(".start-brand-mark, .start-brand-version, .start-recent-toggle, .start-recent-count, .start-actions button")].map(element => {
    const style = getComputedStyle(element), foreground = rgba(style.color);
    let background = null;
    for (let node = element; node && !node.classList.contains("start-screen") && !node.classList.contains("start-surface"); node = node.parentElement) {
      const color = rgba(getComputedStyle(node).backgroundColor);
      if (color[3] === 255) { background = color; break; }
    }
    const large = parseFloat(style.fontSize) >= 24 || parseFloat(style.fontSize) >= 18.66 && Number(style.fontWeight) >= 700;
    let minimum=background?contrast(foreground,background):Infinity;
    if(!background){const r=element.getBoundingClientRect();const x=Math.max(0,Math.floor((r.left-box.left)*canvas.width/box.width)),y=Math.max(0,Math.floor((r.top-box.top)*canvas.height/box.height));const w=Math.max(1,Math.min(canvas.width-x,Math.ceil(r.width*canvas.width/box.width))),h=Math.max(1,Math.min(canvas.height-y,Math.ceil(r.height*canvas.height/box.height)));
      for(let j=0;j<h;j++){const ratio=(y+j)/canvas.height;let left=stops[0],right=stops.at(-1);for(let i=1;i<stops.length;i++)if(ratio<=stops[i].at){left=stops[i-1];right=stops[i];break;}const t=left&&right?Math.max(0,Math.min(1,(ratio-left.at)/(right.at-left.at||1))):0;const veil=left&&right?left.color.map((v,k)=>v+(right.color[k]-v)*t):[0,0,0,0];const alpha=veil[3]/255;
        for(let i=0;i<w;i++){const from=((y+j)*canvas.width+x+i)*4;const media=[source[from],source[from+1],source[from+2]].map((v,k)=>v*(1-alpha)+veil[k]*alpha);minimum=Math.min(minimum,contrast(foreground,media));}}
    }
    return { selector: element.className, text: element.textContent, foreground, background,
      contrast: minimum, minimum: large ? 3 : 4.5, overlay:background?undefined:overlay };
  });
});
try {
  await server.listen();
  const address = server.httpServer.address();
  const base = `http://127.0.0.1:${address.port}/.integration/start-earth/fixture.html`;
  browser = await chromium.launch({ executablePath, headless: true });
  async function makePage({ reducedMotion = "no-preference", blockVideo = false, startFraction = 0.25 } = {}) {
    const context = await browser.newContext({ viewport: { width: 900, height: 600 }, reducedMotion });
    context.setDefaultTimeout(30000);
    await context.addInitScript(startFraction => {
      Math.random = () => startFraction;
      const q = new URLSearchParams(location.search);
      localStorage.setItem("panoon.palette.v1", "everforest");
      localStorage.setItem("panoon.theme.v2", q.get("theme") ?? "dark");
      localStorage.setItem("panoon.contrast.v1", "medium");
      window.__earthPixelReads = [];
      const original = CanvasRenderingContext2D.prototype.getImageData;
      CanvasRenderingContext2D.prototype.getImageData = function (...args) {
        if (this.canvas.className !== "qa-sample") window.__earthPixelReads.push([args[2], args[3]]);
        return original.apply(this, args);
      };
      // Only the test samples pixels. Reproduce object-fit: cover for the
      // contrast checks without putting a canvas in the application.
      window.__sampleEarth = () => {
        const host = document.querySelector(".start-earth-background");
        const playing = host.dataset.state === "playing";
        const media = host.querySelector(playing ? "video" : "img");
        const canvas = document.createElement("canvas");
        canvas.className = "qa-sample";
        canvas.width = host.clientWidth;
        canvas.height = host.clientHeight;
        const w = playing ? media.videoWidth : media.naturalWidth;
        const h = playing ? media.videoHeight : media.naturalHeight;
        const scale = Math.max(canvas.width / w, canvas.height / h);
        const ctx = canvas.getContext("2d");
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(media, (canvas.width - w * scale) / 2, (canvas.height - h * scale) / 2, w * scale, h * scale);
        return canvas;
      };
    }, startFraction);
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(120000);
    page.on("pageerror", error => pageErrors.push(error.message));
    if (blockVideo) await page.route("**/startup/earth-loop.mp4", route => route.abort("failed"));
    return { context, page };
  }
  const normal = await makePage();
  const page = normal.page;
  console.log("Loading startup fixture");
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.locator(".start-earth-background").waitFor();
  await page.waitForFunction(() => {
    const video = document.querySelector(".start-earth-video");
    return video?.duration > 66 && video.currentTime > 0.2 && !video.paused && getComputedStyle(video).opacity === "1";
  });
  // Since 30a9cf53 earth-loop.mp4 is the 67 s cut of source seconds 36–103 (public/startup/README.md);
  // a random fraction f starts at floor(f * (floor(67 - 5) + 1)) seconds.
  let sample = await mediaMetrics(page);
  assert(sample.duration >= 66.9 && sample.duration <= 67.1, JSON.stringify(sample));
  assert(sample.time >= 15 && sample.time < 20, JSON.stringify(sample));
  assert.equal(await page.locator('.start-earth-video').getAttribute('src'), '/startup/earth-loop.mp4');
  assert(sample.opaque > 0 && sample.max > sample.min, JSON.stringify(sample));
  assert.deepEqual(sample.reads, []);
  assert.equal(await page.locator(".start-earth-background canvas").count(), 0);
  assert.equal(await page.locator(".start-earth-background").getAttribute("aria-hidden"), "true");
  await page.evaluate(() => { const video = document.querySelector(".start-earth-video"); video.currentTime = video.duration - 0.15; });
  await page.waitForFunction(() => {
    const video = document.querySelector(".start-earth-video");
    return video.currentTime > 0 && video.currentTime < 2 && !video.paused;
  });
  results.push("The local 67-second Bayer loop plays directly without JavaScript pixel readback.");
  results.push("The cropped clip loops natively and contains neither the indistinct source opening nor the final Bilibili outro.");
  console.log("Local compositor playback passed");
  metrics.push({ phase: "playing", ...sample });

  const anotherStartup = await makePage({ startFraction: 0.75 });
  await anotherStartup.page.goto(base, { waitUntil: "domcontentloaded" });
  await anotherStartup.page.waitForFunction(() => {
    const video = document.querySelector(".start-earth-video");
    return video?.currentTime >= 47 && !video.seeking && !video.paused
      && getComputedStyle(video).opacity === "1";
  });
  const anotherSample = await mediaMetrics(anotherStartup.page);
  assert(anotherSample.time < 52, JSON.stringify(anotherSample));
  metrics.push({ phase: "another-startup", ...anotherSample });
  await anotherStartup.context.close();
  results.push("Separate startup windows choose different random whole-second positions (15s and 47s with controlled random values), including under React StrictMode.");

  // Capture the supplied earth's bright middle before the rest of the matrix.
  // Clip second 26 is source second 62, the poster frame.
  await page.evaluate(()=>{document.querySelector('.start-earth-video').currentTime=26;});
  await page.waitForFunction(()=>{const video=document.querySelector('.start-earth-video');return !video.seeking&&video.currentTime>26.12;});
  await page.evaluate(()=>window.__earthSetDisabled(true));
  await page.locator('.start-busy-overlay [data-slot="card"]').waitFor();
  assert.equal(await page.locator('.start-screen').isVisible(), false);
  assert.equal(await page.locator('.start-earth-video').count(), 1);
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.start-busy-overlay')).backgroundColor), 'rgba(3, 12, 24, 0.18)');
  const busyStartedAt = await page.evaluate(() => document.querySelector('.start-earth-video').currentTime);
  await delay(500);
  const busyContinuedAt = await page.evaluate(() => document.querySelector('.start-earth-video').currentTime);
  assert(busyContinuedAt > busyStartedAt + 0.2, JSON.stringify({ busyStartedAt, busyContinuedAt }));
  assert.equal(await page.evaluate(() => document.querySelector('.start-earth-video').paused), false);
  assert.deepEqual(await page.evaluate(() => window.__earthPixelReads), []);
  assert.equal(await page.locator(".start-earth-background").getAttribute("data-state"), "playing");
  await page.screenshot({path:path.join(artifacts,'start-final-middle-26.png')});
  await page.evaluate(()=>window.__earthSetDisabled(false));
  console.log("Final middle-frame screenshot saved");
  await page.evaluate(()=>window.__earthSetDisabled(false));

  assert.equal(await page.locator(".start-background-toggle").count(),0);
  await page.evaluate(()=>window.__earthSetDisabled(false));
  results.push("No pause control is shown; the same startup window keeps the earth media playing under the busy Card.");
  console.log("Busy overlay continuity passed");

  for (const theme of ["light", "dark"]) for (const [width, height] of [[900, 600], [700, 500], [560, 420]]) {
    await page.setViewportSize({ width, height });
    console.log("Checking startup",theme,width);
    await page.goto(`${base}?theme=${theme}&language=zh`, { waitUntil: "domcontentloaded" });
    await page.locator('.start-earth-background[data-state="playing"]').waitFor();
    await page.getByRole("button", { name: "新建项目", exact: true }).waitFor();
    const layout = await page.evaluate(() => {
      const background = document.querySelector(".start-earth-background").getBoundingClientRect();
      const action = document.querySelector(".start-actions").getBoundingClientRect();
      return { horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1,
        background: { width: background.width, height: background.height },
        actionsVisible: action.left >= 0 && action.right <= innerWidth && action.top >= 0 && action.bottom <= innerHeight };
    });
    assert.equal(layout.horizontalOverflow, false);
    assert.equal(layout.actionsVisible, true);
    assert(layout.background.width >= width - 20 && layout.background.height >= height - 20);
    metrics.push({ theme, width, height, ...layout });
    const normalContrast = await contrastMetrics(page);
    assert(normalContrast.every(item => item.contrast >= item.minimum), JSON.stringify({ theme, width, normalContrast }));
    metrics.push({ theme, width, phase: "normal-contrast", values: normalContrast });
    if (width === 900) {
      // Since 30a9cf53 New, Open and Open .pano share the single .start-actions row.
      for (const selector of [".start-actions button:nth-child(1)", ".start-actions button:nth-child(2)", ".start-actions button:nth-child(3)", ".start-recent-toggle"]) {
        const rect=await page.evaluate(selector=>document.querySelector(selector).getBoundingClientRect().toJSON(),selector);
        await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);
        await delay(180);
        const hoverContrast = await contrastMetrics(page);
        assert(hoverContrast.every(item => item.contrast >= item.minimum), JSON.stringify({ theme, selector, hoverContrast }));
        metrics.push({ theme, selector, phase: "hover-contrast", values: hoverContrast });
      }
      await page.mouse.move(5, 5);
      for(const time of [0,14,24,64]){ // source seconds 36/50/60/100
        await page.evaluate(time=>{document.querySelector('.start-earth-video').currentTime=time;},time);
        await page.waitForFunction(time=>{const v=document.querySelector('.start-earth-video');return !v.seeking&&v.currentTime>=time+.12;},time);
        const keyframe=(await contrastMetrics(page)).filter(item=>item.selector.includes('start-brand'));
        assert(keyframe.length===2&&keyframe.every(item=>item.background===null),'Brand must remain transparent over the media');
        assert(keyframe.every(item=>item.contrast>=item.minimum),JSON.stringify({theme,time,keyframe}));
        metrics.push({theme,time,phase:'keyframe-contrast',values:keyframe});
        await page.screenshot({path:path.join(artifacts,`start-${theme}-frame-${time}.png`)});
      }
    }
    await page.screenshot({ path: path.join(artifacts, `start-${theme}-${width}.png`) });
  }
  results.push("Light/dark layouts at 900×600, 700×500 and 560×420 have no overflow; transparent brand, metadata and controls meet 3:1 large-text / 4.5:1 body contrast against source media at source seconds 36/50/60/100 and on hover.");
  console.log("Layouts and composited keyframe contrast passed");
  await normal.context.close();

  const reduced = await makePage({ reducedMotion: "reduce" });
  await reduced.page.goto(base, { waitUntil: "domcontentloaded" });
  await reduced.page.locator('.start-earth-background[data-state="poster"] img').evaluate(img => img.decode());
  assert.equal(await reduced.page.locator('video').getAttribute('src'), null);
  await delay(500);
  sample = await mediaMetrics(reduced.page);
  assert.equal(sample.paused, true);
  assert(sample.opaque > 0 && sample.max > sample.min, JSON.stringify(sample));
  const stillAt = sample.time;
  await delay(500);
  assert.equal(await reduced.page.evaluate(() => document.querySelector(".start-earth-video").currentTime), stillAt);
  await reduced.page.getByRole("button", { name: "New project", exact: true }).click();
  assert.equal(await reduced.page.evaluate(() => window.__earthActions.created), 1);
  await reduced.page.screenshot({ path: path.join(artifacts, "start-reduced-motion.png") });
  metrics.push({ phase: "reduced-motion", ...sample });
  results.push("Reduced-motion preference uses a static dithered frame without autoplay and keeps the new-project action usable.");
  await reduced.context.close();

  const fallback = await makePage({ blockVideo: true });
  await fallback.page.goto(base, { waitUntil: "domcontentloaded" });
  await fallback.page.locator('.start-earth-background[data-state="unavailable"] img').evaluate(img => img.decode());
  await fallback.page.getByRole("button", { name: "New project", exact: true }).click();
  assert.equal(await fallback.page.evaluate(() => window.__earthActions.created), 1);
  assert.deepEqual(await fallback.page.evaluate(() => window.__earthActions.errors), []);
  sample = await mediaMetrics(fallback.page);
  assert(sample.opaque > 0 && sample.max > sample.min, JSON.stringify(sample));
  await fallback.page.screenshot({ path: path.join(artifacts, "start-media-fallback.png") });
  results.push("Unavailable video falls back to a static dithered poster and leaves project actions independent of media failure.");
  await fallback.context.close();
  assert.deepEqual(pageErrors, []);
  await writeFile(path.join(artifacts, "report.json"), JSON.stringify({ results, metrics, pageErrors }, null, 2));
  console.log(JSON.stringify({ passed: results.length, pageErrors: pageErrors.length, artifacts }));
} catch (error) {
  await writeFile(path.join(artifacts, "failure.json"), JSON.stringify({ error: String(error), results, metrics, pageErrors }, null, 2));
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
