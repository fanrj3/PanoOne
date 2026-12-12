import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

// UI contract fixture: real components, theme provider and styles; mocked IPC.
// Native windows, filesystem persistence and the save dialog are verified separately.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const output = join(root, '.integration/diagnostics-refinement');
const testFilter = process.env.PANOON_DIAGNOSTICS_TEST_FILTER;
await mkdir(output, { recursive: true });
await writeFile(join(output, 'fixture.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
await writeFile(join(output, 'fixture-mocks.ts'), String.raw`
const q = new URLSearchParams(location.search);
const mib = 1024 * 1024;
const fixture: any = (window as any).fixture = {
  ready: false, calls: [], statusError: q.has('statusError'), settingsError: q.has('settingsError'),
  holdStatus: q.has('loading'), exportCancel: q.has('exportCancel'), holdUpdate: false, holdDelete: false,
  runId: 'run-' + '0123456789abcdef'.repeat(18),
  settings: {level: 'info', logRetentionDays: 7, logBudgetBytes: 64*mib, reportRetentionDays: 14, reportBudgetBytes: 32*mib, reportLimit: 100, debugExpiresAtMillis: 0},
  reports: Array.from({length: 26}, (_, i) => ({reportId: 'report-' + i, revision: i + 1, generatedAt: '2026-11-06T20:00:00Z', incidentId: i === 0 ? 'incident-' + 'a'.repeat(160) : null, completeForRequestedScope: i !== 1, hasReport: i !== 1})),
  history: [{runId: 'closed-run-' + 'b'.repeat(160), startedAt: '2026-11-05T20:00:00Z', bytes: 2*mib, protected: false}, {runId: 'active-protected-run', startedAt: '2026-11-06T20:00:00Z', bytes: 3*mib, protected: true}],
};
export const isTauri = () => true;
export const runtimeLogSnapshot = () => ({failure: null, events: [], pendingEventCount: 0});
export async function loggingStatus() {
  fixture.calls.push({command: 'diagnostic-status'});
  if (fixture.holdStatus) await new Promise(r => {fixture.releaseStatus = () => {fixture.holdStatus = false; r(null);};});
  if (fixture.statusError) throw new Error('Fixture: diagnostic storage is temporarily unavailable');
  return {directory: 'D:/diagnostics', runId: fixture.runId, processInstanceId: 'process-1', queuedBytes: 0, queuedEvents: 0, lastPersistedSequence: 12, failure: null, usageBytes: 5*mib, pendingReports: 2,
    storage: {usageBytes: 5*mib, logBytes: 4*mib, reportBytes: mib, logBudgetBytes: 64*mib, reportBudgetBytes: 32*mib, overBudget: false, categories: {runs: 4*mib, reports: mib, staging: 0, remote: 0, incidents: 0, 'error-refs': 0, other: 0}, totalHistory: fixture.history.length, history: fixture.history}};
}
export async function diagnosticsReports(offset = 0, limit = 25) {
  fixture.calls.push({command: 'list_diagnostics_reports', offset, limit});
  return {total: fixture.reports.length, reports: fixture.reports.slice(offset, offset + limit)};
}
export async function exportRuntimeDiagnostics() {
  fixture.calls.push({command: 'export_diagnostics_bundle'});
  return {path: fixture.exportCancel ? '' : 'D:/diagnostics/exported-report.json', reportId: 'exported-report', completeForRequestedScope: true};
}
export async function downloadDiagnosticsReport(reportId: string) {fixture.calls.push({command: 'download-report', reportId});}
export async function invoke(command: string, args: any = {}) {
  fixture.calls.push({command, args});
  if (command === 'get_logging_status') {
    if (fixture.settingsError) throw new Error('Fixture: settings could not be read');
    return {settings: fixture.settings};
  }
  if (command === 'update_logging_settings') {
    if (fixture.holdUpdate) await new Promise(r => {fixture.releaseUpdate = () => {fixture.holdUpdate = false; r(null);};});
    fixture.settings = args.settings;
    return null;
  }
  if (command === 'clear_diagnostics_history') {
    if (fixture.holdDelete) await new Promise(r => {fixture.releaseDelete = () => {fixture.holdDelete = false; r(null);};});
    fixture.reports = fixture.reports.filter((r: any) => !args.reportIds.includes(r.reportId));
    fixture.history = fixture.history.filter((r: any) => !args.runIds.includes(r.runId));
    return null;
  }
  if (command === 'get_diagnostics_report') return {path: 'D:/diagnostics/' + args.reportId + '.json', details: {reportId: args.reportId, message: 'x'.repeat(400)}};
  if (command === 'open_diagnostics_folder') return null;
  throw new Error('Unexpected fixture command: ' + command);
}
`);
await writeFile(join(output, 'fixture.tsx'), String.raw`
import React, {useEffect, useState} from 'react';
import {createRoot} from 'react-dom/client';
import './fixture-mocks';
import {AppThemeProvider} from '../../src/components/AppThemeProvider';
import {RuntimeDiagnosticsDialog} from '../../src/components/RuntimeDiagnosticsDialog';
import {loadI18nResource, readStoredLocale} from '../../src/i18n';
import '../../src/styles.css';
await loadI18nResource(readStoredLocale());
function Fixture() {
 const [open, setOpen] = useState(true);
 useEffect(() => {(window as any).fixture.ready = true;}, []);
 return <AppThemeProvider><RuntimeDiagnosticsDialog open={open} onOpenChange={setOpen} /></AppThemeProvider>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
`);
const mockedFiles = new Set(['invoke', 'diagnosticInvoke', 'runtimeLogger'].map(name => join(root, 'src/lib', name).replaceAll('\\', '/')));
const server = await createServer({root, cacheDir: join(output, 'vite-cache'), logLevel: 'error', optimizeDeps: {entries: ['.integration/diagnostics-refinement/fixture.html']},
  plugins: [{name: 'diagnostics-ui-fixture-ipc', enforce: 'pre', resolveId(source, importer) {
    if (!importer || !source.startsWith('.')) return;
    const resolved = resolve(dirname(importer.split('?')[0]), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '');
    if (mockedFiles.has(resolved)) return join(output, 'fixture-mocks.ts');
  }}], server: {host: '127.0.0.1', port: 1436, strictPort: true, hmr: false}});
const executablePath = [join(process.env.PROGRAMFILES ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'), join(process.env['PROGRAMFILES(X86)'] ?? 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'), join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Application/chrome.exe'), join(process.env.PROGRAMFILES ?? 'C:/Program Files', 'Microsoft/Edge/Application/msedge.exe')].find(existsSync);
console.error('diagnostics fixture: server created');
assert.ok(executablePath, 'Installed Chrome or Edge is required; no browser is downloaded');
const resources = {};
for (const language of ['en', 'zh']) resources[language] = JSON.parse(await readFile(join(root, 'src/i18n/locales', language + '.json'), 'utf8'));
let browser, page;
const results = [], errors = [];
try {
  await server.listen();
  console.error('diagnostics fixture: server listening');
  browser = await chromium.launch({executablePath, headless: true});
  console.error('diagnostics fixture: browser launched');
  page = await browser.newPage({viewport: {width: 900, height: 600}});
  page.setDefaultNavigationTimeout(120000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {if (message.type() === 'error') errors.push(message.text());});
  await page.addInitScript(() => {
    const q = new URLSearchParams(location.search);
    localStorage.setItem('panoon.language.v1', JSON.stringify(q.get('language') ?? 'en'));
    localStorage.setItem('panoon.palette.v1', 'calcite'); localStorage.setItem('panoon.theme.v2', 'light'); localStorage.setItem('panoon.contrast.v1', 'medium');
  });
  const settle = () => page.evaluate(async () => {await document.fonts.ready; await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); await Promise.all(document.getAnimations().filter(a => Number.isFinite(Number(a.effect?.getComputedTiming().endTime))).map(a => a.finished.catch(() => {})));});
  // Direct evaluate avoids stale dynamic-DOM discovery seen on this host.
  const wait = async (fn, arg) => {const until=Date.now()+15000; while(Date.now()<until) {if(await page.evaluate(fn,arg)) return; await new Promise(r=>setTimeout(r,100));} throw new Error('Dynamic diagnostic fixture state did not settle: '+String(fn));};
  const load = async (params = {}, width = 900, height = 600) => {await page.setViewportSize({width, height}); await page.goto('http://127.0.0.1:1436/.integration/diagnostics-refinement/fixture.html?' + new URLSearchParams(params), {waitUntil: 'domcontentloaded'}); await wait(() => window.fixture?.ready && document.querySelector('[role="dialog"]')); await settle();};
  const click = async (label, scope = '[role="dialog"]') => {await page.evaluate(({label, scope}) => {
    const buttons = [...document.querySelectorAll(scope + ' button')].filter(el => (el.getAttribute('aria-label') || el.textContent.trim()) === label);
    if (buttons.length !== 1) throw new Error('Expected one button: ' + label + '; found ' + buttons.length);
    if (buttons[0].disabled) throw new Error('Button disabled: ' + label);
    buttons[0].click();
  }, {label, scope}); await settle();};
  const expand = async label => {await click(label, '.runtime-diagnostics-panel'); await wait(label => [...document.querySelectorAll('.runtime-disclosure-trigger')].some(el => el.textContent.trim() === label && el.getAttribute('aria-expanded') === 'true'), label);};
  const input = async (suffix, value) => page.locator('.runtime-logging-settings input[id$="-' + suffix + '"]').fill(value);
  const saveCount = () => page.evaluate(() => window.fixture.calls.filter(c => c.command === 'update_logging_settings').length);
  const submit = () => page.evaluate(() => document.querySelector('.runtime-logging-settings').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true})));
  const geometry = () => page.evaluate(() => {
    const dialog = document.querySelector('.runtime-diagnostics-dialog'), scroll = document.querySelector('.runtime-diagnostics-scroll [data-slot="scroll-area-viewport"]'), privacy = document.querySelector('.runtime-diagnostics-dialog-header [data-slot="dialog-description"]');
    const box = el => {const r=el.getBoundingClientRect(); return {width:r.width,height:r.height,left:r.left,right:r.right,top:r.top,bottom:r.bottom,clientWidth:el.clientWidth,scrollWidth:el.scrollWidth,clientHeight:el.clientHeight,scrollHeight:el.scrollHeight,scrollTop:el.scrollTop};};
    const code = document.querySelector('.runtime-status-summary dd code');
    return {dialog: box(dialog),scroll:scroll?box(scroll):null,privacy:privacy?{...box(privacy),clamp:getComputedStyle(privacy).webkitLineClamp}:null,titleCount:[...document.querySelectorAll('h1,h2,h3,[role="heading"]')].filter(el=>el.textContent.trim()===document.querySelector('[data-slot="dialog-title"]').textContent.trim()).length,runCode:code?box(code):null,rootOverflow:document.documentElement.scrollWidth>innerWidth+1};
  });
  const noOverflow = data => {assert.equal(data.rootOverflow,false,'root horizontal overflow'); assert.ok(data.dialog.scrollWidth <= data.dialog.clientWidth+1,'dialog horizontal overflow: '+JSON.stringify(data)); if(data.scroll) assert.ok(data.scroll.scrollWidth<=data.scroll.clientWidth+1,'content horizontal overflow: '+JSON.stringify(data));};
  const shot = name => page.screenshot({path:join(output,name+'.png'),fullPage:true});
  const run = async (name, fn) => {if(testFilter && !new RegExp(testFilter).test(name)) return; try {await fn();results.push({name,pass:true}); console.error('diagnostics fixture: passed '+name);} catch(error) {results.push({name,pass:false,error:error.message}); await shot('failed-'+name).catch(()=>{}); await writeFile(join(output,'failed-'+name+'.json'),JSON.stringify(await page.evaluate(()=>({html:document.querySelector('.runtime-diagnostics-dialog')?.outerHTML,calls:window.fixture?.calls})),null,2));}};
  if(!testFilter) {await load(); console.error('diagnostics fixture: initial load complete');} // Fail early before a full suite.
  await run('desktop-summary-hierarchy', async () => {
    await wait(() => document.querySelector('.runtime-status-summary'));
    const data=await geometry(); noOverflow(data); assert.ok(data.dialog.width>=650 && data.dialog.width<=800,'desktop dialog width is cramped or excessive'); assert.equal(data.titleCount,1,'duplicate dialog title');
    assert.ok(data.privacy && data.privacy.scrollHeight<=data.privacy.clientHeight+1,'privacy text is clipped');
    assert.ok(data.runCode.height>20,'long run ID did not wrap');
    const summary=await page.evaluate(()=>document.querySelector('.runtime-status-summary').textContent);
    assert.ok(summary.includes('2') && summary.includes('5.00 MiB'),'summary metrics missing');
    const states=await page.evaluate(()=>[...document.querySelectorAll('.runtime-diagnostics-panel button[aria-expanded]')].map(el=>el.getAttribute('aria-expanded')));
    assert.ok(states.length>=3 && states.every(v=>v==='false'),'secondary sections should start collapsed');
    await shot('fixture-desktop-summary'); await writeFile(join(output,'fixture-geometry-desktop.json'),JSON.stringify(data,null,2));
  });
  await run('compact-bilingual-disclosures', async () => {
    for(const language of (process.env.PANOON_DIAGNOSTICS_LANGUAGE ? [process.env.PANOON_DIAGNOSTICS_LANGUAGE] : ['en','zh'])) {const l=resources[language].runtimeDiagnostics; await load({language},560,420); await wait(()=>document.querySelector('.runtime-status-summary')); await expand(l.history); await wait(()=>document.querySelector('.runtime-log-history')); await expand(l.settingsTitle); await wait(()=>document.querySelector('.runtime-logging-settings input:not(:disabled)')); await click(l.storageDetails,'.runtime-diagnostics-status'); const data=await geometry();noOverflow(data); assert.equal(data.titleCount,1);assert.equal(data.dialog.scrollTop,0,'content expansion scrolls the fixed dialog header'); await writeFile(join(output,'fixture-geometry-compact-'+language+'.json'),JSON.stringify(data,null,2)); await shot('fixture-compact-'+language);
      await page.evaluate(()=>document.querySelector('.runtime-logging-settings input[id$="-days"]').focus()); await page.keyboard.press('Tab'); await page.keyboard.press('Tab'); await settle();
      const focus=await page.evaluate(()=>{const dialog=document.querySelector('.runtime-diagnostics-dialog'), viewport=document.querySelector('.runtime-diagnostics-scroll [data-slot="scroll-area-viewport"]'), header=document.querySelector('.runtime-diagnostics-dialog-header'), h=header.getBoundingClientRect(), d=dialog.getBoundingClientRect(); return {outerScrollTop:dialog.scrollTop,innerScrollTop:viewport.scrollTop,headerTop:h.top,dialogTop:d.top,focused:document.activeElement?.outerHTML};});
      await writeFile(join(output,'fixture-focus-compact-'+language+'.json'),JSON.stringify(focus,null,2));await shot('fixture-focus-compact-'+language);
      assert.ok(focus.focused.includes('type="submit"'),'Tab did not reach the settings save action');assert.ok(focus.innerScrollTop>0,'keyboard focus did not scroll the content viewport');assert.equal(focus.outerScrollTop,0,'keyboard focus scrolled the outer dialog and displaced the fixed header');assert.ok(focus.headerTop>=focus.dialogTop,'keyboard focus moved the header above the dialog');
    }
  });
  await run('status-loading-error-retry', async () => {
    const l=resources.en.runtimeDiagnostics; await load({loading:'1',statusError:'1'});
    assert.ok(await page.evaluate(()=>[...document.querySelectorAll('[role="status"]')].some(el=>el.textContent.includes('Loading'))),'loading state absent');
    await page.evaluate(()=>window.fixture.releaseStatus()); await wait(()=>document.querySelector('.runtime-diagnostics-status [role="alert"]'));
    assert.ok(await page.evaluate(()=>document.querySelector('.runtime-diagnostics-status').textContent.includes('Refresh to try again')),'error has no retry guidance');
    await page.evaluate(()=>{window.fixture.statusError=false;}); await click(l.refresh,'.runtime-diagnostics-status'); await wait(()=>document.querySelector('.runtime-status-summary')); assert.equal(await page.evaluate(()=>document.querySelectorAll('.runtime-diagnostics-status [role="alert"]').length),0);
  });
  await run('export-location-and-cancellation-feedback', async () => {
    const l=resources.en.runtimeDiagnostics; await load(); await wait(()=>document.querySelector('.runtime-status-summary')); await click(l.export,'.runtime-diagnostics-status');
    await wait(()=>document.querySelector('.runtime-diagnostics-status .runtime-diagnostics-feedback')?.textContent.includes('D:/diagnostics/exported-report.json'));
    await load({exportCancel:'1'}); await wait(()=>document.querySelector('.runtime-status-summary')); await click(l.export,'.runtime-diagnostics-status');
    assert.equal(await page.evaluate(()=>document.querySelector('.runtime-diagnostics-status .runtime-diagnostics-feedback')?.textContent?.includes('Diagnostics generated at:')??false),false,'cancel/empty export path falsely reports saved diagnostics');
  });
  await run('settings-read-failure-and-numeric-drafts', async () => {
    const l=resources.en.runtimeDiagnostics; await load({settingsError:'1'}); await expand(l.settingsTitle); await wait(()=>document.querySelector('.runtime-logging-settings [role="alert"]'));
    assert.ok(await page.evaluate(()=>document.querySelector('.runtime-logging-settings button[type="submit"]').disabled),'settings save allowed after read failure'); await submit(); assert.equal(await saveCount(),0);
    await page.evaluate(()=>{window.fixture.settingsError=false;}); await click(l.refresh,'.runtime-logging-settings'); await wait(()=>document.querySelector('.runtime-logging-settings input:not(:disabled)'));
    for(const [suffix,value] of [['days',''],['days','0'],['days','1.5'],['days','366'],['capacity','15'],['capacity','16385']]) {await input('days','7');await input('capacity','64');await input(suffix,value);assert.ok(await page.evaluate(()=>document.querySelector('.runtime-logging-settings button[type="submit"]').disabled),'invalid draft enabled save: '+suffix+'='+value);await submit();}
    assert.equal(await saveCount(),0,'invalid numeric draft reached IPC');
  });
  await run('settings-valid-submit-and-action-lock', async () => {
    const l=resources.en.runtimeDiagnostics; await load(); await expand(l.settingsTitle); await wait(()=>document.querySelector('.runtime-logging-settings input:not(:disabled)')); await input('days','30');await input('capacity','128'); await page.evaluate(()=>{window.fixture.holdUpdate=true;}); await submit(); await submit();
    assert.equal(await saveCount(),1,'duplicate setting writes while busy'); assert.ok(await page.evaluate(()=>document.querySelector('.runtime-logging-settings button[type="submit"]').disabled)); await page.evaluate(()=>window.fixture.releaseUpdate()); await wait(()=>document.querySelector('.runtime-logging-settings .runtime-diagnostics-feedback'));
    const settings=await page.evaluate(()=>window.fixture.settings); assert.equal(settings.logRetentionDays,30);assert.equal(settings.logBudgetBytes,128*1024*1024);assert.equal(settings.reportLimit,100);assert.equal(settings.reportRetentionDays,14);assert.equal(settings.reportBudgetBytes,32*1024*1024);
  });
  await run('history-protected-selection-cancel-confirm', async () => {
    const l=resources.en.runtimeDiagnostics; await load();await expand(l.history);await wait(()=>document.querySelector('.runtime-log-history [role="checkbox"]'));
    const protectedState=await page.evaluate(()=>[...document.querySelectorAll('.runtime-log-history li')].map(el=>({id:el.textContent,disabled:el.querySelector('[role="checkbox"]').disabled})));
    assert.ok(protectedState.find(v=>v.id.includes('active-protected-run'))?.disabled,'active run selectable');
    await page.evaluate(()=>document.querySelector('.runtime-log-history [role="checkbox"]:not(:disabled)').click()); await click(l.clearLogs+' (1)','.runtime-log-history'); await wait(()=>document.querySelector('[role="alertdialog"]')); await click(resources.en.common.cancel,'[role="alertdialog"]');
    assert.equal(await page.evaluate(()=>window.fixture.calls.filter(c=>c.command==='clear_diagnostics_history').length),0,'cancel deleted records');
    await click(l.clearLogs+' (1)','.runtime-log-history'); await page.evaluate(()=>{window.fixture.holdDelete=true;}); await click(l.cleanupConfirm,'[role="alertdialog"]');
    assert.ok(await page.evaluate(()=>[...document.querySelectorAll('[role="alertdialog"] button')].every(el=>el.disabled)),'cleanup controls remain active while deleting'); await page.evaluate(()=>window.fixture.releaseDelete()); await wait(()=>!document.querySelector('[role="alertdialog"]'));
    const clears=await page.evaluate(()=>window.fixture.calls.filter(c=>c.command==='clear_diagnostics_history'));assert.equal(clears.length,1);assert.equal(clears[0].args.runIds.length,1);assert.ok(!clears[0].args.runIds.includes('active-protected-run'));assert.deepEqual(clears[0].args.reportIds,[]);
  });
  await run('report-pagination-and-pending-record', async () => {
    const l=resources.en.runtimeDiagnostics;await load();await expand(l.history);await wait(()=>document.querySelectorAll('.runtime-diagnostics-list li').length>20);
    const disabled=await page.evaluate(()=>[...document.querySelectorAll('.runtime-diagnostics-list li')].filter(el=>el.querySelector('[role="checkbox"]')?.disabled && !el.closest('.runtime-log-history')).map(el=>[...el.querySelectorAll('button')].every(button=>button.disabled)));
    assert.ok(disabled.length===1 && disabled[0],'pending report actions enabled'); await click(l.nextPage); await wait(()=>window.fixture.calls.some(c=>c.command==='list_diagnostics_reports'&&c.offset===25)); await wait(()=>document.querySelectorAll('.runtime-diagnostics-list:first-of-type > li').length<25); await click(l.previousPage); await wait(()=>window.fixture.calls.filter(c=>c.command==='list_diagnostics_reports'&&c.offset===0).length>=2);
  });
} finally {
  if(browser) await browser.close(); await server.close();
  await writeFile(join(output,testFilter?'browser-report-filtered.json':'browser-report.json'),JSON.stringify({fixture:'Real RuntimeDiagnosticsDialog and AppThemeProvider; IPC mocked; no native/filesystem verification',filter:testFilter,results,errors},null,2));
}
console.log(JSON.stringify({passed:results.filter(v=>v.pass).length,total:results.length,results,errors},null,2));
if(results.some(v=>!v.pass)||errors.length) process.exitCode=1;
