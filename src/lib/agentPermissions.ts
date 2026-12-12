import type { AgentPermission } from './agentChat';

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const first = (...values: unknown[]) => values.map(text).find(Boolean);

/** Read only explicit client fields. A tool description is not an agent's reason. */
export function summarizeAgentPermission(permission: AgentPermission) {
  const details = object(permission.details), meta = object(details._meta), toolCall = object(details.toolCall);
  const input = object(permission.input ?? details.input ?? meta.tool_params ?? toolCall.rawInput);
  const reason = first(permission.reason, details.reason, details.justification, details.decision_reason, details.decisionReason, meta.reason, meta.justification, toolCall.reason);
  const description = first(permission.description, meta.tool_description, details.description);
  const toolName = first(permission.name, details.tool_name, details.toolName, meta.tool_name, toolCall.name)
    ?? permission.title?.match(/\btool\s+["“]([^"”]+)["”]/i)?.[1];
  const parameters = Object.entries(input).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
    .filter(([key]) => !/password|secret|token|api.?key|authorization/i.test(key))
    .slice(0, 6).map(([key, value]) => ({ key, value: String(value) }));
  const command = first(details.command, input.command);
  return { reason, description, toolName, parameters, command };
}
