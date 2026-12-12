import { lstat, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import { contextSnapshot, modelId, usageCounts, addUsage, dshUsage } from './models.mjs';

const DAY = 86_400_000;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_DECODED_BYTES = 16 * 1024 * 1024;
const decompress = typeof zlib.zstdDecompress === 'function' ? promisify(zlib.zstdDecompress) : undefined;
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
const at = value => { const time = Date.parse(value); return Number.isFinite(time) ? time : undefined; };
function nativeUsage(value) {
  return value && usageCounts({ inputTokens: value.input_tokens, outputTokens: value.output_tokens, totalTokens: value.total_tokens,
    ...(Number.isSafeInteger(value.cached_input_tokens) ? { cacheReadTokens: value.cached_input_tokens } : {}),
    ...(Number.isSafeInteger(value.cache_write_input_tokens) ? { cacheWriteTokens: value.cache_write_input_tokens } : {}),
    ...(Number.isSafeInteger(value.reasoning_output_tokens) ? { reasoningTokens: value.reasoning_output_tokens } : {}) });
}

/** Project metadata only. Native prompts, responses, configuration and opaque
 * reasoning are never copied into PanoOne's display projection. */
export function parseCodexMetadata(contents, nativeSessionId) {
  let verified = false, current;
  const turns = [];
  for (const line of contents.split('\n').slice(0, 100_000)) {
    let row; try { row = JSON.parse(line); } catch { continue; }
    const payload = row.payload;
    if (row.type === 'session_meta') verified = payload?.id === nativeSessionId;
    if (!verified) continue;
    if (row.type === 'turn_context' && modelId(payload?.model) && at(row.timestamp) !== undefined) {
      if (current?.id === payload.turn_id) continue;
      current = { id: payload.turn_id, at: at(row.timestamp), clientModel: payload.model };
      turns.push(current);
    }
    if (current && row.type === 'event_msg' && payload?.type === 'token_count') {
      const info = payload.info;
      const snapshot = contextSnapshot({ source: 'codex.rollout', observedAt: at(row.timestamp), lastRequest: nativeUsage(info?.last_token_usage), cumulativeUsage: nativeUsage(info?.total_token_usage), contextWindow: info?.model_context_window });
      if (snapshot) current.context = snapshot;
    }
  }
  return verified ? turns : [];
}

export function enrichSessionMetadata(session, turns) {
  if (!['codex', 'dsh'].includes(session?.agentId) || !Array.isArray(session.messages) || !turns.length) return session;
  const source = session.agentId === 'dsh' ? 'dsh.session' : 'codex.rollout';
  const replies = session.messages.filter(message => message.role === 'assistant');
  const messages = session.messages.map(message => {
    if (message.role !== 'assistant') return message;
    const next = replies[replies.indexOf(message) + 1];
    const start = message.startedAt ?? message.createdAt;
    if (!Number.isFinite(start)) return message;
    // A native request must have begun during this PanoOne reply's observed
    // startup interval. Never map an arbitrary later native-client turn.
    const end = Math.min(message.completedAt ?? next?.createdAt ?? Infinity, start + 120_000);
    const matches = turns.filter(turn => turn.at >= start - 1_000 && turn.at < end);
    if (matches.length !== 1) return message;
    const turn = matches[0];
    return { ...message, ...(!message.model && !message.clientModel && turn.clientModel ? { clientModel: turn.clientModel, clientModelSource: source } : {}),
      ...(!message.context && turn.context ? { context: turn.context } : {}),
      // DSH records exact per-step bills; only a uniquely matched, completed
      // native turn with every step measured may fill missing historical usage.
      ...(!message.usage && source === 'dsh.session' && turn.complete && turn.usage ? { usage: turn.usage } : {}) };
  });
  return { ...session, messages };
}

// Matches the official session-persistence-jsonl projectKey encoding. This is a
// direct lookup of one linked ID, never a scan of other clients' conversations.
export function dshProjectKey(cwd) {
  let readable = '', separator = false;
  for (let i = 0; i < cwd.length; i++) {
    const ch = cwd[i];
    if (ch === '/' || ch === '\\' || ch === ':') { if (!separator) readable += '-'; separator = true; }
    else { readable += ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch) ? ch : '~' + cwd.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0'); separator = false; }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

const sameCwd = (left, right) => typeof left === 'string' && typeof right === 'string' && path.isAbsolute(left) && path.isAbsolute(right)
  && (process.platform === 'win32' ? path.normalize(left).toLowerCase() === path.normalize(right).toLowerCase() : path.normalize(left) === path.normalize(right));

export function parseDshMetadata(contents, nativeSessionId, cwd) {
  if (Buffer.byteLength(contents) > MAX_DECODED_BYTES) return [];
  const lines = contents.split('\n'); if (lines.length > 100_000) return [];
  let header; try { header = JSON.parse(lines[0]); } catch { return []; }
  if (header.type !== 'session' || header.version !== 4 || header.id !== nativeSessionId || !sameCwd(header.cwd, cwd)) return [];
  const turns = [], seen = new Set(); let current, route, cumulative, complete = true;
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    let row; try { row = JSON.parse(line); } catch { return []; }
    const data = row.data;
    if (!Number.isSafeInteger(row.time) || row.time < 0) continue;
    if (row.type === 'turn/start' && Number.isSafeInteger(data?.turn)) {
      current = { id: data.turn, at: row.time, usageComplete: true, startedSteps: new Set(), endedSteps: new Set(), measuredSteps: new Set(), ...(route?.model ? { clientModel: route.model } : {}) }; turns.push(current);
    }
    if (row.type === 'request/context') {
      // Official events are emitted only when the effective route/window changes.
      // Inherit forward, never apply a later selection to an earlier turn.
      route = { model: modelId(data?.model) ? data.model : undefined, contextWindow: data?.contextWindow };
      if (current) {
        if (current.usage && current.clientModel !== route.model) current.mixedModels = true;
        delete current.clientModel; if (route.model && !current.mixedModels) current.clientModel = route.model;
      }
    }
    if (row.type === 'assistant/message' && current && data?.turn === current.id) {
      const key = `${data.turn}:${data.step}`;
      if (seen.has(key)) { complete = false; current.usageComplete = false; continue; }
      seen.add(key);
      const usage = dshUsage(data.usage);
      if (!usage) { complete = false; current.usageComplete = false; continue; }
      if (data.interrupted === true) current.usageComplete = false;
      current.measuredSteps.add(data.step);
      current.usage = addUsage(current.usage, usage);
      if (complete) cumulative = addUsage(cumulative, usage);
      current.context = contextSnapshot({ source: 'dsh.session', observedAt: row.time, lastRequest: usage,
        contextWindow: route?.contextWindow, ...(complete && cumulative ? { cumulativeUsage: cumulative } : {}) });
    }
    if (current && data?.turn === current.id && Number.isSafeInteger(data.step)) {
      if (row.type === 'step/start') current.startedSteps.add(data.step);
      if (row.type === 'step/end') current.endedSteps.add(data.step);
      if (row.type === 'assistant/attempt') { current.usageComplete = false; complete = false; }
    }
    if (row.type === 'turn/end' && current && data?.turn === current.id) {
      current.complete = data.reason?.kind === 'completed' && current.usageComplete && !!current.usage
        && current.startedSteps.size === current.measuredSteps.size
        && [...current.startedSteps].every(step => current.measuredSteps.has(step) && current.endedSteps.has(step));
      if (!current.complete) { complete = false; if (current.context) delete current.context.cumulativeUsage; }
      current = undefined;
    }
  }
  return turns.map(({ startedSteps, endedSteps, measuredSteps, usageComplete, ...turn }) => turn);
}

export async function decodeDshFrames(input, { maxFrames = 4096, maxBytes = MAX_DECODED_BYTES, timeoutMs = 1000, now = Date.now } = {}) {
  if (!decompress || !Buffer.isBuffer(input) || input.length > MAX_BYTES) throw new Error('Native metadata bounds');
  let offset = 0, size = 0, frames = 0; const output = [], deadline = now() + timeoutMs;
  while (offset < input.length) {
    if (++frames > maxFrames || now() > deadline || size >= maxBytes) throw new Error('Native metadata bounds');
    const result = await decompress(input.subarray(offset), { info: true, maxOutputLength: maxBytes - size });
    const consumed = result.engine.bytesWritten;
    if (!Number.isSafeInteger(consumed) || consumed <= 0 || consumed > input.length - offset) throw new Error('Native metadata frame');
    offset += consumed; size += result.buffer.length;
    if (size > maxBytes || now() > deadline) throw new Error('Native metadata bounds');
    output.push(result.buffer);
  }
  return Buffer.concat(output).toString('utf8');
}

async function readDshMetadata(session, dshHome) {
  if (!/^session-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(session.nativeSessionId || '')
    || typeof session.cwd !== 'string' || session.cwd.length > 4096 || !path.isAbsolute(session.cwd)) return [];
  const project = path.join(dshHome, 'sessions', dshProjectKey(session.cwd));
  const directory = path.join(project, session.nativeSessionId);
  try {
    for (const folder of [path.join(dshHome, 'sessions'), project, directory]) { const info = await lstat(folder); if (!info.isDirectory() || info.isSymbolicLink()) return []; }
    for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
      const file = path.join(directory, name); let info;
      try { info = await lstat(file); } catch (error) { if (error.code === 'ENOENT') continue; return []; }
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES) return [];
      const input = await readFile(file, { signal: AbortSignal.timeout(1000) });
      if (input.length > MAX_BYTES) return [];
      const contents = name.endsWith('.zstd') ? await decodeDshFrames(input) : input.toString('utf8');
      return parseDshMetadata(contents, session.nativeSessionId, session.cwd);
    }
  } catch { /* Absent, oversized, unsupported or corrupt records stay unknown. */ }
  return [];
}

/** Only look up a PanoOne-owned native thread ID, in its creation-date folder
 * and adjacent UTC dates. No native database, config or unrelated history scan.
 * Bounded, read-only results are cached; absent/unreadable records stay unknown. */
export function createNativeMetadataReader({ codexHome = process.env.CODEX_HOME || path.join(homedir(), '.codex'), dshHome = process.env.DSH_HOME || path.join(homedir(), '.dsh'), now = Date.now } = {}) {
  const cache = new Map();
  return async session => {
    if (!['codex', 'dsh'].includes(session?.agentId) || !Number.isFinite(session.createdAt) || session.createdAt < DAY || session.createdAt > 8.64e15 - DAY
      || session.agentId === 'codex' && !uuid(session.nativeSessionId)) return session;
    const key = `${session.agentId}:${session.cwd}:${session.nativeSessionId}:${session.updatedAt}`;
    let entry = cache.get(key);
    if (!entry || now() - entry.at > 30_000) {
      const read = async () => {
        if (session.agentId === 'dsh') return readDshMetadata(session, dshHome);
        for (const offset of [-1, 0, 1]) {
          const date = new Date(session.createdAt + offset * DAY).toISOString().slice(0, 10).split('-');
          const directory = path.join(codexHome, 'sessions', ...date);
          let files; try { files = await readdir(directory, { withFileTypes: true }); } catch { continue; }
          const candidates = files.filter(file => file.isFile() && file.name.endsWith(`-${session.nativeSessionId}.jsonl`));
          if (candidates.length > 1) return [];
          for (const file of candidates) {
            const location = path.join(directory, file.name);
            try {
              const info = await lstat(location);
              if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES) return [];
              const contents = await readFile(location, 'utf8');
              if (Buffer.byteLength(contents) > MAX_BYTES) return [];
              return parseCodexMetadata(contents, session.nativeSessionId);
            } catch { return []; }
          }
        }
        return [];
      };
      entry = { at: now(), promise: read() }; cache.set(key, entry);
      while (cache.size > 32) cache.delete(cache.keys().next().value);
    }
    return enrichSessionMetadata(session, await entry.promise);
  };
}
