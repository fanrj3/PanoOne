import { invoke } from './invoke';

export type AgentAttachment = { id: string; name: string; mimeType: string; size: number; kind: 'image' | 'file'; path?: string; previewDataUrl?: string };
export const MAX_AGENT_ATTACHMENTS = 8;
export const MAX_AGENT_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_AGENT_MESSAGE_BYTES = 40 * 1024 * 1024;

export async function importAgentAttachment(source: string | File): Promise<AgentAttachment> {
  if (typeof source === 'string') return invoke('agent_import_attachment', { request: { path: source } });
  if (source.size > MAX_AGENT_ATTACHMENT_BYTES) throw new Error('attachment_too_large');
  const dataBase64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(new Error('attachment_read_failed'));
    reader.readAsDataURL(source);
  });
  return invoke('agent_import_attachment', { request: { name: source.name || 'pasted-image.png', dataBase64 } });
}

export function attachmentSize(bytes: number) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
