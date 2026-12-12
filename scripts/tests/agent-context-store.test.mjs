import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
const source = readFileSync(new URL('../../src/lib/agentChat.ts', import.meta.url), 'utf8');
function fixture() {
  // Exercise the production store functions with native boundaries mocked;
  // import declarations are removed before TypeScript transpilation.
  const plain = source.replace(/^import[^\n]*\n/gm, '').replace(/\bexport\s+/g, '');
  const code = ts.transpileModule(plain + '\n globalThis.__qa={upsert,getState:()=>state};', { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2020 } }).outputText;
  const context = vm.createContext({ syncAgentFollowedTasks() {}, useSyncExternalStore() {}, Set, Map, Promise });
  vm.runInContext(code, context); return context.__qa;
}
const native = { id: 'old', role: 'assistant', clientModel: 'verified-native', clientModelSource: 'codex.rollout', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, context: { source: 'codex.rollout', usedTokens: 20, contextWindow: 1000 } };
const session = (updatedAt, messages) => ({ id: 'one', agentId: 'codex', messages, tools: [], permissions: [], updatedAt });

test('same-message read-only native metadata survives live snapshots while cleared usage stays cleared', () => {
  const qa = fixture(); qa.upsert(session(1, [native])); qa.upsert(session(2, [{ id: 'old', role: 'assistant' }, { id: 'new', role: 'assistant' }]));
  const messages = qa.getState().sessions[0].messages;
  assert.equal(messages[0].clientModel, 'verified-native'); assert.equal(messages[0].context.usedTokens, 20); assert.equal(messages[0].usage, undefined);
  assert.equal(messages[1].clientModel, undefined); assert.equal(messages[1].context, undefined);
});

test('new client metadata wins, other origins are not retained, and stale snapshots cannot rewind state', () => {
  const qa = fixture(); qa.upsert(session(1, [native, { id: 'live', role: 'assistant', clientModel: 'temporary', clientModelSource: 'codex.thread', context: { source: 'codex.tokenUsage', usedTokens: 100 } }]));
  qa.upsert(session(2, [{ id: 'old', role: 'assistant', model: 'actual', context: { source: 'codex.tokenUsage', usedTokens: 30 } }, { id: 'live', role: 'assistant' }]));
  const messages = qa.getState().sessions[0].messages;
  assert.equal(messages[0].model, 'actual'); assert.equal(messages[0].clientModel, undefined); assert.equal(messages[0].context.usedTokens, 30);
  assert.equal(messages[1].clientModel, undefined); assert.equal(messages[1].context, undefined);
  qa.upsert(session(1, [native])); assert.equal(qa.getState().sessions[0].messages[0].model, 'actual');
});

test('DSH native model/context survives same-reply live events without reviving cleared billing usage', () => {
  const qa = fixture();
  qa.upsert(session(1, [{ ...native, clientModelSource: 'dsh.session', context: { source: 'dsh.session', usedTokens: 1000 } }]));
  qa.upsert(session(2, [{ id: 'old', role: 'assistant' }]));
  const message = qa.getState().sessions[0].messages[0];
  assert.equal(message.clientModel, 'verified-native'); assert.equal(message.clientModelSource, 'dsh.session');
  assert.equal(message.context.source, 'dsh.session'); assert.equal(message.usage, undefined);
});
