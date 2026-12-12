import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const result = await build({ absWorkingDir: root, entryPoints: ['src/lib/agentContext.ts'], bundle: true, write: false, format: 'esm', platform: 'node' });
const { summarizeAgentContext: summarize } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));

test('missing context/model/usage remains unknown rather than measuring visible text', () => {
  const data = summarize({ messages: [{ id: 'u', role: 'user', text: 'long'.repeat(10_000) }, { id: 'a', role: 'assistant', text: 'reply'.repeat(10_000) }], tools: [] });
  assert.equal(data.latest, undefined); assert.deepEqual(data.models, []); assert.equal(data.totals.totalTokens, null); assert.equal(data.totals.cacheReadTokens, null); assert.equal(data.turns, 1);
});

test('billing snapshots aggregate once, native cumulative usage remains separate, and partial cache coverage is unknown', () => {
  const a = { id: 'a', role: 'assistant', clientModel: 'client-model', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheReadTokens: 80, cacheWriteTokens: 0 } };
  const b = { id: 'b', role: 'assistant', model: 'execution-model', clientModel: 'client-model', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 }, context: { source: 'codex.tokenUsage', usedTokens: 30, contextWindow: 1000, cumulativeUsage: { inputTokens: 400, outputTokens: 100, totalTokens: 500, cacheReadTokens: 300 } } };
  const session = { messages: [a, a, b, { id: 'u', role: 'user' }, { id: 'auto', role: 'user', origin: 'task_completion' }], tools: [] };
  const before = JSON.stringify(session), data = summarize(session);
  assert.equal(data.totals.totalTokens, 180); assert.equal(data.recordedReplies, 2); assert.equal(data.totals.cacheReadTokens, null);
  assert.equal(data.latest.cumulativeUsage.totalTokens, 500); assert.equal(data.latest.usedTokens, 30); assert.equal(data.turns, 1); assert.equal(data.automaticTurns, 1);
  assert.deepEqual(data.models, ['client-model', 'execution-model']); assert.equal(JSON.stringify(session), before);
});

test('explicit zero cache usage, tool identity and terminal/error distributions are preserved', () => {
  const data = summarize({ messages: [{ id: 'a', role: 'assistant', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }], tools: [
    { id: 'one', name: 'panoon_status', status: 'complete' }, { id: 'one', name: 'panoon_status', status: 'complete' },
    { id: 'two', name: 'panoon_status', status: 'error' }, { id: 'three', name: 'download', status: 'running' },
  ] });
  assert.equal(data.totals.cacheReadTokens, 0); assert.equal(data.totals.totalTokens, 0); assert.equal(data.toolCalls, 3);
  assert.deepEqual(data.tools[0], { name: 'panoon_status', calls: 2, failed: 1, running: 0 });
});
