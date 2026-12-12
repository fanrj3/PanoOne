import { loadDshSessionPatches } from './dsh-config.mjs';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
const text = (value, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);

// The official DSH ACP model control uses an opaque JSON [provider, model]
// value. Keep both identities: a slash may itself occur inside a model ID.
export function decodeDshModelId(value) {
  if (typeof value !== 'string' || value.length > 1024) return;
  try {
    const route = JSON.parse(value);
    if (!Array.isArray(route) || route.length !== 2 || !text(route[0]) || !text(route[1])) return;
    return { provider: route[0], model: route[1] };
  } catch { return; }
}

/** Read only public, supported saved model settings; never credentials or a
 * provider request. These are configured choices, not live entitlement checks.
 * Missing installed-provider catalogs explicitly fall back to client default. */
export async function loadDshModels(options = {}) {
  let patches;
  try { ({ patches } = await loadDshSessionPatches(options)); }
  catch (error) {
    const code = /^((?:dsh_model_config_(?:unsupported|conflict|unavailable))):/.exec(error?.message || '')?.[1];
    return { models: [], canSelect: false, source: 'unavailable', error: code || 'agent_model_catalog_unavailable' };
  }
  const byId = new Map(patches.map(patch => [patch.id, patch]));
  const providers = record(byId.get('llm-pi-ai')?.config?.providers) || {};
  const selected = record(byId.get('agent-default-model')?.config);
  const hasSelection = selected && text(selected.provider) && text(selected.model);
  const models = [];
  const seen = new Set();
  const add = (provider, model, name, reasoningEfforts) => {
    if (!text(provider) || !text(model) || models.length >= 1000) return;
    const id = JSON.stringify([provider, model]);
    if (seen.has(id)) return;
    seen.add(id);
    const offered = record(reasoningEfforts);
    const efforts = offered ? Object.keys(offered).filter(level => text(level, 80)).map(id => ({ id })) : [];
    models.push({ id, name: text(name) ? name : model, provider, ...(efforts.length ? { reasoning: { efforts, ...(hasSelection && provider === selected.provider && model === selected.model && efforts.some(effort => effort.id === selected.reasoningEffort) ? { defaultEffort: selected.reasoningEffort } : {}) } } : {}), ...(hasSelection && provider === selected.provider && model === selected.model ? { default: true } : {}) });
  };
  for (const [provider, settings] of Object.entries(providers)) {
    if (!record(settings) || !Array.isArray(settings.models)) continue;
    for (const model of settings.models) if (record(model)) add(provider, model.id, model.name, model.reasoningEfforts);
  }
  // Omitted models means the installed pi-ai catalog is inherited. Its contents
  // are not part of this config, so the saved selection is the only known route.
  // An explicit catalog excludes absent entries, including a stale default.
  if (hasSelection && !Array.isArray(record(providers[selected.provider])?.models)) add(selected.provider, selected.model, selected.model);
  const defaultModel = models.find(model => model.default)?.id;
  return {
    models, canSelect: models.length > 0, source: models.length ? 'configured' : 'unavailable',
    ...(defaultModel ? { defaultModel } : {}),
    ...(!models.length ? { error: 'agent_model_catalog_unavailable' } : {}),
  };
}
