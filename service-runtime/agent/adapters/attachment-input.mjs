import fs from 'node:fs';
import { attachmentPrompt, MAX_ATTACHMENT_BYTES } from '../attachments.mjs';

const supportedImages = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const isImageInput = attachment => attachment?.kind === 'image' && supportedImages.has(attachment.mimeType);

export function readImageBase64(attachment, limit = MAX_ATTACHMENT_BYTES) {
  if (!isImageInput(attachment) || attachment.size > limit) return undefined;
  const stat = fs.statSync(attachment.path);
  if (!stat.isFile() || stat.size !== attachment.size || stat.size > limit) throw new Error('Attachment changed before sending. Please attach it again.');
  const bytes = fs.readFileSync(attachment.path);
  if (bytes.length !== attachment.size || bytes.length > limit) throw new Error('Attachment changed before sending. Please attach it again.');
  return bytes.toString('base64');
}

export function withAttachmentPaths(text, attachments) {
  return text + attachmentPrompt(attachments);
}

export function emitPathOnly(emit, attachments, reason) {
  if (attachments.length) emit({ type: 'status', status: 'attachment_path_only', text: reason, message: reason });
}
