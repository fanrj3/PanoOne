// Focused React fixture for the distilled LAN flow. IPC is mocked; this does not claim native LAN coverage.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const output = path.resolve(".integration/lan-distill");
mkdirSync(output, { recursive: true });
const fixture = path.join(output, "fixture.tsx");
writeFileSync(fixture, `
import React,{useState} from 'react';import{createRoot}from'react-dom/client';
import { NotificationStack } from '../../src/components/feedback/NotificationStack';
import { notificationStore } from '../../src/controllers/notificationController';
window.__notifications = notificationStore;
import{AppThemeProvider}from'../../src/components/AppThemeProvider';import{WorkersView}from'../../src/views/WorkersView';import zh from'../../src/i18n/locales/zh.json';import'../../src/styles.css';
function Fixture(){const[visible,setVisible]=useState(true);const[setup,setSetup]=useState({controllerPort:28787,pairingCode:'123456',nodeMode:'controller',controllerUrl:'',nodeName:'研究电脑',maxWorkers:4,proxyPort:null,storageMode:'upload-back',outputDir:'',pairedControllers:[],storageValidation:null});window.__setup=setup;window.__setNodeVisible=setVisible;return <AppThemeProvider><NotificationStack labels={zh.notifications} language="zh"/><main style={{padding:20,minHeight:'100vh',maxWidth:820,margin:'auto'}}>{visible&&<WorkersView language="zh" workersSetup={setup} onSetWorkersSetup={setSetup} distributedWorkersSupported={false} workersUnitLabel="并发" workersLabels={zh.workers} onShowToast={()=>{}} onShowError={error=>window.__errors.push(String(error))}/>}</main></AppThemeProvider>}createRoot(document.getElementById('root')).render(<Fixture/>);
`);
const html = path.join(output, "index.html");
writeFileSync(html, '<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/'+path.relative(process.cwd(),fixture).replaceAll("\\", "/")+'"></script></body></html>');
const server = await createServer({ cacheDir: path.join(output, "vite-cache"), optimizeDeps: { entries: [html] }, server: { host: "127.0.0.1", port: 1441, strictPort: true, hmr: false, watch: { ignored: ["**/.integration/**", "**/src-tauri/**", "**/.git/**"] } } });
let browser;
try {
  await server.listen();
  const executablePath = process.env.PANOON_BROWSER_PATH || ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
  assert(executablePath, "An installed Chromium browser is required");
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  await context.route(/^https?:\/\//, route => new URL(route.request().url()).hostname === "127.0.0.1" ? route.fallback() : route.abort());
  await context.addInitScript(() => { localStorage.setItem("panoon.palette.v1", "calcite"); localStorage.setItem("panoon.theme.v2", "light"); window.__errors=[]; window.__lan={calls:[],running:true,lanSharingEnabled:false,connected:false,workerPaused:false,controllerManaged:true,controllerHasWorker:false,identityCode:'000123',allowDiscovery:false}; });
  const page = await context.newPage();
  await page.route("**/src/lib/invoke.ts*", route => route.fulfill({ contentType: "application/javascript", body: `
    export const isTauri=()=>true;
    export async function invoke(command,args={}){const q=window.__lan;q.calls.push({command,args});
      const worker={nodeId:'node-1',name:'研究电脑',version:'0.6.4',state:q.workerPaused?'paused':'running',pauseRequested:q.workerPaused,controlUpdatedAtMillis:1,online:true,heartbeatAgeMillis:400,connection:{status:'online',heartbeatAgeMillis:400},capacity:{maxWorkers:4},current:{jobId:'job-1',taskId:'task-1',panoid:'pano-1'},metrics:{bytesPerSecond:q.workerPaused?0:1572864,activeBytesPerSecond:q.workerPaused?0:1572864,imagesPerMinute:q.workerPaused?0:8,success:24,failed:1,totalBytes:52428800,lastHeartbeatMillis:Date.now()}};
      if(q.workerStatus){worker.connection.status=q.workerStatus;worker.online=q.workerStatus==='online';}
      const connection={serverUrl:'http://192.168.1.20:8787',nodeId:'node-1',nodeName:q.workerName||'研究电脑',controllerId:'controller-1',connectionState:q.connectionState||'connected',pid:2,startedAtMillis:1,command:''};
      const runtime={controllerRunning:q.running,lanSharingEnabled:q.lanSharingEnabled,controllerManaged:q.controllerManaged,controllerPid:q.running?1:null,controllerStartedAtMillis:1,controllerCommand:'',workerRunning:q.connected,workerPid:q.connected?2:null,workerStartedAtMillis:null,workerCommand:'',lanUrls:['http://192.168.1.8:28787'],workers:q.connected?[connection]:[]};
      const job={jobId:'job-1',state:'running',progress:{total:60,completed:24,failed:1,percent:42,etaMillis:180000},options:{name:'研究区影像'}};
      if(command==='get_node_runtime_status')return runtime;
      if(command==='ensure_local_service'){q.running=true;if(q.rotateCode){q.identityCode='001234';q.rotateCode=false;}return{...runtime,controllerRunning:true};}
      if(command==='set_local_controller_sharing'){if(args.enabled&&q.connected)throw Error('Stop contributing first');q.lanSharingEnabled=args.enabled;return{...runtime,lanSharingEnabled:args.enabled};}
      if(command==='stop_controller_node'){q.running=false;q.rotateCode=true;return{...runtime,controllerRunning:false};}
      if(command==='get_local_controller_pairing')return{ok:true,pairingCode:q.identityCode,controllerId:'controller-1',controllerName:'研究主控'};
      if(command==='pair_lan_controller'){
        if(q.pendingPair)await q.pendingPair;
        if(q.pairDelayMs)await new Promise(resolve=>setTimeout(resolve,q.pairDelayMs));q.completedPairs=(q.completedPairs||0)+1;const success=String(args.pairingCode)==='654321'||(String(args.pairingCode)==='000007'&&(Boolean(args.serverUrl)||q.allowDiscovery));return{ok:success,serverUrl:success?'http://192.168.1.20:8787':'',controllerId:'controller-1',controllerName:'研究主控',protocolVersion:'p3.2',latencyMs:5,discoveryMethod:args.serverUrl?'manual':'lan',message:success?'':q.failureMessage||'局域网发现超时，请检查网络后重试。',diagnostics:[{stage:'discovery',status:success?'passed':'failed',message:success?'已发现主控':'局域网发现超时：检查同一网络与 UDP 防火墙。'},{stage:'identity',status:success?'passed':'pending',message:success?'身份已验证':'等待主控地址。'},{stage:'protocol',status:success?'passed':'pending',message:success?'协议兼容':'尚未检查协议。'}]};}
      if(command==='start_worker_node'){if(q.lanSharingEnabled)throw Error('Close LAN first');q.connected=true;q.workerName=args.request.nodeName;return{runtime:{...runtime,workerRunning:true,workers:[{...connection,nodeName:q.workerName}]},channel:null};}
      if(command==='get_distributed_workers'&&q.readFailed)throw new Error('Worker status unavailable');
      if(command==='get_distributed_workers'){const present=String(args.serverUrl).includes('192.168.1.20')||q.controllerHasWorker;return{workers:present?[worker]:[],summary:{total:present?1:0,online:present?1:0,running:present&&!q.workerPaused?1:0,paused:present&&q.workerPaused?1:0},compatibility:{workerControl:{pauseResume:true,pauseMode:'graceful'}},serverTimeMillis:Date.now()};}
      if(command==='get_distributed_jobs')return{jobs:String(args.serverUrl).includes('192.168.1.20')||q.controllerHasWorker?[job]:[]};
      if(command==='set_distributed_worker_paused'){q.workerPaused=Boolean(args.paused);return{changed:true,worker:{...worker,pauseRequested:q.workerPaused,state:q.workerPaused?'paused':'running',metrics:{...worker.metrics,bytesPerSecond:q.workerPaused?0:1572864,activeBytesPerSecond:q.workerPaused?0:1572864}},controller:{action:args.paused?'pause':'resume'},serverTimeMillis:Date.now()};}
      if(command==='stop_worker_node'){q.connected=false;q.workerPaused=false;return{...runtime,workers:[],workerRunning:false,workerPid:null};}
      if(command==='kernel_request'){
        const joinUrl='panoone://join?fp=fixture&origin=https%3A%2F%2F127.0.0.1%3A29331';
        const pairing=q.p4Open?{open:true,code:'000089',joinUrl,localOnly:true,remainingMs:570000}:{open:false};
        if(args.path==='/v2/nodes/pairing')return{status:200,body:pairing};
        if(args.path==='/v2/nodes/pairing/open'){q.p4Open=true;return{status:200,body:{...pairing,open:true,code:'000089',joinUrl,localOnly:true}};}
        if(args.path==='/v2/nodes/pairing/close'){q.p4Open=false;return{status:200,body:{open:false}};}
        if(args.path==='/v2/nodes/executors')return{status:200,body:{executors:q.p4Registered?[{nodeId:'p4-1',nodeName:'测试执行器',concurrency:4,activeLeases:['lease-1'],lastSeenAt:Date.now()-(q.p4Age||0),directive:q.p4Directive}]:[]}};
        if(args.path.startsWith('/v2/nodes/executors/p4-1/')){
          if(q.directiveFails)return{status:404,body:{error:{code:'executor_not_registered',message:'Executor unavailable'}}};
          q.p4Directive=args.path.split('/').pop();
          return{status:200,body:{nodeId:'p4-1',directive:q.p4Directive}};
        }
      }
      throw Error('Unexpected IPC '+command);
    }` }));
  const errors=[]; page.on('pageerror',error=>errors.push(error.message));
  const contrastSamples=[];
  async function settleAppearance() {
    await page.evaluate(async () => {
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const finite=document.getAnimations().filter(animation=>animation.effect?.getTiming().iterations!==Infinity);
      await Promise.all(finite.map(animation=>animation.finished.catch(()=>undefined)));
    });
  }
  async function assertContrast(selector, label, minimum=4.5) {
    const locator=page.locator(selector).first();
    if(await locator.count()===0)return;
    const contrast = await locator.evaluate(element => {
      // Let the browser resolve CSS Color 4 / semantic tokens to actual sRGB pixels.
      const canvas=document.createElement('canvas');canvas.width=canvas.height=1;const ctx=canvas.getContext('2d',{willReadFrequently:true});
      const chain=[];for(let current=element;current;current=current.parentElement)chain.unshift(current);
      ctx.fillStyle='white';ctx.fillRect(0,0,1,1);
      for(const current of chain){ctx.fillStyle=getComputedStyle(current).backgroundColor;ctx.fillRect(0,0,1,1);}
      const background=Array.from(ctx.getImageData(0,0,1,1).data).slice(0,3);
      ctx.fillStyle=getComputedStyle(element).color;ctx.fillRect(0,0,1,1);
      const foreground=Array.from(ctx.getImageData(0,0,1,1).data).slice(0,3);
      const luminance=values=>{const linear=value=>{const channel=value/255;return channel<=.04045?channel/12.92:((channel+.055)/1.055)**2.4;};return .2126*linear(values[0])+.7152*linear(values[1])+.0722*linear(values[2]);};
      const fg=luminance(foreground),bg=luminance(background);
      return{ratio:(Math.max(fg,bg)+.05)/(Math.min(fg,bg)+.05),foreground,background};
    });
    contrastSamples.push({label,theme:await page.locator('html').getAttribute('data-theme'),...contrast});
    assert(contrast.ratio>=minimum,`${label} contrast must be at least ${minimum}:1, got ${contrast.ratio.toFixed(2)} (fg ${contrast.foreground.join(',')} / bg ${contrast.background.join(',')})`);
  }
  async function capture(label) {
    for (const theme of ['light','dark']) {
      await page.evaluate(theme=>{const oldValue=localStorage.getItem('panoon.theme.v2');localStorage.setItem('panoon.theme.v2',theme);window.dispatchEvent(new StorageEvent('storage',{key:'panoon.theme.v2',oldValue,newValue:theme,storageArea:localStorage}));},theme);
      await page.locator(`html[data-theme="${theme}"]`).waitFor();
      await settleAppearance();
      await assertContrast('.node-entry-button','Primary entry action');
      await assertContrast('.node-code-display span','Controller pairing digit',3);
      await assertContrast('.node-pair-prompt','Pairing prompt');
      await assertContrast('.node-contribution-metrics dt','Contribution label');
      await assertContrast('.node-contribution-heading h3','Controller identity');
      await assertContrast('.node-p4-muted','P4 pairing message');
      for (const width of [1280,390]) {
        await page.setViewportSize({width,height:width===390?844:900});
        await page.screenshot({path:path.join(output,`${label}-${theme}-${width}.png`),fullPage:true});
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,`${label} ${width}px must not overflow: ${JSON.stringify(await page.evaluate(()=>({innerWidth,documentWidth:document.documentElement.scrollWidth,bodyWidth:document.body.scrollWidth,bodyRect:document.body.getBoundingClientRect().toJSON(),offenders:[...document.querySelectorAll('*')].filter(el=>el.scrollWidth>el.clientWidth+1||el.getBoundingClientRect().left<0||el.getBoundingClientRect().right>innerWidth).slice(-12).map(el=>[el.tagName,String(el.className),el.clientWidth,el.scrollWidth,Math.round(el.getBoundingClientRect().left),Math.round(el.getBoundingClientRect().right)])})))}`);
      }
    }
    await page.setViewportSize({width:1280,height:900});
    await page.evaluate(()=>{localStorage.setItem('panoon.theme.v2','light');window.dispatchEvent(new StorageEvent('storage',{key:'panoon.theme.v2',newValue:'light',storageArea:localStorage}));});
    await page.locator('html[data-theme="light"]').waitFor();
  }
  await page.goto('http://127.0.0.1:1441/'+path.relative(process.cwd(),html).replaceAll("\\", "/"));
  assert.equal(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches),true,'Fixture must exercise reduced-motion behavior');
  const entries=page.locator('.node-entry-button');
  await entries.nth(0).waitFor();
  assert.equal(await entries.count(),2,'Initial view exposes exactly two collaboration entries');
  assert.equal(await page.getByText('配对码',{exact:true}).count(),0);
  await capture('entry');
  await page.evaluate(() => window.__notifications.publish({
    id: 'success', title: 'Done', kind: 'download', body: '1 image', tone: 'success', keep: true
  }));
  const success = page.locator('.app-notification-card[data-tone="success"]');
  await success.waitFor();
  await success.hover();
  await page.waitForTimeout(5200);
  assert(await success.isVisible(), 'hovering a success should keep the actions readable');
  await page.mouse.move(5, 10);
  await success.waitFor({ state: 'detached', timeout: 8000 });
  assert.equal(await page.evaluate(() => window.__notifications.getSnapshot().items.find(item => item.id === 'success')?.onScreen), false);
  await page.evaluate(() => window.__notifications.clearAll());
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await entries.nth(0).click();
  await page.locator('.node-name-step').waitFor();
  const activeStageAnimation = await page.locator('.node-stage').evaluate(element => element.getAnimations({subtree:true}).some(animation => animation.playState === 'running' && animation.effect?.getTiming().iterations!==Infinity));
  assert.equal(activeStageAnimation,true,'Normal motion should animate the entry-to-flow continuity');
  await settleAppearance();
  assert.equal(await page.locator('.node-stage').evaluate(element => element.getAnimations({subtree:true}).some(animation => animation.playState === 'running' && animation.effect?.getTiming().iterations!==Infinity)),false,'Stage continuity animation should settle');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button',{name:'确认并开启',exact:true}).click();
  await page.getByText('让另一台设备输入此配对码',{exact:true}).waitFor();
  await page.locator('.node-waiting [data-task-motion="pairing"]').waitFor();
  const pairing = page.locator('.node-waiting [data-task-motion="pairing"]');
  assert.equal(await pairing.evaluate(icon => icon.getAnimations({subtree:true}).length),0);
  await page.emulateMedia({reducedMotion:'no-preference'});
  const orbit = await pairing.evaluate(icon => {
    const animations = icon.getAnimations({subtree:true});
    const period = animations.find(a => a.animationName === "task-pair-orbit").effect.getTiming().duration;
    animations.forEach(a => a.pause());
    const at = time => {
      animations.forEach(a => { a.currentTime = time; });
      return [...icon.querySelectorAll('circle')].map(circle => {
        const point = new DOMPoint(circle.cx.baseVal.value,circle.cy.baseVal.value).matrixTransform(circle.getCTM());
        return [point.x,point.y];
      });
    };
    return [at(0), at(period/2), at(period-1), at(period+1)];
  });
  assert(orbit[0][0][0] < orbit[0][1][0] && orbit[1][0][0] > orbit[1][1][0], 'Pairing exchanges both positions');
  for (const i of [0,1]) {
    const [x,y] = orbit[2][i], [nextX,nextY] = orbit[3][i];
    assert(Math.hypot(nextX-x,nextY-y) < .1, 'Each dot closes its own orbit without a jump');
  }
  await page.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await page.locator('.node-code-display span').count(),6,'Controller exposes six code digits');
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='ensure_local_service').length),1);
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='get_local_controller_pairing').length),1);
  assert.equal(await page.evaluate(()=>window.__setup.pairingCode),'000123','Persist the actual running controller code, preserving leading zeros');
  assert.equal(await page.locator('.node-code-display').innerText(),'0\n0\n0\n1\n2\n3');
  assert.deepEqual(await page.evaluate(()=>window.__lan.calls.find(call=>call.command==='ensure_local_service').args),{controllerPort:28787,pairingCode:null,proxyPort:null,controllerName:"PanoOne Controller"});
  await capture('controller');
  // Trigger the same refresh used when the desktop window becomes visible.
  const refreshNodes = patch => page.evaluate(changes => {
    Object.assign(window.__lan, changes);
    document.dispatchEvent(new Event('visibilitychange'));
  }, patch);
  const offline = '[data-task-motion="offline"]';
  const workerRow = page.locator('.node-peer');
  const banner = page.locator('.app-notification-card');
  await refreshNodes({controllerHasWorker:true});
  await workerRow.locator('i[data-online=true]').waitFor();
  await page.emulateMedia({reducedMotion:'no-preference'});
  await refreshNodes({workerStatus:'offline'});
  await workerRow.getByText('已离线').waitFor();
  const signal = workerRow.locator(offline);
  assert.equal(await signal.getAttribute('aria-hidden'),'true');
  await banner.locator(offline + ':has(.task-offline-mark)').waitFor();
  const originalSignal = await signal.elementHandle();
  const phases = await signal.evaluate(icon => {
    const animations = icon.getAnimations({subtree:true});
    const core = icon.querySelector('.task-offline-core');
    const ring = icon.querySelector('.task-offline-ring');
    const mark = icon.querySelector('.task-offline-mark');
    function sample() {
      return {
        core: Number(getComputedStyle(core).opacity),
        mark: Number(getComputedStyle(mark).opacity),
        ring: Number(getComputedStyle(ring).opacity),
        width: mark.getBoundingClientRect().width,
      };
    }
    const at = fraction => {
      for (const a of animations) {
        a.pause();
        a.currentTime = a.effect.getTiming().duration * fraction;
      }
      return sample();
    };
    const start = at(0), middle = at(.5), last = at(.999);
    animations.forEach(a => a.finish());
    return {start, middle, last, settled:sample()};
  });
  assert.equal(phases.start.core, 1);
  assert.equal(phases.middle.mark, 0);
  assert(phases.middle.ring < phases.settled.ring);
  assert.equal(phases.settled.core, 0);
  assert.equal(phases.settled.mark, 1);
  assert(phases.settled.width > 0 && Math.abs(phases.last.width - phases.settled.width) < .05,
    'The final frame matches the resting offline glyph');
  await refreshNodes({});
  await settleAppearance();
  assert(await originalSignal.evaluate(node=>node.isConnected),'Polling must keep the original offline icon');
  assert.equal(await signal.evaluate(node=>node.getAnimations({subtree:true}).length),0,'Offline settles after one play');
  await refreshNodes({workerStatus:'online'});
  await workerRow.locator('i[data-online=true]').waitFor();
  assert.equal(await page.locator(offline).count(),0,'Reconnection clears the row and warning');
  await refreshNodes({workerStatus:'left'});
  await workerRow.getByText('已退出').waitFor();
  assert.equal(await page.locator(offline).count(),0,'An intentional exit is distinct from a lost connection');
  await refreshNodes({controllerHasWorker:false,workerStatus:'online'});
  await page.locator('.node-waiting').waitFor();
  await page.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await page.getByRole('button',{name:'返回',exact:true}).count(),0,'An open LAN room cannot return to role selection');
  assert.equal(await entries.count(),0,'An open LAN room must not expose join-self entry');
  await page.evaluate(()=>window.__setNodeVisible(false));
  await page.locator('.node-stage').waitFor({state:'detached'});
  await page.evaluate(()=>window.__setNodeVisible(true));
  await page.getByRole('button',{name:'关闭局域网',exact:true}).waitFor();
  await page.locator('.node-code-display span').first().waitFor();
  assert.equal(await page.locator('.node-code-display span').count(),6,'Open controller state and actual code survive navigation remount');
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='ensure_local_service').length),1,'Returning to nodes must not reopen the controller');
  await page.getByRole('button',{name:'关闭局域网',exact:true}).click();
  await entries.nth(1).waitFor();
  assert.equal(await page.evaluate(()=>window.__lan.running),true,'Closing LAN must leave the background service running');
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='stop_controller_node').length),0,'Closing LAN must not stop the local controller process');
  await entries.nth(1).click();
  const slots=page.locator('[data-slot="otp-input-slot"]');
  assert.equal(await page.locator('input').count(),6,`Expected six OTP slots, saw ${await page.locator('input').count()}`);
  assert.equal(await slots.count(),6);
  await capture('worker-code');
  // Filling the sixth slot starts discovery immediately. Edit while the code is
  // incomplete, then hold the mock response so the checking state is observable.
  await page.evaluate(()=>{
    const lan = window.__lan;
    lan.pendingPair = new Promise(resolve => { lan.finishPair = resolve; });
  });
  await slots.first().focus();
  await page.keyboard.insertText('65432');
  await slots.nth(4).click();await page.keyboard.type('0');
  await slots.nth(4).click();await page.keyboard.type('2');
  assert.equal(await page.evaluate(()=>window.__lan.calls.some(call=>call.command==='pair_lan_controller')),false,'An incomplete code must not start discovery');
  await page.keyboard.type('1');
  await page.locator('.node-stage[data-stage="checking"]').waitFor();
  await page.locator('.node-pair-steps [data-status="active"] [data-task-motion="pairing"]').waitFor();
  assert.equal(await page.locator('[data-slot="otp-input-slot"]:disabled').count(),6,'Discovery locks all six slots');
  await page.keyboard.type('01');
  assert.deepEqual(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='pair_lan_controller').map(call=>call.args.pairingCode)),['654321'],'Further typing must not restart discovery');
  await page.evaluate(()=>{window.__lan.finishPair();delete window.__lan.pendingPair;delete window.__lan.finishPair;});
  await page.getByText('已找到主控',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='pair_lan_controller').length),1,'Rapid OTP edits must not duplicate a pairing handshake');
  assert.equal(await slots.count(),0,'Successful discovery advances from code entry to naming');
  assert.equal(await page.getByLabel('工作节点名称',{exact:true}).evaluate(element => document.activeElement === element),true,'Name field should receive focus after pairing');
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='start_worker_node').length),0,'Worker process waits for naming confirmation');
  assert.equal(await page.locator('.node-pair-steps li[data-status="done"]').count(),3);
  assert.equal(await page.locator('.node-pair-steps [data-task-motion]').count(),0);
  await capture('worker-name');
  await page.getByLabel('工作节点名称',{exact:true}).fill('东区 Worker');
  await page.getByRole('button',{name:'确认并连接',exact:true}).click();
  await page.locator('.node-contribution').waitFor();
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='start_worker_node').length),1);
  assert((await page.locator('.node-contribution').innerText()).includes('研究区影像'));
  assert((await page.locator('.node-contribution').innerText()).includes('1.5 MB/s'));
  assert((await page.locator('.node-contribution').innerText()).includes('24影像'));
  await capture('worker-contribution');
  const contribution = page.locator('.node-contribution-heading');
  await refreshNodes({readFailed:true});
  await page.getByText('Worker status unavailable').waitFor();
  assert.equal(await contribution.locator(offline).count(),0,'A failed read alone is not a disconnect');
  await refreshNodes({connectionState:'reconnecting'});
  await contribution.locator(offline).waitFor();
  assert((await contribution.innerText()).includes('正在重连'));
  await refreshNodes({connectionState:'connected',readFailed:false});
  await contribution.locator('i[data-online=true]').waitFor();
  assert.equal(await contribution.locator(offline).count(),0);
  assert.equal(await page.getByRole('button',{name:'返回',exact:true}).count(),0,'A connected Worker must stay in its room until disconnected');
  await page.evaluate(()=>window.__setNodeVisible(false));
  await page.locator('.node-stage').waitFor({state:'detached'});
  await page.evaluate(()=>window.__setNodeVisible(true));
  await page.locator('.node-contribution').waitFor();
  assert.equal(await entries.count(),0,'Worker room survives navigation remount without showing role selection');
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='start_worker_node').length),1,'Remount must not start a duplicate Worker');
  assert(await page.evaluate(()=>window.__lan.calls.some(call=>call.command==='get_distributed_jobs'&&call.args.pairingCode==='654321')),'Remote task summaries must carry the saved contribution pairing credential');
  const palettePrimary=[];
  for(const [palette,flavor,theme] of [['everforest','mocha','dark'],['catppuccin','latte','light'],['catppuccin','mocha','dark']]) {
    await page.evaluate(({palette,flavor,theme})=>{
      for(const [key,value] of [['panoon.palette.v1',palette],['panoon.catppuccin.flavor.v1',flavor],['panoon.theme.v2',theme]]) {
        localStorage.setItem(key,value);window.dispatchEvent(new StorageEvent('storage',{key,newValue:value,storageArea:localStorage}));
      }
    },{palette,flavor,theme});
    await page.locator(`html[data-palette="${palette}"][data-flavor="${flavor}"][data-theme="${theme}"]`).waitFor();
    await settleAppearance();
    palettePrimary.push(await page.locator('html').evaluate(element=>getComputedStyle(element).getPropertyValue('--primary')));
    await assertContrast('.node-contribution-metrics dt',`${palette} ${flavor} contribution label`);
    await assertContrast('.node-contribution-heading h3',`${palette} ${flavor} controller identity`);
    await page.setViewportSize({width:390,height:844});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,`${palette} narrow contribution must not overflow`);
    await page.screenshot({path:path.join(output,`worker-contribution-${palette}-${flavor}-${theme}-390.png`),fullPage:true});
  }
  assert.equal(new Set(palettePrimary).size,3,'Contribution view must retain each selected palette');
  await page.evaluate(()=>{for(const [key,value]of[['panoon.palette.v1','calcite'],['panoon.theme.v2','light']]){localStorage.setItem(key,value);window.dispatchEvent(new StorageEvent('storage',{key,newValue:value,storageArea:localStorage}));}});
  await page.locator('html[data-palette="calcite"][data-theme="light"]').waitFor();
  await page.setViewportSize({width:1280,height:900});
  await settleAppearance();
  await page.getByRole('button',{name:'管理连接'}).click();
  await page.getByRole('button',{name:'暂停贡献',exact:true}).click();
  await page.getByRole('button',{name:'管理连接'}).click();
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='set_distributed_worker_paused'&&call.args.paused===true).length),1);
  await page.getByRole('button',{name:'管理连接'}).click();
  await page.getByRole('button',{name:'恢复贡献',exact:true}).click();
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='set_distributed_worker_paused'&&call.args.paused===false).length),1);
  await page.keyboard.press('Escape');
  await page.screenshot({path:path.join(output,'worker-connected.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,'Narrow worker view must not overflow');
  await page.screenshot({path:path.join(output,'worker-connected-390.png'),fullPage:true});
  await page.setViewportSize({width:1280,height:900});
  await page.getByRole('button',{name:'管理连接'}).click();
  await page.getByRole('button',{name:'停止贡献',exact:true}).click();
  const retryOtp=page.locator('input').first();
  await page.evaluate(()=>{window.__lan.failureMessage='局域网发现超时。请确认研究楼主控与当前设备在同一网络，并检查主控允许通信后再次尝试；如校园网络限制自动发现，可填写主控当前地址继续验证。';});
  await retryOtp.fill('000007');
  await page.getByText('连接未成功',{exact:true}).waitFor();
  assert.equal(await page.locator('.node-pair-steps li[data-status="failed"]').count(),1);
  await capture('worker-error');
  await page.getByRole('button',{name:'重试',exact:true}).click();
  await page.getByText('连接未成功',{exact:true}).waitFor();
  await page.getByRole('button',{name:'无法自动发现？输入主控地址',exact:true}).click();
  await page.getByLabel('无法自动发现？输入主控地址',{exact:true}).fill('http://192.168.1.20:8787');
  await page.getByRole('button',{name:'使用地址重试',exact:true}).click();
  await page.getByText('已找到主控',{exact:true}).waitFor();
  assert.equal(await page.getByLabel('工作节点名称',{exact:true}).evaluate(element => document.activeElement === element),true,'Manual recovery should return focus to the name field');
  await page.getByLabel('工作节点名称',{exact:true}).fill('东区 Worker');
  await page.getByRole('button',{name:'确认并连接',exact:true}).click();
  await page.locator('.node-contribution').waitFor();
  assert.equal(await page.locator('.node-contribution').evaluate(element => getComputedStyle(element).opacity), '1', 'Connected contribution surface must remain visible after transition');
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='start_worker_node').length),2);
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='pair_lan_controller').at(-1).args.pairingCode),'000007');
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='pair_lan_controller').at(-1).args.serverUrl),'http://192.168.1.20:8787');
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='start_worker_node').at(-1).args.request.pairingCode),'000007');
  await page.evaluate(()=>{ document.documentElement.dataset.theme='dark'; });
  await page.screenshot({path:path.join(output,'worker-connected-dark.png'),fullPage:true});
  assert.deepEqual(await page.evaluate(()=>window.__errors),[]);
  await page.reload();
  await page.locator('.node-entry-button').first().waitFor();
  await page.evaluate(()=>{window.__lan.identityCode='ABCD2345';window.__lan.controllerHasWorker=true;});
  await page.getByRole('button',{name:'开启主控',exact:true}).click();
  await page.getByRole('button',{name:'确认并开启',exact:true}).click();
  await page.getByRole('button',{name:'停止主控并更新配对码',exact:true}).waitFor();
  await page.getByRole('button',{name:'停止主控并更新配对码',exact:true}).click();
  await page.getByText('主控仍有工作节点或任务在工作，请先停止贡献并完成任务。',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='stop_controller_node').length),0,'Legacy migration must not interrupt active contribution');
  assert.equal(await page.evaluate(()=>window.__setup.pairingCode),'ABCD2345','A running legacy code remains unchanged until successful migration');
  await page.evaluate(()=>{window.__lan.controllerHasWorker=false;window.__errors=[];});
  await page.getByRole('button',{name:'停止主控并更新配对码',exact:true}).click();
  await page.locator('.node-code-display').waitFor();
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='stop_controller_node').length),1);
  assert.equal(await page.evaluate(()=>window.__setup.pairingCode),'001234','Successful idle migration persists only the new service actual code');
  await page.reload();
  await page.locator('.node-entry-button').first().waitFor();
  await page.evaluate(()=>{window.__lan.identityCode='EXTERNAL1';window.__lan.controllerManaged=false;});
  await page.getByRole('button',{name:'开启主控',exact:true}).click();
  await page.getByRole('button',{name:'确认并开启',exact:true}).click();
  await page.getByRole('button',{name:'停止主控并更新配对码',exact:true}).click();
  await page.getByText('此主控由其他程序启动，请在原程序中停止后再开启主控。',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='stop_controller_node').length),0,'External controllers must remain under their original owner');
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.reload();
  await entries.nth(0).waitFor();
  await entries.nth(0).focus();
  await page.keyboard.press('Tab');
  assert.equal(await entries.nth(1).evaluate(element=>element===document.activeElement),true,'Keyboard order should move from Start controller to Connect controller');
  await page.keyboard.press('Enter');
  await page.locator('.node-code-inputs').waitFor();
  await settleAppearance();
  const keyboardOtp=page.locator('input').first();
  assert.equal(await keyboardOtp.evaluate(element=>element===document.activeElement),true,'Opening connect by keyboard should focus the OTP input');
  await page.evaluate(()=>{window.__lan.pairDelayMs=600;window.__lan.allowDiscovery=true;});
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  await page.evaluate(()=>navigator.clipboard.writeText('000007'));
  await page.keyboard.press('ControlOrMeta+V');
  await page.locator('.node-stage[data-stage="checking"]').waitFor();
  await page.getByRole('button',{name:'返回',exact:true}).click();
  await page.waitForFunction(()=>window.__lan.completedPairs===1);
  assert.equal(await entries.count(),2,'Returning during discovery must keep the entry view after the old response arrives');
  assert.equal(await page.locator('.node-name-step').count(),0,'Cancelled discovery must not surface a stale naming step');
  assert.equal(await page.evaluate(()=>window.__lan.calls.filter(call=>call.command==='start_worker_node').length),0,'Cancelled discovery must not start a Worker');
  await page.evaluate(()=>{window.__lan.pairDelayMs=0;Element.prototype.animate=undefined;});
  await entries.nth(1).click();
  await page.locator('input').first().fill('654321');
  await page.getByLabel('工作节点名称',{exact:true}).waitFor();
  assert.equal(await page.getByLabel('工作节点名称',{exact:true}).evaluate(element=>document.activeElement===element),true,'The flow remains usable when Web Animations API is unavailable');

  const p4Entry = page.getByRole("button", { name: "远程执行器", exact: true });
  await p4Entry.click();
  const p4 = page.getByRole("region", { name: "远程执行器", exact: true });
  await p4.getByText("还没有远程执行器注册。").waitFor();
  await p4.getByRole("button", { name: "打开配对窗口" }).click();
  await p4.getByText("000089", { exact: true }).waitFor();
  await p4.getByText("此加入链接仅限本机使用。").waitFor();
  await p4.getByRole("button", { name: "复制加入链接" }).click();
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^panoone:\/\/join\?fp=fixture&origin=/);
  await p4.getByRole("button", { name: "复制配对码" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "000089");
  await page.evaluate(() => { window.__lan.p4Registered = true; window.__setNodeVisible(false); });
  await p4.waitFor({ state: "detached" });
  await page.evaluate(() => window.__setNodeVisible(true));
  await p4Entry.click();
  await p4.getByText("000089", { exact: true }).waitFor();
  await p4.getByText("到期时间").waitFor();
  await p4.getByText("测试执行器").waitFor();
  await capture("p4-executors");
  await page.emulateMedia({reducedMotion:'reduce'});
  await refreshNodes({p4Age:46000});
  await p4.getByText('离线',{exact:true}).waitFor();
  assert.equal(await p4.locator(offline).evaluate(node=>node.getAnimations({subtree:true}).length),0);
  await refreshNodes({p4Age:0});
  await p4.getByText('在线',{exact:true}).waitFor();
  assert.equal(await p4.locator(offline).count(),0);
  await p4.getByRole("button", { name: "关闭配对窗口" }).click();
  await p4.getByText("000089", { exact: true }).waitFor({ state: "hidden" });
  const menu = p4.getByRole("button", { name: "管理执行器 · 测试执行器" });
  for (const directive of ["暂停", "恢复", "排空", "停止"]) {
    await menu.click();
    await page.getByRole("button", { name: directive, exact: true }).click();
    await p4.getByText(`已请求 · ${directive}`).waitFor();
    await page.keyboard.press("Escape");
  }
  await page.evaluate(() => { window.__lan.directiveFails = true; });
  await menu.click();
  await page.getByRole("button", { name: "恢复", exact: true }).click();
  await p4.getByText("Executor unavailable").waitFor();
  await page.keyboard.press("Escape");
  await p4.getByRole("button", { name: "返回" }).click();
  await p4Entry.waitFor();
  await page.waitForFunction(() => document.activeElement?.classList.contains("node-p4-entry"));
  assert.deepEqual(errors,[]);
  writeFileSync(path.join(output,'report.json'),JSON.stringify({passed:true,coverage:['two initial entries','controller actual six-digit code','six-slot auto-pair','naming gate before start_worker_node','controller and worker task telemetry','pause/resume/stop contribution','leading-zero code','failed discovery retry and manual address recovery','safe idle-only owned legacy migration','light and dark desktop/390px layouts','reduced-motion fallback','palette retention and narrow layouts','focus continuity after pairing','normal motion active then settled','keyboard tab order and OTP paste','rapid OTP edits use one handshake','discovery cancellation ignores stale response','Web Animations API unavailable fallback'],contrastSamples,nativeCoverage:false},null,2));
  console.log(JSON.stringify({passed:true,output,nativeCoverage:false}));
} finally { await browser?.close(); await server.close(); }
