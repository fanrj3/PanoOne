// Packaged WebView2 only: private image fixtures, profile and runtime. No model or download.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import { requestDesktopClose } from './desktop-close-helper.mjs';

assert.equal(process.platform, 'win32', 'This check requires packaged Windows WebView2.');
assert(process.argv[2] && path.isAbsolute(process.argv[2]), 'Pass the absolute packaged panoon.exe path.');
const executable = path.resolve(process.argv[2]);
assert(fs.statSync(executable).isFile());
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'PanoOne-Overview-Cache-QA-'));
const profile = path.join(output, 'webview'), history = path.join(output, 'history');
const runtime = path.join(output, 'runtime'), logs = path.join(output, 'logs');
const projectParent = path.join(output, 'Private projects 中文'), projectName = 'Overview cache fixture';
for (const folder of [profile, history, runtime, logs, projectParent]) fs.mkdirSync(folder, { recursive: true });
const report = { passed: false, executable, output,
  sha256: createHash('sha256').update(fs.readFileSync(executable)).digest('hex'),
  modelCalls: 0, createdAgentSessions: 0, downloads: 0, cacheSeeded: false, checks: [], rounds: [], errors: [] };
const check = message => { report.checks.push(message); console.log(`PASS ${message}`); };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test, message, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await test()) return; await delay(40); }
  throw new Error(message);
}
async function bounded(promise, timeout, message) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeout); })]); }
  finally { clearTimeout(timer); }
}
async function freePort() {
  const socket = net.createServer();
  await new Promise((done, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', done); });
  const port = socket.address().port; await new Promise(done => socket.close(done)); return port;
}
async function invoke(page, command, args = {}) {
  return bounded(page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args }),
    command === 'metadata_request' ? 45000 : 15000, `Native ${command} timed out`);
}
const servicePort = await freePort(), pairing = randomUUID();
const privateService = `http://127.0.0.1:${servicePort}`;
let current;

async function moveOwnWindowsOffscreen(round) {
  assert(Number.isSafeInteger(round.gui.pid) && round.gui.pid > 0);
  // Enumerate only the exact process handle spawned by this test; no user windows.
  const code = `Add-Type @'
using System; using System.Runtime.InteropServices;
public class OverviewCacheQaWindow {
 public delegate bool Callback(IntPtr h, IntPtr l);
 [DllImport("user32.dll")] static extern bool EnumWindows(Callback c, IntPtr l);
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
 [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int z, uint f);
 public static int Move(uint wanted) { int count=0; EnumWindows((h,l)=>{uint p;GetWindowThreadProcessId(h,out p);if(p==wanted){SetWindowPos(h,IntPtr.Zero,-16000,-16000,0,0,0x15);count++;}return true;},IntPtr.Zero);return count; }
}
'@
[OverviewCacheQaWindow]::Move(${round.gui.pid})`;
  round.ownedWindowsMoved = Number(execFileSync('powershell.exe', ['-NoProfile', '-Command', code], { encoding: 'utf8', windowsHide: true }).trim());
  assert(round.ownedWindowsMoved >= 1);
}

async function observeMain(round) {
  const page = round.main;
  await page.exposeFunction('__recordOverviewCacheQa', value => {
    if (value.kind === 'request') round.actions.push(value);
    else round.samples.push(value);
  });
  // Instrument timing only. Real native scans/results remain untouched. A gate
  // on restart prevents fast startup prefetch from hiding the validating state
  // before the page is visible; the test releases it after its first frame.
  await page.addInitScript(({ validationDelay, gateValidation }) => {
    window.__overviewQaPhase = 'boot';
    window.__overviewQaFrameCount = 0;
    window.__overviewQaReleaseValidation = !gateValidation;
    let previous = '';
    function attach() {
      if (window.fetch.__overviewQaWrapped) return;
      const realFetch = window.fetch.bind(window);
      const wrapped = async (input, init) => {
        const url = String(typeof input === 'string' ? input : input?.url || input);
        const command = /https?:\/\/ipc\.localhost\//.test(url) ? decodeURIComponent(new URL(url).pathname.slice(1)) : '';
        let args;
        if (command === 'agent_request' && typeof init?.body === 'string') try { args = JSON.parse(init.body); } catch { /* Non-JSON traffic is not altered. */ }
        const action = args?.request?.action;
        const isOverview = action === 'downloadOverview';
        const startedAt = performance.now();
        if (action) void window.__recordOverviewCacheQa({ kind: 'request', phase: window.__overviewQaPhase, action, stage: 'started', at: startedAt });
        try {
          const response = await realFetch(input, init);
          const result = isOverview ? await response.clone().json() : undefined;
          if (isOverview) {
            if (gateValidation) {
              const deadline = performance.now() + 30000;
              await new Promise((done, reject) => {
                const check = () => {
                  if (window.__overviewQaReleaseValidation) done();
                  else if (performance.now() >= deadline) reject(new Error('QA validation gate was not released'));
                  else setTimeout(check, 16);
                };
                check();
              });
            } else await new Promise(done => setTimeout(done, validationDelay));
          }
          if (action) void window.__recordOverviewCacheQa({ kind: 'request', phase: window.__overviewQaPhase, action, stage: 'returned', at: performance.now(), startedAt,
            ...(isOverview ? { images: result?.totals?.images, located: result?.geography?.locatedImages, hotspots: result?.geography?.cells?.map(cell => cell.id), workspaceDirs: args?.request?.workspaceDirs } : {}) });
          return response;
        } catch (error) {
          if (action) void window.__recordOverviewCacheQa({ kind: 'request', phase: window.__overviewQaPhase, action, stage: 'failed', at: performance.now(), error: String(error) });
          throw error;
        }
      };
      wrapped.__overviewQaWrapped = true;
      window.fetch = wrapped;
    }
    window.__overviewQaAttach = attach;
    attach();
    function sample() {
      window.__overviewQaFrameCount++;
      const root = document.querySelector('[data-agent-download-overview]');
      const visible = root && root.getBoundingClientRect().width > 0 && root.getBoundingClientRect().height > 0 && getComputedStyle(root).visibility !== 'hidden';
      if (visible) {
        const next = { kind: 'frame', phase: window.__overviewQaPhase, at: performance.now(), frame: window.__overviewQaFrameCount,
          images: root.querySelector('[data-download-stat="images"] dd')?.textContent.trim() ?? null,
          hotspots: [...root.querySelectorAll('[data-map-hotspot]')].map(node => node.getAttribute('data-map-hotspot')).sort(),
          located: root.querySelector('.agent-download-map-count')?.textContent.trim() ?? null,
          busy: root.getAttribute('aria-busy'), cached: !!document.querySelector('[data-overview-cached]'),
          statSkeletons: root.querySelectorAll('[data-download-stat="images"] [data-slot="skeleton"]').length,
          mapPlaceholders: root.querySelectorAll('.agent-download-map-placeholder').length,
          outputLoading: !!root.querySelector('[data-download-loading]') };
        const identity = JSON.stringify({ ...next, at: 0, frame: 0 });
        if (identity !== previous) { previous = identity; void window.__recordOverviewCacheQa(next); }
      } else previous = '';
      requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
  }, { validationDelay: 1500, gateValidation: round.name === 'same-profile-restart' });
}

async function launch(name) {
  const cdpPort = await freePort();
  const environment = { ...process.env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort} --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows`,
    WEBVIEW2_USER_DATA_FOLDER: profile, PANOON_WEBVIEW_DATA_DIR: profile,
    PANOON_DIAGNOSTICS_DIR: logs, PANOON_RUNTIME_STATE_DIR: runtime,
    PANOON_AGENT_HISTORY_DIR: history, PANOON_CLI_CONFIG: path.join(output, 'cli-config.json'),
    PANOON_AREA_JOB_STATE_FILE: path.join(output, 'checkpoints', 'area.json'),
    PANOON_DISTRIBUTED_STATE_FILE: path.join(output, 'checkpoints', 'distributed.json'),
    PANOON_SERVICE_URL: privateService, PANOON_SERVICE_PINNED: '1',
    PANOON_SERVICE_PAIRING_CODE: pairing, PANOON_WORKER_PAIRING_CODE: pairing };
  for (const key of Object.keys(environment)) if (key.toUpperCase().startsWith('PANOON_LOG_') || ['PANOON_MAPILLARY_RUNTIME', 'PANOON_MAPILLARY_PYTHON'].includes(key.toUpperCase())) delete environment[key];
  assert.equal(environment.TEMP, process.env.TEMP); assert.equal(environment.TMP, process.env.TMP);
  const round = { name, cdpPort, samples: [], actions: [], stdout: [], stderr: [] }; report.rounds.push(round); current = round;
  const gui = round.gui = spawn(executable, [], { cwd: path.dirname(executable), env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  round.pid = gui.pid; gui.stdout.on('data', data => round.stdout.push(data)); gui.stderr.on('data', data => round.stderr.push(data));
  gui.once('error', error => { round.spawnError = String(error); }); gui.once('close', (code, signal) => { round.exit = { code, signal }; });
  await until(async () => {
    assert(!round.spawnError && !round.exit, 'The isolated preview exited before initialization');
    try { return (await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(500) })).ok; } catch { return false; }
  }, 'The private WebView2 CDP did not start', 45000);
  round.browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
  await until(() => {
    const pages = round.browser.contexts().flatMap(context => context.pages()).filter(page => page.url().includes('tauri.localhost'));
    round.start = pages.find(page => new URL(page.url()).searchParams.get('window') === 'start');
    round.main = pages.find(page => !new URL(page.url()).searchParams.has('window')); return round.start && round.main;
  }, 'Both own native WebViews must exist');
  for (const [windowLabel, page] of [['start', round.start], ['main', round.main]]) {
    page.setDefaultTimeout(15000); await page.waitForFunction(() => !!window.__TAURI_INTERNALS__?.invoke);
    page.on('pageerror', error => report.errors.push({ round: name, windowLabel, message: error.message }));
  }
  await moveOwnWindowsOffscreen(round);
  await round.start.evaluate(({ servicePort, pairing, projectParent, projectName }) => {
    localStorage.setItem('panoon.language.v1', JSON.stringify('en'));
    localStorage.setItem('panoon.config.v1', JSON.stringify({ workspaceRoot: projectParent, workspaceName: projectName }));
    localStorage.setItem('panoon.workerSetup.v1', JSON.stringify({ nodeMode: 'worker', controllerUrl: `http://127.0.0.1:${servicePort}`,
      controllerPort: servicePort, pairingCode: pairing, nodeName: 'Isolated overview QA', maxWorkers: 1,
      proxyPort: null, storageMode: 'upload-back', outputDir: '', pairedControllers: [] }));
  }, { servicePort, pairing, projectParent, projectName: name === 'cold-scan' ? 'Before fixture creation' : projectName });
  await round.main.evaluate(() => {
    sessionStorage.setItem('panoone.agent.client', 'codex'); sessionStorage.setItem('panoone.agent.tab', 'chat');
    sessionStorage.removeItem('panoone.agent.selected');
  });
  await observeMain(round);
  await round.main.reload({ waitUntil: 'load' });
  await round.main.waitForFunction(() => !!window.__TAURI_INTERNALS__?.invoke);
  await round.main.evaluate(() => window.__overviewQaAttach());
  return round;
}

async function showProject(round, projectDir) {
  const workspace = await invoke(round.main, 'metadata_request', { request: { action: 'session_open', workspaceDir: projectDir, operationModules: [] } });
  assert.equal(path.resolve(workspace.workspaceDir), path.resolve(projectDir));
  // The configured private workspace is enough for Agent's real local scan.
  // Do not enter Area/project mode, which intentionally starts a controller.
  await invoke(round.main, 'show_main_window');
  await round.main.locator('.app-shell').waitFor();
}

async function navigateAgent(round, phase) {
  await round.main.evaluate(phase => { window.__overviewQaPhase = phase; }, phase);
  const button = round.main.locator('.app-nav-item').filter({ hasText: /^Agent$/ });
  await button.waitFor(); await button.evaluate(node => node.click());
  await round.main.locator('[data-agent-download-overview]').waitFor();
}
async function observeSteadyFrame(page) {
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
}
async function attachmentCenter(page, state) {
  const measured = await page.locator('.agent-composer-group').evaluate(group => {
    const button = group.querySelector('.agent-composer-attach button');
    if (!button) return null;
    const box = group.getBoundingClientRect(), action = button.getBoundingClientRect();
    return { group: { y: box.y, height: box.height, center: box.y + box.height / 2 },
      attachment: { y: action.y, height: action.height, center: action.y + action.height / 2 },
      offset: Math.abs(action.y + action.height / 2 - box.y - box.height / 2) };
  });
  assert(measured && measured.attachment.height > 0, `${state}: attachment button must be visible`);
  assert(measured.offset <= 1, `${state}: attachment button must be vertically centered (offset ${measured.offset}px)`);
  return { state, ...measured };
}
function assertStableFrames(round, phase, expectedHotspots, { cached = false } = {}) {
  const frames = round.samples.filter(item => item.kind === 'frame' && item.phase === phase);
  assert(frames.length, `At least one real visible render frame must be captured for ${phase}`);
  for (const frame of frames) {
    assert.equal(frame.images, String(report.fixture.images), `${phase} must never clear/reset image count`);
    assert.deepEqual(frame.hotspots, expectedHotspots, `${phase} must never clear/reset map hotspots`);
    assert.equal(frame.statSkeletons, 0, `${phase} must never replace the cached count with a skeleton`);
    assert.equal(frame.mapPlaceholders, 0, `${phase} must never replace the cached map with a placeholder`);
    assert.equal(frame.outputLoading, false, `${phase} must retain cached outputs`);
  }
  if (cached) {
    assert(frames.some(frame => frame.cached && frame.busy === 'true'), `${phase} must show persisted data while the real backend validates`);
    const refresh = round.actions.find(item => item.action === 'downloadOverview' && item.stage === 'returned');
    assert(refresh, 'The real native validation must eventually return');
    assert(frames[0].at < refresh.at, 'Persisted first frame must render before the delayed real backend validation returns');
  }
  return frames;
}
async function closeOwn(round) {
  if (!round?.gui || round.exit) return;
  const page = round.main && !round.main.isClosed() ? round.main : round.start;
  await requestDesktopClose(page, page === round.main ? 'main' : 'start');
  await until(() => round.exit, 'The isolated preview must close normally', 15000);
  assert.deepEqual(round.exit, { code: 0, signal: null });
  await bounded(round.browser.close(), 5000, 'Private CDP detach timed out');
}

try {
  const first = await launch('cold-scan');
  const created = await invoke(first.main, 'metadata_request', { request: { action: 'session_create', parentDir: projectParent, name: projectName, kind: 'project' } });
  const projectDir = created.workspaceDir, imageDir = path.join(projectDir, 'images');
  const coordinates = [[40.75, -73.98], [40.76, -73.99], [48.2, 16.37], [-.2, -78.5], [35.68, 139.76], [35.69, 139.77]];
  fs.mkdirSync(imageDir, { recursive: true });
  const manifestFile = path.join(projectDir, 'session.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.downloads = [{ id: 'private-offline-fixture', name: 'Private offline test images', provider: 'google', state: 'prepared', outputDir: 'images' }];
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const rows = ['provider,panoid,status,filename,lat,lon'];
  coordinates.forEach(([latitude, longitude], index) => {
    const filename = `synthetic-${index + 1}.jpg`, jpeg = Buffer.alloc(4096, index + 1); jpeg.set([255, 216, 255]);
    fs.writeFileSync(path.join(imageDir, filename), jpeg);
    rows.push(`google,private-fixture-${index + 1},success,${filename},${latitude},${longitude}`);
  });
  fs.writeFileSync(path.join(imageDir, 'download_manifest.csv'), rows.join('\n') + '\n');
  report.fixture = { projectDir, imageDir, images: coordinates.length, imageBytes: coordinates.length * 4096, metadata: 'download_manifest.csv', coordinates };
  // The fixture scope did not exist during bootstrap. Switch to it only now,
  // so neither frontend nor backend can reuse an earlier empty scan.
  await first.main.evaluate(({ projectParent, projectName }) => {
    localStorage.setItem('panoon.config.v1', JSON.stringify({ workspaceRoot: projectParent, workspaceName: projectName }));
  }, { projectParent, projectName });
  await first.main.reload({ waitUntil: 'load' });
  await first.main.waitForFunction(() => !!window.__TAURI_INTERNALS__?.invoke);
  await first.main.evaluate(() => window.__overviewQaAttach());
  check('The bundled metadata runtime creates a private project; synthetic local JPEG signatures and exact coordinates are written without network downloads');
  await showProject(first, projectDir);
  await navigateAgent(first, 'cold-agent');
  await first.main.waitForFunction(expected => document.querySelector('[data-download-stat="images"] dd')?.textContent.trim() === String(expected)
    && document.querySelectorAll('[data-map-hotspot]').length >= 4 && document.querySelector('[data-agent-download-overview]')?.getAttribute('aria-busy') === 'false', coordinates.length, { timeout: 45000 });
  await observeSteadyFrame(first.main);
  const hotspots = await first.main.locator('[data-map-hotspot]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-map-hotspot')).sort());
  report.fixture.hotspots = hotspots;
  report.nativeObservation = await first.main.evaluate(() => ({ channel: 'Tauri IPC fetch', wrapped: !!window.fetch.__overviewQaWrapped }));
  const measured = first.actions.filter(item => item.action === 'downloadOverview' && item.stage === 'returned' && item.images === coordinates.length).at(-1);
  assert(measured, 'The image count must come from the actual native file scan');
  assert.equal(measured.located, coordinates.length); assert.deepEqual(measured.hotspots.slice().sort(), hotspots);
  assert(measured.workspaceDirs.every(directory => path.resolve(directory).startsWith(path.resolve(projectParent))), 'Only the private project may be scanned');
  await first.main.screenshot({ path: path.join(output, 'cold-verified-overview.png') });
  check('Real packaged Agent overview scans six local images, counts their exact metadata, and renders the corresponding map hotspots');

  const draft = first.main.locator('#agent-draft'); await draft.click();
  await first.main.waitForFunction(() => document.querySelector('.agent-composer')?.getAttribute('data-composer-intro') === 'expanded'
    && !document.querySelector('[data-agent-shockwave-canvas]') && !document.querySelector('[data-composer-opening]'));
  await observeSteadyFrame(first.main);
  report.emptyComposer = await draft.evaluate(node => {
    const style = getComputedStyle(node), rect = node.getBoundingClientRect();
    return { value: node.value, placeholder: node.placeholder, overflowY: style.overflowY,
      scrollHeight: node.scrollHeight, clientHeight: node.clientHeight, height: rect.height, width: rect.width,
      visible: rect.height > 0 && rect.width > 0, scrollbar: getComputedStyle(node, '::-webkit-scrollbar').width };
  });
  assert.match(report.emptyComposer.placeholder, /^Describe your study area/);
  assert.equal(report.emptyComposer.value, ''); assert(report.emptyComposer.visible);
  assert.equal(report.emptyComposer.overflowY, 'hidden');
  assert(report.emptyComposer.scrollHeight <= report.emptyComposer.clientHeight + 1, 'An expanded English placeholder must not create vertical overflow');
  report.attachmentCenters = [await attachmentCenter(first.main, 'expanded-empty')];
  await first.main.screenshot({ path: path.join(output, 'english-empty-composer.png') });
  check('The expanded empty English composer has no visible scrollbar and no overflowing placeholder');

  await draft.fill('Offline short unsent fixture');
  await observeSteadyFrame(first.main);
  report.attachmentCenters.push(await attachmentCenter(first.main, 'expanded-short'));

  const longText = Array.from({ length: 60 }, (_, index) => `Offline unsent fixture line ${index + 1}: inspect the study area and keep the input action available.`).join('\n');
  await draft.fill(longText);
  await first.main.waitForFunction(() => { const input = document.querySelector('#agent-draft'); return input && input.scrollHeight > input.clientHeight * 2; });
  await first.main.waitForFunction(() => !document.querySelector('.agent-composer button[type="submit"]')?.disabled,
    undefined, { timeout: 45000 });
  await observeSteadyFrame(first.main);
  report.longComposer = await draft.evaluate(node => {
    const style = getComputedStyle(node), bar = getComputedStyle(node, '::-webkit-scrollbar'), buttons = getComputedStyle(node, '::-webkit-scrollbar-button');
    const input = node.getBoundingClientRect(), group = node.closest('.agent-composer-group').getBoundingClientRect();
    const send = node.closest('form').querySelector('button[type="submit"]'), action = send.getBoundingClientRect();
    node.scrollTop = node.scrollHeight;
    const point = document.elementFromPoint(action.x + action.width / 2, action.y + action.height / 2);
    return { height: input.height, clientHeight: node.clientHeight, scrollHeight: node.scrollHeight, scrollTop: node.scrollTop,
      overflowY: style.overflowY, scrollbarWidth: bar.width, arrowDisplay: buttons.display, arrowWidth: buttons.width, arrowHeight: buttons.height,
      input: { x: input.x, right: input.right, bottom: input.bottom }, group: { x: group.x, right: group.right, bottom: group.bottom },
      send: { x: action.x, y: action.y, right: action.right, bottom: action.bottom, width: action.width, height: action.height,
        disabled: send.disabled, reachable: point === send || send.contains(point), viewportWidth: innerWidth, viewportHeight: innerHeight } };
  });
  assert.equal(report.longComposer.overflowY, 'auto'); assert.equal(report.longComposer.scrollbarWidth, '4px');
  assert.equal(report.longComposer.arrowDisplay, 'none'); assert.equal(report.longComposer.arrowWidth, '0px'); assert.equal(report.longComposer.arrowHeight, '0px');
  assert(report.longComposer.scrollTop > 0); assert(report.longComposer.height <= 221);
  assert(report.longComposer.send.reachable && report.longComposer.send.width > 0 && report.longComposer.send.height > 0);
  assert(report.longComposer.send.right <= report.longComposer.group.right && report.longComposer.send.bottom <= report.longComposer.group.bottom);
  assert(report.longComposer.send.right <= report.longComposer.send.viewportWidth && report.longComposer.send.bottom <= report.longComposer.send.viewportHeight);
  report.attachmentCenters.push(await attachmentCenter(first.main, 'expanded-long'));
  await first.main.screenshot({ path: path.join(output, 'english-long-composer.png') });
  await draft.fill('');
  check('Long unsent text grows only to its height cap, scrolls with a 4px arrow-free native scrollbar, and leaves the send action reachable');
  check('The attachment action stays vertically centered within one pixel for expanded empty, short and long text');

  await first.main.evaluate(() => { window.__overviewQaPhase = 'away'; });
  const away = first.main.locator('.app-nav-item').filter({ hasText: /^Activity$/ }); await away.evaluate(node => node.click());
  await first.main.locator('[data-agent-download-overview]').waitFor({ state: 'hidden' });
  const requestsBeforeReturn = first.actions.filter(item => item.action === 'downloadOverview' && item.stage === 'started').length;
  await navigateAgent(first, 'navigation-return'); await observeSteadyFrame(first.main);
  assertStableFrames(first, 'navigation-return', hotspots);
  assert.equal(first.actions.filter(item => item.action === 'downloadOverview' && item.stage === 'started').length, requestsBeforeReturn, 'Fresh navigation must reuse the memory cache without another scan');
  check('Leaving Agent and returning preserves verified image count and hotspots from the first visible frame, without an unnecessary native rescan');
  const persisted = await first.main.evaluate(() => JSON.parse(localStorage.getItem('panoone.agent.overview-snapshots.v1') || 'null'));
  const saved = persisted?.snapshots?.find(snapshot => snapshot.kind === 'downloads' && snapshot.data?.totals?.images === report.fixture.images);
  assert(saved, 'A real first scan must persist its own cache; the test never seeds download snapshots');
  report.persisted = { key: saved.key, generatedAt: saved.data.generatedAt, images: saved.data.totals.images, hotspots: saved.data.geography.cells.map(cell => cell.id).sort() };
  await closeOwn(first);

  const second = await launch('same-profile-restart');
  await showProject(second, projectDir);
  await navigateAgent(second, 'restart-agent');
  await until(() => second.samples.some(item => item.phase === 'restart-agent' && item.cached && item.busy === 'true'),
    'A persisted cached frame must appear while the real native validation is gated');
  assertStableFrames(second, 'restart-agent', hotspots);
  await second.main.screenshot({ path: path.join(output, 'restart-cached-before-validation.png') });
  await second.main.evaluate(() => { window.__overviewQaReleaseValidation = true; });
  await second.main.waitForFunction(() => document.querySelector('[data-agent-download-overview]')?.getAttribute('aria-busy') === 'false');
  await observeSteadyFrame(second.main);
  assertStableFrames(second, 'restart-agent', hotspots, { cached: true });
  const verifiedAgain = second.actions.find(item => item.action === 'downloadOverview' && item.stage === 'returned');
  assert.equal(verifiedAgain.images, report.fixture.images); assert.equal(verifiedAgain.located, report.fixture.images);
  assert.deepEqual(verifiedAgain.hotspots.slice().sort(), hotspots);
  await second.main.screenshot({ path: path.join(output, 'restart-revalidated-overview.png') });
  check('After a normal close and same-profile restart, the persisted real count and hotspots appear immediately while native validation runs, then remain intact');
  for (const round of report.rounds) assert(!round.actions.some(item => ['send', 'create'].includes(item.action)), 'No model request or Agent session may be created');
  assert.equal(fs.readdirSync(history).filter(name => /^[0-9a-f-]{36}\.json$/.test(name)).length, 0);
  assert.deepEqual(report.errors, []);
  await closeOwn(second);
  check('Both isolated GUI runs close normally; no conversation, prompt, real download or user-project scan was performed');
  report.passed = true;
} catch (error) {
  report.failure = String(error.stack || error);
  await current?.main?.screenshot({ path: path.join(output, 'failure.png'), timeout: 5000 }).catch(() => {});
} finally {
  await closeOwn(current).catch(error => { report.cleanupError = String(error.stack || error); });
  for (const round of report.rounds) {
    if (round.gui && !round.exit) { round.gui.kill(); await until(() => round.exit, 'Exact spawned GUI did not exit', 5000).catch(() => {}); }
    await bounded(round.browser?.close() ?? Promise.resolve(), 5000, 'Private CDP detach timed out').catch(() => {});
    fs.writeFileSync(path.join(output, `${round.name}-stdout.log`), Buffer.concat(round.stdout));
    fs.writeFileSync(path.join(output, `${round.name}-stderr.log`), Buffer.concat(round.stderr));
    delete round.gui; delete round.browser; delete round.main; delete round.start; delete round.stdout; delete round.stderr;
  }
  const reportFile = path.join(output, 'report.json'); fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
  fs.mkdirSync('.integration', { recursive: true }); fs.writeFileSync('.integration/native-agent-overview-cache-latest.txt', reportFile);
  console.log(`${report.passed ? 'PASS' : 'FAIL'}: ${reportFile}`);
  if (report.failure) console.error(report.failure);
  process.exitCode = report.passed ? 0 : 1;
}
