// Native close confirmation/save flow, private state only. No model or download.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import { requestDesktopClose } from './desktop-close-helper.mjs';

assert.equal(process.platform, 'win32');
assert(process.argv[2] && path.isAbsolute(process.argv[2]), 'Pass the absolute freshly packaged preview EXE.');
const executable = path.resolve(process.argv[2]); assert(fs.statSync(executable).isFile());
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'PanoOne-Close-Flow-QA-'));
const report = { passed: false, executable, output, sha256: createHash('sha256').update(fs.readFileSync(executable)).digest('hex'),
  modelCalls: 0, downloads: 0, rounds: [], checks: [], errors: [] };
const check = message => { report.checks.push(message); console.log(`PASS ${message}`); };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test, message, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await test()) return; await delay(40); }
  throw new Error(message);
}
async function bounded(promise, ms, message) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]); }
  finally { clearTimeout(timer); }
}
async function freePort() {
  const socket = net.createServer();
  await new Promise((done, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', done); });
  const port = socket.address().port; await new Promise(done => socket.close(done)); return port;
}
async function invoke(page, command, args = {}) {
  return bounded(page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args }),
    ['metadata_request', 'start_controller_node'].includes(command) ? 45000 : 12000, `Native ${command} timed out`);
}
async function health(port) {
  try { const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) }); return r.ok ? await r.json() : null; }
  catch { return null; }
}
function processRecord(pid) {
  assert(Number.isSafeInteger(pid) && pid > 0);
  const text = execFileSync('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' | Select-Object ProcessId,ParentProcessId,ExecutablePath | ConvertTo-Json -Compress`], { encoding: 'utf8', windowsHide: true });
  return text.trim() ? JSON.parse(text) : null;
}
async function observe(page, round) {
  page.on('pageerror', error => report.errors.push({ round: round.name, message: error.message }));
  const windowLabel = new URL(page.url()).searchParams.get('window') === 'start' ? 'start' : 'main';
  await page.exposeFunction('__recordCloseFlowQa', value => { round.closeEvents.push({ windowLabel, ...value }); });
  await page.evaluate(async () => {
    const observation = window.__closeFlowQa = { events: [], snapshots: [], confirmAt: null, requestedAt: null, firstSavingAt: null };
    function snapshot() {
      const dialog = document.querySelector('[data-app-close-dialog]');
      if (!dialog) return;
      const box = dialog.getBoundingClientRect();
      const status = dialog.getAttribute('data-app-close-dialog');
      if (status === 'saving' && observation.firstSavingAt === null) observation.firstSavingAt = performance.now();
      const next = { at: performance.now(), status, stage: dialog.getAttribute('data-app-close-stage'),
        x: box.x, y: box.y, width: box.width, height: box.height, viewportWidth: innerWidth, viewportHeight: innerHeight,
        progress: !!dialog.querySelector('[data-app-close-progress]'), elapsed: dialog.querySelector('[data-app-close-elapsed]')?.textContent,
        text: dialog.textContent };
      const old = observation.snapshots.at(-1);
      if (!old || old.status !== next.status || old.stage !== next.stage || old.elapsed !== next.elapsed) {
        observation.snapshots.push(next);
        void window.__recordCloseFlowQa({ kind: 'snapshot', value: next, confirmAt: observation.confirmAt, firstSavingAt: observation.firstSavingAt });
      }
    }
    new MutationObserver(snapshot).observe(document.documentElement, { subtree: true, attributes: true, childList: true, characterData: true });
    await window.__TAURI_INTERNALS__.invoke('plugin:event|listen', { event: 'app-close-state', target: { kind: 'Any' },
      handler: window.__TAURI_INTERNALS__.transformCallback(event => { const value = { ...event.payload, at: performance.now() };
        observation.events.push(value); void window.__recordCloseFlowQa({ kind: 'state', value }); snapshot(); }) });
  });
}
async function launch(name, reused) {
  const directory = reused?.directory || path.join(output, name); fs.mkdirSync(directory, { recursive: true });
  const history = path.join(directory, 'history'), runtime = path.join(directory, 'runtime'), logs = path.join(directory, 'logs'), profile = path.join(directory, 'webview');
  for (const folder of [history, runtime, logs, profile]) fs.mkdirSync(folder, { recursive: true });
  const cdp = await freePort(), service = reused?.servicePort || await freePort(), pairing = reused?.pairing || randomUUID();
  const env = { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdp}`,
    WEBVIEW2_USER_DATA_FOLDER: profile, PANOON_WEBVIEW_DATA_DIR: profile, PANOON_DIAGNOSTICS_DIR: logs,
    PANOON_RUNTIME_STATE_DIR: runtime, PANOON_AGENT_HISTORY_DIR: history, PANOON_CLI_CONFIG: path.join(directory, 'cli-config.json'),
    PANOON_AREA_JOB_STATE_FILE: path.join(directory, 'checkpoints', 'area.json'),
    PANOON_DISTRIBUTED_STATE_FILE: path.join(directory, 'checkpoints', 'distributed.json'),
    PANOON_SERVICE_URL: `http://127.0.0.1:${service}`, PANOON_SERVICE_PINNED: '1',
    PANOON_SERVICE_PAIRING_CODE: pairing, PANOON_WORKER_PAIRING_CODE: pairing };
  for (const key of Object.keys(env)) if (key.startsWith('PANOON_LOG_') || ['PANOON_MAPILLARY_RUNTIME', 'PANOON_MAPILLARY_PYTHON'].includes(key)) delete env[key];
  const sessionId = reused?.sessionId || randomUUID(), messageId = randomUUID();
  const historySeed = reused?.historySeed || { id: sessionId, agentId: 'codex', title: '关闭持久化验收', cwd: directory, model: null, reasoningEffort: null,
    messages: [{ id: messageId, role: 'assistant', text: '仅用于关闭持久化的本地验收记录；未联系模型。', status: 'complete', createdAt: Date.now() }],
    tools: [], processEvents: [], completionReports: [], completionMigration: 1, queuedMessages: [], permissions: [], busy: false, createdAt: Date.now(), updatedAt: Date.now() };
  if (!reused) fs.writeFileSync(path.join(history, `${sessionId}.json`), JSON.stringify(historySeed));
  const round = { name, directory, history, runtime, logs, servicePort: service, sessionId, historySeed, pairing, closeEvents: [], stdout: [], stderr: [] };
  report.rounds.push(round);
  const gui = round.gui = spawn(executable, [], { cwd: path.dirname(executable), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  round.pid = gui.pid; gui.stdout.on('data', b => round.stdout.push(b)); gui.stderr.on('data', b => round.stderr.push(b));
  gui.once('close', (code, signal) => { round.exit = { code, signal }; });
  await until(async () => { assert(!round.exit, 'The isolated GUI exited before initialization'); try { return (await fetch(`http://127.0.0.1:${cdp}/json/version`, { signal: AbortSignal.timeout(500) })).ok; } catch { return false; } }, 'The isolated CDP did not start', 45000);
  const browser = round.browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdp}`);
  await until(() => {
    const pages = browser.contexts()[0].pages().filter(p => p.url().includes('tauri.localhost'));
    round.start = pages.find(p => new URL(p.url()).searchParams.get('window') === 'start');
    round.main = pages.find(p => !new URL(p.url()).searchParams.has('window')); return round.start && round.main;
  }, 'Both native app WebViews must exist');
  await round.start.waitForFunction(() => !!window.__TAURI_INTERNALS__);
  // Both window bootstraps read the same origin storage; set all pairing/port
  // fields before reloading main, so hidden initialization cannot use defaults.
  await round.start.evaluate(({ service, pairing }) => {
    localStorage.setItem('panoon.workerSetup.v1', JSON.stringify({ nodeMode: 'controller', controllerUrl: `http://127.0.0.1:${service}`,
      controllerPort: service, pairingCode: pairing, nodeName: 'Isolated close QA', maxWorkers: 1, proxyPort: null, storageMode: 'upload-back', outputDir: '', pairedControllers: [] }));
    sessionStorage.setItem('panoone.agent.client', 'codex');
  }, { service, pairing });
  if (reused) await round.main.evaluate(sessionId => {
    sessionStorage.setItem('panoone.agent.selected', sessionId);
    sessionStorage.setItem('panoone.agent.client', 'codex');
    sessionStorage.setItem('panoone.agent.tab', 'chat');
  }, sessionId);
  await round.main.reload({ waitUntil: 'load' });
  for (const page of [round.start, round.main]) { await page.waitForFunction(() => !!window.__TAURI_INTERNALS__); await observe(page, round); }
  round.env = env; return round;
}
async function requestAndCancel(round, page, label, verify) {
  const close = page.locator(label === 'start' ? '.start-window-close' : '.desktop-window-close').first();
  await close.evaluate(button => { window.__closeFlowQa.requestedAt = performance.now(); button.click(); });
  await page.locator('[data-app-close-dialog="confirming"]').waitFor();
  const state = await invoke(page, 'get_app_close_state'); assert.equal(state.status, 'confirming'); assert.equal(state.windowLabel, label);
  assert(!round.exit); await verify?.('confirming');
  await page.screenshot({ path: path.join(round.directory, `${label}-confirm.png`) });
  await page.locator('[data-app-close-cancel]').click();
  await until(async () => (await invoke(page, 'get_app_close_state')).status === 'idle', 'Cancel must restore idle close state');
  await page.locator('[data-app-close-dialog]').waitFor({ state: 'detached' });
  assert.equal(await invoke(page, 'plugin:window|is_visible', { label }), true); assert(!round.exit);
  await verify?.('cancelled');
}
async function confirmAndMeasure(round, page, label) {
  let lastCapture;
  page.on('console', msg => { if (msg.type() === 'error') report.errors.push({ round: round.name, console: msg.text() }); });
  const close = page.locator(label === 'start' ? '.start-window-close' : '.desktop-window-close').first();
  await close.evaluate(button => button.click()); await page.locator('[data-app-close-dialog="confirming"]').waitFor();
  round.loggingIdentity = await invoke(page, 'get_logging_status', { settingsOnly: false });
  const started = Date.now();
  await page.locator('[data-app-close-confirm]').evaluate(button => { window.__closeFlowQa.confirmAt = performance.now(); button.click(); });
  let probes = 0, maximumProbeMs = 0;
  while (!round.exit && Date.now() - started < 15000) {
    const before = Date.now();
    try {
      lastCapture = await bounded(page.evaluate(async label => {
        const visible = await window.__TAURI_INTERNALS__.invoke('plugin:window|is_visible', { label });
        const state = await window.__TAURI_INTERNALS__.invoke('get_app_close_state');
        return { visible, state, observation: window.__closeFlowQa };
      }, label), 1500, 'The native window stopped responding during save');
      probes++; maximumProbeMs = Math.max(maximumProbeMs, Date.now() - before);
      if (lastCapture.state.status === 'error') throw new Error(`Native close failed: ${lastCapture.state.error}`);
    } catch (error) {
      if (round.exit || /closed|disconnected|destroyed/i.test(String(error))) break;
      throw error;
    }
    await delay(20);
  }
  await until(() => round.exit, 'Confirmed shutdown must finish within 15 seconds', 1000);
  const forwarded = round.closeEvents.filter(item => item.windowLabel === label);
  const observed = { events: forwarded.filter(item => item.kind === 'state').map(item => item.value),
    snapshots: forwarded.filter(item => item.kind === 'snapshot').map(item => item.value),
    ...(lastCapture?.observation ? { requestedAt: lastCapture.observation.requestedAt } : {}) };
  const saved = forwarded.find(item => item.kind === 'snapshot' && item.value.status === 'saving' && item.confirmAt !== null);
  round.close = { elapsedMs: Date.now() - started, probes, maximumProbeMs, observed };
  assert.deepEqual(round.exit, { code: 0, signal: null });
  assert(round.close.elapsedMs < 10000, `Normal isolated shutdown must improve on 30 seconds (${round.close.elapsedMs}ms)`);
  const saving = observed.snapshots.filter(item => item.status === 'saving'); assert(saving.length, 'The centered saving dialog must render');
  assert(saved, 'Capture the saving mutation and its triggering confirmation before exit');
  round.close.firstSavingMs = saved.firstSavingAt - saved.confirmAt;
  assert(round.close.firstSavingMs <= 500, `Saving feedback must appear immediately (${round.close.firstSavingMs}ms)`);
  for (const item of saving) {
    assert(Math.abs(item.x + item.width / 2 - item.viewportWidth / 2) <= 3, 'Saving dialog must stay horizontally centered');
    assert(Math.abs(item.y + item.height / 2 - item.viewportHeight / 2) <= 3, 'Saving dialog must stay vertically centered');
    assert(item.progress && item.elapsed?.trim(), 'Saving stages and elapsed time must have visible UI');
  }
  const stages = observed.events.filter(item => item.status === 'saving').map(item => item.stage);
  assert(stages.includes('downloads') && stages.includes('runtime') && stages.includes('diagnostics'), `All real save stages must be emitted: ${stages}`);
  round.close.stages = stages;
  const runDirectory = path.join(round.logs, 'runs', round.loggingIdentity.runId);
  const run = JSON.parse(fs.readFileSync(path.join(runDirectory, 'run.json')));
  assert.equal(run.state, 'closed'); assert(run.endedAt);
  const processDirectory = path.join(runDirectory, 'processes', round.loggingIdentity.processInstanceId);
  const events = fs.readFileSync(path.join(processDirectory, 'events.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  assert(events.some(event => event.event === 'application.closed' && event.data?.outcome === 'completed'), 'Normal application.closed must persist');
  round.close.normalRunClosed = true;
}
function syntheticIncident() {
  const producerId = randomUUID(), incidentId = randomUUID(), errorId = randomUUID();
  return { incidentId, errorId, event: { schemaVersion: 1, eventId: randomUUID(), producerId, sequence: 1, timestamp: new Date().toISOString(), monotonicMs: 0,
    level: 'error', component: 'frontend', event: 'operation.failed', message: '显式关闭回归的合成诊断事件',
    hostId: producerId, runId: producerId, processInstanceId: producerId, pid: 1, parentProcessInstanceId: null,
    context: { windowId: 'main', operationId: randomUUID() }, data: { action: 'close-flow-synthetic-diagnostic' },
    error: { errorId, incidentId, name: 'CloseFlowTestError', code: 'QA_CLOSE_FLOW_PENDING', message: 'Synthetic diagnostic retention check; no download or model failed.',
      stack: null, causes: [], origin: 'isolated-close-flow-test', retryable: false, details: {} }, contentLimits: { truncated: false, fields: [] } } };
}
async function idleRound() {
  const round = await launch('idle-start');
  await requestAndCancel(round, round.start, 'start');
  check('Idle Start close asks first; cancel keeps the native window responsive and open');
  await confirmAndMeasure(round, round.start, 'start');
  check('Confirming idle Start close shows centered save feedback immediately and exits normally within seconds');
}
async function statefulRound() {
  const round = await launch('owned-state'); const { main, start } = round;
  const parent = path.join(round.directory, '研究项目 with spaces'); fs.mkdirSync(parent);
  const workspace = await invoke(main, 'metadata_request', { request: { action: 'session_create', parentDir: parent, name: '关闭验收项目', kind: 'project' } });
  const projectFile = path.join(workspace.workspaceDir, 'session.json'); const manifestBefore = fs.readFileSync(projectFile);
  await invoke(main, 'stage_project_workspace', { path: workspace.workspaceDir, workspace });
  await invoke(start, 'show_main_window', { mode: 'project', projectDir: workspace.workspaceDir });
  await main.locator('.app-shell').waitFor();
  await main.waitForFunction(project => document.querySelector('.session-project-overview')?.getAttribute('data-project-path') === project, workspace.workspaceDir);
  await invoke(main, 'start_controller_node', { pairingCode: round.env.PANOON_SERVICE_PAIRING_CODE, controllerPort: round.servicePort, proxyPort: null });
  await until(async () => !!(await health(round.servicePort))?.runtime, 'The private controller did not become ready');
  const identity = (await health(round.servicePort)).runtime; round.controller = identity;
  assert.equal(identity.ownerPid, round.pid); assert.equal(path.resolve(identity.ownerExecutable).toLowerCase(), executable.toLowerCase());
  const actual = processRecord(identity.pid); assert.equal(actual?.ParentProcessId, round.pid);
  assert.equal(path.basename(actual.ExecutablePath).toLowerCase(), 'panoon-service-runtime.exe');
  const session = await invoke(main, 'agent_request', { request: { action: 'get', sessionId: round.sessionId } });
  assert.equal(session.messages[0].text, round.historySeed.messages[0].text);
  await main.evaluate(sessionId => { sessionStorage.setItem('panoone.agent.selected', sessionId); sessionStorage.setItem('panoone.agent.tab', 'chat'); }, round.sessionId);
  await main.locator('.app-nav-item').filter({ hasText: /^Agent$/ }).click();
  const draft = main.locator('#agent-draft'); await draft.waitFor();
  const draftText = '这是一条未发送的关闭取消验收草稿。'; await draft.fill(draftText);
  await requestAndCancel(round, main, 'main', async () => {
    assert.equal(await draft.inputValue(), draftText);
    const current = (await health(round.servicePort))?.runtime; assert.equal(current?.instanceId, identity.instanceId); assert.equal(current?.pid, identity.pid);
    assert.deepEqual(fs.readFileSync(projectFile), manifestBefore);
    const persisted = JSON.parse(fs.readFileSync(path.join(round.history, `${round.sessionId}.json`))); assert.equal(persisted.messages[0].text, round.historySeed.messages[0].text);
  });
  check('Cancelling main close preserves the unsent draft, project bytes, local history and the same owned controller instance');
  const incident = syntheticIncident(); round.syntheticIncidentId = incident.incidentId;
  await invoke(main, 'append_frontend_log_events', { events: [incident.event] });
  const incidentFile = path.join(round.logs, 'incidents', `${incident.incidentId}.json`);
  assert(fs.existsSync(incidentFile), 'A real queued incident must already be durable before closing');
  round.pendingBefore = JSON.parse(fs.readFileSync(incidentFile)).state;
  await confirmAndMeasure(round, main, 'main');
  await until(async () => !(await health(round.servicePort)), 'The exact owned controller must stop after GUI close');
  assert.equal(processRecord(identity.pid), null);
  const savedHistory = JSON.parse(fs.readFileSync(path.join(round.history, `${round.sessionId}.json`)));
  assert.equal(savedHistory.messages[0].text, round.historySeed.messages[0].text); assert.equal(savedHistory.busy, false);
  assert.deepEqual(fs.readFileSync(projectFile), manifestBefore);
  const savedIncident = JSON.parse(fs.readFileSync(incidentFile));
  assert.equal(savedIncident.originalError.code, 'QA_CLOSE_FLOW_PENDING'); assert.equal(savedIncident.triggerEvent.eventId, incident.event.eventId);
  assert.equal(JSON.parse(fs.readFileSync(path.join(round.logs, 'error-refs', `${incident.errorId}.json`))).incidentId, incident.incidentId);
  round.pendingAfter = { state: savedIncident.state, revision: savedIncident.revision, reportId: savedIncident.reportId };
  assert(['pending', 'collecting', 'ready', 'complete', 'completed', 'failed'].includes(savedIncident.state), `Incident remains recoverable: ${savedIncident.state}`);
  check('Owned runtime/history and a real queued diagnostic close promptly; project/history/error evidence persist even when report archival remains pending');
  await round.browser.close().catch(() => {}); round.browser = null;
  const reopened = await launch('owned-state-recovery', round);
  await invoke(reopened.start, 'show_main_window', { mode: 'project', projectDir: workspace.workspaceDir });
  await reopened.main.locator('.app-shell').waitFor();
  await reopened.main.locator('.app-nav-item').filter({ hasText: /^Agent$/ }).click();
  await reopened.main.locator('#agent-draft').waitFor();
  assert.equal(await reopened.main.locator('#agent-draft').inputValue(), draftText, 'Unsent draft must restore after a normal close and restart');
  const recoveredSession = await invoke(reopened.main, 'agent_request', { request: { action: 'get', sessionId: round.sessionId } });
  assert.equal(recoveredSession.messages[0].text, round.historySeed.messages[0].text);
  const recoveredIncident = JSON.parse(fs.readFileSync(incidentFile));
  assert.equal(recoveredIncident.incidentId, incident.incidentId); assert.equal(recoveredIncident.reportId, savedIncident.reportId);
  assert.equal(recoveredIncident.triggerEvent.eventId, incident.event.eventId); assert.equal(recoveredIncident.originalError.code, 'QA_CLOSE_FLOW_PENDING');
  reopened.recoveredIncident = { incidentId: recoveredIncident.incidentId, reportId: recoveredIncident.reportId, state: recoveredIncident.state };
  if (['pending', 'collecting'].includes(recoveredIncident.state)) {
    const resumedLogging = await invoke(reopened.main, 'get_logging_status'); assert(resumedLogging.pendingReports >= 1, 'Durable incident must be queued for recovery');
  }
  check('Reopening the same private profile restores the unsent draft and history, and retains the original incident/report IDs for deferred archival');
  await confirmAndMeasure(reopened, reopened.main, 'main');
}
try {
  await idleRound(); await statefulRound(); assert.deepEqual(report.errors, []); report.passed = true;
} catch (error) { report.failure = String(error.stack ?? error); }
finally {
  for (const round of report.rounds) {
    if (round.gui && !round.exit) {
      await bounded(requestDesktopClose(round.main ?? round.start), 6000, 'Cleanup confirmation timed out').catch(() => {});
      await until(() => round.exit, 'Own GUI cleanup did not finish', 12000).catch(() => {});
      if (!round.exit) { round.gui.kill(); await until(() => round.exit, 'Owned GUI did not terminate', 5000).catch(() => {}); }
    }
    await round.browser?.close().catch(() => {});
    fs.writeFileSync(path.join(round.directory, `${round.name}-stdout.log`), Buffer.concat(round.stdout));
    fs.writeFileSync(path.join(round.directory, `${round.name}-stderr.log`), Buffer.concat(round.stderr));
    delete round.gui; delete round.browser; delete round.main; delete round.start; delete round.env; delete round.pairing; delete round.stdout; delete round.stderr;
  }
  const file = path.join(output, 'report.json'); fs.writeFileSync(file, JSON.stringify(report, null, 2));
  fs.mkdirSync('.integration', { recursive: true }); fs.writeFileSync('.integration/native-desktop-close-latest.txt', file);
  console.log(`${report.passed ? 'PASS' : 'FAIL'}: ${file}`); if (report.failure) console.error(report.failure); process.exitCode = report.passed ? 0 : 1;
}
