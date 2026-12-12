// Real close dialog/store and Agent drafts; only native IPC is replaced.
// Does not build the app, start an agent, or touch native windows.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createAgentFixtureServer } from './agent-browser-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/desktop-close-browser');
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, 'fixture.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
writeFileSync(path.join(output, 'fixture-mocks.ts'), `
const listeners = new Map();
let revision=0;
const idle=()=>({status:'idle',windowLabel:'main',stage:'confirm',completedSteps:0,totalSteps:3,elapsedMs:0,requestId:'',revision});
const qa=window.__closeQA={state:idle(),calls:[],holdConfirm:false,snapshot:null};
qa.emit=(next)=>{qa.state={...qa.state,...next,revision:++revision};for(const listener of listeners.get('app-close-state')||[])listener({payload:structuredClone(qa.state)});};
qa.raw=(next)=>{for(const listener of listeners.get('app-close-state')||[])listener({payload:structuredClone(next)});};
qa.close=(windowLabel='main')=>qa.emit({...idle(),windowLabel,status:'confirming',requestId:'request-'+(revision+1)});
qa.disconnect=()=>{for(const listener of listeners.get('agent-chat-disconnected')||[])listener({payload:{}})};
export const isTauri=()=>true;
export async function listen(name,callback){if(!listeners.has(name))listeners.set(name,new Set());listeners.get(name).add(callback);return()=>listeners.get(name).delete(callback);}
export async function invoke(command,args){qa.calls.push({command,args});
 if(command==='get_app_close_state')return structuredClone(qa.state);
 if(command==='confirm_app_close'){if(qa.holdConfirm)await new Promise(resolve=>qa.releaseConfirm=resolve);qa.emit({status:'saving',stage:'downloads'});return structuredClone(qa.state);}
 if(command==='cancel_app_close'){qa.emit(idle());return structuredClone(qa.state);}
 if(command==='agent_request'){if(args.request.action==='list')return{sessions:[],settings:{material:'pixel'}};if(args.request.action==='discover')return[];}
 throw Error('Unexpected IPC '+command);
}
`);
writeFileSync(path.join(output, 'fixture.tsx'), `
import React,{useState}from'react';import{createRoot}from'react-dom/client';
import{AppThemeProvider}from'../../src/components/AppThemeProvider';import{DesktopCloseDialog}from'../../src/components/DesktopCloseDialog';
import{useAgentChat,initializeAgentChat,updateAgentDraft,addAgentDraftAttachment}from'../../src/lib/agentChat';
import{isAppClosing,registerAppCloseSave}from'../../src/lib/desktopClose';import'./fixture-mocks';
function Fixture(){const[language,setLanguage]=useState('zh');const state=useAgentChat();window.__closeLanguage=setLanguage;window.__closeDraft=updateAgentDraft;window.__closeAttachment=addAgentDraftAttachment;window.__isAppClosing=isAppClosing;window.__closeSave=registerAppCloseSave;window.__agentState=state;return <><h1>Workspace</h1><button onClick={()=>window.__closeQA.close()}>Close main</button><DesktopCloseDialog language={language} windowLabel="main"/><DesktopCloseDialog language={language} windowLabel="start"/></>};void initializeAgentChat();createRoot(document.getElementById('root')).render(<AppThemeProvider><Fixture/></AppThemeProvider>);
`);
const mocks = path.join(output, 'fixture-mocks.ts');
const invokePath = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
const server = await createAgentFixtureServer({ root, optimizeDeps: { entries: ['.integration/desktop-close-browser/fixture.html'] },
  plugins: [{ resolveId(source, importer) {
    if (['@tauri-apps/api/core', '@tauri-apps/api/event', '@/lib/invoke'].includes(source)) return mocks;
    if (importer && source.startsWith('.') && path.resolve(path.dirname(importer), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokePath) return mocks;
  } }], server: { host: '127.0.0.1', port: 0 } });
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const errors = [], results = [];
const pass = text => { results.push(text); console.log('PASS ' + text); };
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 }, reducedMotion: 'reduce' });
  await context.addInitScript(() => { localStorage.setItem('panoon.palette.v1', 'everforest'); localStorage.setItem('panoon.theme.v2', 'dark'); });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  const url = `http://127.0.0.1:${server.address().port}/.integration/desktop-close-browser/fixture.html`;
  const load = async () => { await page.goto(url); await page.addStyleTag({ content: readFileSync(path.join(root, 'src/components/desktop-close-dialog.css'), 'utf8') }); await page.waitForFunction(() => !!window.__closeQA && window.__agentState.ready); };
  await load();
  await page.evaluate(() => window.__closeQA.close());
  const dialog = page.locator('[data-app-close-dialog]');
  await dialog.waitFor();
  assert.equal(await dialog.count(), 1);
  await page.waitForFunction(() => document.activeElement?.hasAttribute('data-app-close-cancel'));
  const box = await dialog.boundingBox();
  assert(Math.abs(box.x + box.width / 2 - 590) < 1 && Math.abs(box.y + box.height / 2 - 410) < 1, JSON.stringify(box));
  await page.locator('[data-app-close-cancel]').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.__closeQA.calls.filter(call => call.command === 'confirm_app_close').length), 0);
  pass('Close is centered, only the initiating window renders, Cancel receives default focus, and cancel performs no shutdown');

  await page.evaluate(() => { window.__closeDraft('new-codex', '下载上海研究区，保留未发送的补充内容'); window.__closeAttachment('new-codex', {id:'persisted-file-id',name:'研究区.geojson',mimeType:'application/geo+json',size:130,kind:'file',path:'D:/研究/区域.geojson',previewDataUrl:'data:secret'}); window.__closeQA.holdConfirm=true; window.__closeQA.close(); });
  await page.locator('[data-app-close-confirm]').click();
  await page.locator('[data-app-close-dialog="saving"]').waitFor();
  assert.equal(await page.evaluate(() => window.__isAppClosing()), true);
  const persisted = await page.evaluate(() => localStorage.getItem('panoone.agent-drafts.v1'));
  assert(persisted.includes('下载上海研究区') && persisted.includes('persisted-file-id'));
  assert(!persisted.includes('data:secret') && !persisted.includes('previewDataUrl'));
  await page.evaluate(() => window.__closeQA.disconnect());
  assert.equal(await page.evaluate(() => window.__agentState.error), '');
  await page.keyboard.press('Escape');
  await page.mouse.click(2, 2);
  assert.equal(await dialog.getAttribute('data-app-close-dialog'), 'saving');
  assert.equal(await page.locator('[data-app-close-cancel]').count(), 0);
  await page.evaluate(() => window.__closeQA.releaseConfirm());
  await page.waitForFunction(() => document.querySelector('[data-app-close-dialog]')?.getAttribute('data-app-close-stage') === 'downloads');
  await page.evaluate(() => window.__closeQA.emit({status:'saving',stage:'diagnostics',completedSteps:2,elapsedMs:5600}));
  await page.locator('[data-app-close-elapsed]').getByText('已用 5 秒').waitFor();
  assert.equal(await page.locator('[data-app-close-progress]').getAttribute('data-app-close-progress'), '2');
  await page.evaluate(() => window.__closeQA.raw({...window.__closeQA.state,status:'confirming',revision:0,stage:'confirm',completedSteps:0}));
  assert.equal(await dialog.getAttribute('data-app-close-stage'), 'diagnostics');
  assert.equal(await dialog.getAttribute('data-app-close-dialog'), 'saving');
  await page.screenshot({ path: path.join(output, 'saving-dark.png'), animations: 'disabled' });
  pass('Confirmation shows saving immediately, flushes drafts before IPC, retains attachment references without binaries, suppresses expected disconnect, blocks dismissal, rejects stale revisions, and reports native steps and elapsed time');

  await page.reload(); await page.addStyleTag({ content: readFileSync(path.join(root, 'src/components/desktop-close-dialog.css'), 'utf8') });
  await page.waitForFunction(() => !!window.__agentState?.ready);
  assert.equal(await page.evaluate(() => window.__agentState.drafts['new-codex']), '下载上海研究区，保留未发送的补充内容');
  assert.equal(await page.evaluate(() => window.__agentState.draftAttachments['new-codex'][0].id), 'persisted-file-id');
  await page.evaluate(() => window.__closeQA.disconnect());
  assert.equal(await page.evaluate(() => window.__agentState.error), 'agent_runtime_disconnected');
  pass('Restart restores unsent new-session drafts and attachment references; genuine disconnect outside shutdown remains an error');

  await page.evaluate(() => { window.__originalSetItem=Storage.prototype.setItem;Storage.prototype.setItem=function(key,value){if(key==='panoone.agent-drafts.v1')throw new DOMException('Quota exceeded','QuotaExceededError');return window.__originalSetItem.call(this,key,value)}; window.__closeQA.close(); });
  await page.locator('[data-app-close-confirm]').click();
  await page.locator('[data-app-close-dialog="error"]').waitFor();
  assert.equal(await page.evaluate(() => window.__closeQA.calls.filter(call => call.command === 'confirm_app_close').length), 0);
  assert.equal(await page.locator('[data-app-close-cancel]').count(), 1);
  await page.evaluate(() => {Storage.prototype.setItem=window.__originalSetItem});
  await page.locator('[data-app-close-confirm]').click();
  await page.locator('[data-app-close-dialog="saving"]').waitFor();
  await page.evaluate(() => window.__closeQA.emit({status:'error',stage:'runtime',completedSteps:1,error:'native failure'}));
  await page.locator('[data-app-close-dialog="error"]').waitFor();
  assert.equal(await page.locator('[data-app-close-cancel]').count(), 0);
  await page.keyboard.press('Escape');
  assert.equal(await dialog.getAttribute('data-app-close-dialog'), 'error');
  pass('Draft save failure keeps the window open and allows cancellation; native partial-shutdown failure allows retry without pretending cancellation is possible');

  await page.evaluate(() => window.__closeQA.emit({status:'idle'}));
  for (const language of ['en', 'es', 'ja']) {
    await page.evaluate(language => { window.__closeLanguage(language); window.__closeQA.close('start'); }, language);
    await page.locator('[data-app-close-confirm]').waitFor();
    assert.equal(await dialog.count(), 1);
    assert(!(await dialog.textContent()).includes('undefined'));
    await page.locator('[data-app-close-cancel]').click();
    await dialog.waitFor({ state: 'hidden' });
  }
  await page.setViewportSize({ width: 320, height: 460 });
  await page.evaluate(() => { document.documentElement.classList.remove('dark'); document.documentElement.dataset.theme='light'; window.__closeLanguage('zh'); window.__closeQA.close(); });
  await dialog.waitFor();
  const narrow = await dialog.boundingBox();
  assert(narrow.x >= 15 && narrow.x + narrow.width <= 305 && narrow.y >= 15 && narrow.y + narrow.height <= 445, JSON.stringify(narrow));
  assert.equal(await dialog.evaluate(element => getComputedStyle(element).animationName), 'none');
  await page.screenshot({ path: path.join(output, 'confirm-narrow-light.png'), animations: 'disabled' });
  pass('Chinese, English, Spanish, and Japanese copy work; a 320px light-theme view stays in bounds and reduced motion removes modal/spinner animation');
  assert.deepEqual(errors, []);
  writeFileSync(path.join(output, 'results.json'), JSON.stringify({ results, errors }, null, 2));
} finally { await browser?.close(); await server.close(); }
