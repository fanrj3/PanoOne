import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { createContext, runInContext } from 'node:vm';
import { webcrypto } from 'node:crypto';

const { outputFiles } = await build({ entryPoints: ['src/lib/runtimeLogger.ts'], bundle: true, write: false, platform: 'browser', format: 'cjs', define: { __PANOON_BUILD_ID__: '"polling-test"' }, plugins: [{ name: 'logging-native-boundary', setup(bundler) {
  bundler.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({ path: 'native', namespace: 'fixture' }));
  bundler.onResolve({ filter: /^\.\/webRuntime$/ }, () => ({ path: 'web', namespace: 'fixture' }));
  bundler.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: path === 'native' ? 'export const isTauri=()=>true;export const invoke=(...args)=>globalThis.__invoke(...args);' : 'export const isWebRuntime=()=>globalThis.__web;export const webRuntimeAuthenticated=()=>globalThis.__authenticated;' }));
} }] });
const code = outputFiles[0].text;
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
function fixture({ hidden = false, web = false, authenticated = true } = {}) {
  const document = Object.assign(new EventTarget(), { hidden });
  const window = new EventTarget();
  const calls = [], pending = [], timers = [];
  const context = createContext({ module: { exports: {} }, exports: {}, window, document, location: new URL('http://tauri.localhost/'), URL, URLSearchParams, TextEncoder, performance, crypto: webcrypto, CustomEvent, console,
    setInterval: (callback, milliseconds) => { timers.push({ callback, milliseconds }); return timers.length; },
    __web: web, __authenticated: authenticated,
    __invoke: (command, args) => { calls.push({ command, args }); return new Promise((resolve, reject) => pending.push({ resolve, reject })); },
  });
  runInContext(code, context);
  context.module.exports.installRuntimeLogger();
  return { document, context, calls, pending, poll: () => timers.find(timer => timer.milliseconds === 5000).callback() };
}
test('Settings polling is lightweight and never overlaps a slow native request', async () => {
  const sample = fixture();
  assert.equal(sample.calls.length, 1);
  assert.equal(sample.calls[0].command, 'get_logging_status');
  assert.equal(sample.calls[0].args.settingsOnly, true);
  sample.poll(); sample.poll(); await flush();
  assert.equal(sample.calls.length, 1);
  sample.pending.shift().resolve({ settings: { level: 'info', debugExpiresAtMillis: 0 } }); await flush();
  sample.poll(); assert.equal(sample.calls.length, 2);
});
test('Hidden windows skip polling and refresh immediately when visible', async () => {
  const sample = fixture({ hidden: true });
  sample.poll(); assert.equal(sample.calls.length, 0);
  sample.document.hidden = false;
  sample.document.dispatchEvent(new Event('visibilitychange')); await flush();
  assert.equal(sample.calls.length, 1);
  sample.pending.shift().resolve({ settings: { level: 'info', debugExpiresAtMillis: 0 } }); await flush();
  sample.document.hidden = true; sample.poll(); assert.equal(sample.calls.length, 1);
});
test('A failed request releases the polling guard and keeps recovery possible', async () => {
  const sample = fixture();
  sample.pending.shift().reject(new Error('temporary connection failure')); await flush();
  assert.match(sample.context.module.exports.runtimeLoggingFailure(), /temporary connection failure/);
  sample.poll(); assert.equal(sample.calls.length, 2);
});
test('Unauthenticated web runtime makes no settings request', () => {
  const sample = fixture({ web: true, authenticated: false });
  sample.poll(); assert.equal(sample.calls.length, 0);
});
