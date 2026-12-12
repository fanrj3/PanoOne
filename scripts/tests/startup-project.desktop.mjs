// Real packaged WebView2, private diagnostics/profile/project. No model or download.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { lockDirectory } from '../../service-runtime/observability/storage.js';
import { acceptDesktopClose } from './desktop-close-helper.mjs';

assert.equal(process.platform, 'win32', 'This verification requires Windows WebView2.');
assert(process.argv[2] && isAbsolute(process.argv[2]), 'Pass an absolute packaged preview executable.');
const executable = resolve(process.argv[2]);
await access(executable);
const output = await mkdtemp(join(tmpdir(), 'PanoOne-Startup-Project-QA-'));
const logs = join(output, 'logs');
const projectParent = join(output, '项目父目录 with spaces');
for (const directory of [logs, projectParent, join(output, 'webview'), join(output, 'history'), join(output, 'runtime')]) {
  await mkdir(directory, { recursive: true });
}
const report = { passed: false, executable, output, modelCalls: 0, downloads: 0, checks: [], errors: [],
  executableSha256: createHash('sha256').update(await readFile(executable)).digest('hex') };
const check = message => { report.checks.push(message); console.log(`PASS ${message}`); };
async function freePort() {
  const server = createServer();
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  const port = server.address().port;
  await new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
  return port;
}
async function until(test, message, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await test()) return; await delay(80); }
  throw new Error(message);
}
async function bounded(promise, timeout, message) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeout); })]); }
  finally { clearTimeout(timer); }
}
const normalize = value => resolve(value.replace(/^\\\\\?\\/, '')).toLowerCase();
const port = await freePort(), servicePort = await freePort(), proxyPort = await freePort();
const environment = { ...process.env,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  WEBVIEW2_USER_DATA_FOLDER: join(output, 'webview'), PANOON_WEBVIEW_DATA_DIR: join(output, 'webview'),
  PANOON_DIAGNOSTICS_DIR: logs, PANOON_RUNTIME_STATE_DIR: join(output, 'runtime'),
  PANOON_AGENT_HISTORY_DIR: join(output, 'history'), PANOON_CLI_CONFIG: join(output, 'cli-config.json'),
  PANOON_AREA_JOB_STATE_FILE: join(output, 'queue.json'),
  PANOON_SERVICE_URL: `http://127.0.0.1:${servicePort}`, PANOON_SERVICE_PINNED: '1',
};
for (const key of Object.keys(environment)) {
  if (key.toUpperCase().startsWith('PANOON_LOG_') || ['PANOON_MAPILLARY_RUNTIME', 'PANOON_MAPILLARY_PYTHON'].includes(key.toUpperCase())) delete environment[key];
}
// Preserve Windows' ordinary Temp and the user's environment permissions.
assert.equal(environment.TEMP, process.env.TEMP); assert.equal(environment.TMP, process.env.TMP);
let gui, browser, main, start, exit, spawnError, releaseCapacity;
const stdout = [], stderr = [];
async function invoke(page, command, args = {}) {
  return bounded(page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args }),
    command === 'metadata_request' ? 45000 : 12000, `Native ${command} did not respond`);
}
async function closeOwn() {
  if (!gui || exit) return;
  try { await invoke(main ?? start, 'plugin:window|close', { label: main ? 'main' : 'start' }); }
  catch (error) { if (!/closed|destroyed|disconnect/i.test(String(error))) report.errors.push({ phase: 'close', message: String(error) }); }
  if ((main ?? start) && !(main ?? start).isClosed()) await acceptDesktopClose(main ?? start);
  await until(() => exit, 'The isolated preview did not close normally', 15000);
}
async function clickRecent() {
  const toggle = start.locator('.start-recent-toggle'); await toggle.waitFor();
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  const row = start.locator('.start-recent-item').filter({ has: start.getByTitle(report.project.path, { exact: true }) });
  // Test the real row action independently of OS/startup locale selection.
  await row.locator('.start-recent-actions button').first().click();
  await main.locator('.app-shell').waitFor();
  await main.waitForFunction(path => document.querySelector('.session-project-overview')?.getAttribute('data-project-path') === path
    && !document.querySelector('.session-project-loading'), report.project.path, { timeout: 30000 });
  await until(async () => await invoke(main, 'plugin:window|is_visible', { label: 'main' })
    && !(await invoke(start, 'plugin:window|is_visible', { label: 'start' })), 'Project handoff did not complete native visibility changes');
  const selection = await invoke(main, 'get_launch_selection');
  assert.equal(normalize(selection.projectDir), normalize(report.project.path));
  assert(selection.selectionId);
  return selection;
}
async function returnHome() {
  await main.locator('.sidebar-home-button').click();
  await until(async () => await invoke(start, 'plugin:window|is_visible', { label: 'start' })
    && !(await invoke(main, 'plugin:window|is_visible', { label: 'main' })), 'The real sidebar Home button did not finish returning to Start');
  await start.locator('.start-window-shell').waitFor();
}
async function pressureFrontend() {
  const producerId = randomUUID(); let sequence = 0; const startedAt = Date.now();
  // More than one 1-MiB reservation, so Rust must also encounter the held OS lock.
  for (let batch = 0; batch < 28; batch++) {
    const events = Array.from({ length: 50 }, () => ({ schemaVersion: 1, eventId: randomUUID(), producerId,
      timestamp: new Date().toISOString(), monotonicMs: Date.now() - startedAt, sequence: ++sequence,
      level: 'info', component: 'frontend', event: 'operation.progress', message: '隔离项目打开日志争用验收',
      hostId: producerId, runId: producerId, processInstanceId: producerId, pid: 1, parentProcessInstanceId: null,
      context: { windowId: 'main' }, data: { action: 'startup-lock-verification', summary: { sample: 'x'.repeat(1024) } },
      error: null, contentLimits: { truncated: false, fields: [] } }));
    const receipt = await invoke(main, 'append_frontend_log_events', { events });
    assert.equal(receipt.confirmedEventIds.length, events.length);
  }
  return { events: sequence, elapsedMs: Date.now() - startedAt };
}
async function readEvents() {
  const directory = join(logs, 'runs'); const names = await readdir(directory, { recursive: true });
  const result = [];
  for (const name of names.filter(name => /(?:events|emergency|fatal)\.jsonl(?:\.[1-7])?$/.test(name))) {
    for (const line of (await readFile(join(directory, name), 'utf8')).split(/\r?\n/).filter(Boolean)) result.push(JSON.parse(line));
  }
  return result;
}
try {
  gui = spawn(executable, [], { cwd: dirname(executable), env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  report.pid = gui.pid; gui.stdout.on('data', data => stdout.push(data)); gui.stderr.on('data', data => stderr.push(data));
  gui.once('error', error => { spawnError = error; }); gui.once('close', (code, signal) => { exit = { code, signal }; });
  await until(async () => {
    if (spawnError) throw spawnError; assert.equal(exit, undefined, 'Preview exited before WebView2 initialized');
    try { return (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(500) })).ok; } catch { return false; }
  }, 'No isolated WebView2 debugger', 45000);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  await until(() => {
    const pages = browser.contexts()[0].pages().filter(page => page.url().includes('tauri.localhost'));
    start = pages.find(page => new URL(page.url()).searchParams.get('window') === 'start');
    main = pages.find(page => !new URL(page.url()).searchParams.has('window')); return start && main;
  }, 'The two native app windows were not created');
  for (const [name, page] of [['start', start], ['main', main]]) {
    page.on('pageerror', error => report.errors.push({ window: name, message: error.message }));
    await page.waitForFunction(() => Boolean(window.__TAURI_INTERNALS__));
  }
  await start.evaluate(({ servicePort, proxyPort }) => {
    localStorage.setItem('panoon.language.v1', JSON.stringify('zh'));
    localStorage.setItem('panoon.workerSetup.v1', JSON.stringify({ controllerPort: servicePort, proxyPort, controllerUrl: `http://127.0.0.1:${servicePort}` }));
  }, { servicePort, proxyPort });
  for (const page of [start, main]) await page.reload({ waitUntil: 'load' });
  report.version = await invoke(main, 'get_app_version');
  const name = '研究项目 中文 空格';
  const created = await bounded(invoke(main, 'metadata_request', { request: { action: 'session_create', parentDir: projectParent, name, kind: 'project', operationId: randomUUID() } }), 45000, 'Temporary project creation failed to complete');
  report.project = { name, path: created.workspaceDir, id: created.manifest.id };
  await access(join(report.project.path, 'session.json'));
  const sessionBefore = await readFile(join(report.project.path, 'session.json'));
  check('The bundled metadata runtime creates a private project with Chinese characters and spaces under ordinary Windows Temp');
  await start.evaluate(project => localStorage.setItem('panoon.recent-projects.v1', JSON.stringify([{ path: project.path, name: project.name, openedAt: Date.now() }])), report.project);
  await start.reload({ waitUntil: 'load' });
  await start.locator('.start-window-shell').waitFor();
  report.startGeometry = await start.evaluate(() => ({ language: document.documentElement.lang, screenX, screenY, outerWidth, outerHeight, devicePixelRatio,
    background: getComputedStyle(document.documentElement).backgroundColor,
    shellRadius: getComputedStyle(document.querySelector('.start-window-shell')).borderRadius }));
  await start.screenshot({ path: join(output, 'start-browser-only.png'), omitBackground: true });
  report.cornerEvidence = { browserOnly: true, osCompositionVerified: false, note: 'Native corners require a separate screen-composition capture; browser PNG alpha is insufficient.' };
  report.firstSelection = await clickRecent();
  await main.screenshot({ path: join(output, 'first-project-open.png') });
  check('The real Start recent-project button opens the workbench and consumes the staged workspace successfully');
  await returnHome();
  check('The actual sidebar Home button returns to the same native Start window');
  const capacityStarted = Date.now(); releaseCapacity = await lockDirectory(join(logs, 'capacity.guard'));
  const openedUnderLock = clickRecent();
  const pressuredUnderLock = pressureFrontend();
  try {
    const [selection, pressure] = await bounded(Promise.all([openedUnderLock, pressuredUnderLock, delay(12200)]), 35000, 'Project or logging stalled under held capacity lock');
    report.contention = { lockHeldMs: Date.now() - capacityStarted, selection, pressure };
    assert.equal(exit, undefined, 'The app must survive beyond the former 5-second watchdog');
    const omission = JSON.parse(await readFile(join(logs, 'capacity-omission.json'), 'utf8'));
    assert.equal(omission.cause, 'capacityContention'); report.contention.omission = omission;
  } finally { await releaseCapacity(); releaseCapacity = undefined; }
  assert(report.contention.lockHeldMs >= 12200);
  check('With the real cross-language capacity OS lock held beyond 12 seconds, project opening and 1,400 frontend events complete without exit 74');
  assert.notEqual(report.contention.selection.selectionId, report.firstSelection.selectionId);
  await returnHome();
  report.afterReleaseSelection = await clickRecent();
  assert.notEqual(report.afterReleaseSelection.selectionId, report.contention.selection.selectionId);
  assert.deepEqual(await readFile(join(report.project.path, 'session.json')), sessionBefore, 'Read-only opens must preserve the temporary session manifest');
  await delay(1200); // Allow the writer's bounded capacity-allocation retry interval.
  const resumedId = randomUUID(), resumedProducer = randomUUID();
  const resumedEvent = { schemaVersion: 1, eventId: resumedId, producerId: resumedProducer,
    timestamp: new Date().toISOString(), monotonicMs: 0, sequence: 1, level: 'info', component: 'frontend',
    event: 'operation.started', message: '释放容量锁后恢复原生写入', hostId: resumedProducer, runId: resumedProducer,
    processInstanceId: resumedProducer, pid: 1, parentProcessInstanceId: null, context: { windowId: 'main' },
    data: { action: 'startup-lock-release-verification' }, error: null, contentLimits: { truncated: false, fields: [] } };
  const resumedReceipt = await invoke(main, 'append_frontend_log_events', { events: [resumedEvent] });
  assert.deepEqual(resumedReceipt.confirmedEventIds, [resumedId]); report.resumedEventId = resumedId;
  report.logging = await invoke(main, 'get_logging_status'); assert.equal(report.logging.failure, null);
  await main.screenshot({ path: join(output, 'after-lock-release.png') });
  check('After lock release, returning Home and reopening succeeds again, keeps the project ID, preserves the manifest, and restores healthy logging');
  await closeOwn(); assert.deepEqual(exit, { code: 0, signal: null });
  const events = await readEvents();
  assert(events.some(event => event.eventId === report.resumedEventId), 'Normal logs must actually persist again after capacity lock release');
  report.metadataLaunches = events.filter(event => event.event === 'process.started' && event.data?.summary?.role === 'metadata').map(event => event.data.summary);
  assert(report.metadataLaunches.length >= 3, 'Expected metadata processes from creation and actual Start opens');
  report.failedOperations = events.filter(event => event.event === 'operation.failed' || event.level === 'fatal');
  assert.deepEqual(report.failedOperations, []);
  assert(!Buffer.concat(stderr).toString().includes('LOG_WRITE_FAILED'));
  assert.deepEqual(report.errors, []);
  check('The isolated GUI exits normally; diagnostics contain no failed operation or fatal logger, with no model call or image download');
  report.passed = true;
} catch (error) {
  report.failure = String(error.stack ?? error);
  await start?.screenshot({ path: join(output, 'failure-start.png'), timeout: 5000 }).catch(() => {});
  await main?.screenshot({ path: join(output, 'failure.png') }).catch(() => {});
} finally {
  if (releaseCapacity) await releaseCapacity().catch(() => {});
  await closeOwn().catch(error => { report.cleanupError = String(error); });
  if (gui && !exit) { gui.kill(); await until(() => exit, 'Owned process did not exit', 5000).catch(() => {}); }
  if (browser) await bounded(browser.close(), 5000, 'Isolated CDP disconnect timed out').catch(() => {});
  report.exit = exit;
  await writeFile(join(output, 'stdout.log'), Buffer.concat(stdout)); await writeFile(join(output, 'stderr.log'), Buffer.concat(stderr));
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
  await mkdir('.integration', { recursive: true }); await writeFile('.integration/native-startup-project-latest.txt', join(output, 'report.json'));
  console.log(`${report.passed ? 'PASS' : 'FAIL'}: ${join(output, 'report.json')}`);
  if (report.failure) console.error(report.failure);
  process.exitCode = report.passed ? 0 : 1;
}
