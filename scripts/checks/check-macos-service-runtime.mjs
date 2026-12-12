import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

if (process.platform !== "darwin") throw new Error("The signed macOS service smoke test must run on macOS.");
if (process.argv.length !== 3) throw new Error("Usage: node scripts/checks/check-macos-service-runtime.mjs <PanoOne.app>");
const app = path.resolve(process.argv[2]);
const node = path.join(app, "Contents/MacOS/panoon-service-runtime");
const runtime = path.join(app, "Contents/Resources/service-runtime");
for (const file of [node, path.join(runtime, "server.js"), path.join(runtime, "discovery-relay.js")]) {
  assert.ok(existsSync(file), `Signed application resource missing: ${file}`);
}

// Run the final, signed Node binary and dependencies from the app, outside the
// checkout. Source Node and source node_modules cannot conceal signing or
// packaging failures here. All network requests stay on the loopback server.
const scratch = mkdtempSync(path.join(tmpdir(), "panoone-macos-service-smoke-"));
const smoke = String.raw`
import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash, createPublicKey, verify } from 'node:crypto';
import { openSync, closeSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const runtime = process.env.PANOON_SMOKE_RUNTIME;
const require = createRequire(path.join(runtime, 'package.json'));
const packaged = name => {
  const resolved = require.resolve(name);
  assert.ok(resolved.startsWith(runtime + path.sep), name + ' resolved outside the app: ' + resolved);
  return require(name);
};
const checks = [];
assert.equal(typeof WebAssembly, 'object', 'WebAssembly is required by the HTTP parser');
const wasm = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from([
  0,97,115,109,1,0,0,0,1,5,1,96,0,1,127,3,2,1,0,
  7,10,1,6,97,110,115,119,101,114,0,0,10,6,1,4,0,65,42,11
])));
assert.equal(wasm.exports.answer(), 42);
checks.push('wasm');

const native = packaged('fs-native-extensions');
const descriptor = openSync(path.join(process.cwd(), 'native-lock'), 'wx+', 0o600);
try {
  assert.equal(native.tryLock(descriptor), true, 'bundled native file lock must load and acquire');
  native.unlock(descriptor);
} finally { closeSync(descriptor); }
checks.push('native-lock');

const canonicalJson = value => Array.isArray(value) ? '[' + value.map(canonicalJson).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
    : JSON.stringify(value);
const pairingCode = 'SMOKE-LOCAL-PAIR';
let acceptRegistration;
let rejectRegistration;
const registration = new Promise((resolve, reject) => { acceptRegistration = resolve; rejectRegistration = reject; });
const server = createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/fetch') { response.end('bundled-undici-ok'); return; }
  if (request.method !== 'POST' || request.url !== '/controllers/register') { response.writeHead(404); response.end(); return; }
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const { publicKey, signature, ...payload } = body;
    const publicDer = Buffer.from(publicKey, 'base64');
    assert.equal(payload.lookupKey, createHash('sha256').update('panoon-relay-v1:' + pairingCode).digest('hex'));
    assert.equal(payload.fingerprint, 'sha256:' + createHash('sha256').update(publicDer).digest('hex'));
    assert.deepEqual(payload.addresses, ['http://127.0.0.1:' + server.address().port]);
    assert.ok(verify(null, Buffer.from(canonicalJson(payload)), createPublicKey({ key: publicDer, format: 'der', type: 'spki' }), Buffer.from(signature, 'base64')));
    response.writeHead(201, { 'content-type': 'application/json' }); response.end('{"ok":true}');
    acceptRegistration();
  } catch (error) { response.writeHead(400); response.end(); rejectRegistration(error); }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const { fetch, Agent } = packaged('undici');
const dispatcher = new Agent({ connect: { timeout: 2000 } });
let announcer;
let registrationTimer;
try {
  const origin = 'http://127.0.0.1:' + server.address().port;
  const response = await fetch(origin + '/fetch', { dispatcher, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200); assert.equal(await response.text(), 'bundled-undici-ok');
  checks.push('undici-fetch');

  process.env.PANOON_DISCOVERY_ADVERTISE_ADDRESSES = '127.0.0.1';
  const { createRelayAnnouncer } = await import(pathToFileURL(path.join(runtime, 'discovery-relay.js')).href);
  const key = generateKeyPairSync('ed25519');
  const publicDer = key.publicKey.export({ format: 'der', type: 'spki' });
  const fingerprint = 'sha256:' + createHash('sha256').update(publicDer).digest('hex');
  announcer = createRelayAnnouncer({ controllerId: 'signed-app-smoke', controllerName: 'Local smoke test',
    httpPort: server.address().port, pairingCode, deviceId: 'node_' + fingerprint.slice(7), fingerprint,
    publicKey: publicDer.toString('base64'), privateKey: key.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    relayUrl: origin + '/controllers/register' });
  assert.ok(announcer, 'bundled relay announcer must initialize');
  const deadline = new Promise((_, reject) => { registrationTimer = setTimeout(() => reject(new Error('bundled relay registration timed out')), 7000); });
  announcer.setEnabled(true);
  await Promise.race([registration, deadline]);
  checks.push('relay-signed-post');
  const service = await import(pathToFileURL(path.join(runtime, 'server.js')).href);
  assert.equal(typeof service.createServer, 'function');
  checks.push('service-import');
} finally {
  clearTimeout(registrationTimer);
  announcer?.close();
  await dispatcher.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
console.log('PANOON_MAC_SERVICE_SMOKE ' + JSON.stringify({ ok: true, nodeVersion: process.version, checks }));
`;
try {
  const script = path.join(scratch, "smoke.mjs");
  writeFileSync(script, smoke, { mode: 0o600 });
  const result = spawnSync(node, [script], {
    cwd: scratch, encoding: "utf8", timeout: 30_000, maxBuffer: 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: "", NODE_PATH: "", NODE_USE_ENV_PROXY: "0",
      PANOON_SMOKE_RUNTIME: runtime, PANOON_DIAGNOSTICS_DIR: path.join(scratch, "diagnostics") },
  });
  if (result.error || result.status !== 0) {
    throw new Error(`Signed app service smoke failed (status=${result.status}, signal=${result.signal ?? "none"}): ${result.error?.message ?? ""}\n${result.stderr ?? ""}\n${result.stdout ?? ""}`);
  }
  const report = result.stdout.split(/\r?\n/).find(line => line.startsWith("PANOON_MAC_SERVICE_SMOKE "));
  assert.ok(report, `Signed app smoke did not report completion: ${result.stdout}`);
  console.log(report);
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// The signed bundled CPython (python-runtime) must start under the hardened
// runtime and load the data engine's extension modules from the app.
const pythonRuntime = path.join(app, "Contents/Resources/python-runtime");
const python = path.join(pythonRuntime, "python/bin/python3");
const runtimeCheck = path.join(pythonRuntime, "mapillary-runtime/extension_packages.py");
for (const file of [python, runtimeCheck]) assert.ok(existsSync(file), `Signed application resource missing: ${file}`);
const pythonEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PYTHON(HOME|PATH)$/i.test(key)));
const pythonSmoke = spawnSync(python, ["-B", "-s", "-u", runtimeCheck, "--check-runtime"], {
  cwd: pythonRuntime, encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024, env: pythonEnvironment,
});
if (pythonSmoke.error || pythonSmoke.status !== 0) {
  throw new Error(`Signed app Python smoke failed (status=${pythonSmoke.status}, signal=${pythonSmoke.signal ?? "none"}): ${pythonSmoke.error?.message ?? ""}\n${pythonSmoke.stderr ?? ""}`);
}
const pythonReport = JSON.parse(pythonSmoke.stdout.trim().split(/\r?\n/).at(-1));
assert.equal(pythonReport.valid, true);
assert.ok(pythonReport.python.startsWith(path.join(pythonRuntime, "python")), `The data engine ran outside the app: ${pythonReport.python}`);
console.log("PANOON_MAC_PYTHON_SMOKE " + JSON.stringify({ ok: true, python: path.relative(app, pythonReport.python) }));
