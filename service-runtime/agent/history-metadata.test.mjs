import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { createNativeMetadataReader, enrichSessionMetadata, parseCodexMetadata, parseDshMetadata, dshProjectKey, decodeDshFrames } from './history-metadata.mjs';
import { contextSnapshot, usageCounts, addUsage, subtractUsage, dshUsage } from './models.mjs';
const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const start = Date.parse('2026-11-09T05:00:00Z');
const rows = [
  { type: 'session_meta', payload: { id } },
  { type: 'turn_context', timestamp: new Date(start + 1_000).toISOString(), payload: { turn_id: 'turn', model: 'verified-model', secret: 'must-not-project' } },
  { type: 'response_item', payload: { content: 'must-not-project' } },
  { type: 'event_msg', timestamp: new Date(start + 3_000).toISOString(), payload: { type: 'token_count', info: { model_context_window: 1000,
    last_token_usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100, cached_input_tokens: 60, cache_write_input_tokens: 0 },
    total_token_usage: { input_tokens: 800, output_tokens: 200, total_tokens: 1000, cached_input_tokens: 600 } } } },
];
const contents = rows.map(value => JSON.stringify(value)).join('\n');
const session = () => ({ id: 'panoone', nativeSessionId: id, agentId: 'codex', createdAt: start, updatedAt: start + 5_000,
  messages: [{ id: 'reply', role: 'assistant', text: 'reply', createdAt: start, completedAt: start + 5_000 }], tools: [] });

test('native projection verifies identity and includes only bounded model/context metadata', () => {
  assert.deepEqual(parseCodexMetadata(contents, 'wrong-thread'), []);
  const projected = parseCodexMetadata(contents, id);
  assert.equal(projected.length, 1); assert.equal(projected[0].clientModel, 'verified-model');
  assert.equal(projected[0].context.usedTokens, 100); assert.equal(projected[0].context.contextWindow, 1000);
  assert.equal(projected[0].context.lastRequest.cacheReadTokens, 60);
  assert.equal(JSON.stringify(projected).includes('must-not-project'), false);
});

test('historical metadata maps only a single verified reply interval, leaves usage unknown, and never mutates source', () => {
  const original = session(); const before = JSON.stringify(original);
  const enriched = enrichSessionMetadata(original, parseCodexMetadata(contents, id));
  assert.equal(enriched.messages[0].clientModel, 'verified-model'); assert.equal(enriched.messages[0].clientModelSource, 'codex.rollout');
  assert.equal(enriched.messages[0].model, undefined); assert.equal(enriched.messages[0].usage, undefined);
  assert.equal(JSON.stringify(original), before);
  const conflict = parseCodexMetadata(contents, id); conflict.push({ ...conflict[0], id: 'second' });
  assert.equal(enrichSessionMetadata(original, conflict).messages[0].clientModel, undefined);
  original.messages[0].completedAt = start + 500;
  assert.equal(enrichSessionMetadata(original, parseCodexMetadata(contents, id)).messages[0].clientModel, undefined);
});

test('native reader scopes filenames/date/UUID and preserves original files', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'panoone-native-metadata-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'sessions', '2026', '11', '09'); await mkdir(directory, { recursive: true });
  const file = path.join(directory, `rollout-2026-11-09T13-00-00-${id}.jsonl`); await writeFile(file, contents);
  const read = createNativeMetadataReader({ codexHome: root });
  assert.equal((await read(session())).messages[0].clientModel, 'verified-model');
  assert.equal(await readFile(file, 'utf8'), contents);
  assert.equal((await read({ ...session(), nativeSessionId: '../escape' })).messages[0].clientModel, undefined);
  assert.equal((await read({ ...session(), agentId: 'dsh' })).messages[0].clientModel, undefined);
  assert.equal((await read({ ...session(), createdAt: Number.MAX_VALUE })).messages[0].clientModel, undefined);
});

test('context counts keep zero, reject invalid snapshots and distinguish cache from billable totals', () => {
  assert.equal(contextSnapshot({ source: 'untrusted', usedTokens: 100 }), undefined);
  assert.equal(contextSnapshot({ source: 'codex.tokenUsage', usedTokens: -1, contextWindow: 0 }), undefined);
  assert.deepEqual(contextSnapshot({ source: 'opencode.usage_update', usedTokens: 0, contextWindow: 100, private: 'never' }), { source: 'opencode.usage_update', usedTokens: 0, contextWindow: 100 });
  const a = usageCounts({ inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheReadTokens: 8, cacheWriteTokens: 0 });
  const b = addUsage(a, a); assert.equal(b.totalTokens, 24); assert.equal(b.cacheReadTokens, 16); assert.equal(b.cacheWriteTokens, 0);
  assert.deepEqual(subtractUsage(b, a), a);
  assert.equal(addUsage(a, { inputTokens: 1, outputTokens: 1, totalTokens: 2 }).cacheReadTokens, undefined);
});

const dshId = `session-${id}`;
const dshCwd = path.resolve('native-metadata-fixture');
function dshRows() {
  const event = (type, time, data) => ({ type, time: start + time, seq: time, data });
  const step = (turn, number, time, usage) => [
    event('step/start', time, { turn, step: number }),
    event('assistant/message', time + 1, { turn, step: number, usage, message: { content: 'must-not-project' }, stream: ['must-not-project'] }),
    event('step/end', time + 2, { turn, step: number }),
  ];
  return [
    { type: 'session', version: 4, id: dshId, cwd: dshCwd },
    event('turn/start', 1000, { turn: 1 }),
    event('request/context', 1001, { provider: 'never-project', model: 'deepseek-v4.1-flash', contextWindow: 1_000_000, secret: 'must-not-project' }),
    ...step(1, 1, 1100, { inputTokens: 79689, outputTokens: 188, cacheReadTokens: 512, totalTokens: 80389 }),
    ...step(1, 2, 1200, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, totalTokens: 15 }),
    event('turn/end', 1300, { turn: 1, reason: { kind: 'completed' } }),
    event('turn/start', 2000, { turn: 2 }),
    ...step(2, 1, 2100, { inputTokens: 20, outputTokens: 5, cacheReadTokens: 0, totalTokens: 25 }),
    event('turn/end', 2200, { turn: 2, reason: { kind: 'completed' } }),
    event('turn/start', 3000, { turn: 3 }),
    event('request/context', 3001, { model: 'later-model', contextWindow: 2000 }),
    ...step(3, 1, 3100, { inputTokens: 30, outputTokens: 5, totalTokens: 35 }),
    event('turn/end', 3200, { turn: 3, reason: { kind: 'completed' } }),
  ];
}
const asLines = rows => rows.map(JSON.stringify).join('\n') + '\n';
const dshSession = () => ({ ...session(), agentId: 'dsh', nativeSessionId: dshId, cwd: dshCwd,
  messages: [1, 2, 3].map(turn => ({ id: `reply-${turn}`, role: 'assistant', createdAt: start + turn * 1000, completedAt: start + turn * 1000 + 500 })) });

test('DSH native metadata verifies identity/cwd and preserves per-turn effective routes and exact completed-step bills', () => {
  const contents = asLines(dshRows());
  assert.deepEqual(parseDshMetadata(contents, `session-${'f'.repeat(36)}`, dshCwd), []);
  assert.deepEqual(parseDshMetadata(contents, dshId, path.resolve('different-cwd')), []);
  const turns = parseDshMetadata(contents, dshId, dshCwd);
  assert.equal(turns.length, 3);
  assert.deepEqual(turns.map(turn => turn.clientModel), ['deepseek-v4.1-flash', 'deepseek-v4.1-flash', 'later-model']);
  assert.equal(turns[0].usage.inputTokens, 80211); assert.equal(turns[0].usage.totalTokens, 80404);
  assert.equal(turns[1].context.contextWindow, 1_000_000); assert.equal(turns[2].context.contextWindow, 2000);
  assert.equal(turns[2].context.cumulativeUsage.totalTokens, 80464);
  const original = dshSession(), before = JSON.stringify(original);
  const result = enrichSessionMetadata(original, turns);
  assert.equal(result.messages[0].clientModelSource, 'dsh.session');
  assert.equal(result.messages[0].usage.totalTokens, 80404);
  assert.equal(result.messages[0].usage.cacheReadTokens, 512);
  assert.equal(result.messages[0].model, undefined);
  assert.equal(JSON.stringify(turns).includes('must-not-project'), false);
  assert.equal(JSON.stringify(turns).includes('never-project'), false);
  assert.equal(JSON.stringify(original), before);
});

test('DSH missing, interrupted, duplicate or unfinished step bills cannot fill a historical reply usage', () => {
  for (const mutate of [
    rows => { delete rows.find(row => row.type === 'assistant/message').data.usage; },
    rows => { rows.find(row => row.type === 'assistant/message').data.interrupted = true; },
    rows => { const at = rows.findIndex(row => row.type === 'assistant/message'); rows.splice(at + 1, 0, rows[at]); },
    rows => { rows.splice(rows.findIndex(row => row.type === 'step/end'), 1); },
    rows => { rows.find(row => row.type === 'turn/end').data.reason.kind = 'cancelled'; },
  ]) {
    const rows = dshRows(); mutate(rows);
    const turns = parseDshMetadata(asLines(rows), dshId, dshCwd);
    assert.equal(enrichSessionMetadata(dshSession(), turns).messages[0].usage, undefined);
  }
  const rows = dshRows().filter(row => row.type !== 'request/context' || row.data.model === 'later-model');
  const turns = parseDshMetadata(asLines(rows), dshId, dshCwd);
  assert.equal(turns[0].clientModel, undefined, 'Later selection cannot fill an earlier unknown model');
  assert.equal(turns[0].context.contextWindow, undefined);
  const switched = dshRows();
  switched.splice(switched.findIndex(row => row.type === 'step/start' && row.data.step === 2), 0, { type: 'request/context', time: start + 1199, data: { model: 'different-in-same-turn' } });
  assert.equal(parseDshMetadata(asLines(switched), dshId, dshCwd)[0].clientModel, undefined, 'Mixed-route turn cannot attribute its whole bill to one model');
});

test('DSH concatenated zstd frames enforce decoded bytes/frame/deadline bounds and tolerate no corrupt tail', async () => {
  const contents = asLines(dshRows());
  const mid = Math.floor(contents.length / 2);
  const compressed = Buffer.concat([zstdCompressSync(contents.slice(0, mid)), zstdCompressSync(contents.slice(mid))]);
  assert.equal(await decodeDshFrames(compressed), contents);
  await assert.rejects(decodeDshFrames(compressed, { maxFrames: 1 }));
  await assert.rejects(decodeDshFrames(compressed, { maxBytes: 32 }));
  let ticks = 0; await assert.rejects(decodeDshFrames(compressed, { timeoutMs: 1, now: () => ticks++ * 10 }));
  await assert.rejects(decodeDshFrames(Buffer.concat([compressed, Buffer.from('corrupt')])));
});

test('DSH reader only opens its directly linked native UUID/project and never changes native bytes', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'panoone-dsh-metadata-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'sessions', dshProjectKey(dshCwd), dshId);
  await mkdir(directory, { recursive: true });
  const compressed = zstdCompressSync(asLines(dshRows())); const file = path.join(directory, 'session.v4.jsonl.zstd');
  await writeFile(file, compressed);
  const read = createNativeMetadataReader({ dshHome: root });
  const enriched = await read(dshSession());
  assert.equal(enriched.messages[0].clientModel, 'deepseek-v4.1-flash');
  assert.equal(enriched.messages[0].usage.totalTokens, 80404);
  assert.deepEqual(await readFile(file), compressed);
  assert.equal((await read({ ...dshSession(), nativeSessionId: '../escape' })).messages[0].clientModel, undefined);
  assert.equal((await read({ ...dshSession(), cwd: path.resolve('other') })).messages[0].clientModel, undefined);
});

test('DSH disjoint cache counters normalize once without changing authoritative totals or other client usage', () => {
  assert.deepEqual(dshUsage({ inputTokens: 79689, outputTokens: 188, cacheReadTokens: 512, totalTokens: 80389 }), { inputTokens: 80201, outputTokens: 188, totalTokens: 80389, cacheReadTokens: 512 });
  assert.equal(dshUsage({ inputTokens: 1, outputTokens: 1, cacheReadTokens: -1, totalTokens: 1 }), undefined);
  assert.equal(dshUsage({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0, cacheReadTokens: 1, totalTokens: 1 }), undefined);
  assert.deepEqual(usageCounts({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 80, totalTokens: 110 }), { inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheReadTokens: 80 });
});
