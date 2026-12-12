import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { chromium } from 'playwright-core';
import { acceptDesktopClose } from './desktop-close-helper.mjs';

// No real Agent/session is created. Native preflight runs before host rejects
// the intentionally nonexistent UUID; MCP clients invoke read-only status only.
const installation = path.resolve(process.argv[2] || '');
assert(process.argv[2], 'Pass the fresh packaged preview directory.');
const executable = path.join(installation, 'panoon.exe');
assert(fs.statSync(executable).isFile());
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'PanoOne-Agent-Service-QA-'));
const runtime = path.join(output, 'runtime');
const history = path.join(output, 'history');
for (const directory of [runtime, history, path.join(output, 'logs')]) fs.mkdirSync(directory, { recursive: true });
const report = { passed: false, modelCalls: 0, createdSessions: 0, downloads: 0, output, installation, checks: [], errors: [] };
report.executableSha256 = createHash('sha256').update(fs.readFileSync(executable)).digest('hex');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const check = message => { report.checks.push(message); console.log('PASS ' + message); };
async function until(test, message, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await test()) return; await delay(100); }
  throw new Error(message);
}
async function bounded(promise, milliseconds, message) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); })]); }
  finally { clearTimeout(timer); }
}
async function connected(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(500);
    const finish = value => { socket.destroy(); resolve(value); };
    socket.once('connect', () => finish(true)); socket.once('error', () => finish(false)); socket.once('timeout', () => finish(false));
  });
}
async function portFree(port) {
  if (await connected(port)) return false;
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen({ host: '0.0.0.0', port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}
async function health(port) {
  try { const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) }); return response.ok ? await response.json() : null; }
  catch { return null; }
}
function processRecord(pid) {
  assert(Number.isSafeInteger(pid) && pid > 0);
  const result = execFileSync('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine,CreationDate | ConvertTo-Json -Compress`], { encoding: 'utf8', windowsHide: true });
  return result.trim() ? JSON.parse(result) : null;
}
const normalize = value => path.resolve(value).toLowerCase();
let gui, browser, page, controller, port, environment, idleWorker;
const clientProcesses = new Set();
async function verifyController(identity) {
  assert.equal(identity.ownerPid, gui.pid, 'Controller must be owned by this isolated GUI');
  assert.equal(normalize(identity.ownerExecutable), normalize(executable));
  const actual = processRecord(identity.pid);
  assert(actual, 'Expected controller process no longer exists');
  assert.equal(actual.ParentProcessId, gui.pid, 'Only this GUI direct child may be crash-tested');
  assert.equal(normalize(actual.ExecutablePath), normalize(path.join(installation, 'panoon-service-runtime.exe')));
  assert(actual.CommandLine.includes('server.js') && normalize(actual.CommandLine).includes('service-runtime'), 'Process must be the bundled controller');
  const current = await health(port);
  assert.equal(current?.runtime?.instanceId, identity.instanceId, 'Identity changed before ownership validation');
  assert.equal(current?.runtime?.pid, identity.pid);
  return actual;
}
async function invalidSend() {
  const result = await page.evaluate(async () => {
    window.__agentPreparation = [];
    try {
      await window.__TAURI_INTERNALS__.invoke('agent_request', { request: { action: 'send', sessionId: '00000000-0000-4000-8000-000000000001', text: 'No agent exists for this test' } });
      return { accepted: true };
    } catch (error) { return { error: String(error) }; }
  });
  assert.equal(result.error, 'session_not_found', JSON.stringify(result));
  await page.waitForFunction(() => window.__agentPreparation?.at(-1)?.stage === 'ready');
  const preparation = await page.evaluate(() => window.__agentPreparation);
  assert.deepEqual(preparation.map(item => item.stage), ['service', 'ready']);
  assert(preparation.every(item => item.sessionId === '00000000-0000-4000-8000-000000000001' && Number.isSafeInteger(item.elapsedMs) && item.elapsedMs >= 0));
  assert(preparation[1].elapsedMs >= preparation[0].elapsedMs);
  assert(preparation.every(item => Object.keys(item).sort().join(',') === 'elapsedMs,sessionId,stage'), 'Preparation telemetry must not contain prompts or paths');
  (report.preparationRounds ||= []).push(preparation);
}
function pngPixel(rgba) {
  const chunk = (name, data) => {
    const type = Buffer.from(name), contents = Buffer.concat([type, data]);
    let crc = 0xffffffff;
    for (const byte of contents) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
    const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
    length.writeUInt32BE(data.length); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([length, contents, checksum]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.from([0, ...rgba]))), chunk('IEND', Buffer.alloc(0))]);
}
async function importAttachment(request) {
  return page.evaluate(request => window.__TAURI_INTERNALS__.invoke('agent_import_attachment', { request }), request);
}
async function verifyAttachment(record, expected) {
  const id = createHash('sha256').update(expected.bytes).digest('hex');
  assert.equal(record.id, id); assert.equal(record.name, expected.name);
  assert.equal(record.size, expected.bytes.length); assert.equal(record.kind, expected.image ? 'image' : 'file');
  assert.equal(record.mimeType, expected.image ? 'image/png' : 'application/octet-stream');
  assert.equal(normalize(record.path), normalize(path.join(history, 'attachments', id, 'blob')));
  assert.deepEqual(fs.readFileSync(record.path), expected.bytes, 'Private stored attachment must match only the selected test bytes');
  const metadata = JSON.parse(fs.readFileSync(path.join(path.dirname(record.path), 'attachment.json'), 'utf8'));
  assert.equal(metadata.id, id); assert.equal(metadata.name, expected.name); assert.equal(metadata.size, expected.bytes.length);
  assert.equal(metadata.kind, record.kind); assert.equal(metadata.mimeType, record.mimeType);
  assert.equal(Object.hasOwn(metadata, 'path'), false, 'Persisted metadata must not retain the source or private blob path');
  if (expected.image) {
    assert.match(record.previewDataUrl, /^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
    assert(record.previewDataUrl.length <= 64 * 1024, 'Thumbnail must stay within the preview bound');
    assert.equal(metadata.previewDataUrl, record.previewDataUrl);
    const dimensions = await page.evaluate(dataUrl => new Promise((resolve, reject) => {
      const image = new Image(); image.onload = () => resolve([image.naturalWidth, image.naturalHeight]); image.onerror = () => reject(new Error('Imported preview is not a decodable image')); image.src = dataUrl;
    }), record.previewDataUrl);
    assert(dimensions.every(value => Number.isInteger(value) && value > 0 && value <= 192), 'Preview dimensions must stay within the native thumbnail bound');
    assert.equal(dimensions[0], dimensions[1], 'The generated square fixture must retain its aspect ratio');
  } else { assert.equal(record.previewDataUrl, null); assert.equal(metadata.previewDataUrl, null); }
  return { id, name: record.name, size: record.size, kind: record.kind, mimeType: record.mimeType, previewBytes: record.previewDataUrl?.length || 0 };
}
async function attachmentPreflight() {
  const inputs = path.join(output, '附件验收'); fs.mkdirSync(inputs);
  const text = Buffer.from('研究区域,经度,纬度\n测试点,116.397,39.908\n', 'utf8');
  const image = pngPixel([41, 121, 93, 255]);
  const selectedFile = path.join(inputs, '研究清单 中文.csv'), selectedImage = path.join(inputs, '测试截图 中文.png');
  fs.writeFileSync(selectedFile, text); fs.writeFileSync(selectedImage, image);
  report.attachments = [];
  report.attachments.push(await verifyAttachment(await importAttachment({ path: selectedFile }), { bytes: text, name: path.basename(selectedFile) }));
  report.attachments.push(await verifyAttachment(await importAttachment({ path: selectedImage }), { bytes: image, name: path.basename(selectedImage), image: true }));
  assert.deepEqual(fs.readFileSync(selectedFile), text); assert.deepEqual(fs.readFileSync(selectedImage), image);
  check('Native attachment path import copies generated Chinese-named text and PNG into isolated history with byte-accurate metadata and image preview');

  const pastedText = Buffer.from('粘贴的研究附件\nPanoID: fixture-only\n', 'utf8');
  const pastedImage = pngPixel([30, 50, 70, 255]);
  report.attachments.push(await verifyAttachment(await importAttachment({ name: '../粘贴清单.txt', dataBase64: pastedText.toString('base64') }), { bytes: pastedText, name: '粘贴清单.txt' }));
  report.attachments.push(await verifyAttachment(await importAttachment({ name: '粘贴截图.png', dataBase64: pastedImage.toString('base64') }), { bytes: pastedImage, name: '粘贴截图.png', image: true }));
  const repeated = await importAttachment({ name: '重复图片.png', dataBase64: image.toString('base64') });
  assert.equal(repeated.id, report.attachments[1].id); assert.equal(repeated.name, path.basename(selectedImage));
  assert.equal(fs.readdirSync(path.join(history, 'attachments')).length, 4, 'Duplicate bytes must reuse the existing private attachment');
  check('Native base64 imports sanitize display names, preserve byte-derived size and type, create valid previews and deduplicate content');

  const tooLarge = path.join(inputs, '超过20MiB.txt'), empty = path.join(inputs, '空文件.txt');
  const handle = fs.openSync(tooLarge, 'w'); try { fs.ftruncateSync(handle, 20 * 1024 * 1024 + 1); } finally { fs.closeSync(handle); }
  fs.writeFileSync(empty, '');
  const cases = [
    [{}, 'agent_attachment_invalid_source'],
    [{ path: selectedFile, dataBase64: text.toString('base64') }, 'agent_attachment_invalid_source'],
    [{ path: 'relative-attachment.txt' }, 'agent_attachment_invalid_path'],
    [{ path: inputs }, 'agent_attachment_invalid_path'],
    [{ path: path.join(inputs, '不存在的附件.txt') }, 'agent_attachment_unreadable'],
    [{ dataBase64: 'invalid?' }, 'agent_attachment_invalid_data'],
    [{ dataBase64: '' }, 'agent_attachment_size_limit'],
    [{ path: empty }, 'agent_attachment_size_limit'],
    [{ path: tooLarge }, 'agent_attachment_size_limit'],
  ];
  for (const [request, expected] of cases) {
    const actual = await page.evaluate(async request => { try { await window.__TAURI_INTERNALS__.invoke('agent_import_attachment', { request }); return { accepted: true }; } catch (error) { return { error: String(error) }; } }, request);
    assert.equal(actual.error, expected, `Unexpected native attachment validation result: ${JSON.stringify(actual)}`);
  }
  const largeEncoded = await page.evaluate(async () => {
    try { await window.__TAURI_INTERNALS__.invoke('agent_import_attachment', { request: { name: '超限粘贴.txt', dataBase64: 'A'.repeat(Math.ceil((20 * 1024 * 1024 + 9) / 3) * 4) } }); return { accepted: true }; }
    catch (error) { return { error: String(error) }; }
  });
  assert.equal(largeEncoded.error, 'agent_attachment_size_limit');
  assert.equal(fs.readdirSync(path.join(history, 'attachments')).length, 4, 'Rejected imports must leave the attachment store unchanged');
  assert.equal(fs.readdirSync(history).filter(name => /^[0-9a-f-]{36}\.json$/.test(name)).length, 0);
  assert.equal(await health(port), null, 'Importing attachments must not start the download controller');
  report.attachmentValidationCases = cases.length + 1;
  check('Native attachment import rejects invalid sources, paths, base64, empty and over-20-MiB files or base64 before any session or service starts');
}
async function normalClose() {
  if (!page || gui?.exitCode !== null) return;
  const target = page.locator('.desktop-window-close').first();
  assert(await target.count(), 'Expected the native close control for normal shutdown');
  const started = Date.now(); let probes = 0, maximumProbeMs = 0;
  await target.evaluate(button => button.click());
  await acceptDesktopClose(page);
  const deadline = started + 60000;
  while (gui.exitCode === null && gui.signalCode === null && Date.now() < deadline) {
    const probe = Date.now();
    try {
      // This native window query crosses the desktop event loop. A renderer-only
      // timer could keep ticking even while the host window is unresponsive.
      await bounded(page.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:window|is_visible', { label: 'main' })), 1500, 'Native window event loop stopped responding during shutdown');
      maximumProbeMs = Math.max(maximumProbeMs, Date.now() - probe); probes++;
    } catch (error) {
      if (gui.exitCode !== null || gui.signalCode !== null || /closed|disconnected|destroyed/i.test(String(error))) break;
      throw error;
    }
    await delay(100);
  }
  assert(gui.exitCode !== null || gui.signalCode !== null, 'Isolated GUI normal shutdown did not finish within its bounded cleanup budget');
  (report.shutdownRounds ||= []).push({ elapsedMs: Date.now() - started, uiProbes: probes, maximumProbeMs });
}
async function oneShot(round) {
  const child = spawn(executable, ['mcp'], { cwd: installation, env: { ...environment, PANOON_SERVICE_PINNED: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  clientProcesses.add(child);
  let buffer = '', stderr = '', sequence = 0;
  const pending = new Map();
  const exited = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', code => resolve(code)); });
  void exited.catch(() => {});
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { report.errors.push('Non-JSON MCP stdout'); continue; }
      const receiver = pending.get(message.id);
      if (receiver) { pending.delete(message.id); message.error ? receiver.reject(new Error(JSON.stringify(message.error))) : receiver.resolve(message.result); }
    }
  });
  const request = (method, params) => bounded(new Promise((resolve, reject) => {
    const id = ++sequence; pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  }), 45000, `MCP round ${round} ${method} timeout: ${stderr.slice(-1000)}`);
  try {
    const initialized = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'native-agent-service-qa', version: '1' } });
    assert(initialized.serverInfo?.name);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const tools = await request('tools/list', {});
    assert(tools.tools.some(tool => tool.name === 'panoon_status'));
    const status = await request('tools/call', { name: 'panoon_status', arguments: {} });
    assert.notEqual(status.isError, true, `MCP status failed: ${JSON.stringify(status)}\n${stderr.slice(-4000)}`);
    const identity = status.structuredContent?.health?.runtime;
    assert.equal(identity?.pid, controller.pid);
    assert.equal(identity?.instanceId, controller.instanceId);
    child.stdin.end();
    assert.equal(await bounded(exited, 20000, 'MCP child did not exit after EOF'), 0, stderr.slice(-1000));
    clientProcesses.delete(child);
    await delay(2100);
    const after = await health(port);
    assert.equal(after?.runtime?.pid, controller.pid);
    assert.equal(after?.runtime?.instanceId, controller.instanceId);
    check(`One-shot MCP round ${round} initializes, lists tools and reads status; GUI-owned service survives client EOF`);
    return { round, clientPid: child.pid, servicePid: identity.pid, instanceId: identity.instanceId };
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.stdin.end(); await bounded(exited, 5000, 'MCP cleanup timed out').catch(() => child.kill()); }
    clientProcesses.delete(child);
  }
}
try {
  assert(await portFree(19369), 'Isolated CDP port 19369 is already occupied');
  for (const candidate of Array.from({ length: 16 }, (_, index) => 18802 - index)) if (await portFree(candidate)) { port = candidate; break; }
  assert(port, 'No free isolated fallback port; no existing service was altered');
  report.serviceUrl = `http://127.0.0.1:${port}`;
  environment = { ...process.env,
    PANOON_SERVICE_URL: report.serviceUrl,
    PANOON_SERVICE_PINNED: '1',
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=19369',
    WEBVIEW2_USER_DATA_FOLDER: path.join(output, 'webview'), PANOON_WEBVIEW_DATA_DIR: path.join(output, 'webview'),
    PANOON_AGENT_HISTORY_DIR: history, PANOON_RUNTIME_STATE_DIR: runtime, PANOON_DIAGNOSTICS_DIR: path.join(output, 'logs'),
    PANOON_AREA_JOB_STATE_FILE: path.join(output, 'unused-parent-override', 'area.json'),
    PANOON_DISTRIBUTED_STATE_FILE: path.join(output, 'unused-parent-override', 'distributed.json'),
  };
  for (const key of Object.keys(environment)) if (key.startsWith('PANOON_LOG_')) delete environment[key];
  // Prove the desktop supplies its own packaged Worker location rather than
  // inheriting the path normally set by the standalone MCP launcher.
  delete environment.PANOON_WORKER_BIN;
  delete environment.PANOON_WORKER_BINARY;
  // Source build TEMP can carry restrictive labels. This packaged test and its
  // runtime use the user's normal temporary directory without altering it.
  environment.TEMP = os.tmpdir(); environment.TMP = os.tmpdir();
  gui = spawn(executable, [], { cwd: installation, env: environment, stdio: 'ignore', windowsHide: true });
  await new Promise((resolve, reject) => { gui.once('spawn', resolve); gui.once('error', reject); });
  report.guiPid = gui.pid;
  await until(async () => { try { const response = await fetch('http://127.0.0.1:19369/json/version', { signal: AbortSignal.timeout(1000) }); return response.ok; } catch { return false; } }, 'Isolated GUI CDP did not become ready', 30000);
  browser = await chromium.connectOverCDP('http://127.0.0.1:19369', { timeout: 15000 });
  await until(async () => {
    page = browser.contexts().flatMap(context => context.pages()).find(candidate => candidate.url().includes('tauri.localhost') && !new URL(candidate.url()).searchParams.has('window'));
    return !!page && await page.evaluate(() => !!window.__TAURI_INTERNALS__?.invoke).catch(() => false);
  }, 'Isolated main WebView not ready');
  for (const target of browser.contexts().flatMap(context => context.pages())) await target.evaluate(() => window.__TAURI_INTERNALS__?.invoke('plugin:window|hide', { label: window.__TAURI_INTERNALS__.metadata.currentWindow.label })).catch(() => {});
  page.on('pageerror', error => report.errors.push(error.message));
  const before = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('agent_request', { request: { action: 'list' } }));
  assert.deepEqual(before.sessions, []);
  assert.equal(await health(port), null, 'Listing sessions must not start a controller');
  check('Existing bridge starts by listing empty isolated history before the first service preflight');
  await page.evaluate(async () => {
    await window.__TAURI_INTERNALS__.invoke('plugin:event|listen', {
      event: 'agent-send-preparation', target: {kind: 'Any'},
      handler: window.__TAURI_INTERNALS__.transformCallback(event => { (window.__agentPreparation ||= []).push(event.payload); }),
    });
    let error;
    try { await window.__TAURI_INTERNALS__.invoke('agent_request', {request: {action:'setReasoning',sessionId:'00000000-0000-4000-8000-000000000001',reasoningEffort:'high'}}); }
    catch (reason) { error = String(reason); }
    if (error !== 'session_not_found') throw new Error('Native reasoning action did not reach the isolated host: ' + error);
  });
  check('Native reasoning action reaches the host; preparation events expose only session, stage and elapsed time');
  await page.evaluate(async () => {
    let error;
    try { await window.__TAURI_INTERNALS__.invoke('agent_request', {request: {action:'removeQueuedMessage',sessionId:'00000000-0000-4000-8000-000000000001',messageId:'nonexistent-followup'}}); }
    catch (reason) { error = String(reason); }
    if (error !== 'session_not_found') throw new Error('Native queued-message action did not reach the isolated host: ' + error);
  });
  check('Native queued-message removal reaches the bundled host without creating a session or submitting a prompt');
  await attachmentPreflight();
  await invalidSend();
  controller = (await health(port))?.runtime;
  assert(controller, 'Expected service was not created on the isolated port');
  report.initialRuntime = controller;
  report.initialController = await verifyController(controller);
  const checkpointDirectory = path.join(runtime, 'mcp', String(port), 'area-jobs');
  const credentials = path.join(checkpointDirectory, 'controller-credentials.json');
  assert(fs.existsSync(credentials), 'Controller must use the isolated fallback checkpoint directory');
  assert(!fs.existsSync(path.join(output, 'unused-parent-override')), 'Fallback must ignore parent checkpoint overrides');
  const credentialDigest = createHash('sha256').update(fs.readFileSync(credentials)).digest('hex');
  report.checkpointDirectory = checkpointDirectory;
  check('Native preflight owns the controller directly and isolates checkpoint files from parent overrides');
  report.oneShotRounds = [];
  report.oneShotRounds.push(await oneShot(1));
  report.oneShotRounds.push(await oneShot(2));
  await verifyController(controller);
  const killedPid = controller.pid;
  process.kill(killedPid);
  await until(async () => !await health(port), 'Owned crash-test controller did not stop');
  await invalidSend();
  const recovered = (await health(port))?.runtime;
  assert(recovered && recovered.pid !== killedPid && recovered.instanceId !== controller.instanceId, 'Native preflight did not recover a new service process');
  controller = recovered;
  report.recoveredRuntime = controller;
  report.recoveredController = await verifyController(controller);
  assert.equal(createHash('sha256').update(fs.readFileSync(credentials)).digest('hex'), credentialDigest, 'Recovery changed the checkpoint credentials instead of reusing the same directory');
  check('A verified owned-controller crash recovers on the same port and checkpoint before the rejected test send');
  // Exercise the exact desktop-preflight path that previously omitted the
  // externalBin location. The isolated checkpoint has no jobs to download.
  const jobsBeforeWorker = await (await fetch(`${report.serviceUrl}/v1/distributed/jobs`)).json();
  assert.deepEqual(jobsBeforeWorker.jobs, []);
  const workerStart = await fetch(`${report.serviceUrl}/v1/distributed/local-worker/start`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nodeName: 'Isolated packaged Worker QA', workers: 1, network: { mode: 'direct' }, tempDir: path.join(output, 'worker-cache') }),
  });
  assert.equal(workerStart.status, 202, await workerStart.clone().text());
  idleWorker = (await workerStart.json()).pid;
  assert(Number.isSafeInteger(idleWorker) && idleWorker > 0);
  const actualWorker = processRecord(idleWorker);
  assert.equal(actualWorker?.ParentProcessId, controller.pid);
  assert.equal(normalize(actualWorker?.ExecutablePath), normalize(path.join(installation, 'panoon-worker.exe')));
  assert(actualWorker.CommandLine.includes(report.serviceUrl));
  await until(async () => {
    const data = await (await fetch(`${report.serviceUrl}/v1/distributed/workers`)).json();
    return data.workers?.some(worker => worker.name === 'Isolated packaged Worker QA');
  }, 'Packaged idle Worker did not register with its owned controller');
  const jobsAfterWorker = await (await fetch(`${report.serviceUrl}/v1/distributed/jobs`)).json();
  assert.deepEqual(jobsAfterWorker.jobs, []);
  report.workerPid = idleWorker;
  process.kill(idleWorker);
  await until(() => processRecord(idleWorker) === null, 'Owned test Worker did not terminate');
  idleWorker = null;
  check('Desktop-owned packaged controller locates, starts and registers its bundled idle Worker without creating any download');
  const after = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('agent_request', { request: { action: 'list' } }));
  assert.deepEqual(after.sessions, []);
  assert.equal(fs.readdirSync(history).filter(name => /^[0-9a-f-]{36}\.json$/.test(name)).length, 0);
  check('No model, Agent conversation, prompt history or download was created');
  await normalClose();
  await until(async () => !await health(port), 'Owned controller remained alive after normal GUI shutdown', 20000);
  await until(() => { const clients = path.join(runtime, 'mcp', String(port), 'clients'); return !fs.existsSync(clients) || !fs.readdirSync(clients).some(name => name.endsWith('.lease')); }, 'Agent/native MCP leases remained after normal shutdown');
  assert.equal(processRecord(controller.pid), null, 'Recovered controller process survived normal GUI shutdown');
  check('Normal GUI shutdown removes its owned service process and all isolated leases');
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = String(error.stack || error);
} finally {
  if (idleWorker) {
    const actual = processRecord(idleWorker);
    if (actual?.ParentProcessId === controller?.pid && normalize(actual.ExecutablePath) === normalize(path.join(installation, 'panoon-worker.exe'))) process.kill(idleWorker);
  }
  for (const child of clientProcesses) { child.stdin.end(); if (child.exitCode === null && child.signalCode === null) child.kill(); }
  if (gui && gui.exitCode === null && gui.signalCode === null) await normalClose().catch(error => { report.cleanupError = String(error); });
  if (gui && gui.exitCode === null && gui.signalCode === null) {
    // Only the process handle created above may be signalled for failed-test
    // cleanup. Never enumerate/terminate another GUI or unknown controller.
    gui.kill();
  }
  await browser?.close().catch(() => {});
  const reportFile = path.join(output, 'report.json');
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
  fs.mkdirSync(path.resolve('.integration'), { recursive: true });
  fs.writeFileSync(path.resolve('.integration/native-agent-service-latest.txt'), reportFile);
  console.log(JSON.stringify({ reportFile, ...report }, null, 2));
  process.exitCode = report.passed ? 0 : 1;
}
