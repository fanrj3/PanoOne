import assert from 'node:assert/strict';
import test from 'node:test';
import { boundReplyProcess, captureReplyProcess, createReplyProcess, recordReplyActivity } from './reply-process.mjs';

test('whitespace-only deltas do not claim a new answer and replacement text clears uncertain pending counts', () => {
  const state = createReplyProcess(); const message = { text: '已检查。' };
  recordReplyActivity(state, 'tool', 'network', true);
  captureReplyProcess(message, state, '已检查。\n\n');
  assert.equal(message.processBreaks, undefined);
  message.text += '\n\n';
  captureReplyProcess(message, state, message.text + '网络可用。');
  assert.deepEqual(message.processBreaks, [{ offset: message.text.length, thinkingCount: 0, toolCount: 1 }]);
  recordReplyActivity(state, 'thinking', 'replacement-thought', true);
  captureReplyProcess(message, state, '客户端替换原文');
  assert.equal(state.thinkingCount, 0);
});

test('invalid history cannot inject negative, unbounded, duplicate, trailing or arbitrary process records', () => {
  const text = '0123456789';
  const records = [{ offset: -1, toolCount: 1 }, { offset: 1, thinkingCount: 1, toolCount: 0, rawReasoning: 'opaque' }, { offset: 1, thinkingCount: 99, toolCount: 99 }, { offset: 4, thinkingCount: NaN, toolCount: 999999 }, { offset: 10, thinkingCount: 1, toolCount: 1 }];
  assert.deepEqual(boundReplyProcess(records, text), [{ offset: 1, thinkingCount: 1, toolCount: 0 }, { offset: 4, thinkingCount: 0, toolCount: 4096 }]);
  assert.equal(boundReplyProcess(undefined, text), undefined);
});

test('long-running repeated client updates keep activity memory and persisted divider count bounded', () => {
  const state = createReplyProcess(); const message = { text: '开始。' };
  for (let index = 0; index < 5000; index++) {
    recordReplyActivity(state, 'tool', `tool-${index}`, true);
    recordReplyActivity(state, 'tool', `tool-${index}`, true);
    captureReplyProcess(message, state, message.text + '继续。');
    message.text += '继续。';
  }
  assert.equal(state.seen.size, 4096);
  assert.equal(message.processBreaks.length, 300);
  assert.ok(message.processBreaks.every(record => record.toolCount === 1 && record.thinkingCount === 0));
});
