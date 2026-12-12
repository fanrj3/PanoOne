// Production chat, official shadcn controls and the real shockwave renderer.
// Only native transport is mocked: no CLI, prompt, model or download is started.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createAgentFixtureServer } from './agent-browser-fixture.mjs';
import { agentBoundarySource } from './agent-chat-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-shockwave');
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, 'fixture.html'), `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><style>
html,body,#root{height:100%;margin:0}.qa-shell{display:flex;height:100dvh;min-width:0;overflow:hidden}.qa-aside{flex:0 0 208px;padding:24px 16px;box-sizing:border-box;background:var(--sidebar)}.qa-titlebar{position:absolute;inset:0 0 auto 208px;height:38px;border-bottom:1px solid var(--border);background:var(--background);z-index:10}.qa-workspace{flex:1;min-width:0;height:calc(100dvh - 38px);margin-top:38px;overflow:hidden;background:var(--background)}@media(max-width:767px){.qa-aside{display:none}.qa-titlebar{left:0}}</style></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>`);
writeFileSync(path.join(output, 'fixture-mocks.ts'), agentBoundarySource);
writeFileSync(path.join(output, 'fixture.tsx'), `
import React,{useState}from'react';import{createRoot}from'react-dom/client';import{useTheme}from'next-themes';import './fixture-mocks';
import{AppThemeProvider,usePalettePreferences}from'../../src/components/AppThemeProvider';import{AgentChatView}from'../../src/views/AgentChatView';import{updateAgentDraft}from'../../src/lib/agentChat';import{captureAgentShockwave}from'../../src/components/agent/agent-shockwave-snapshot';import '../../src/styles.css';
const qa=window.__agentQA,now=Date.now();qa.sessions=[{id:'history-session',agentId:'codex',title:'已有研究项目',cwd:'D:/研究/纽约',messages:[{id:'u-history',role:'user',text:'已有请求',status:'complete',createdAt:now},{id:'a-history',role:'assistant',text:'已有客户端回复。',status:'complete',createdAt:now+1}],tools:[],permissions:[],loaded:true,busy:false,createdAt:1,updatedAt:1}];
function Fixture(){const[active,setActive]=useState(true),[mounted,setMounted]=useState(true);const{setTheme}=useTheme();const{setPalette}=usePalettePreferences();window.__shockwaveQA={setActive,setMounted,setAppearance:({palette,theme})=>{setPalette(palette);setTheme(theme)},restoreDraft:text=>updateAgentDraft('new-codex',text),capture:async()=>{const capture=await captureAgentShockwave(document.querySelector('[data-agent-conversation-surface]'),1,new AbortController().signal);return{page:capture.page.toDataURL(),lines:capture.lines.toDataURL()}}};return <div className="qa-shell"><aside className="qa-aside"><button id="outside">PanoOne</button></aside><div className="qa-titlebar" data-qa-titlebar/><main className="qa-workspace" data-agent-workspace="true">{mounted?<AgentChatView language="zh" active={active}/>:null}</main></div>};createRoot(document.getElementById('root')).render(<AppThemeProvider><Fixture/></AppThemeProvider>);
`);
const mockFile = path.join(output, 'fixture-mocks.ts');
const invokeFile = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
const server = await createAgentFixtureServer({ root, optimizeDeps: { entries: ['.integration/agent-shockwave/fixture.html'] },
  plugins: [{ resolveId(source, importer) {
    if (source === '@tauri-apps/api/event' || source === '@/lib/invoke' || source === '@/lib/invoke.ts' || source.replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
    if (importer && source.startsWith('.') && path.resolve(path.dirname(importer), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
  } }], server: { host: '127.0.0.1', port: 1459 } });
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'Use an installed browser; do not download a browser');
const checks = [], errors = [], metrics = [], contexts = [];
const record = name => { checks.push(name); console.log('PASS ' + name); };
const css = readFileSync(path.join(root, 'src/components/agent/agent-chat.css'), 'utf8');
let browser, context, page;
const canvas = () => page.locator('[data-agent-shockwave-canvas]');
const draft = () => page.locator('#agent-draft');
const newChat = () => page.locator('.agent-chat-toolbar-actions').getByRole('button', { name: '新建对话', exact: true }).click();
const count = () => page.evaluate(() => window.__waveRecords.length);
const screenshot = name => page.screenshot({ path: path.join(output, name + '.png'), fullPage: true });
async function waitIdle() {
  await page.waitForFunction(() => !document.querySelector('[data-agent-shockwave-canvas]') && window.__waveRAF.pending.size === 0);
  const frames = await page.evaluate(() => window.__waveRAF.calls);
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => window.__waveRAF.calls), frames, 'shockwave must schedule no frames at rest');
}
async function openPage({ reducedMotion = 'no-preference', fallback = false, width = 1180 } = {}) {
  if(page&&!page.isClosed()) {
    const last=await page.evaluate(()=>({createOrSend:window.__agentQA.calls.filter(call=>['create','send'].includes(call.args?.request?.action)).length,rendererFrames:window.__waveRAF.calls,pendingFrames:window.__waveRAF.pending.size,canvases:document.querySelectorAll('[data-agent-shockwave-canvas]').length}));contexts.push(last);assert.equal(last.createOrSend,0);assert.equal(last.pendingFrames,0);assert.equal(last.canvases,0);
  }
  await context?.close();
  context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion });
  await context.addInitScript(({ fallback }) => {
    localStorage.setItem('panoon.palette.v1', 'everforest'); localStorage.setItem('panoon.theme.v2', 'dark');
    window.__waveRecords = []; window.__waveRAF = { pending: new Set(), calls: 0, cancelled: 0 };
    const raf = window.requestAnimationFrame.bind(window), cancel = window.cancelAnimationFrame.bind(window);
    window.requestAnimationFrame = callback => {
      // The production renderer's named draw callback owns these frames.
      // React and shadcn frames are deliberately excluded from this accounting.
      if (callback.name !== 'draw') return raf(callback);
      window.__waveRAF.calls++;
      let id; id = raf(now => { window.__waveRAF.pending.delete(id); callback(now); });
      window.__waveRAF.pending.add(id); return id;
    };
    window.cancelAnimationFrame = id => { if (window.__waveRAF.pending.delete(id)) window.__waveRAF.cancelled++; return cancel(id); };
    if (fallback) { const getContext = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function(type, ...args) { return type === 'webgl2' ? null : getContext.call(this, type, ...args); }; }
    new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) if (node instanceof HTMLCanvasElement && node.hasAttribute('data-agent-shockwave-canvas')) {
          const r=node.getBoundingClientRect(),a=node.parentElement.getBoundingClientRect();
          const entry={start:performance.now(),mode:node.dataset.mode,canvas:{x:r.x,y:r.y,width:r.width,height:r.height},area:{x:a.x,y:a.y,width:a.width,height:a.height},pixels:node.width*node.height,pointerEvents:getComputedStyle(node).pointerEvents};
          node.__waveRecord=entry;window.__waveRecords.push(entry);
        }
        for (const node of record.removedNodes) if (node instanceof HTMLCanvasElement && node.__waveRecord) { node.__waveRecord.end=performance.now();node.__waveRecord.duration=node.__waveRecord.end-node.__waveRecord.start; }
      }
    }).observe(document, { subtree:true, childList:true });
  }, { fallback });
  page = await context.newPage(); page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto('http://127.0.0.1:1459/.integration/agent-shockwave/fixture.html');
  await page.addStyleTag({ content: css });
  await draft().waitFor(); await page.waitForFunction(() => document.querySelector('.agent-chat-client')?.textContent.includes('Codex'));
  // Let the overview's deterministic, local native-boundary request settle.
  await page.waitForTimeout(450);
}
async function captureEvidence(label) {
  await page.evaluate(()=>document.fonts.ready);
  const area=page.locator('[data-agent-conversation-surface]');
  const baseline=await area.screenshot({path:path.join(output,label+'-dom.png')});
  const captured=await page.evaluate(()=>window.__shockwaveQA.capture());
  for(const kind of ['page','lines'])writeFileSync(path.join(output,`${label}-snapshot-${kind}.png`),Buffer.from(captured[kind].split(',')[1],'base64'));
  const evidence=await page.evaluate(async({baseline,captured})=>{
    const area=document.querySelector('[data-agent-conversation-surface]'),r=area.getBoundingClientRect();
    const image=async data=>{const image=new Image();image.src=data;await image.decode();const canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height;const c=canvas.getContext('2d');c.drawImage(image,0,0);return c;};
    const [real,snapshot]=await Promise.all([image(baseline),image(captured)]);
    const regions=[['heading','.agent-conversation-home-content h2'],['map','.agent-download-map-svg'],['bytes','[data-download-stat="bytes"]']].map(([name,selector])=>{
      const el=document.querySelector(selector),b=el.getBoundingClientRect(),x=Math.round(b.x-r.x),y=Math.round(b.y-r.y),w=Math.round(b.width),h=Math.round(b.height);
      const a=real.getImageData(x,y,w,h).data,s=snapshot.getImageData(x,y,w,h).data;
      let difference=0,realEnergy=0,snapshotEnergy=0;const corner=[a[0],a[1],a[2]];
      for(let i=0;i<a.length;i+=4)for(let c=0;c<3;c++){difference+=Math.abs(a[i+c]-s[i+c]);realEnergy+=Math.abs(a[i+c]-corner[c]);snapshotEnergy+=Math.abs(s[i+c]-corner[c]);}
      return{name,width:w,height:h,meanChannelDifference:difference/(w*h*3),realEnergy,snapshotEnergy,energyRatio:snapshotEnergy/Math.max(1,realEnergy)};
    });
    const card=document.querySelector('[data-agent-conversation-overview]').getBoundingClientRect(),scanY=Math.round(card.top-r.top+24);
    const edge=context=>{const p=context.getImageData(0,scanY,context.canvas.width,1).data;let left=-1,right=-1;for(let x=0;x<context.canvas.width;x++){if(Math.abs(p[x*4]-p[0])+Math.abs(p[x*4+1]-p[1])+Math.abs(p[x*4+2]-p[2])>10){if(left<0)left=x;right=x}}return{left,right}};
    const dd=document.querySelector('[data-download-stat="bytes"] dd');
    return{regions,cardEdges:{real:edge(real),snapshot:edge(snapshot),scanY},bytes:{text:dd.textContent,clientWidth:dd.clientWidth,scrollWidth:dd.scrollWidth,fontFamily:getComputedStyle(dd).fontFamily,fontVariantNumeric:getComputedStyle(dd).fontVariantNumeric},fonts:document.fonts.status};
  },{baseline:'data:image/png;base64,'+baseline.toString('base64'),captured:captured.page});
  metrics.push({label:label+'-capture-fidelity',...evidence});
  assert.equal(evidence.bytes.text,'0 B');assert(evidence.bytes.scrollWidth<=evidence.bytes.clientWidth+1);
  for(const side of ['left','right'])assert(Math.abs(evidence.cardEdges.real[side]-evidence.cardEdges.snapshot[side])<=1,JSON.stringify(evidence.cardEdges));
  for(const region of evidence.regions){assert(region.realEnergy>0);assert(region.energyRatio>.35,JSON.stringify(region));assert(region.meanChannelDifference<20,JSON.stringify(region));}
}
async function inspectWave(label) {
  await canvas().waitFor();
  const value = await page.evaluate(() => {
    const area=document.querySelector('[data-agent-conversation-surface]'),c=area.querySelector('[data-agent-shockwave-canvas]'),toolbar=document.querySelector('[data-agent-toolbar]'),titlebar=document.querySelector('[data-qa-titlebar]');
    const box=el=>{const r=el.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom}};
    return{mode:area.dataset.agentShockwave,canvas:box(c),area:box(area),toolbar:box(toolbar),titlebar:box(titlebar),overflow:getComputedStyle(area).overflow,pointerEvents:getComputedStyle(c).pointerEvents,excluded:document.querySelector('.agent-composer').hasAttribute('data-shockwave-exclude'),focused:document.activeElement?.id,documentWidth:document.documentElement.scrollWidth,viewport:innerWidth};
  });
  metrics.push({ label, ...value });
  for (const key of ['x','y','width','height']) assert(Math.abs(value.canvas[key]-value.area[key])<=1, JSON.stringify(value));
  assert(value.canvas.y>=value.toolbar.bottom-.5 && value.canvas.y>=value.titlebar.bottom-.5, 'effect must stay below both toolbars');
  assert.equal(value.overflow, 'hidden'); assert.equal(value.pointerEvents, 'none'); assert(value.excluded);
  assert.equal(value.focused, 'agent-draft'); assert(value.documentWidth<=value.viewport+1);
  return value;
}
try {
  await server.listen(); browser = await chromium.launch({ executablePath, headless: true });
  await openPage();
  const initial = await draft().evaluate(input=>{window.__originalTextarea=input;const g=input.closest('[data-slot="input-group"]'),f=input.form;return{height:g.getBoundingClientRect().height,width:f.getBoundingClientRect().width,intro:f.dataset.composerIntro}});
  metrics.push({label:'initial-pill',...initial}); assert.equal(initial.intro,'collapsed');assert.equal(initial.height,44);assert.equal(initial.width,300);
  await captureEvidence('dark-static');
  await draft().click(); const dark=await inspectWave('dark-first-pointer');
  assert(['full','overlay'].includes(dark.mode));
  await screenshot('dark-opening'); await waitIdle();
  assert.equal(await page.evaluate(()=>document.querySelector('#agent-draft')===window.__originalTextarea&&document.activeElement===window.__originalTextarea),true);
  await page.locator('#outside').click(); await draft().focus(); await page.waitForTimeout(450);
  assert.equal(await count(),1);assert.equal(await canvas().count(),0);
  record('300×44 pill opens on pointer without replacing or blurring the textarea; repeated empty focus does not replay');

  await page.evaluate(()=>window.__shockwaveQA.setAppearance({palette:'calcite',theme:'light'}));
  await page.waitForFunction(()=>document.documentElement.dataset.palette==='calcite');
  await newChat(); assert.equal(await page.locator('.agent-composer').getAttribute('data-composer-intro'),'collapsed');
  await page.waitForTimeout(650);await captureEvidence('light-static');
  await draft().focus(); await inspectWave('light-keyboard-focus'); await screenshot('light-opening'); await waitIdle();
  assert.equal(await count(),2);
  record('New chat resets its one-shot intro; keyboard focus triggers the same theme-aware, clipped light-mode effect');

  await page.getByRole('button',{name:'会话列表',exact:true}).click();await page.locator('[data-agent-session-id="history-session"]').click();
  await draft().focus(); await page.waitForTimeout(450);
  assert.equal(await page.locator('.agent-composer').getAttribute('data-composer-intro'),null);
  assert.equal(await draft().evaluate(input=>input.closest('[data-slot="input-group"]').getBoundingClientRect().height),40);
  assert.equal(await count(),2);
  await page.evaluate(()=>window.__shockwaveQA.restoreDraft('恢复的研究区说明'));
  await newChat(); await draft().focus(); await page.waitForTimeout(450);
  assert.equal(await draft().inputValue(),'恢复的研究区说明'); assert.equal(await page.locator('.agent-composer').getAttribute('data-composer-intro'),'expanded');
  assert.equal(await count(),2);
  assert.equal(await page.evaluate(()=>document.querySelector('#agent-draft')===window.__originalTextarea),true);
  await draft().fill(Array.from({length:35},()=> '已有草稿继续输入，不应被装饰动画覆盖。').join('\n'));
  const long=await draft().evaluate(input=>({height:input.getBoundingClientRect().height,scrolling:input.scrollHeight>input.clientHeight,overflow:getComputedStyle(input).overflowY}));metrics.push({label:'restored-long',...long});
  assert.equal(long.height,220);assert(long.scrolling);assert.equal(long.overflow,'auto');
  await page.setViewportSize({width:390,height:650});
  assert.equal(await draft().evaluate(input=>input.getBoundingClientRect().height),180);
  const clipping=await page.evaluate(()=>{const panel=document.querySelector('.agent-chat-conversation[data-state="active"]'),home=panel.querySelector('.agent-conversation-home'),form=document.querySelector('.agent-composer');return{panelBottom:panel.getBoundingClientRect().bottom,composerTop:form.getBoundingClientRect().top,panelOverflow:getComputedStyle(panel).overflow,homeOverflow:getComputedStyle(home).overflowY,homeHeight:home.clientHeight,homeScrollHeight:home.scrollHeight}});metrics.push({label:'narrow-clipping',...clipping});
  assert(clipping.panelBottom<=clipping.composerTop+.5);assert.equal(clipping.panelOverflow,'hidden');assert.equal(clipping.homeOverflow,'auto');assert(clipping.homeScrollHeight>clipping.homeHeight);
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));await screenshot('narrow-restored-draft');
  record('Historical sessions retain the 40px composer without a wave; restored drafts stay expanded on the same textarea and scroll at 220/180px');

  await openPage({reducedMotion:'reduce'});await draft().focus();const reduced=await inspectWave('reduced-motion');assert.equal(reduced.mode,'reduced');
  await screenshot('reduced-motion'); await waitIdle();
  const timing=await page.evaluate(()=>window.__waveRecords[0]);metrics.push({label:'reduced-lifetime',...timing});
  assert(timing.duration>=580&&timing.duration<1100,JSON.stringify(timing));
  assert((await page.evaluate(()=>window.__waveRAF.calls))>0);
  record('Reduced motion uses its stationary 600ms fade and releases the canvas and its own animation frames at rest');

  await openPage(); await draft().click(); await inspectWave('before-tab-change');
  await page.locator('.agent-conversation-home').dispatchEvent('scroll');assert.equal(await page.locator('[data-agent-conversation-surface]').getAttribute('data-agent-shockwave'),'overlay');
  await page.getByRole('tab',{name:'轨迹',exact:true}).click();await waitIdle();
  await page.getByRole('tab',{name:'消息',exact:true}).click();await newChat();await draft().focus();await canvas().waitFor();
  await page.evaluate(()=>window.__shockwaveQA.setActive(false)); await waitIdle();
  await page.evaluate(()=>window.__shockwaveQA.setActive(true));await newChat();await draft().focus();await canvas().waitFor();
  // Headless Chromium does not background its sole tab. Dispatch the exact
  // platform visibility state/event read by the production visibility handler.
  await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});document.dispatchEvent(new Event('visibilitychange'));});await waitIdle();
  await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>false});document.dispatchEvent(new Event('visibilitychange'));});
  await newChat();await draft().focus();await canvas().waitFor();await page.setViewportSize({width:1000,height:900});await waitIdle();
  await newChat();await draft().focus();await canvas().waitFor();await page.evaluate(()=>window.__shockwaveQA.setMounted(false));await waitIdle();
  record('Scrolling discards the frozen lens; panel changes, hidden page, Agent exit, resize and unmount abort without residual canvases or renderer frames');

  await openPage({fallback:true,width:390});await draft().focus();const fallback=await inspectWave('narrow-webgl-fallback');assert.equal(fallback.mode,'overlay');await screenshot('narrow-fallback');await waitIdle();
  assert((await page.evaluate(()=>window.__waveRAF.calls))>0);
  record('390px view and unavailable WebGL use the transparent 2D overlay with no horizontal overflow or lost input focus');
  assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(call=>['create','send'].includes(call.args?.request?.action)).length),0);
  contexts.push(await page.evaluate(()=>({createOrSend:window.__agentQA.calls.filter(call=>['create','send'].includes(call.args?.request?.action)).length,rendererFrames:window.__waveRAF.calls,pendingFrames:window.__waveRAF.pending.size,canvases:document.querySelectorAll('[data-agent-shockwave-canvas]').length})));
  assert.deepEqual(errors,[]);
  writeFileSync(path.join(output,'report.json'),JSON.stringify({passed:checks.length,checks,errors,metrics,contexts},null,2));
  console.log(JSON.stringify({output,passed:checks.length,errors},null,2));
} catch(error) {
  if(page)await screenshot('failure').catch(()=>{});
  writeFileSync(path.join(output,'report.json'),JSON.stringify({passed:checks.length,checks,errors,metrics,contexts,failure:String(error.stack||error)},null,2));throw error;
} finally {await context?.close();await browser?.close();await server.close();}
