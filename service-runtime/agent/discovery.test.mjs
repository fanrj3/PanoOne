import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { resolveCandidate, probeVersion, discoverAgents } from './discovery.mjs';

const codex = { id: 'codex', package: '@openai/codex', entry: 'bin/codex.js' };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'panoone-discovery-test-'));
  const directory = path.join(root, '用户 中文 路径');
  fs.mkdirSync(directory);
  t.after(() => { assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith('panoone-discovery-test-')); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, directory, options: { env: { PATH: directory }, home: root, bundledNode: 'C:\\Bundled Node\\node.exe' } };
}
function write(file, text = '') { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
function versionSpawn({ fail = false } = {}) {
  const calls = [];
  return {
    calls,
    spawn(command, args, options) {
      calls.push({ command, args, options });
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
      queueMicrotask(() => { if (fail) child.emit('error', new Error('ENOENT')); else { child.stdout.write('codex-cli 1.2.3\nextra'); child.emit('close', 0); } });
      return child;
    },
  };
}

test('known npm entries launch through bundled Node and preserve Chinese paths as one argv', (t) => {
  const f = fixture(t);
  const entry = path.join(f.directory, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  write(entry);
  const candidate = resolveCandidate(codex, f.options);
  assert.equal(candidate.executable, f.options.bundledNode);
  assert.deepEqual(candidate.args, [entry]);
});

test('uninstalled clients return unavailable without trying arbitrary executable names', async (t) => {
  const f = fixture(t);
  const wire = versionSpawn();
  const agents = await discoverAgents({ ...f.options, spawn: wire.spawn });
  assert.equal(agents.length, 4);
  assert.ok(agents.every((agent) => !agent.installed && !agent.available));
  assert.equal(wire.calls.length, 0);
});

test('Windows Codex prefers its official npm native payload for bidirectional app-server pipes', { skip: process.platform !== 'win32' || process.arch !== 'x64' }, (t) => {
  const f = fixture(t);
  write(path.join(f.directory, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
  const binary = path.join(f.directory, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
  write(binary);
  const candidate = resolveCandidate(codex, f.options);
  assert.equal(candidate.executable, binary);
  assert.deepEqual(candidate.args, []);
});

test('version probes use literal argv, shell false, and recover from launch errors', async () => {
  const wire = versionSpawn();
  const result = await probeVersion({ executable: 'C:\\中文 路径\\node.exe', args: ['C:\\中文 路径\\cli.js'] }, wire.spawn);
  assert.equal(result.version, 'codex-cli 1.2.3');
  assert.equal(result.available, true);
  assert.deepEqual(wire.calls[0].args, ['C:\\中文 路径\\cli.js', '--version']);
  assert.equal(wire.calls[0].options.shell, false);
  assert.equal(wire.calls[0].options.windowsHide, true);
  const failed = await probeVersion({ executable: 'missing.exe' }, versionSpawn({ fail: true }).spawn);
  assert.equal(failed.available, false);
  assert.equal(failed.error, 'launch_failed');
  const thrown = await probeVersion({ executable: 'missing.exe' }, () => { throw new Error('invalid executable'); });
  assert.equal(thrown.available, false);
});

test('Windows npm cmd shims resolve relative package entries without executing cmd', { skip: process.platform !== 'win32' }, (t) => {
  const f = fixture(t);
  const definition = { id: 'opencode', package: '@opencode/cli', entry: 'absent.js' };
  const target = path.join(f.directory, 'node_modules', '@opencode', 'cli', 'dist', 'opencode.js');
  write(target);
  write(path.join(f.directory, 'opencode.cmd'), '@echo off\n"%dp0%\\node_modules\\@opencode\\cli\\dist\\opencode.js" %*');
  const candidate = resolveCandidate(definition, f.options);
  assert.ok(candidate);
  assert.equal(candidate.executable, f.options.bundledNode);
  assert.deepEqual(candidate.args, [target]);
});

test('unrecognized cmd shims are not executed', { skip: process.platform !== 'win32' }, (t) => {
  const f = fixture(t);
  write(path.join(f.directory, 'codex.cmd'), '@echo off\npowershell -Command "evil"');
  assert.equal(resolveCandidate(codex, f.options), null);
});

test('DSH resolves its fixed Electron asar entry without requiring node:fs to stat virtual contents', { skip: process.platform !== 'win32' }, (t) => {
  const f = fixture(t);
  const bin = path.join(f.directory, 'resources', 'runtime', 'cli', 'bin');
  const executable = path.join(f.directory, 'DeepSeek Harness.exe');
  const archive = path.join(f.directory, 'resources', 'app.asar');
  write(executable);
  write(archive);
  write(path.join(bin, 'dsh.cmd'), 'set "ELECTRON_RUN_AS_NODE=1"\n"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*');
  const candidate = resolveCandidate({ id: 'dsh', package: '@deepseek-ai/dsh', entry: 'bin/dsh.js' }, { ...f.options, env: { PATH: bin } });
  assert.equal(candidate.executable, executable);
  assert.deepEqual(candidate.env, { ELECTRON_RUN_AS_NODE: '1' });
  assert.equal(candidate.args[0], '--expose-internals');
  assert.ok(candidate.args[1].includes(`app.asar${path.sep}dsh${path.sep}`));
  assert.equal(fs.existsSync(candidate.args[1]), false);
});
