// Statistics over PanoOne's own in-memory conversation history only.
// This module does not open client profiles, files, databases or network endpoints.
const DAY = 86_400_000;
const ranges = new Set(['all', '30d', '7d']);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const timestamp = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 8.64e15 ? value : null;
const add = (left, right) => left === null || right === null || !Number.isSafeInteger(left + right) ? null : left + right;

function calendar(timeZone, offset) {
  let formatter;
  try { formatter = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }); }
  catch { throw new Error('invalid_overview_time_zone'); }
  return time => {
    if (Number.isFinite(offset)) {
      const date = new Date(time - offset * 60_000);
      return { date: date.toISOString().slice(0, 10), hour: date.getUTCHours() };
    }
    const fields = Object.fromEntries(formatter.formatToParts(new Date(time)).map(part => [part.type, part.value]));
    return { date: `${fields.year}-${fields.month}-${fields.day}`, hour: Number(fields.hour) % 24 };
  };
}

function dayOffset(date, days) { return new Date(Date.parse(date + 'T12:00:00Z') + days * DAY).toISOString().slice(0, 10); }
function dayStart(date, local) {
  // Find the first instant of the local calendar day. Comparing date keys keeps
  // this correct through DST, rather than assuming every day lasts 24 hours.
  const anchor = Date.parse(date + 'T00:00:00Z'); let lower = anchor - 2 * DAY, upper = anchor + 2 * DAY;
  while (upper - lower > 1) { const mid = Math.floor((lower + upper) / 2); if (local(mid).date < date) lower = mid; else upper = mid; }
  return upper;
}

function usage(record) {
  if (!record || typeof record !== 'object') return null;
  const input = count(record.inputTokens), output = count(record.outputTokens);
  const total = count(record.totalTokens) ?? add(input, output);
  return total === null ? null : { input, output, total,
    cacheRead: count(record.cacheReadTokens), cacheWrite: count(record.cacheWriteTokens), reasoning: count(record.reasoningTokens) };
}

function visibleMessage(message) {
  return message && ['user', 'assistant'].includes(message.role)
    && !(message.role === 'user' && message.origin === 'task_completion')
    && (typeof message.text === 'string' && Boolean(message.text.trim())
      || Array.isArray(message.attachments) && message.attachments.length > 0
      || message.role === 'assistant' && usage(message.usage) !== null);
}

export function aggregateConversationOverview(sessions, options = {}) {
  const range = options.range ?? 'all'; if (!ranges.has(range)) throw new Error('invalid_overview_range');
  const now = timestamp(options.now ?? Date.now()); if (now === null) throw new Error('invalid_overview_time');
  const timeZone = options.timeZone ?? 'UTC';
  const offset = options.timeZoneOffsetMinutes;
  if (offset !== undefined && (!Number.isInteger(offset) || Math.abs(offset) > 24 * 60)) throw new Error('invalid_overview_time_zone');
  const local = calendar(timeZone, offset);
  const today = local(now).date;
  const from = range === 'all' ? null : dayOffset(today, range === '7d' ? -6 : -29);
  const calendarStart = dayOffset(today, -181);
  const requests = new Map(), calendarRequests = new Map(), hours = Array(24).fill(0), models = new Map();
  let sessionCount = 0, messageCount = 0, userRequestCount = 0, assistantReplyCount = 0, unrecordedModelReplies = 0;
  let totals = null;
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!session || !Array.isArray(session.messages)) continue;
    let active = false;
    const seen = new Set();
    for (const message of session.messages) {
      if (!visibleMessage(message)) continue;
      if (typeof message.id === 'string' && message.id) { if (seen.has(message.id)) continue; seen.add(message.id); }
      const at = timestamp(message.createdAt); if (at === null || at > now) continue;
      const day = local(at);
      if (message.role === 'user') calendarRequests.set(day.date, (calendarRequests.get(day.date) || 0) + 1);
      if (from && day.date < from) continue;
      active = true; messageCount++;
      if (message.role === 'user') {
        userRequestCount++; requests.set(day.date, (requests.get(day.date) || 0) + 1); hours[day.hour]++;
        continue;
      }
      assistantReplyCount++;
      const measured = usage(message.usage);
      if (measured) {
        totals ??= { input: 0, output: 0, total: 0, recordedReplies: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
        totals.input = add(totals.input, measured.input); totals.output = add(totals.output, measured.output); totals.total = add(totals.total, measured.total); totals.recordedReplies++;
        for (const key of ['cacheRead', 'cacheWrite', 'reasoning']) totals[key] = add(totals[key], measured[key]);
      }
      const model = typeof message.model === 'string' ? message.model.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 160)
        : typeof message.clientModel === 'string' && ['codex.thread', 'codex.rollout', 'opencode.session', 'dsh.session'].includes(message.clientModelSource) ? message.clientModel.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 160) : '';
      if (!model) { unrecordedModelReplies++; continue; }
      const entry = models.get(model) || { name: model, replies: 0, tokens: null, recordedReplies: 0, sources: new Set() };
      entry.replies++;
      if (measured) { entry.tokens = entry.recordedReplies ? add(entry.tokens, measured.total) : measured.total; entry.recordedReplies++; }
      entry.sources.add(message.model ? 'execution' : 'client');
      models.set(model, entry);
    }
    if (active) sessionCount++;
  }
  let peakHour = null;
  for (let hour = 0; hour < hours.length; hour++) if (hours[hour] > (peakHour?.count || 0)) peakHour = { hour, count: hours[hour] };
  const activity = [];
  for (let date = calendarStart; date <= today; date = dayOffset(date, 1)) activity.push({ date, requests: calendarRequests.get(date) || 0 });
  return {
    range, generatedAt: now, timeZone: Number.isFinite(offset) ? `UTC${offset <= 0 ? '+' : '-'}${Math.abs(offset) / 60}` : timeZone,
    periodStart: from ? dayStart(from, local) : null, sessionCount, messageCount, userRequestCount, assistantReplyCount,
    activeDays: requests.size, peakHour, tokens: totals?.total === null ? null : totals,
    models: [...models.values()].map(entry => ({ ...entry, sources: [...entry.sources].sort() })).sort((left, right) => right.replies - left.replies || left.name.localeCompare(right.name)),
    unrecordedModelReplies, calendarStart, calendarEnd: today, activity,
  };
}
