export const modelId = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);
const display = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value);
export const reasoningId = value => modelId(value) && value.length <= 80;
export function sanitizeReasoning(value) {
  const seen = new Set(), efforts = [];
  for (const entry of Array.isArray(value?.efforts) ? value.efforts.slice(0, 32) : []) {
    if (!reasoningId(entry?.id) || seen.has(entry.id)) continue;
    seen.add(entry.id); efforts.push({ id: entry.id, ...(display(entry.name, 100) ? { name: entry.name } : {}), ...(display(entry.description, 400) ? { description: entry.description } : {}) });
  }
  if (!efforts.length) return;
  return { efforts, ...(seen.has(value.defaultEffort) ? { defaultEffort: value.defaultEffort } : {}), ...(value.source === 'client_parameter' ? {source:'client_parameter'} : {}) };
}

// Client catalogs are display data. Never forward provider configuration,
// credentials, endpoints or arbitrary protocol objects to the webview.
export function sanitizeModelCatalog(agentId, value, now = Date.now()) {
  const models = [], seen = new Set();
  for (const entry of Array.isArray(value?.models) ? value.models.slice(0, 5000) : []) {
    if (!entry || !modelId(entry.id) || seen.has(entry.id)) continue;
    seen.add(entry.id);
    const reasoning = sanitizeReasoning(entry.reasoning);
    models.push({ id: entry.id, ...(display(entry.name, 200) ? { name: entry.name } : {}), ...(display(entry.description, 600) ? { description: entry.description } : {}), ...(display(entry.provider, 200) ? { provider: entry.provider } : {}), ...(entry.default === true ? { default: true } : {}), ...(reasoning ? { reasoning, reasoningStatus:reasoning.source==='client_parameter'?'unknown':'supported' } : ['unsupported','unknown'].includes(entry.reasoningStatus) ? {reasoningStatus:entry.reasoningStatus} : {}) });
  }
  return { agentId, models, canSelect: value?.canSelect === true && models.length > 0, source: ['client', 'configured'].includes(value?.source) ? value.source : 'unavailable', ...(modelId(value?.defaultModel) ? { defaultModel: value.defaultModel } : {}), ...(!models.length || value?.error ? { error: 'model_catalog_unavailable' } : {}), checkedAt: now };
}

const count = value => Number.isSafeInteger(value) && value >= 0;
export function usageCounts(value) {
  if (!value || ![value.inputTokens, value.outputTokens, value.totalTokens].every(count)) return;
  return { inputTokens: value.inputTokens, outputTokens: value.outputTokens, totalTokens: value.totalTokens,
    ...Object.fromEntries(['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'].filter(key => count(value[key])).map(key => [key, value[key]])) };
}
export function addUsage(left, right) {
  if (!left) return right && { ...right };
  if (!right) return left;
  return usageCounts({ inputTokens: left.inputTokens + right.inputTokens, outputTokens: left.outputTokens + right.outputTokens, totalTokens: left.totalTokens + right.totalTokens,
    ...Object.fromEntries(['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'].filter(key => count(left[key]) && count(right[key])).map(key => [key, left[key] + right[key]])) });
}
export function subtractUsage(total, previous) {
  if (!total || !previous) return;
  return usageCounts({ inputTokens: total.inputTokens - previous.inputTokens, outputTokens: total.outputTokens - previous.outputTokens, totalTokens: total.totalTokens - previous.totalTokens,
    ...Object.fromEntries(['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'].filter(key => count(total[key]) && count(previous[key])).map(key => [key, total[key] - previous[key]])) });
}
export function anthropicUsage(value) {
  if (!value || !count(value.input_tokens) || !count(value.output_tokens)) return;
  const cacheRead = value.cache_read_input_tokens ?? 0, cacheCreation = value.cache_creation_input_tokens ?? 0;
  if (!count(cacheRead) || !count(cacheCreation)) return;
  const inputTokens = value.input_tokens + cacheRead + cacheCreation;
  return usageCounts({ inputTokens, outputTokens: value.output_tokens, totalTokens: inputTokens + value.output_tokens,
    ...(Object.hasOwn(value, 'cache_read_input_tokens') ? { cacheReadTokens: cacheRead } : {}),
    ...(Object.hasOwn(value, 'cache_creation_input_tokens') ? { cacheWriteTokens: cacheCreation } : {}) });
}

// DSH TokenUsage counts uncached input and cache reads/writes separately.
// Normalize once to the bridge's inclusive input total, retaining exact fields.
export function dshUsage(value) {
  if (!value || !count(value.inputTokens) || !count(value.outputTokens)
    || !count(value.cacheReadTokens ?? 0) || !count(value.cacheWriteTokens ?? 0)) return;
  return usageCounts({ ...value, inputTokens: value.inputTokens + (value.cacheReadTokens ?? 0) + (value.cacheWriteTokens ?? 0) });
}

// Context snapshots describe one reported request/window, never billing totals.
// The source is an allowlist; no arbitrary provider/protocol configuration crosses the bridge.
const contextSources = new Set(['codex.tokenUsage', 'codex.rollout', 'claude.message', 'opencode.usage_update', 'dsh.step_end', 'dsh.session']);
export function contextSnapshot(value) {
  if (!value || !contextSources.has(value.source)) return;
  const lastRequest = usageCounts(value.lastRequest), cumulativeUsage = usageCounts(value.cumulativeUsage);
  const usedTokens = count(value.usedTokens) ? value.usedTokens : lastRequest?.totalTokens;
  const contextWindow = count(value.contextWindow) && value.contextWindow > 0 ? value.contextWindow : undefined;
  if (usedTokens === undefined && !lastRequest && !cumulativeUsage && contextWindow === undefined) return;
  return { source: value.source, ...(count(value.observedAt) ? { observedAt: value.observedAt } : {}),
    ...(usedTokens !== undefined ? { usedTokens } : {}), ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(lastRequest ? { lastRequest } : {}), ...(cumulativeUsage ? { cumulativeUsage } : {}) };
}
