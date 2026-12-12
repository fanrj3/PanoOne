import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { cleanupReports } from './storage.js';
import { defaultSettings } from './settings.js';

async function fixture(t) {
  const base = await fs.mkdtemp(join(tmpdir(), 'panoone-cleanup-scope-'));
  const root = join(base, '逻辑诊断目录'); const outside = join(base, 'outside-do-not-traverse');
  await Promise.all([fs.mkdir(root), fs.mkdir(outside)]);
  await Promise.all(['runs', 'incidents', 'reports', 'staging', 'error-refs'].map(name => fs.mkdir(join(root, name))));
  await fs.writeFile(join(root, 'settings.json'), JSON.stringify({ ...defaultSettings, logRetentionDays: 1 }));
  await fs.writeFile(join(outside, 'preserve.txt'), 'outside data must survive');
  t.after(async () => {
    const checked = resolve(base); assert.equal(dirname(checked), resolve(tmpdir())); assert.ok(checked.split(/[\\/]/).at(-1).startsWith('panoone-cleanup-scope-'));
    await fs.rm(checked, { recursive: true, force: true });
  });
  const staleRun = async (id = randomUUID(), registeredId = id) => {
    const directory = join(root, 'runs', id); await fs.mkdir(join(directory, 'processes'), { recursive: true });
    await fs.writeFile(join(directory, 'run.json'), JSON.stringify({ identity: { runId: registeredId }, state: 'closed' }));
    const old = new Date(Date.now() - 3 * 86400_000); await fs.utimes(join(directory, 'run.json'), old, old);
    return directory;
  };
  return { base, root, outside, staleRun };
}
async function exists(path) { try { await fs.lstat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
async function junction(target, path) { await fs.symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir'); const metadata = await fs.lstat(path); assert.equal(metadata.isSymbolicLink(), true, 'Node must expose the directory link without following it'); }

test('ordinary logical UUID staging and registered stale runs clean up without consulting virtualized realpaths', async t => {
  const f = await fixture(t); const staging = join(f.root, 'staging', randomUUID());
  await fs.mkdir(staging); await fs.writeFile(join(staging, 'partial.json'), '{}');
  const stale = await f.staleRun();
  let canonicalCalls = 0;
  const original = fs.realpath;
  // MSIX may return the logical parent but a Packages backing path for its
  // ordinary child. Cleanup must not compare those different canonical views.
  const mock = t.mock.method(fs, 'realpath', async path => {
    canonicalCalls++;
    if (path === staging || path === stale) return join(f.base, 'Packages', 'backing', path.split(/[\\/]/).at(-1));
    return original(path);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  await cleanupReports(f.root + (process.platform === 'win32' ? '\\' : '/'));
  assert.equal(await exists(staging), false); assert.equal(await exists(stale), false); assert.equal(canonicalCalls, 0);
  const retention = JSON.parse(await fs.readFile(join(f.root, 'retention.json'), 'utf8'));
  assert.equal(retention.runId, stale.split(/[\\/]/).at(-1)); assert.equal(retention.reason, 'retention');
  assert.equal(await fs.readFile(join(f.outside, 'preserve.txt'), 'utf8'), 'outside data must survive');
});

test('cleanup preserves malformed names, mismatched run registration and active processes', async t => {
  const f = await fixture(t); const invalidStaging = join(f.root, 'staging', 'not-a-uuid'); await fs.mkdir(invalidStaging);
  const malformed = await f.staleRun('not-a-registered-uuid'); const mismatch = await f.staleRun(randomUUID(), randomUUID());
  const active = await f.staleRun(); const processId = randomUUID();
  await fs.mkdir(join(active, 'processes', processId));
  await fs.writeFile(join(active, 'processes', processId, 'process.json'), JSON.stringify({ identity: { pid: process.pid }, state: 'running' }));
  const stale = await f.staleRun(); await cleanupReports(f.root);
  for (const path of [invalidStaging, malformed, mismatch, active]) assert.equal(await exists(path), true);
  assert.equal(await exists(stale), false);
});

test('UUID staging and run directory junction candidates are skipped without reading their targets', async t => {
  const f = await fixture(t);
  // Invalid JSON would fail the cleanup if a linked run target were read.
  await fs.writeFile(join(f.outside, 'run.json'), 'outside is not a registered run');
  const stageLink = join(f.root, 'staging', randomUUID()); const runLink = join(f.root, 'runs', randomUUID());
  await junction(f.outside, stageLink); await junction(f.outside, runLink);
  const stale = await f.staleRun(); await cleanupReports(f.root);
  assert.equal(await exists(stageLink), true); assert.equal(await exists(runLink), true); assert.equal(await exists(stale), false);
  assert.equal(await fs.readFile(join(f.outside, 'run.json'), 'utf8'), 'outside is not a registered run');
  assert.equal(await fs.readFile(join(f.outside, 'preserve.txt'), 'utf8'), 'outside data must survive');
});

test('recursive deletion removes descendant directory links without traversing or deleting outside data', async t => {
  const f = await fixture(t); const stage = join(f.root, 'staging', randomUUID()); await fs.mkdir(stage);
  await junction(f.outside, join(stage, 'linked-data'));
  const stale = await f.staleRun(); await junction(f.outside, join(stale, 'linked-archive'));
  await cleanupReports(f.root);
  assert.equal(await exists(stage), false); assert.equal(await exists(stale), false);
  assert.equal(await fs.readFile(join(f.outside, 'preserve.txt'), 'utf8'), 'outside data must survive');
  assert.equal((await fs.lstat(f.outside)).isDirectory(), true);
});

test('linked process roots or registered process children protect runs and preserve outside state', async t => {
  const f = await fixture(t); await fs.writeFile(join(f.outside, 'process.json'), 'not a process registration');
  const linkedRoot = await f.staleRun(); await fs.rmdir(join(linkedRoot, 'processes')); await junction(f.outside, join(linkedRoot, 'processes'));
  const linkedChild = await f.staleRun(); await junction(f.outside, join(linkedChild, 'processes', randomUUID()));
  await cleanupReports(f.root);
  assert.equal(await exists(linkedRoot), true); assert.equal(await exists(linkedChild), true);
  assert.equal(await fs.readFile(join(f.outside, 'process.json'), 'utf8'), 'not a process registration');
});

test('a linked diagnostics root or linked staging/runs parent is rejected before recursive traversal', async t => {
  const f = await fixture(t); const rootLink = join(f.base, 'diagnostics-link'); await junction(f.root, rootLink);
  await assert.rejects(cleanupReports(rootLink), /日志清理范围无效/);
  for (const parent of ['staging', 'runs']) {
    const child = join(f.outside, randomUUID()); await fs.mkdir(child); await fs.writeFile(join(child, 'run.json'), 'not read');
    await fs.rmdir(join(f.root, parent)); await junction(f.outside, join(f.root, parent));
    await assert.rejects(cleanupReports(f.root), /清理范围无效/);
    assert.equal(await exists(child), true);
    await fs.unlink(join(f.root, parent)); await fs.mkdir(join(f.root, parent));
  }
  assert.equal(await fs.readFile(join(f.outside, 'preserve.txt'), 'utf8'), 'outside data must survive');
});
