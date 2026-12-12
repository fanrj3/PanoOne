// Real packaged WebView/UI, fresh private data, no prompts/sessions/downloads.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright-core';
import { acceptDesktopClose } from './desktop-close-helper.mjs';

assert(process.argv[2], 'Pass the new packaged preview directory.');
const installation = path.resolve(process.argv[2]), executable = path.join(installation, 'panoon.exe');
assert(fs.statSync(executable).isFile());
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'PanoOne-Shockwave-QA-'));
const history = path.join(output, 'history'), runtime = path.join(output, 'runtime'), profile = path.join(output, 'webview');
for (const directory of [history, runtime, profile, path.join(output, 'logs')]) fs.mkdirSync(directory, { recursive: true });
const report = { passed: false, modelCalls: 0, createdSessions: 0, downloads: 0, output, installation, executableSha256: createHash('sha256').update(fs.readFileSync(executable)).digest('hex'), checks: [], errors: [], fontRequests: [] };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const check = message => { report.checks.push(message); console.log('PASS ' + message); };
async function until(test, message, timeout = 25000) { const end = Date.now() + timeout; while (Date.now() < end) { if (await test()) return; await delay(80); } throw new Error(message); }
async function portFree(port) { return new Promise(resolve => { const server = net.createServer(); server.once('error', () => resolve(false)); server.listen({ host: '0.0.0.0', port, exclusive: true }, () => server.close(() => resolve(true))); }); }
let gui, browser, page, servicePort;
async function hideOwnedWindowsOffscreen() {
  assert(Number.isSafeInteger(gui.pid) && gui.pid > 0);
  // Only this exact spawn PID is selected. Never touch another app/window.
  const code = `Add-Type @'
using System; using System.Runtime.InteropServices;
public class ShockwaveQaWindows {
 public delegate bool Callback(IntPtr h, IntPtr l);
 [DllImport("user32.dll")] static extern bool EnumWindows(Callback c, IntPtr l);
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
 [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int z, uint f);
 public static int Move(uint wanted) { int count=0; EnumWindows((h,l)=>{uint p;GetWindowThreadProcessId(h,out p);if(p==wanted){SetWindowPos(h,IntPtr.Zero,-16000,-16000,0,0,0x15);count++;}return true;},IntPtr.Zero);return count; }
}
'@
[ShockwaveQaWindows]::Move(${gui.pid})`;
  return Number(execFileSync('powershell.exe', ['-NoProfile', '-Command', code], { encoding: 'utf8', windowsHide: true }).trim());
}
async function closeOwned() {
  if (!gui || gui.exitCode !== null || gui.signalCode !== null) return;
  if (page && !page.isClosed()) await page.locator('.desktop-window-close').first().evaluate(button => button.click()).catch(() => {});
  if (page && !page.isClosed()) await acceptDesktopClose(page);
  await until(() => gui.exitCode !== null || gui.signalCode !== null, 'Owned preview did not close normally', 15000);
}
try {
  assert(await portFree(19370), 'CDP 19370 is occupied; no process was altered');
  for (let port = 18922; port >= 18907; port--) if (await portFree(port)) { servicePort = port; break; }
  assert(servicePort, 'No free isolated service port');
  const environment = { ...process.env, PANOON_SERVICE_URL: `http://127.0.0.1:${servicePort}`, PANOON_SERVICE_PINNED: '1',
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=19370 --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows',
    WEBVIEW2_USER_DATA_FOLDER: profile, PANOON_WEBVIEW_DATA_DIR: profile, PANOON_AGENT_HISTORY_DIR: history, PANOON_RUNTIME_STATE_DIR: runtime,
    PANOON_DIAGNOSTICS_DIR: path.join(output, 'logs'), PANOON_CLI_CONFIG: path.join(output, 'cli-config.json'), TEMP: os.tmpdir(), TMP: os.tmpdir() };
  for (const key of Object.keys(environment)) if (key.startsWith('PANOON_LOG_')) delete environment[key];
  gui = spawn(executable, [], { cwd: installation, env: environment, stdio: 'ignore', windowsHide: true });
  await new Promise((resolve, reject) => { gui.once('spawn', resolve); gui.once('error', reject); }); report.guiPid = gui.pid;
  await until(async () => { try { return (await fetch('http://127.0.0.1:19370/json/version', { signal: AbortSignal.timeout(750) })).ok; } catch { return false; } }, 'Own packaged CDP did not become ready');
  browser = await chromium.connectOverCDP('http://127.0.0.1:19370', { timeout: 15000 });
  await until(async () => { page = browser.contexts().flatMap(context => context.pages()).find(candidate => candidate.url().includes('tauri.localhost') && !new URL(candidate.url()).searchParams.has('window')); return !!page && await page.evaluate(() => !!window.__TAURI_INTERNALS__?.invoke).catch(() => false); }, 'Own main WebView is unavailable');
  report.movedOwnWindows = await hideOwnedWindowsOffscreen(); assert(report.movedOwnWindows >= 1);
  for (const target of browser.contexts().flatMap(context => context.pages())) await target.evaluate(async () => { const label = window.__TAURI_INTERNALS__?.metadata.currentWindow.label; if (label) await window.__TAURI_INTERNALS__.invoke('plugin:window|hide', { label }); }).catch(() => {});
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:window|show', { label: 'main' }));
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => report.errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') report.errors.push(message.text()); });
  page.on('request', request => { if (/\.(woff2?|ttf|otf)(?:\?|$)/i.test(request.url())) report.fontRequests.push({ url: request.url(), resourceType: request.resourceType() }); });
  await page.evaluate(() => {
    window.__shockwaveNativeActions = []; window.__shockwaveCsp = []; window.__shockwaveFrames = { calls: 0, pending: new Set() }; window.__shockwaveRecords = []; window.__shockwaveDrawCalls = 0;
    const internals = window.__TAURI_INTERNALS__, invoke = internals.invoke.bind(internals);
    internals.invoke = (command, args, options) => { if (command === 'agent_request') window.__shockwaveNativeActions.push(args?.request?.action); return invoke(command, args, options); };
    document.addEventListener('securitypolicyviolation', event => window.__shockwaveCsp.push({ directive: event.violatedDirective, blocked: event.blockedURI }));
    const raf = requestAnimationFrame.bind(window), cancel = cancelAnimationFrame.bind(window);
    // Production callbacks are minified, so observe all renderer RAFs rather
    // than relying on a development-only function name.
    window.requestAnimationFrame = callback => { window.__shockwaveFrames.calls++; let id; id = raf(now => { window.__shockwaveFrames.pending.delete(id); callback(now); }); window.__shockwaveFrames.pending.add(id); return id; };
    window.cancelAnimationFrame = id => { window.__shockwaveFrames.pending.delete(id); cancel(id); };
    if (typeof WebGL2RenderingContext !== 'undefined') { const draw = WebGL2RenderingContext.prototype.drawArrays; WebGL2RenderingContext.prototype.drawArrays = function(...args) { if (this.canvas.hasAttribute('data-agent-shockwave-canvas')) window.__shockwaveDrawCalls++; return draw.apply(this, args); }; }
    new MutationObserver(records => { for (const record of records) { for (const node of record.addedNodes) if (node instanceof HTMLCanvasElement && node.hasAttribute('data-agent-shockwave-canvas')) { const item = { mode: node.dataset.mode, width: node.width, height: node.height, start: performance.now() }; node.__shockwaveRecord = item; window.__shockwaveRecords.push(item); } for (const node of record.removedNodes) if (node.__shockwaveRecord) { node.__shockwaveRecord.end = performance.now(); node.__shockwaveRecord.released = node.width === 0 && node.height === 0; } } }).observe(document, { subtree: true, childList: true });
  });
  const navigation = page.locator('.app-nav-item').filter({ hasText: /^Agent$/ }); await navigation.waitFor(); await navigation.evaluate(button => button.click());
  const draft = page.locator('#agent-draft'); await draft.waitFor();
  await page.waitForFunction(() => !!document.querySelector('.agent-chat-client')?.textContent.trim());
  report.clientName = await page.locator('.agent-chat-client').textContent();
  assert.equal(await page.evaluate(() => document.hidden), false, 'Offscreen own WebView must remain genuinely visible for animation');
  const sessions = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('agent_request', { request: { action: 'list' } })); assert.deepEqual(sessions.sessions, []);
  check('Fresh packaged WebView discovers a real local Agent through the normal sidebar without a conversation');
  report.collapsed = await page.locator('.agent-composer-group').boundingBox(); assert(Math.abs(report.collapsed.width - 300) < 1); assert(Math.abs(report.collapsed.height - 44) < 1);
  await page.evaluate(() => { window.__shockwaveOriginalInput = document.querySelector('#agent-draft'); });
  await page.screenshot({ path: path.join(output, 'collapsed.png') }); await draft.click();
  await page.waitForFunction(() => window.__shockwaveRecords.length > 0);
  report.renderMode = await page.locator('[data-agent-shockwave-canvas]').getAttribute('data-mode'); assert(['full', 'overlay', 'reduced'].includes(report.renderMode));
  assert.equal(await page.evaluate(() => document.activeElement === window.__shockwaveOriginalInput && document.querySelector('#agent-draft') === window.__shockwaveOriginalInput), true);
  await page.screenshot({ path: path.join(output, 'opening.png') });
  await page.waitForFunction(() => !document.querySelector('[data-agent-shockwave-canvas]') && window.__shockwaveFrames.pending.size === 0);
  report.expanded = await page.locator('.agent-composer-group').boundingBox(); assert(report.expanded.width > 440); assert(report.expanded.height >= 66);
  assert.equal(await page.evaluate(() => document.activeElement === window.__shockwaveOriginalInput), true);
  check('The real 300 × 44 input expands on first click with the same focused textarea and a native WebView shockwave');
  const idleDraws = await page.evaluate(() => window.__shockwaveDrawCalls); if (report.renderMode === 'full') assert(idleDraws > 0, 'Full native animation must produce observable GPU drawing'); await delay(150); assert.equal(await page.evaluate(() => window.__shockwaveDrawCalls), idleDraws);
  await draft.click(); await delay(150); assert.equal(await page.evaluate(() => window.__shockwaveRecords.length), 1);
  report.observed = await page.evaluate(() => ({ records: window.__shockwaveRecords, allPageRafCalls: window.__shockwaveFrames.calls, pending: window.__shockwaveFrames.pending.size, shockwaveGpuDrawCalls: window.__shockwaveDrawCalls, csp: window.__shockwaveCsp, actions: window.__shockwaveNativeActions, fontFaces: [...document.fonts].filter(font => font.status === 'loaded').map(font => ({ family: font.family, status: font.status })) }));
  assert(report.observed.records.every(record => record.released)); assert.equal(report.observed.pending, 0); assert.deepEqual(report.observed.csp, []);
  assert(!report.observed.actions.some(action => ['create', 'send'].includes(action))); assert.equal(fs.readdirSync(history).filter(name => /^[0-9a-f-]{36}\.json$/.test(name)).length, 0);
  assert(report.fontRequests.every(request => new URL(request.url).origin === new URL(page.url()).origin)); assert.deepEqual(report.errors, []);
  check('Animation releases Canvas backing stores and stops GPU drawing; repeated clicks do not restart it; fonts remain same-origin with no CSP or script error');
  await page.screenshot({ path: path.join(output, 'expanded.png') }); await closeOwned();
  check('Only the isolated preview closes normally; no model request, session or download was created'); report.passed = true;
} catch (error) { report.failure = String(error.stack || error); await page?.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {}); }
finally {
  await closeOwned().catch(error => { report.cleanupError = String(error); });
  if (gui && gui.exitCode === null && gui.signalCode === null) gui.kill(); // Exact spawned process handle only.
  await browser?.close().catch(() => {});
  const reportFile = path.join(output, 'report.json'); fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
  fs.mkdirSync(path.resolve('.integration'), { recursive: true }); fs.writeFileSync(path.resolve('.integration/native-agent-shockwave-latest.txt'), reportFile);
  console.log(JSON.stringify({ reportFile, ...report }, null, 2)); process.exitCode = report.passed ? 0 : 1;
}
