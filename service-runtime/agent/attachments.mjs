import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_TOTAL_BYTES = 40 * 1024 * 1024;
const MAX_NAME = 180;

const idPattern = /^[a-f0-9]{64}$/;

function cleanName(value, fallback = 'attachment') {
  const raw = typeof value === 'string' ? value : fallback;
  const basename = raw.split(/[\\/]/).pop() || fallback;
  const clean = [...basename].filter((character) => !/[\u0000-\u001f\u007f]/u.test(character)).join('').slice(0, MAX_NAME).trim();
  return clean || fallback;
}

function imageMime(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return undefined;
}

function canonicalInside(root, candidate) {
  const rootResolved = fs.realpathSync(root);
  const candidateResolved = fs.realpathSync(candidate);
  const relative = path.relative(rootResolved, candidateResolved);
  if (!relative || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('invalid_attachment_path');
  return candidateResolved;
}

function readBounded(file, limit) {
  const handle = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(handle);
    if (!stat.isFile() || stat.size <= 0 || stat.size > limit) throw new Error('attachment_size_limit');
    const buffer = Buffer.alloc(Math.min(limit + 1, stat.size + 1));
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(handle, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length !== stat.size || length > limit || fs.fstatSync(handle).size !== length) throw new Error('attachment_size_limit');
    return buffer.subarray(0, length);
  } finally { fs.closeSync(handle); }
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function projectMetadata(id, metadata, bytes, blob) {
  const image = imageMime(bytes);
  const kind = image ? 'image' : 'file';
  const name = cleanName(metadata?.name);
  const mimeType = image || 'application/octet-stream';
  const previewDataUrl = typeof metadata?.previewDataUrl === 'string' && /^data:image\/(?:png|jpeg);base64,[a-z0-9+/=]+$/i.test(metadata.previewDataUrl) && metadata.previewDataUrl.length <= 64 * 1024
    ? metadata.previewDataUrl : undefined;
  return { id, name, mimeType, size: bytes.length, kind, path: blob, ...(previewDataUrl ? { previewDataUrl } : {}) };
}

export function resolveAttachments(directory, requested) {
  if (requested === undefined || requested === null) return [];
  if (!Array.isArray(requested) || requested.length > MAX_ATTACHMENTS) throw new Error('invalid_attachments');
  const attachmentRoot = path.resolve(directory, 'attachments');
  fs.mkdirSync(attachmentRoot, { recursive: true, mode: 0o700 });
  try { canonicalInside(directory, attachmentRoot); } catch { throw new Error('invalid_attachment_path'); }
  const unique = new Set();
  const resolved = [];
  let total = 0;
  for (const item of requested) {
    const id = typeof item === 'string' ? item : item?.id;
    if (typeof id !== 'string' || !idPattern.test(id) || unique.has(id)) throw new Error('invalid_attachment_id');
    unique.add(id);
    const folder = path.join(attachmentRoot, id);
    const metadataPath = path.join(folder, 'attachment.json');
    const blobPath = path.join(folder, 'blob');
    let folderReal;
    try { folderReal = canonicalInside(attachmentRoot, folder); canonicalInside(folderReal, metadataPath); canonicalInside(folderReal, blobPath); }
    catch { throw new Error('invalid_attachment_path'); }
    let metadata;
    try { metadata = JSON.parse(readBounded(metadataPath, 96 * 1024).toString('utf8')); } catch { throw new Error('attachment_metadata_unavailable'); }
    const bytes = readBounded(blobPath, MAX_ATTACHMENT_BYTES);
    if (metadata?.id !== id || Number(metadata?.size) !== bytes.length || digest(bytes) !== id) throw new Error('attachment_integrity_failed');
    total += bytes.length;
    if (total > MAX_ATTACHMENT_TOTAL_BYTES) throw new Error('attachments_size_limit');
    resolved.push(projectMetadata(id, metadata, bytes, path.resolve(blobPath)));
  }
  return resolved;
}

export function attachmentPrompt(attachments) {
  if (!attachments.length) return '';
  const lines = attachments.map((attachment) => `- ${attachment.name} (${attachment.mimeType}, ${attachment.size} bytes): ${attachment.path}`);
  return `\n\nPanoOne attachments are available at these controlled local paths. Use the appropriate tool or read them when needed; do not claim visual access unless your client supports image input:\n${lines.join('\n')}`;
}

export function attachmentHistory(attachments) {
  return attachments.map(({ id, name, mimeType, size, kind, previewDataUrl }) => ({ id, name, mimeType, size, kind, ...(previewDataUrl ? { previewDataUrl } : {}) }));
}

export function boundAttachmentHistory(attachments) {
  if (!Array.isArray(attachments)) return undefined;
  const result = attachments.slice(0, MAX_ATTACHMENTS).filter(item => item && idPattern.test(item.id) && Number.isSafeInteger(item.size) && item.size > 0 && item.size <= MAX_ATTACHMENT_BYTES).map(item => ({
    id: item.id, name: cleanName(item.name), mimeType: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(item.mimeType) ? item.mimeType : 'application/octet-stream', size: item.size, kind: item.kind === 'image' ? 'image' : 'file',
    ...(typeof item.previewDataUrl === 'string' && /^data:image\/(?:png|jpeg);base64,[a-z0-9+/=]+$/i.test(item.previewDataUrl) && item.previewDataUrl.length <= 64 * 1024 ? { previewDataUrl: item.previewDataUrl } : {}),
  }));
  return result.length ? result : undefined;
}
