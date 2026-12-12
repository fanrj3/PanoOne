import { MAX_AGENT_ATTACHMENTS, MAX_AGENT_ATTACHMENT_BYTES, MAX_AGENT_MESSAGE_BYTES, type AgentAttachment } from './agentAttachments';

export const agentDraftStorageKey = 'panoone.agent-drafts.v1';
type DraftState = { drafts: Record<string, string>; draftAttachments: Record<string, AgentAttachment[]>; draftModels: Record<string, string | null>; draftReasoning: Record<string, string | null> };
const empty = (): DraftState => ({ drafts: {}, draftAttachments: {}, draftModels: {}, draftReasoning: {} });
const maxStoredCharacters = 2 * 1024 * 1024;
const validKey = (key: string) => key.length > 0 && key.length <= 256 && !['__proto__', 'constructor', 'prototype'].includes(key);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

// Reuse the app's local preference storage. Attachment bodies and previews stay
// in native managed storage; only its validated references are restored here.
export function restoreAgentDrafts(serialized: string | null): DraftState {
  const result = empty();
  if (!serialized || serialized.length > maxStoredCharacters) return result;
  try {
    const value: unknown = JSON.parse(serialized);
    if (!record(value) || value.version !== 1) return result;
    if (record(value.drafts)) for (const [key, text] of Object.entries(value.drafts).slice(0, 256)) {
      if (validKey(key) && typeof text === 'string' && text.length <= 1024 * 1024) result.drafts[key] = text;
    }
    for (const field of ['draftModels', 'draftReasoning'] as const) {
      if (record(value[field])) for (const [key, text] of Object.entries(value[field]).slice(0, 256)) {
        if (validKey(key) && (text === null || typeof text === 'string' && text.length <= 256)) result[field][key] = text;
      }
    }
    if (record(value.draftAttachments)) for (const [key, items] of Object.entries(value.draftAttachments).slice(0, 256)) {
      if (!validKey(key) || !Array.isArray(items)) continue;
      const attachments: AgentAttachment[] = [];
      for (const item of items.slice(0, MAX_AGENT_ATTACHMENTS)) {
        if (!record(item) || typeof item.id !== 'string' || !item.id || item.id.length > 256 || typeof item.name !== 'string' || item.name.length > 1024 || typeof item.mimeType !== 'string' || item.mimeType.length > 256 || typeof item.size !== 'number' || !Number.isSafeInteger(item.size) || item.size <= 0 || item.size > MAX_AGENT_ATTACHMENT_BYTES || !['image', 'file'].includes(String(item.kind))) continue;
        if (attachments.some(old => old.id === item.id) || attachments.reduce((sum, attachment) => sum + attachment.size, item.size) > MAX_AGENT_MESSAGE_BYTES) continue;
        attachments.push({ id: item.id, name: item.name, mimeType: item.mimeType, size: item.size, kind: item.kind as AgentAttachment['kind'], ...(typeof item.path === 'string' && item.path.length <= 32768 ? { path: item.path } : {}) });
      }
      if (attachments.length) result.draftAttachments[key] = attachments;
    }
  } catch { /* Invalid old data never blocks startup. */ }
  return result;
}

export function loadAgentDrafts(): DraftState {
  try { return restoreAgentDrafts(window.localStorage.getItem(agentDraftStorageKey)); }
  catch { return empty(); }
}

export function saveAgentDrafts(value: DraftState) {
  const serialized = JSON.stringify({ version: 1,
    drafts: Object.fromEntries(Object.entries(value.drafts).filter(([, text]) => text.length)),
    draftModels: value.draftModels, draftReasoning: value.draftReasoning,
    draftAttachments: Object.fromEntries(Object.entries(value.draftAttachments).filter(([, items]) => items.length).map(([key, items]) => [key, items.map(({ id, name, mimeType, size, kind, path }) => ({ id, name, mimeType, size, kind, ...(path ? { path } : {}) }))])),
  });
  // A failed save must keep the close dialog open, never silently discard text.
  if (serialized.length > maxStoredCharacters || Object.values(value.drafts).filter(Boolean).length > 256 || Object.values(value.draftAttachments).filter(items => items.length).length > 256 || Object.values(value.drafts).some(text => text.length > 1024 * 1024)) throw new Error('agent_draft_save_failed');
  try { window.localStorage.setItem(agentDraftStorageKey, serialized); }
  catch { throw new Error('agent_draft_save_failed'); }
}
