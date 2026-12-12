import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { decodeDshModelId, loadDshModels } from './dsh-models.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'panoone-dsh-models-'));
  const home = path.join(root, '用户'); const cwd = path.join(root, '研究');
  await Promise.all([fs.mkdir(home), fs.mkdir(cwd)]);
  const config = path.join(home, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml');
  await fs.mkdir(path.dirname(config), { recursive: true });
  t.after(async () => { const resolved = path.resolve(root); assert.equal(path.dirname(resolved), path.resolve(os.tmpdir())); assert.ok(path.basename(resolved).startsWith('panoone-dsh-models-')); await fs.rm(resolved, { recursive: true, force: true }); });
  return { root, home, cwd, config, write: value => fs.writeFile(config, JSON.stringify(value)), load: () => loadDshModels({ candidate: { executable: 'never-launched', version: '0.2.2-rc.1' }, cwd, home, env: {} }) };
}
const selection = (provider = 'research', model = 'alpha') => ({ id: 'agent-default-model', config: { provider, model } });
const provider = models => ({ id: 'llm-pi-ai', config: { providers: { research: { apiKeyEnv: 'RESEARCH_CREDENTIAL', models } } } });

test('DSH lists only actual explicit saved model rows and identifies the saved default without exposing provider configuration', async t => {
  const f = await fixture(t);
  await f.write([selection(), provider([{ id: 'alpha', name: '研究模型甲', contextWindow: 128000 }, { id: 'owner/folder:beta', name: '研究模型乙' }, { id: 'alpha', name: 'duplicate' }])]);
  const before = await fs.readFile(f.config, 'utf8');
  const result = await f.load();
  assert.equal(result.source, 'configured'); assert.equal(result.canSelect, true);
  assert.deepEqual(result.models, [{ id: '["research","alpha"]', name: '研究模型甲', provider: 'research', default: true }, { id: '["research","owner/folder:beta"]', name: '研究模型乙', provider: 'research' }]);
  assert.equal(result.defaultModel, '["research","alpha"]');
  assert.ok(!JSON.stringify(result).includes('RESEARCH_CREDENTIAL')); assert.ok(!JSON.stringify(result).includes('128000'));
  assert.equal(await fs.readFile(f.config, 'utf8'), before);
});

test('DSH preserves only the configured selected route when the installed provider catalog is not present in saved settings', async t => {
  const f = await fixture(t);
  await f.write([selection('deepseek-account', 'saved-account-model')]);
  const result = await f.load();
  assert.deepEqual(result.models, [{ id: '["deepseek-account","saved-account-model"]', provider: 'deepseek-account', name: 'saved-account-model', default: true }]);
  assert.equal(result.source, 'configured'); assert.equal(result.defaultModel, result.models[0].id);
});

test('DSH does not invent official defaults or bypass an explicitly empty catalog', async t => {
  const f = await fixture(t);
  let result = await f.load(); assert.deepEqual(result.models, []); assert.equal(result.canSelect, false); assert.equal(result.source, 'unavailable'); assert.equal(result.error, 'agent_model_catalog_unavailable');
  await f.write([selection(), provider([])]);
  result = await f.load(); assert.deepEqual(result.models, []); assert.equal(result.defaultModel, undefined);
  await f.write([selection('research', 'stale-not-listed'), provider([{ id: 'alpha' }])]);
  result = await f.load(); assert.equal(result.models.length, 1); assert.equal(result.models[0].id, '["research","alpha"]'); assert.equal(result.defaultModel, undefined);
});

test('DSH opaque route IDs round-trip slashes and reject malformed, control and extra fields', () => {
  assert.deepEqual(decodeDshModelId('["gateway/provider","owner/model:version"]'), { provider: 'gateway/provider', model: 'owner/model:version' });
  for (const value of ['research/model', '["p"]', '["p","m","extra"]', '{"provider":"p","model":"m"}', '["p","m\\n"]', '[" p","m"]', '[null,"m"]', 'x'.repeat(1025)]) assert.equal(decodeDshModelId(value), undefined);
});

test('DSH catalog failures are sanitized and do not read or modify credential documents', async t => {
  const f = await fixture(t);
  const credential = path.join(f.home, '.dsh', '.credentials.yaml');
  await fs.writeFile(credential, 'not a valid credential file: opaque-private-marker');
  await f.write([selection(), provider([{ id: 'alpha' }])]);
  assert.equal((await f.load()).models.length, 1); assert.equal(await fs.readFile(credential, 'utf8'), 'not a valid credential file: opaque-private-marker');
  await f.write([selection(), { id: 'llm-pi-ai', config: { providers: { research: { apiKey: 'synthetic-private-key' } } } }]);
  const result = await f.load(); assert.equal(result.source, 'unavailable'); assert.equal(result.error, 'dsh_model_config_unsupported'); assert.ok(!JSON.stringify(result).includes('synthetic-private-key'));
});

test('DSH exposes reasoning only from explicit model capabilities and only an actually declared saved default', async t => {
  const f = await fixture(t);
  await f.write([{...selection(),config:{provider:'research',model:'alpha',reasoningEffort:'high'}},provider([{id:'alpha',reasoningEfforts:{low:{budget:10},high:{budget:20}}},{id:'plain'}])]);
  let result=await f.load();
  assert.deepEqual(result.models[0].reasoning,{efforts:[{id:'low'},{id:'high'}],defaultEffort:'high'});
  assert.equal(result.models[1].reasoning,undefined);
  assert(!JSON.stringify(result).includes('budget'));
  await f.write([{...selection(),config:{provider:'research',model:'alpha',reasoningEffort:'invented'}},provider([{id:'alpha',reasoningEfforts:{low:{}}}])]);
  result=await f.load();
  assert.equal(result.models[0].reasoning.defaultEffort,undefined);
});
