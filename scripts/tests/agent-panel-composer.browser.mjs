// Real Agent components/state/shadcn controls, deterministic native boundary.
// No CLI, model, local service, download, or user data is touched.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createAgentFixtureServer } from './agent-browser-fixture.mjs';
import { agentBoundarySource } from './agent-chat-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-panel-composer');
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, 'fixture.html'), `<!doctype html><html data-window-chrome="custom"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><style>.qa-shell{display:flex;height:100dvh;min-width:0;overflow:hidden}.qa-aside{flex:0 0 208px;padding:24px 16px;background:var(--sidebar)}.qa-titlebar{position:fixed;inset:0 0 auto 208px;height:38px;border-bottom:1px solid var(--border);background:var(--background);z-index:10}@media(max-width:767px){.qa-aside{display:none}.qa-titlebar{left:0}}</style></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>`);
writeFileSync(path.join(output, 'fixture-mocks.ts'), agentBoundarySource);
writeFileSync(path.join(output, 'fixture.tsx'), `
import React from 'react';import{createRoot}from'react-dom/client';import './fixture-mocks';
import{AppThemeProvider}from'../../src/components/AppThemeProvider';import{AIIntegrationView}from'../../src/views/AIIntegrationView';import '../../src/styles.css';
const qa=window.__agentQA,now=Date.now();qa.sessions=[{id:'panel-session',agentId:'codex',title:'纽约研究项目',cwd:'D:/研究/纽约',messages:[{id:'u1',role:'user',text:'检查项目与任务状态',status:'complete',createdAt:now},{id:'a1',role:'assistant',text:'已有项目可以继续处理。',status:'complete',createdAt:now+1}],tools:[],permissions:[],loaded:true,busy:false,createdAt:1,updatedAt:1}];sessionStorage.setItem('panoone.agent.selected','panel-session');sessionStorage.setItem('panoone.agent.tab','chat');
createRoot(document.getElementById('root')).render(<AppThemeProvider><div className="qa-shell"><aside className="qa-aside">PanoOne</aside><div className="qa-titlebar"/><main className="workspace" data-slot="workspace" data-agent-workspace="true"><AIIntegrationView language="zh" workspaceContext={{projectName:'纽约',projectPath:'D:/研究/纽约',workspaceRoot:'D:/研究'}}/></main></div></AppThemeProvider>);
`);
const mockFile = path.join(output, 'fixture-mocks.ts');
const invokeFile = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
const server = await createAgentFixtureServer({ root, optimizeDeps: { entries: ['.integration/agent-panel-composer/fixture.html'] },
  plugins: [{ resolveId(source, importer) {
    if (source === '@tauri-apps/api/event' || source === '@/lib/invoke' || source === '@/lib/invoke.ts' || source.replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
    if (importer && source.startsWith('.') && path.resolve(path.dirname(importer), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
  } }], server: { host: '127.0.0.1', port: 1454 } });
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'Use installed Chrome or Edge; do not download a browser');
const checks = [], errors = [], frames = [], geometry = [], focusStates = [];
let browser, context, page, passed = false;
const record = name => { checks.push(name); console.log('PASS ' + name); };
const draft = () => page.locator('#agent-draft');
async function samplePanel(label) {
  await page.evaluate(() => {
    window.__panelFrames = [];
    const start = performance.now();
    const sample = () => {
      const element = document.querySelector('.agent-chat-surface > [data-slot="tabs-content"][data-state="active"]');
      if (element) { const s=getComputedStyle(element);window.__panelFrames.push({t:performance.now()-start,id:element.id,opacity:Number(s.opacity),animation:s.animationName,duration:s.animationDuration,transform:s.transform}); }
      if(performance.now()-start<350)requestAnimationFrame(sample);
    };requestAnimationFrame(sample);
  });
  await page.getByRole('tab', { name: label, exact: true }).click();
  await page.waitForTimeout(380);
  const measured = await page.evaluate(() => window.__panelFrames);
  const target = await page.getByRole('tab', { name: label, exact: true }).getAttribute('aria-controls');
  const targetFrames = measured.filter(frame => frame.id === target);
  assert(targetFrames.length >= 3, JSON.stringify({ label, targetFrames }));
  assert(targetFrames.some(frame => frame.opacity > 0.44 && frame.opacity < 0.995), JSON.stringify({ label, targetFrames }));
  assert.equal(targetFrames.at(-1).opacity, 1);
  assert(targetFrames.every(frame => frame.transform === 'none'));
  frames.push({ label, reducedMotion: await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), frames: targetFrames });
}
async function measureInset(label) {
  const value = await draft().evaluate(input => {
    const group=input.closest('[data-slot="input-group"]'),button=group.querySelector('button'),addon=button.parentElement;
    const g=group.getBoundingClientRect(),b=button.getBoundingClientRect();
    return {group:{x:g.x,y:g.y,right:g.right,bottom:g.bottom,width:g.width,height:g.height},button:{x:b.x,y:b.y,right:b.right,bottom:b.bottom,width:b.width,height:b.height},right:g.right-b.right,bottom:g.bottom-b.bottom,margin:getComputedStyle(addon).marginRight,inputHeight:input.getBoundingClientRect().height,scrolling:input.scrollHeight>input.clientHeight,documentWidth:document.documentElement.scrollWidth,viewport:innerWidth};
  });
  geometry.push({label,...value});
  assert(value.right >= 4 && value.bottom >= 3, `${label}: action overlaps input border ${JSON.stringify(value)}`);
  assert(value.button.x > value.group.x && value.button.y > value.group.y, `${label}: action is outside input`);
  assert.equal(value.margin,'0px');
  assert(value.documentWidth <= value.viewport + 1);
  return value;
}
async function focusStyle(label) {
  const result = await draft().evaluate(input => {
    const group=input.closest('[data-slot="input-group"]'),addon=group.querySelector('[data-slot="input-group-addon"]'),button=addon.querySelector('button');
    const describe=element=>{const s=getComputedStyle(element);return {focus:element===document.activeElement,focusVisible:element.matches(':focus-visible'),boxShadow:s.boxShadow,outlineStyle:s.outlineStyle,borderLeftWidth:s.borderLeftWidth,borderRightWidth:s.borderRightWidth,backgroundColor:s.backgroundColor};};
    return {keyboard:group.hasAttribute('data-composer-keyboard-focus'),group:describe(group),input:describe(input),addon:describe(addon),button:describe(button)};
  });
  focusStates.push({label,...result});return result;
}
async function keyboardEnterDraft() {
  await page.getByRole('tab',{name:'消息',exact:true}).click();
  for(let count=0;count<30;count++){
    await page.keyboard.press('Tab');
    if(await draft().evaluate(element=>element===document.activeElement))return;
  }
  assert.fail('Keyboard Tab navigation did not reach the composer');
}
try {
  await server.listen();browser=await chromium.launch({executablePath,headless:true});
  context=await browser.newContext({viewport:{width:1280,height:820},reducedMotion:'no-preference'});
  await context.addInitScript(()=>{localStorage.setItem('panoon.palette.v1','calcite');localStorage.setItem('panoon.theme.v2','light');});
  page=await context.newPage();page.setDefaultTimeout(15000);page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:1454/.integration/agent-panel-composer/fixture.html');await draft().waitFor();
  // Exercise current scoped styles even before the final production rebuild.
  // All React and official control markup is bundled from the working sources.
  await page.addStyleTag({content:readFileSync(path.join(root,'src/components/agent/agent-chat.css'),'utf8')});
  await draft().fill('保留的研究请求草稿');
  for(const name of ['轨迹','上下文','消息','上下文','消息'])await samplePanel(name);
  assert.equal(await draft().inputValue(),'保留的研究请求草稿');
  record('All three conversation panels visibly fade to full opacity, including repeated switches, without moving their content or clearing the draft');

  await page.emulateMedia({reducedMotion:'reduce'});
  for(const name of ['轨迹','上下文','消息'])await samplePanel(name);
  assert(frames.filter(group=>group.reducedMotion).every(group=>group.frames[0].duration==='0.08s'));
  record('Reduced motion preserves brief 80ms feedback and introduces no spatial movement');

  for(const viewport of [{width:1280,height:820},{width:960,height:600},{width:390,height:844}]){
    await page.setViewportSize(viewport);await draft().fill('检查已有项目，暂不下载');
    const single=await measureInset(`${viewport.width}-single`);assert(single.group.height<=43);
    await page.screenshot({path:path.join(output,`composer-${viewport.width}-single.png`),animations:'disabled'});
    await draft().fill(Array.from({length:35},(_,i)=>`第 ${i+1} 行：确认项目已有任务与输出目录`).join('\n'));
    const long=await measureInset(`${viewport.width}-long`);assert(long.scrolling);
    await page.screenshot({path:path.join(output,`composer-${viewport.width}-long.png`),animations:'disabled'});
    await page.evaluate(()=>window.__agentQA.patch('panel-session',{busy:true}));
    await page.getByRole('button',{name:'停止回复',exact:true}).waitFor();await measureInset(`${viewport.width}-stop`);
    await page.evaluate(()=>window.__agentQA.patch('panel-session',{busy:false}));
  }
  await draft().fill('');assert((await measureInset('empty-reset')).group.height<=43);
  record('Send and stop controls stay fully inset at desktop, intermediate and narrow widths; compact autosizing and bounded long-text scrolling remain intact');

  for(const theme of ['light','dark']){
    await page.evaluate(theme=>{
      localStorage.setItem('panoon.theme.v2',theme);
      window.dispatchEvent(new StorageEvent('storage',{key:'panoon.theme.v2',newValue:theme,storageArea:localStorage}));
    },theme);
    await page.waitForFunction(theme=>document.documentElement.dataset.theme===theme,theme);
    for(const width of [1280,390]){
      await page.setViewportSize({width,height:width===390?844:820});await draft().fill('检查已有项目，暂不下载');
      const send=page.getByRole('button',{name:'发送消息',exact:true});
      assert.equal(await send.getAttribute('data-variant'),'ghost');
      assert.equal(await send.locator('svg.lucide-corner-down-left').count(),1);
      await draft().click();
      const pointer=await focusStyle(`${theme}-${width}-pointer`);
      assert.equal(pointer.keyboard,false);assert.equal(pointer.group.boxShadow,'none');assert.equal(pointer.input.boxShadow,'none');
      assert.equal(pointer.input.borderRightWidth,'0px');assert.equal(pointer.addon.borderLeftWidth,'0px');
      await measureInset(`${theme}-${width}-ghost`);
      await page.screenshot({path:path.join(output,`composer-${theme}-${width}-pointer.png`),animations:'disabled'});

      await keyboardEnterDraft();
      const keyboard=await focusStyle(`${theme}-${width}-keyboard`);
      assert.equal(keyboard.keyboard,true);assert.equal(keyboard.input.focus,true);
      assert(keyboard.group.boxShadow.includes('inset')&&keyboard.group.boxShadow.includes('1px'),JSON.stringify(keyboard));
      assert.equal(keyboard.input.boxShadow,'none');
      await page.screenshot({path:path.join(output,`composer-${theme}-${width}-keyboard.png`),animations:'disabled'});
      await page.keyboard.press('Tab');assert.equal(await page.getByRole('button',{name:'添加图片或文件',exact:true}).evaluate(element=>element===document.activeElement),true);
      await page.keyboard.press('Tab');assert.equal(await send.evaluate(element=>element===document.activeElement),true);
      await draft().click();const after=await focusStyle(`${theme}-${width}-pointer-after-keyboard`);
      assert.equal(after.keyboard,false);assert.equal(after.group.boxShadow,'none');assert.equal(after.input.boxShadow,'none');
    }
  }
  await page.emulateMedia({forcedColors:'active'});
  await keyboardEnterDraft();
  const highContrast=await focusStyle('forced-colors-keyboard');
  assert.equal(highContrast.input.focus,true);assert.equal(highContrast.group.outlineStyle,'solid');
  await draft().click();const highContrastPointer=await focusStyle('forced-colors-pointer');
  assert.equal(highContrastPointer.keyboard,false);assert.equal(highContrastPointer.group.outlineStyle,'none');
  record('Pointer clicks leave no group halo or textarea seam; ghost return-arrow actions stay inset in light and dark themes at desktop and narrow widths');
  record('Real Tab entry keeps one 1px inset composer indicator and a forced-colors outline; input-to-attachment-to-send navigation works and pointer focus removes the keyboard treatment');
  assert.equal(await page.evaluate(()=>window.__agentQA.calls.filter(c=>c.args?.request?.action==='send').length),0);
  assert.deepEqual(errors,[]);passed=true;
} catch(error){if(page)await page.screenshot({path:path.join(output,'failure.png'),fullPage:true}).catch(()=>{});errors.push(String(error.stack||error));throw error;}
finally{writeFileSync(path.join(output,'report.json'),JSON.stringify({passed,checks,errors,frames,geometry,focusStates},null,2));await context?.close();await browser?.close();await server.close();}
