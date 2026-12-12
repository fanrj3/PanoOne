import type { AgentProcessEvent, AgentSession, AgentTool } from './agentChat';
import type { ThreadMessage } from '@/components/agent/AgentThread';
import { summarizeAgentTool, type AgentToolState } from './agentToolResults';

export type AgentTraceKind = 'input' | 'agent' | 'thinking' | 'tool' | 'status';
export type AgentTraceRecord = {
  id: string; index: number; kind: AgentTraceKind; turnKey: string; turnNumber?: number;
  at?: number; status: AgentToolState; source: string; preview: string;
  searchText: string; message?: ThreadMessage; event?: AgentProcessEvent; tool?: AgentTool;
};
export type AgentTraceTurn = { key: string; number?: number; title: string };
export type AgentTraceModel = { records: AgentTraceRecord[]; turns: AgentTraceTurn[] };
const timestamp = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
const state = (value?: string): AgentToolState => /^(?:complete|completed|success|done|turn_end|step_end)$/.test(value || '') ? 'completed'
  : /^(?:error|failed|failure)$/.test(value || '') ? 'failed' : /^(?:running|streaming|pending|thinking|retrying)$/.test(value || '') ? 'running'
  : /^(?:cancelled|canceled|interrupted)$/.test(value || '') ? 'interrupted' : 'recorded';

/** Bounded indexing avoids serializing every large tool result while typing. */
function describe(value: unknown, depth = 0): string {
  if (typeof value === 'string') return value.slice(0, 1800);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (!value || typeof value !== 'object' || depth > 2) return '';
  if (Array.isArray(value)) return value.slice(0, 5).map(item => describe(item, depth + 1)).join(' ');
  return Object.entries(value).slice(0, 10).map(([key, item]) => `${key}: ${describe(item, depth + 1)}`).join(' ').slice(0, 3000);
}

/** Group only by recorded associations. Legacy calls never acquire an invented turn. */
export function buildAgentTrace(session?: AgentSession): AgentTraceModel {
  if (!session) return { records: [], turns: [] };
  const turns: AgentTraceTurn[] = []; const messageTurns = new Map<string, AgentTraceTurn>();
  let current: AgentTraceTurn | undefined;
  for (const message of session.messages) {
    if (message.role === 'user' && message.origin !== 'task_completion') {
      current = { key: message.id, number: turns.length + 1, title: message.text }; turns.push(current);
    }
    if (current) messageTurns.set(message.id, current);
  }
  const userTurns = new Map(turns.map(turn => [turn.key, turn]));
  const protocolTurns = new Map<string, AgentTraceTurn>();
  for (const record of [...(session.processEvents || []), ...session.tools]) {
    const turn = record.userMessageId && userTurns.get(record.userMessageId);
    if (turn && record.turnId) protocolTurns.set(record.turnId, turn);
  }
  const group = (record: { userMessageId?: string; turnId?: string }) => record.userMessageId && userTurns.get(record.userMessageId) || record.turnId && protocolTurns.get(record.turnId) || undefined;
  const records: AgentTraceRecord[] = [];
  const add = (record: Omit<AgentTraceRecord, 'index' | 'searchText'>, search: string) => records.push({ ...record, index: records.length, searchText: `${record.source} ${record.status} ${record.preview} ${search}`.toLocaleLowerCase() });
  for (const message of session.messages) {
    const turn = messageTurns.get(message.id); const kind = message.origin === 'task_completion' ? 'status' : message.role === 'user' ? 'input' : 'agent';
    add({ id: `message:${message.id}`, kind, turnKey: turn?.key || 'ungrouped', turnNumber: turn?.number, at: timestamp(message.createdAt), status: state(message.status), source: message.role === 'user' ? 'user' : session.agentId, preview: message.text.replace(/\s+/g, ' ').slice(0, 240), message }, message.text.slice(0, 8000));
  }
  const tools = new Map(session.tools.map(tool => [tool.id, tool])); const referenced = new Set<string>();
  const addTool = (tool: AgentTool, event?: AgentProcessEvent) => {
    const turn = group(event || {}) || group(tool); const preview = describe(tool.input) || describe(tool.output);
    add({ id: `tool:${tool.id}`, kind: 'tool', turnKey: turn?.key || 'ungrouped', turnNumber: turn?.number, at: timestamp(event?.createdAt) || timestamp(tool.createdAt), status: summarizeAgentTool(tool).status, source: tool.name, preview: preview.replace(/\s+/g, ' ').slice(0, 240), tool, event }, `${describe(tool.input)} ${describe(tool.output)}`);
  };
  for (const event of session.processEvents || []) {
    if (event.kind === 'tool' && event.toolId && tools.has(event.toolId)) {
      if (!referenced.has(event.toolId)) { addTool(tools.get(event.toolId)!, event); referenced.add(event.toolId); }
      continue;
    }
    const turn = group(event);
    add({ id: `event:${event.id}`, kind: event.kind, turnKey: turn?.key || 'ungrouped', turnNumber: turn?.number, at: timestamp(event.createdAt), status: state(event.status), source: event.source || session.agentId, preview: (event.text || event.status || '').replace(/\s+/g, ' ').slice(0, 240), event }, event.text?.slice(0, 8000) || '');
  }
  for (const tool of session.tools) if (!referenced.has(tool.id)) addTool(tool);
  const order = new Map(turns.map((turn, index) => [turn.key, index]));
  records.sort((a, b) => (order.get(a.turnKey) ?? turns.length) - (order.get(b.turnKey) ?? turns.length)
    || (a.at !== undefined && b.at !== undefined ? a.at - b.at : a.index - b.index) || a.index - b.index);
  records.forEach((record, index) => { record.index = index; });
  if (records.some(record => record.turnKey === 'ungrouped')) turns.push({ key: 'ungrouped', title: '' });
  return { records, turns };
}

export function traceRawContent(record: AgentTraceRecord): string {
  const seen = new WeakSet<object>();
  try { return JSON.stringify(record.tool ? { tool: record.tool, event: record.event } : record.event || record.message, (_key, value) => {
    if (typeof value === 'bigint') return String(value);
    if (value && typeof value === 'object') { if (seen.has(value)) return '[Circular]'; seen.add(value); }
    return value;
  }, 2) || ''; } catch { return ''; }
}
