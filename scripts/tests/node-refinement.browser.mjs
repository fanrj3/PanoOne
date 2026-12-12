// Actual React 18 WorkersView wrapper and official shadcn controls; only IPC is mocked.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const buildId = "node-layout-tree-20261107-final";
process.env.PANOON_BUILD_ID = buildId;
const artifacts = path.resolve(".integration/node-layout-20261107");
mkdirSync(artifacts, { recursive: true });
writeFileSync(".integration/node-refinement.html", `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/.integration/node-refinement.tsx"></script></body></html>`);
writeFileSync(".integration/node-refinement.tsx", `
import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {AppThemeProvider} from '../src/components/AppThemeProvider';
import {WorkersView} from '../src/views/WorkersView';
import {workersRuntimeStore} from '../src/controllers/workersController';
import en from '../src/i18n/locales/en.json';
import zh from '../src/i18n/locales/zh.json';
import ja from '../src/i18n/locales/ja.json';
import es from '../src/i18n/locales/es.json';
import '../src/styles.css';
import '../src/views/WorkersView.css';
function Fixture(){
  const[language,setLanguage]=useState('en');const[port,setPort]=useState(8787);
  const[containerWidth,setContainerWidth]=useState(1020);const[pairingCode,setPairingCode]=useState('cc4f7012-7da9-4e15-817e-3e98245ce319');
  window.__nodeLanguage=setLanguage;window.__nodePort=setPort;window.__nodeStore=workersRuntimeStore;
  window.__nodeContainerWidth=setContainerWidth;window.__nodePairingCode=setPairingCode;
  const labels={en,zh,ja,es}[language].workers;
  return <AppThemeProvider><main style={{padding:24,minHeight:'100vh'}}>
    <div data-testid="node-layout-container" style={{width:containerWidth,maxWidth:'100%'}}>
    <h1>{labels.title}</h1>
    <WorkersView language={language} workersSetup={{controllerPort:port,pairingCode,nodeMode:'local',controllerUrl:'',nodeName:'Fixture',maxWorkers:4,proxyPort:null,storageMode:'controller',outputDir:'',pairedControllers:[],storageValidation:null}}
      onSetWorkersSetup={()=>{}} distributedWorkersSupported workersUnitLabel="workers" workersLabels={labels}
      onOpenDownload={()=>{window.__nodeQA.navigations.push('download')}}
      onShowToast={()=>{}} onShowError={error=>{window.__nodeQA.actionErrors.push(String(error))}} />
    </div>
    </main></AppThemeProvider>;
}
createRoot(document.getElementById('root')).render(<Fixture/>);
`);

const server = await createServer({
  cacheDir: path.resolve(".integration/node-layout-vite-cache"),
  optimizeDeps: {
    entries: [path.resolve(".integration/node-refinement.html")],
    include: ["react", "react-dom/client", "react/jsx-runtime"],
  },
  server: {
    host: "127.0.0.1", port: 1429, strictPort: true, hmr: false, preTransformRequests: false,
    watch: { ignored: ["**/.integration/**", "**/target/**", "**/build/**", "**/src-tauri/**", "**/.git/**"] },
  },
});
let browser, page;
const errors = [], results = [], metrics = [];
const pendingRequests = new Map();
try {
  await server.listen();
  const executablePath = process.env.PANOON_BROWSER_PATH || [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  ].find(existsSync);
  if (!executablePath) throw new Error("No installed Chrome or Edge found.");
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, reducedMotion: "reduce" });
  context.setDefaultTimeout(30000);
  context.setDefaultNavigationTimeout(120000);
  await context.addInitScript(() => {
    localStorage.setItem("panoon.palette.v1", "calcite");
    localStorage.setItem("panoon.theme.v2", "light");
    window.__nodeQA = { mode: new URLSearchParams(location.search).get("mode") || "pending", calls: [], releases: [], holdPorts: [], active: {}, maxActive: {}, navigations: [], actionErrors: [], longUrl: null };
  });
  page = await context.newPage();
  page.on("request", request => pendingRequests.set(request.url(), Date.now()));
  page.on("requestfinished", request => pendingRequests.delete(request.url()));
  page.on("requestfailed", request => { pendingRequests.delete(request.url()); console.log("Request failed", request.url(), request.failure()); });
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await page.route("**/src/lib/invoke.ts*", route => route.fulfill({ contentType: "application/javascript", body: `
    export const isTauri=()=>true;
    export async function invoke(command,args){
      const qa=window.__nodeQA;
      const port=args?.controllerPort??Number(new URL(args.serverUrl).port);
      const key=command+':'+port;qa.calls.push({command,port});qa.active[key]=(qa.active[key]??0)+1;qa.maxActive[key]=Math.max(qa.maxActive[key]??0,qa.active[key]);
      const respond=()=>{
        if(command==='get_node_runtime_status')return {controllerRunning:true,controllerManaged:true,controllerPid:42,controllerStartedAtMillis:1,controllerCommand:'panoon',workerRunning:false,workerPid:null,workerStartedAtMillis:null,workerCommand:'',workers:[],lanUrls:[qa.longUrl??'http://192.0.2.1:'+port]};
        if(command==='get_distributed_workers')return {workers:qa.mode==='empty'?[]:[{nodeId:'node-'+port,name:'Research Worker '+port,version:'0.5.5',state:'idle',pauseRequested:false,controlUpdatedAtMillis:1,online:true,heartbeatAgeMillis:1,capacity:{maxWorkers:4},metrics:{bytesPerSecond:2048,imagesPerMinute:1,success:1,failed:0,lastHeartbeatMillis:1}}],summary:{online:qa.mode==='empty'?0:1,total:qa.mode==='empty'?0:2,running:0,paused:0},compatibility:{workerControl:{pauseResume:true,pauseMode:'graceful'}},serverTimeMillis:1};
        if(command==='get_distributed_jobs')return {jobs:qa.mode==='empty'?[]:[{jobId:'job-'+port,state:'running',progress:{total:10,completed:3,failed:0,percent:30},options:{name:'Study area '+port,outputDir:'D:/research/'+port}}]};
        throw new Error('Unexpected IPC '+command);
      };
      try {
        if(qa.mode==='error')throw new Error('Fixture status read failed');
        if(qa.mode==='pending'||qa.holdPorts.includes(port))return await new Promise(resolve=>qa.releases.push({command,port,release:()=>resolve(respond())}));
        return respond();
      } finally {qa.active[key]-=1;}
    }` }));
  await page.goto("http://127.0.0.1:1429/.integration/node-refinement.html", { waitUntil: "domcontentloaded" });
  console.log("Node fixture loaded");
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  const nodeReads = page.locator(".node-read-status");
  const nodeReadRows = nodeReads.locator("tbody tr");
  const workerCount = page.locator(".node-worker-count strong");
  async function layoutGeometry() {
    return page.evaluate(() => {
      const rectangle = element => {
        if (!element) return null;
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      };
      return {
        card: rectangle(document.querySelector('.node-role-section[data-slot="card"]')),
        content: rectangle(document.querySelector('.node-role-section [data-slot="card-content"]')),
        table: rectangle(document.querySelector('.node-read-status table') || document.querySelector('table.node-read-status')),
        rows: [...document.querySelectorAll('.node-read-status tbody tr')].map(rectangle),
        tasks: rectangle(document.querySelector('.worker-runtime-section')),
        actions: rectangle(document.querySelector('.node-status-actions')),
      };
    });
  }
  function assertGeometryStable(before, after, label) {
    for (const key of ["card", "content", "table", "tasks", "actions"]) {
      assert(before[key] && after[key], `${label}: missing ${key}`);
      for (const field of ["x", "y", "width", "height"]) {
        assert(Math.abs(before[key][field] - after[key][field]) <= 1.1,
          `${label}: ${key}.${field} changed: ${before[key][field]} → ${after[key][field]}`);
      }
    }
    assert.equal(before.rows.length, 3, `${label}: three read rows`);
    assert.equal(after.rows.length, 3, `${label}: three read rows`);
    before.rows.forEach((row, index) => {
      for (const field of ["y", "height"]) assert(Math.abs(row[field] - after.rows[index][field]) <= 1.1,
        `${label}: row ${index} ${field} changed`);
    });
  }
  async function waitForReadAlert(visible) {
    const deadline = Date.now() + 30000;
    const samples = [];
    let actual;
    do {
      actual = await page.evaluate(() => ({
        at: Date.now(), mode: window.__nodeQA.mode, calls: window.__nodeQA.calls.length,
        visibility: document.visibilityState,
        statuses: [...document.querySelectorAll('.node-read-status-item [data-slot="badge"]')].map(element => element.textContent),
        alerts: [...document.querySelectorAll(".node-read-alert")].map(element => ({
          role: element.getAttribute("role"), title: element.querySelector('[data-slot="alert-title"]')?.textContent,
          visible: element.checkVisibility({ checkVisibilityCSS: true })
            && element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0,
        })),
      }));
      if (samples.at(-1)?.calls !== actual.calls || samples.at(-1)?.alerts.length !== actual.alerts.length) samples.push(actual);
      if (visible ? actual.alerts.length === 1 && actual.alerts[0].visible && actual.alerts[0].role === "alert" : actual.alerts.length === 0) return actual.alerts[0];
      await delay(50);
    } while (Date.now() < deadline);
    assert.fail(`Expected read Alert ${visible ? "visible with alert role" : "removed"}; samples ${JSON.stringify(samples)}`);
  }
  await page.locator(".node-read-status-item").filter({ hasText: "Controller runtime" }).getByText("Checking…", { exact: true }).waitFor();
  assert.equal(await refresh.isDisabled(), true);
  assert.equal(await workerCount.innerText(), "—");
  assert.equal(await page.getByText("0/0", { exact: true }).count(), 0);
  assert.equal(await page.getByText("http://127.0.0.1:8787", { exact: true }).count(), 1);
  assert.equal(await nodeReadRows.count(), 3);
  assert.equal(await nodeReads.getByText("No successful read yet", { exact: true }).count(), 3);
  await page.evaluate(() => { window.__nodeQA.mode = "ready"; window.__nodeQA.releases.splice(0).forEach(read => read.release()); });
  await page.getByText("Study area 8787").waitFor();
  const pause = page.getByRole("button", { name: "Pause: Research Worker 8787", exact: true });
  assert.equal(await pause.isEnabled(), true);
  assert.equal(await workerCount.innerText(), "1/2");
  assert.equal(await nodeReads.locator("time").count(), 3);
  await page.screenshot({ path: path.join(artifacts, "node-en-wide-success.png"), fullPage: true, animations: "disabled" });
  await page.evaluate(() => window.__nodeLanguage("zh"));
  await page.getByRole("button", { name: "前往影像下载", exact: true }).waitFor();
  await page.screenshot({ path: path.join(artifacts, "node-zh-wide-success.png"), fullPage: true, animations: "disabled" });
  await page.evaluate(() => window.__nodeLanguage("en"));
  await page.getByRole("button", { name: "Open image download", exact: true }).waitFor();
  console.log("Wide English/Chinese success screenshots ready", artifacts);
  results.push("Initial pending reads show unknown counts and checking, then three successful reads expose timestamps and the actual snapshot.");
  console.log("Initial state passed");

  await page.getByRole("button", { name: "Open image download", exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.__nodeQA.navigations), ["download"]);
  await page.evaluate(() => { window.__nodeQA.mode = "error"; });
  const failedReadAlert = await waitForReadAlert(true);
  assert.equal(failedReadAlert.title, "Some node status could not be refreshed");
  await page.waitForFunction(() => document.querySelectorAll(".node-read-status-item").length === 3 && [...document.querySelectorAll(".node-read-status-item")].every(row => row.textContent.includes("Snapshot stale")));
  assert.equal(await page.getByText("Study area 8787").count(), 1);
  assert.equal(await workerCount.innerText(), "1/2");
  assert.equal(await pause.isDisabled(), true);
  assert.equal(await nodeReads.locator("time").count(), 3);
  await page.screenshot({ path: path.join(artifacts, "node-stale-1280-light.png"), fullPage: true, animations: "disabled" });
  await page.evaluate(() => { window.__nodeQA.mode = "ready"; });
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await waitForReadAlert(false);
  assert.equal(await pause.isEnabled(), true);
  results.push("Three read failures retain and label previous values, preserve last successful timestamps, disable Worker controls, and recover through inline Retry; download navigation invokes only its callback.");
  console.log("Retry passed");

  await page.evaluate(() => { window.__nodeQA.mode = "pending"; });
  await refresh.click();
  await page.waitForFunction(() => window.__nodeQA.releases.length > 0);
  assert.equal(await refresh.isDisabled(), true);
  await page.evaluate(() => { window.__nodeQA.mode = "ready"; window.__nodeQA.releases.splice(0).forEach(read => read.release()); });
  await refresh.waitFor({ state: "visible" });
  await page.waitForFunction(() => ![...document.querySelectorAll("button")].find(button => button.textContent === "Refresh")?.disabled);
  assert(Object.values(await page.evaluate(() => window.__nodeQA.maxActive)).every(value => value === 1));
  results.push("Manual refresh and polling do not overlap while a read is in flight.");
  console.log("No overlap passed");

  await page.evaluate(() => { window.__nodeQA.holdPorts = [8787, 8788]; });
  await refresh.click();
  await page.waitForFunction(() => window.__nodeQA.releases.some(read => read.port === 8787));
  await page.evaluate(() => window.__nodePort(8788));
  await page.getByText("http://127.0.0.1:8788", { exact: true }).waitFor();
  assert.equal(await page.getByText("http://192.0.2.1:8787", { exact: true }).count(), 0);
  assert.equal(await workerCount.innerText(), "—");
  await page.waitForFunction(() => window.__nodeQA.releases.some(read => read.port === 8788));
  await page.evaluate(() => {
    window.__nodeQA.holdPorts = [];
    const current = window.__nodeQA.releases.filter(read => read.port === 8788);
    window.__nodeQA.releases = window.__nodeQA.releases.filter(read => read.port !== 8788);
    current.forEach(read => read.release());
  });
  await page.getByText("Study area 8788").waitFor();
  await page.evaluate(() => window.__nodeQA.releases.splice(0).forEach(read => read.release()));
  await page.waitForFunction(() => window.__nodeQA.active['get_node_runtime_status:8787'] === 0);
  assert.deepEqual(await page.evaluate(() => window.__nodeStore.getSnapshot().nodeRuntime.lanUrls), ["http://192.0.2.1:8788"]);
  assert.equal(await page.getByText("Study area 8787").count(), 0);
  results.push("Changing controller port immediately hides the old address/counts; late responses from the previous port cannot overwrite the new store snapshot.");
  console.log("Port change passed");

  const longUrl = `https://controller-${"research-region-".repeat(6)}.example.invalid:8788`;
  const completePairingCode = "cc4f7012-7da9-4e15-817e-3e98245ce319";
  await page.evaluate(({ longUrl, completePairingCode }) => {
    window.__nodeQA.longUrl = longUrl;
    window.__nodePairingCode(completePairingCode);
  }, { longUrl, completePairingCode });
  await refresh.click();
  await page.getByText(longUrl, { exact: true }).waitFor();

  const locales = {
    en: { download: "Open image download", address: "Controller URL", pairing: "Pairing code" },
    zh: { download: "前往影像下载", address: "主控地址", pairing: "配对码" },
    ja: { download: "画像ダウンロードを開く", address: "主制御 URL", pairing: "ペアリングコード" },
    es: { download: "Abrir descarga de imágenes", address: "URL del controlador", pairing: "Código de enlace" },
  };
  for (const [locale, text] of Object.entries(locales)) {
    console.log("Checking locale", locale);
    await page.evaluate(locale => window.__nodeLanguage(locale), locale);
    await page.getByRole("button", { name: text.download, exact: true }).waitFor();
    assert((await page.locator(".node-controller-status").innerText()).includes(text.address));
    assert((await page.locator(".node-controller-status").innerText()).includes(text.pairing));
    assert((await page.locator("h1").innerText()).includes("PanoOne"));
    for (const mode of ["light", "dark"]) {
      await page.evaluate(mode => {
        localStorage.setItem("panoon.theme.v2", mode);
        window.dispatchEvent(new StorageEvent("storage", { key: "panoon.theme.v2", newValue: mode, storageArea: localStorage }));
      }, mode);
      await page.waitForFunction(mode => document.documentElement.dataset.theme === mode, mode);
      for (const size of [
        { viewport: 1280, container: 1020 },
        { viewport: 980, container: 880 },
        { viewport: 980, container: 714 },
        { viewport: 398, container: 350 },
      ]) {
        await page.setViewportSize({ width: size.viewport, height: size.viewport < 980 ? 844 : 820 });
        await page.evaluate(width => window.__nodeContainerWidth(width), size.container);
        await page.waitForFunction(width => Math.abs(document.querySelector('[data-testid="node-layout-container"]').getBoundingClientRect().width - width) < 1, size.container);
        const measure = await page.evaluate(({ longUrl, completePairingCode }) => {
          const table = document.querySelector('.node-read-status table') || document.querySelector('table.node-read-status');
          const rectangle = element => {
            const { x, y, width, height, right, bottom } = element.getBoundingClientRect();
            return { x, y, width, height, right, bottom };
          };
          const codes = [...document.querySelectorAll('.node-controller-status code')];
          const valueVisibility = value => {
            const element = codes.find(code => code.textContent === value);
            if (!element) return { found: false };
            const style = getComputedStyle(element);
            const range = document.createRange();range.selectNodeContents(element);
            const parent = element.getBoundingClientRect();
            return {
              found: true, textOverflow: style.textOverflow, whiteSpace: style.whiteSpace,
              clipped: element.scrollWidth > element.clientWidth + 1 && ["hidden", "clip"].includes(style.overflowX),
              lines: [...range.getClientRects()].map(rect => ({ x: rect.x, right: rect.right, y: rect.y })),
              bounds: rectangle(element), parent: rectangle(element.parentElement),
            };
          };
          return {
            overflow: document.documentElement.scrollWidth > innerWidth + 1,
            minBadge: Math.min(...[...document.querySelectorAll('.node-workbench [data-slot="badge"]')].map(element => parseFloat(getComputedStyle(element).fontSize))),
            codes: [...document.querySelectorAll('.node-workbench [data-slot="item-description"] code')].map(element => ({ text: element.textContent, size: parseFloat(getComputedStyle(element).fontSize) })),
            cardCount: document.querySelectorAll('.node-role-section[data-slot="card"]').length,
            table: table ? rectangle(table) : null,
            tableContainer: table ? rectangle(table.parentElement) : null,
            tableOverflow: table ? table.parentElement.scrollWidth > table.parentElement.clientWidth + 1 : true,
            rows: table ? [...table.rows].map(row => [...row.cells].map(rectangle)) : [],
            url: valueVisibility(longUrl), pairing: valueVisibility(completePairingCode),
            connection: rectangle(document.querySelector('.node-controller-status')),
            status: rectangle(document.querySelector('.node-read-status')),
          };
        }, { longUrl, completePairingCode });
        const detail = JSON.stringify({ locale, mode, ...size, measure });
        assert.equal(measure.overflow, false, detail);
        assert(measure.minBadge >= 12, JSON.stringify(measure));
        assert(measure.codes.length >= 2 && measure.codes.every(code => code.size >= 12));
        assert.equal(measure.cardCount, 1, detail);
        assert(measure.table && !measure.tableOverflow, detail);
        assert.equal(measure.rows.length, 4, detail);
        assert(measure.rows.every(row => row.length === 3), detail);
        for (const row of measure.rows.slice(1)) {
          row.forEach((cell, column) => {
            assert(Math.abs(cell.x - measure.rows[0][column].x) <= 1, detail);
            assert(Math.abs(cell.width - measure.rows[0][column].width) <= 1, detail);
          });
        }
        for (const value of [measure.url, measure.pairing]) {
          assert(value.found && !value.clipped && value.whiteSpace !== "nowrap", detail);
          assert(value.lines.every(line => line.x >= value.parent.x - 1 && line.right <= value.parent.right + 1), detail);
        }
        if (size.container <= 880) assert(measure.status.y >= measure.connection.bottom - 1, detail);
        if (size.container === 1020) assert(measure.status.x >= measure.connection.right - 1, detail);
        metrics.push({ locale, mode, ...size, ...measure });
        if (locale === "zh") await page.screenshot({ path: path.join(artifacts, `node-${locale}-${size.container}-${mode}.png`), fullPage: true, animations: "disabled" });
      }
    }
  }
  assert.equal((await page.evaluate(() => window.__nodeQA.calls)).some(call => call.command.startsWith("set_") || call.command.includes("start")), false);
  await page.goto("http://127.0.0.1:1429/.integration/node-refinement.html?mode=error", { waitUntil: "domcontentloaded" });
  await waitForReadAlert(true);
  await page.getByText("Controller task status is unavailable", { exact: true }).waitFor();
  assert.equal(await workerCount.innerText(), "—");
  assert.equal(await nodeReads.getByText("No successful read yet", { exact: true }).count(), 3);
  assert.equal(await nodeReads.locator("time").count(), 0);
  await page.evaluate(() => { window.__nodeQA.mode = "empty"; });
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await waitForReadAlert(false);
  assert.equal(await workerCount.innerText(), "0/0");
  await page.getByText("Open image download to start a task or configure controller and Worker connections.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Open image download", exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.__nodeQA.navigations), ["download"]);
  results.push("A first-read failure shows unavailable with unknown counts and no invented timestamp; retry to a genuinely empty successful snapshot shows 0/0 and a working next-step download entry.");
  assert.deepEqual(errors, []);
  results.push("Four locales and Calcite light/dark at actual 1020/880/714/350px containers preserve aligned three-column read tables, fully visible long URL/UUID values, 12px status badges and no page/table overflow; no connect, pause, or download command is invoked.");

  // Keep virtual time out of the existing navigation/visibility coverage. A fresh
  // fixture isolates the held reads, and the clock advances only below timeout.
  await page.clock.install();
  await page.goto("http://127.0.0.1:1429/.integration/node-refinement.html?mode=ready", { waitUntil: "domcontentloaded" });
  await page.getByText("Study area 8787").waitFor();
  await page.clock.pauseAt(await page.evaluate(() => Date.now()));
  const beforeBackgroundRead = await layoutGeometry();
  await page.evaluate(() => { window.__nodeQA.mode = "pending"; });
  await page.clock.runFor(2100);
  assertGeometryStable(beforeBackgroundRead, await layoutGeometry(), "Background refresh layout");
  assert((await page.evaluate(() => window.__nodeQA.releases.length)) > 0);
  assert.deepEqual(await page.locator('.node-read-status-item [data-slot="badge"]').allTextContents(), ["Current", "Current", "Current"]);
  assert.equal(await page.locator(".node-status").innerText(), "Serving");
  assert.equal(await refresh.getAttribute("aria-busy"), "false");
  assert.equal(await refresh.isEnabled(), true);
  assert.equal(await pause.isEnabled(), true);
  results.push("A held background poll preserves all three current labels, the online controller badge and enabled refresh/Worker affordances before snapshot expiry.");

  const activeCalls = await page.evaluate(() => window.__nodeQA.calls.length);
  await refresh.focus();
  await refresh.press("Enter");
  assertGeometryStable(beforeBackgroundRead, await layoutGeometry(), "Joined manual refresh layout");
  assert.equal(await refresh.getAttribute("aria-busy"), "true");
  assert.equal(await refresh.isDisabled(), true);
  assert.equal(await page.evaluate(() => window.__nodeQA.calls.length), activeCalls);
  assert.deepEqual(await page.locator('.node-read-status-item [data-slot="badge"]').allTextContents(), ["Current", "Current", "Current"]);
  await page.evaluate(() => { window.__nodeQA.mode = "ready"; window.__nodeQA.releases.splice(0).forEach(read => read.release()); });
  await page.clock.runFor(50);
  assert.equal(await refresh.getAttribute("aria-busy"), "false");
  assert.equal(await refresh.isEnabled(), true);
  assert(Object.values(await page.evaluate(() => window.__nodeQA.maxActive)).every(value => value === 1));
  results.push("A keyboard manual refresh joins the active background read, remains busy until completion and starts no duplicate request.");

  await page.evaluate(() => { window.__nodeQA.mode = "pending"; });
  await page.clock.runFor(2100);
  await page.clock.runFor(4100);
  assert.deepEqual(await page.locator('.node-read-status-item [data-slot="badge"]').allTextContents(), ["Snapshot stale", "Snapshot stale", "Snapshot stale"]);
  assert.equal(await pause.isDisabled(), true);
  assert.equal(await refresh.isEnabled(), true);
  await page.evaluate(() => { window.__nodeQA.mode = "ready"; window.__nodeQA.releases.splice(0).forEach(read => read.release()); });
  await page.clock.runFor(50);
  assert.equal(await pause.isEnabled(), true);
  assert.deepEqual(await page.locator('.node-read-status-item [data-slot="badge"]').allTextContents(), ["Current", "Current", "Current"]);
  assert.deepEqual(errors, []);
  results.push("A slow background read expires its six-second snapshot and disables Worker control; a successful response restores current status and controls.");
  console.log("Stable polling, manual join and expiry passed");
  results.push("Held background and keyboard manual refresh preserve Card, connection/read regions, table row geometry and the task section position without a layout jump.");
  const report = { buildId, results, metrics, limits: ["IPC responses are deterministic fixtures. Real controller transport failures, process ownership and native desktop window behavior are not exercised.", "Screenshots cover the React view in Chromium; the full App chrome is verified separately."] };
  writeFileSync(path.join(artifacts, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  writeFileSync(path.join(artifacts, "failure.json"), JSON.stringify({ error: String(error), pendingRequests: [...pendingRequests], errors, results, body: await page?.locator("body").innerText().catch(() => ""), diagnostic: await page?.evaluate(() => ({
    alerts: [...document.querySelectorAll('[role="alert"],.node-read-alert')].map(element => ({ html: element.outerHTML, rect: element.getBoundingClientRect().toJSON(), ancestors: [...function* () { for (let parent = element; parent; parent = parent.parentElement) yield parent; }()].map(parent => ({ tag: parent.tagName, role: parent.getAttribute('role'), ariaHidden: parent.getAttribute('aria-hidden'), inert: parent.inert, display: getComputedStyle(parent).display, visibility: getComputedStyle(parent).visibility, contentVisibility: getComputedStyle(parent).contentVisibility })) })),
    qa: { mode: window.__nodeQA.mode, calls: window.__nodeQA.calls, active: window.__nodeQA.active, pending: window.__nodeQA.releases.map(read => ({ command: read.command, port: read.port })) },
  })).catch(() => null) }, null, 2));
  await page?.screenshot({ path: path.join(artifacts, "failure.png"), fullPage: true, animations: "disabled" }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
