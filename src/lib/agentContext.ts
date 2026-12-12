export type AgentUsage = { inputTokens: number | null; outputTokens: number | null; totalTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number };
export type AgentContextSnapshot = { source: string; observedAt?: number; usedTokens?: number; contextWindow?: number; lastRequest?: AgentUsage; cumulativeUsage?: AgentUsage };
type Message = { id: string; role: string; origin?: string; model?: string; clientModel?: string; usage?: AgentUsage; context?: AgentContextSnapshot };
type Tool = { id: string; name: string; status?: string };
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const add = (left: number | null, right: unknown) => left !== null && count(right) && Number.isSafeInteger(left + right) ? left + right : null;
const usageKeys = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const;

/** Context-window occupancy and cumulative billing are separate. Visible text
 * is never a token estimator; absent client fields remain unknown. */
export function summarizeAgentContext(session?: { messages: Message[]; tools: Tool[] }) {
  const seen = new Set<string>();
  const messages = (session?.messages || []).filter(message => { if (seen.has(message.id)) return false; seen.add(message.id); return true; });
  const replies = messages.filter(message => message.role === 'assistant');
  const measured = replies.filter(message => count(message.usage?.totalTokens));
  const totals = Object.fromEntries(usageKeys.map(key => [key, measured.length ? measured.reduce<number | null>((sum, message) => add(sum, message.usage?.[key]), 0) : null])) as Record<typeof usageKeys[number], number | null>;
  const snapshots = replies.map(message => message.context).filter((value): value is AgentContextSnapshot => Boolean(value));
  const models = [...new Set(replies.map(message => message.model || message.clientModel).filter((value): value is string => Boolean(value)))];
  const tools = new Map<string, { name: string; calls: number; failed: number; running: number }>();
  const toolIds = new Set<string>();
  for (const tool of session?.tools || []) {
    if (toolIds.has(tool.id)) continue; toolIds.add(tool.id);
    const name = tool.name?.trim() || 'tool';
    const group = tools.get(name) || { name, calls: 0, failed: 0, running: 0 };
    group.calls++; if (['error', 'failed', 'interrupted'].includes(tool.status || '')) group.failed++;
    if (['running', 'inProgress'].includes(tool.status || '')) group.running++;
    tools.set(name, group);
  }
  return { latest: snapshots[snapshots.length - 1], totals, recordedReplies: measured.length, assistantReplies: replies.length,
    turns: messages.filter(message => message.role === 'user' && message.origin !== 'task_completion').length,
    automaticTurns: messages.filter(message => message.role === 'user' && message.origin === 'task_completion').length,
    tools: [...tools.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)), toolCalls: toolIds.size, models,
    modelSource: replies.some(message => message.model) ? 'execution' : replies.some(message => message.clientModel) ? 'client' : 'unknown' };
}
