// Boundaries are captured from protocol order, never reconstructed from clocks.
// They contain counts only; readable client reasoning stays in processEvents.
const MAX_BREAKS = 300;
const MAX_ACTIVITY_IDS = 4096;

export function createReplyProcess() {
  return { seen: new Set(), thinkingCount: 0, toolCount: 0 };
}

export function recordReplyActivity(state, kind, id, hasText) {
  if (!state || !['thinking', 'tool'].includes(kind) || !id) return;
  const key = `${kind}:${id}`;
  if (state.seen.has(key) || state.seen.size >= MAX_ACTIVITY_IDS) return;
  state.seen.add(key);
  // Work before the first answer is already represented by the turn's process
  // row. A divider describes only work between two portions of this reply.
  if (!hasText) return;
  if (kind === 'thinking') state.thinkingCount++;
  else state.toolCount++;
}

export function captureReplyProcess(message, state, nextText) {
  if (!state || !message.text) return;
  if (!nextText.startsWith(message.text)) {
    // A replacement gives no trustworthy append position for pending work.
    state.thinkingCount = 0; state.toolCount = 0; return;
  }
  if (nextText.length <= message.text.length || !nextText.slice(message.text.length).trim()) return;
  if (!state.thinkingCount && !state.toolCount) return;
  const breaks = message.processBreaks ||= [];
  if (breaks.length < MAX_BREAKS) breaks.push({ offset: message.text.length, thinkingCount: state.thinkingCount, toolCount: state.toolCount });
  state.thinkingCount = 0; state.toolCount = 0;
}

export function boundReplyProcess(breaks, text) {
  if (!Array.isArray(breaks) || typeof text !== 'string') return undefined;
  let previous = 0;
  const bounded = [];
  for (const record of breaks.slice(0, MAX_BREAKS)) {
    if (!record || !Number.isSafeInteger(record.offset) || record.offset <= previous || record.offset >= text.length) continue;
    const thinkingCount = Number.isSafeInteger(record.thinkingCount) ? Math.max(0, Math.min(MAX_ACTIVITY_IDS, record.thinkingCount)) : 0;
    const toolCount = Number.isSafeInteger(record.toolCount) ? Math.max(0, Math.min(MAX_ACTIVITY_IDS, record.toolCount)) : 0;
    if (!thinkingCount && !toolCount) continue;
    bounded.push({ offset: record.offset, thinkingCount, toolCount }); previous = record.offset;
  }
  return bounded.length ? bounded : undefined;
}
