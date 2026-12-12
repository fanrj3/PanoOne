import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateConversationOverview as overview } from './overview.mjs';
const now = Date.parse('2026-11-09T06:00:00Z');
const message = (id, role, at, extra = {}) => ({ id, role, createdAt: Date.parse(at), text: role === 'user' ? '真实请求' : '真实回复', ...extra });
const options = { now, timeZone: 'Asia/Shanghai' };

test('empty and summary-only history reports zeros with genuinely unknown tokens and models', () => {
  const result = overview([{ createdAt: now, updatedAt: now, messages: [] }, { title: 'Summary only', loaded: false }], options);
  assert.equal(result.sessionCount, 0); assert.equal(result.messageCount, 0); assert.equal(result.activeDays, 0);
  assert.equal(result.tokens, null); assert.equal(result.peakHour, null); assert.deepEqual(result.models, []);
  assert.equal(result.activity.length, 182); assert.equal(result.calendarEnd, '2026-11-09'); assert.equal(result.activity.reduce((sum, day) => sum + day.requests, 0), 0);
});

test('range counts message activity rather than session creation, excluding automatic report requests', () => {
  const oldSession = { createdAt: 0, messages: [message('u', 'user', '2026-11-08T05:00:00Z'), message('a', 'assistant', '2026-11-08T05:01:00Z')] };
  const automated = { createdAt: now, messages: [message('auto', 'user', '2026-11-08T05:02:00Z', { origin: 'task_completion' }), message('report', 'assistant', '2026-11-08T05:03:00Z', { origin: 'task_completion' })] };
  const result = overview([oldSession, automated, { createdAt: now, messages: [message('old', 'user', '2025-02-01T00:00:00Z')] }], { ...options, range: '7d' });
  assert.equal(result.sessionCount, 2); assert.equal(result.messageCount, 3); assert.equal(result.userRequestCount, 1); assert.equal(result.assistantReplyCount, 2); assert.equal(result.activeDays, 1);
  assert.deepEqual(result.peakHour, { hour: 13, count: 1 }); assert.equal(result.periodStart, Date.parse('2026-11-02T16:00:00Z'));
  assert.equal(result.activity.find(day => day.date === '2026-11-08').requests, 1);
});

test('all totals retain old activity while the calendar shows only the most recent 26 weeks', () => {
  const result = overview([{ messages: [message('old', 'user', '2024-01-01T00:00:00Z'), message('recent', 'user', '2026-10-20T00:00:00Z')] }], options);
  assert.equal(result.userRequestCount, 2); assert.equal(result.activeDays, 2); assert.equal(result.periodStart, null);
  assert.equal(result.activity.reduce((sum, day) => sum + day.requests, 0), 1);
  const recent = overview([{ messages: [message('recent', 'user', '2026-10-20T00:00:00Z')] }], { ...options, range: '7d' });
  assert.equal(recent.userRequestCount, 0); assert.equal(recent.activity.reduce((sum, day) => sum + day.requests, 0), 1);
});

test('real per-reply usage is summed once, input/output gaps stay unknown and agent names never substitute for models', () => {
  const result = overview([{ agentId: 'codex', model: 'DO NOT GUESS', messages: [
    message('a', 'assistant', '2026-11-09T03:00:00Z', { model: 'Model A', usage: { inputTokens: 100, outputTokens: 20 } }),
    message('a', 'assistant', '2026-11-09T03:00:00Z', { model: 'Model A', usage: { totalTokens: 9999 } }),
    message('b', 'assistant', '2026-11-09T04:00:00Z', { model: 'Model A', usage: { totalTokens: 60 } }),
    message('c', 'assistant', '2026-11-09T04:05:00Z'),
    message('d', 'assistant', '2026-11-09T04:06:00Z', { model: 'Model B', usage: { inputTokens: '100', outputTokens: 10 } }),
  ] }], options);
  assert.deepEqual(result.tokens, { total: 180, input: null, output: null, recordedReplies: 2, cacheRead: null, cacheWrite: null, reasoning: null });
  assert.equal(result.assistantReplyCount, 4); assert.equal(result.unrecordedModelReplies, 1);
  assert.deepEqual(result.models, [{ name: 'Model A', replies: 2, tokens: 180, recordedReplies: 2, sources: ['execution'] }, { name: 'Model B', replies: 1, tokens: null, recordedReplies: 0, sources: ['execution'] }]);
});

test('calendar boundaries and peak hours use the requested IANA timezone through daylight saving time', () => {
  const messages = [
    message('before', 'user', '2026-11-01T03:59:59Z'), // Oct 31 local
    message('first', 'user', '2026-11-01T04:00:00Z'), // Nov 1 local midnight
    message('repeat1', 'user', '2026-11-01T05:30:00Z'),
    message('repeat2', 'user', '2026-11-01T06:30:00Z'),
  ];
  const result = overview([{ messages }], { now: Date.parse('2026-11-07T15:00:00Z'), range: '7d', timeZone: 'America/New_York' });
  assert.equal(result.periodStart, Date.parse('2026-11-01T04:00:00Z')); assert.equal(result.userRequestCount, 3); assert.equal(result.activeDays, 1); assert.deepEqual(result.peakHour, { hour: 1, count: 2 });
  assert.equal(result.activity.find(day => day.date === '2026-10-31').requests, 1); assert.equal(result.activity.find(day => day.date === '2026-11-01').requests, 3);
});

test('30-day calendar ranges include local midnight and ignore future, malformed and blank records', () => {
  const result = overview([{ messages: [
    message('before', 'user', '2026-10-10T15:59:59Z'), message('start', 'user', '2026-10-10T16:00:00Z'),
    message('attachment', 'user', '2026-11-09T05:00:00Z', { text: '', attachments: [{ id: 'real' }] }),
    message('blank', 'assistant', '2026-11-09T05:10:00Z', { text: '  ' }), message('future', 'user', '2026-11-09T06:00:01Z'),
    { id: 'bad-time', role: 'user', text: 'ignore', createdAt: '2026-11-09' },
  ] }], { ...options, range: '30d' });
  assert.equal(result.userRequestCount, 2); assert.equal(result.messageCount, 2); assert.equal(result.periodStart, Date.parse('2026-10-10T16:00:00Z'));
});

test('tokens with an explicit zero are recorded while invalid fields and overflowing sums never become invented totals', () => {
  const zero = overview([{ messages: [message('zero', 'assistant', '2026-11-09T00:00:00Z', { usage: { inputTokens: 0, outputTokens: 0 } })] }], options);
  assert.equal(zero.tokens.total, 0);
  const bad = overview([{ messages: [message('negative', 'assistant', '2026-11-09T00:00:00Z', { usage: { totalTokens: -1 } }), message('partial', 'assistant', '2026-11-09T00:00:00Z', { usage: { inputTokens: 100 } })] }], options);
  assert.equal(bad.tokens, null);
  const overflow = overview([{ messages: [message('large', 'assistant', '2026-11-09T00:00:00Z', { usage: { totalTokens: Number.MAX_SAFE_INTEGER } }), message('one', 'assistant', '2026-11-09T00:00:00Z', { usage: { totalTokens: 1 } })] }], options);
  assert.equal(overflow.tokens, null);
});

test('input options are validated and the helper leaves supplied history unchanged', () => {
  const sessions = [{ messages: [message('same', 'user', '2026-11-08T00:00:00Z')] }]; const before = JSON.stringify(sessions); overview(sessions, options); assert.equal(JSON.stringify(sessions), before);
  assert.throws(() => overview([], { range: 'year' }), /range/); assert.throws(() => overview([], { timeZone: 'Unknown/Zone' }), /zone/); assert.throws(() => overview([], { now: NaN }), /time/);
  assert.equal(overview(sessions, { now, timeZoneOffsetMinutes: -480 }).activeDays, 1);
});

test('client-confirmed native model repairs missing model statistics without pretending configured defaults are execution telemetry', () => {
  const result = overview([{ model: 'never-guess-current-default', messages: [
    message('native', 'assistant', '2026-11-09T04:00:00Z', { clientModel: 'verified-native', clientModelSource: 'codex.rollout' }),
    message('actual', 'assistant', '2026-11-09T04:01:00Z', { model: 'actual-rerouted', clientModel: 'verified-native' }),
    message('unknown', 'assistant', '2026-11-09T04:02:00Z'),
  ] }], options);
  assert.deepEqual(result.models.map(row => [row.name, row.sources]), [['actual-rerouted', ['execution']], ['verified-native', ['client']]]);
  assert.equal(result.unrecordedModelReplies, 1); assert.equal(result.tokens, null);
});
