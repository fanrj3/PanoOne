// Private stdio bridge. This module never exposes a network command-execution endpoint.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { discoverAgents } from './discovery.mjs';
import { boundReplyProcess, captureReplyProcess, createReplyProcess, recordReplyActivity } from './reply-process.mjs';
import { attachmentHistory, boundAttachmentHistory, resolveAttachments } from './attachments.mjs';
import { completionFromTool, conversationTitle, genericConversationTitle, readJob, restoreCompletionReport, terminal } from './completion-reports.mjs';
import { contextSnapshot, modelId, reasoningId, sanitizeModelCatalog, usageCounts } from './models.mjs';
import { createNativeMetadataReader } from './history-metadata.mjs';
import { aggregateConversationOverview } from './overview.mjs';
import { createDownloadOverviewReader } from './download-overview.mjs';

const materialNames = new Set(['solid', 'cirrus', 'pixel', 'aqua', 'gradient', 'skeuomorphic']);

async function stopTrackedChild(child) {
  if (!child || child.exitCode != null || child.signalCode != null) return;
  const closed = new Promise(resolve => {
    if (typeof child.once !== 'function') { resolve(); return; }
    child.once('close', resolve);
  });
  try { child.kill(); } catch { /* The process may have exited between checks. */ }
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(resolve, 5_000); });
  try { await Promise.race([closed, timeout]); }
  finally { clearTimeout(timer); }
}
const MAX_TEXT = 65536;
const MAX_REPLY_CHARACTERS = 262144;
const MAX_PROCESS_EVENTS = 300;
const MAX_PROCESS_TEXT = 8192;
const MAX_PROCESS_BYTES = 256 * 1024;
const MAX_QUEUED_MESSAGES = 8;
const completionPrompt = Symbol('completionPrompt');

function restoreQueuedMessages(value) {
  return (Array.isArray(value) ? value.slice(0, MAX_QUEUED_MESSAGES) : []).flatMap(item => {
    if (!item || typeof item.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(item.id) || typeof item.text !== 'string' || item.text.length > MAX_TEXT || !Number.isSafeInteger(item.createdAt)) return [];
    const attachments = boundAttachmentHistory(item.attachments);
    const text = item.text.trim();
    return text || attachments?.length ? [{ id: item.id, text, createdAt: item.createdAt, ...(attachments ? { attachments } : {}) }] : [];
  });
}

// Project only display-safe summaries, never arbitrary protocol objects.
function boundProcessEvents(events) {
  const bounded = [];
  for (const event of Array.isArray(events) ? events.slice(-MAX_PROCESS_EVENTS) : []) {
    if (!event || !['thinking', 'status', 'tool'].includes(event.kind) || typeof event.id !== 'string') continue;
    const record = { id: event.id.slice(0, 512), kind: event.kind, createdAt: Number.isFinite(event.createdAt) ? event.createdAt : Date.now() };
    for (const key of ['userMessageId', 'turnId', 'toolId', 'activityId', 'status', 'source']) if (typeof event[key] === 'string') record[key] = event[key].slice(0, 512);
    if (typeof event.text === 'string') record.text = event.text.slice(0, MAX_PROCESS_TEXT);
    if (event.truncated === true || typeof event.text === 'string' && event.text.length > MAX_PROCESS_TEXT) record.truncated = true;
    if (Number.isFinite(event.updatedAt)) record.updatedAt = event.updatedAt;
    bounded.push(record);
  }
  while (bounded.length > 1 && Buffer.byteLength(JSON.stringify(bounded)) > MAX_PROCESS_BYTES) bounded.shift();
  return bounded;
}

// Clients such as Codex sanitize the environment of MCP subprocesses. Preserve
// the app's own state locations explicitly instead of falling back to a second
// default diagnostics/runtime registry. Never forward log process identities or
// arbitrary agent/credential environment through an MCP configuration.
// The kernel directory's variables let the MCP server find the service's MCP
// token file (mcp/src/plugin-tools.mjs) wherever the service keeps it.
export function bundledMcpEnvironment(env = process.env) {
  const result = { PANOON_SERVICE_URL: env.PANOON_SERVICE_URL || 'http://127.0.0.1:8787' };
  for (const key of ['PANOON_DIAGNOSTICS_DIR', 'PANOON_RUNTIME_STATE_DIR', 'PANOON_AREA_JOB_STATE_FILE', 'PANOON_DISTRIBUTED_STATE_FILE', 'PANOONE_KERNEL_DIR', 'LOCALAPPDATA', 'XDG_STATE_HOME', 'TEMP', 'TMP']) {
    if (typeof env[key] === 'string' && env[key]) result[key] = env[key];
  }
  return result;
}

export class AgentHost {
  constructor({ directory, mcp, bundledNode = process.execPath, emit = () => {}, discovery = discoverAgents, adapterFactory, spawn = nodeSpawn, readCompletionJob = readJob }) {
    this.directory = directory; this.mcp = mcp; this.bundledNode = bundledNode; this.emit = emit;
    this.discovery = discovery; this.adapterFactory = adapterFactory; this.rawSpawn = spawn;
    this.readCompletionJob = readCompletionJob; this.completionReads = new Map(); this.deletingSessions = new Set(); this.closed = false;
    this.modelCatalogs = new Map(); this.queuedServiceUrls = new Map();
    this.modelCatalogReads = new Map();
    this.downloadOverview = createDownloadOverviewReader({ ...process.env, ...mcp?.env });
    this.readNativeMetadata = createNativeMetadataReader();
    this.sessions = new Map(); this.adapters = new Map(); this.serviceUrls = new Map(); this.candidates = []; this.children = new Set(); this.timers = new Map(); this.epochs = new Map(); this.responseParts = new Map(); this.replyProcess = new Map(); this.completionTimer = setInterval(() => void this.pollCompletionReports(), 2500); this.completionTimer.unref?.();
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(directory).filter(name => /^[0-9a-f-]{36}\.json$/.test(name))) {
      try {
        const file = path.join(directory, name);
        if (fs.statSync(file).size > 16 * 1024 * 1024) continue;
        const session = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (session.id + '.json' !== name || !Array.isArray(session.messages)) continue;
        // Endpoints are verified by the desktop for each send, never restored
        // from a history file that can outlive the controller it referred to.
        delete session.serviceUrl;
        delete session._serviceUrl;
        if (session.busy) {
          session.busy = false; session.error = 'interrupted';
          for (const tool of session.tools || []) if (['running', 'inProgress'].includes(tool.status)) tool.status = 'interrupted';
        }
        session.permissions = [];
        session.queuedMessages = restoreQueuedMessages(session.queuedMessages);
        // A restart never silently starts a saved prompt against an unverified
        // controller. The user can explicitly resume or remove these messages.
        session.queuePaused = session.queuedMessages.length > 0;
        delete session.queueError;
        session.model = modelId(session.model) ? session.model : null;
        session.reasoningEffort = reasoningId(session.reasoningEffort) ? session.reasoningEffort : null;
        if (session.reasoningReset !== true) delete session.reasoningReset;
        session.tools ||= [];
        session.completionReports = Array.isArray(session.completionReports) ? session.completionReports.slice(-100).map(restoreCompletionReport).filter(Boolean) : [];
        for (const report of session.completionReports) if (report.state === 'reporting') {
          const reply = session.messages.find(message => message.id === report.reportReplyId);
          report.state = reply?.status === 'complete' && reply.text?.trim() ? 'reported' : 'failed';
          if (report.state === 'failed') report.error = 'completion_report_interrupted';
          report.updatedAt = Date.now();
        }
        if (genericConversationTitle(session.title)) session.title = conversationTitle(session.messages) || '';
        session.processEvents = boundProcessEvents(session.processEvents);
        session.messages.forEach(message => {
          if (message.status === 'streaming') message.status = 'error';
          const attachments = boundAttachmentHistory(message.attachments);
          if (attachments) message.attachments = attachments; else delete message.attachments;
          const breaks = message.role === 'assistant' ? boundReplyProcess(message.processBreaks, message.text) : undefined;
          if (breaks) message.processBreaks = breaks; else delete message.processBreaks;
          if (!modelId(message.model)) delete message.model;
          if (!modelId(message.clientModel) || !['codex.thread', 'codex.rollout', 'opencode.session', 'dsh.session'].includes(message.clientModelSource)) { delete message.clientModel; delete message.clientModelSource; }
          const usage = usageCounts(message.usage); if (usage) message.usage = usage; else delete message.usage;
          const context = contextSnapshot(message.context); if (context) message.context = context; else delete message.context;
        });
        for (const report of session.completionReports) if (report.state === 'ready' && report.terminalObservedTurnId) {
          const reply = session.messages.find(message => message.id === report.terminalObservedTurnId);
          report.state = reply?.status === 'complete' && reply.text?.trim() ? 'reported' : 'failed';
          report.reportReplyId = report.terminalObservedTurnId;
          if (report.state === 'failed') report.error = 'completion_report_interrupted';
        }
        if (session.completionMigration !== 1) {
          // Only the latest actual user turn can represent unfinished legacy
          // work. Its latest confirmed result per job wins; a terminal result
          // already visible to the agent must never trigger a second report.
          const user = [...session.messages].reverse().find(message => message.role === 'user' && message.origin !== 'task_completion');
          const observed = new Map();
          for (const tool of session.tools) if (tool.userMessageId === user?.id) { const result = completionFromTool(session, tool); if (result) observed.set(result.id, result); }
          for (const result of observed.values()) if (!terminal(result.jobState) && !session.completionReports.some(report => report.id === result.id) && session.completionReports.length < 100) session.completionReports.push({ ...result, state: 'watching', updatedAt: Date.now() });
          session.completionMigration = 1;
        }
        this.sessions.set(session.id, session);
      } catch { /* A damaged history does not block other conversations. */ }
    }
    this.settings = { material: 'pixel' };
    try { const value = JSON.parse(fs.readFileSync(path.join(directory, 'settings.json'), 'utf8')); if (materialNames.has(value.material)) this.settings.material = value.material; } catch {}
  }
  save(session) {
    const destination = path.join(this.directory, session.id + '.json');
    const temporary = destination + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(session), { mode: 0o600, flush: true });
    fs.renameSync(temporary, destination);
  }
  async models(agentId, cwd = this.directory, refresh = false, selectedModel = null) {
    if (!['codex', 'claude', 'dsh', 'opencode'].includes(agentId)) throw new Error('agent_unavailable');
    const directory = path.resolve(cwd);
    if (!fs.statSync(directory).isDirectory()) throw new Error('invalid_directory');
    if (selectedModel != null && !modelId(selectedModel)) throw new Error('invalid_model');
    const key = `${agentId}:${directory}${selectedModel ? ':'+selectedModel : ''}`;
    const existing = this.modelCatalogs.get(key);
    if (!refresh && existing && Date.now() - existing.checkedAt < 300000) return existing;
    if (this.modelCatalogReads.has(key)) return this.modelCatalogReads.get(key);
    const read = this.readModels(agentId, directory, key, selectedModel);
    this.modelCatalogReads.set(key, read);
    try { return await read; } finally { if (this.modelCatalogReads.get(key) === read) this.modelCatalogReads.delete(key); }
  }
  async readModels(agentId, directory, key, selectedModel) {
    if (!this.candidates.length) this.candidates = await this.discovery({ bundledNode: this.bundledNode });
    const candidate = this.candidates.find(value => value.id === agentId && value.available);
    if (!candidate) return sanitizeModelCatalog(agentId, {});
    let adapter;
    try {
      const factory = this.adapterFactory || (await import(`./adapters/${candidate.id}.mjs`)).createAdapter;
      adapter = await factory({ candidate, cwd: directory, mcp: this.mcp, bundledNode: this.bundledNode, emit: () => {}, requestTimeoutMs: 20000, catalogOnly: true, spawn: (command, args, options = {}) => {
        if (this.closed) throw new Error('agent_app_closing');
        const env = { ...process.env, ...candidate.env, ...options.env };
        for (const name of Object.keys(env)) if (name.startsWith('PANOON_LOG_')) delete env[name];
        const child = this.rawSpawn(command, args, { ...options, env, windowsHide: true, shell: false });
        this.children.add(child); child.once('close', () => this.children.delete(child)); return child;
      } });
      const result = sanitizeModelCatalog(agentId, await adapter.models?.({model:selectedModel}));
      if (!result.error && result.source !== 'unavailable') this.modelCatalogs.set(key, result);
      return result;
    } catch { return sanitizeModelCatalog(agentId, {}); }
    finally { await adapter?.close().catch(() => {}); }
  }
  async validateModel(agentId, cwd, value) {
    if (value == null) return null;
    if (!modelId(value)) throw new Error('invalid_model');
    const catalog = await this.models(agentId, cwd);
    if (!catalog.canSelect || !catalog.models.some(model => model.id === value)) throw new Error('model_unavailable');
    return value;
  }
  async validateReasoning(agentId, cwd, model, value) {
    if (value == null) return null;
    if (!reasoningId(value)) throw new Error('invalid_reasoning_effort');
    const catalog = await this.models(agentId, cwd, false, model);
    const selected = catalog.models.find(entry => entry.id === (model || catalog.defaultModel));
    if (!selected?.reasoning?.efforts.some(entry => entry.id === value)) throw new Error('reasoning_effort_unavailable');
    return value;
  }
  publish(session, immediate = false) {
    session.updatedAt = Date.now();
    const update = () => {
      this.timers.delete(session.id);
      try { this.save(session); } catch { session.error = 'history_write_failed'; }
      this.emit({ session });
    };
    if (immediate) { clearTimeout(this.timers.get(session.id)); update(); }
    else if (!this.timers.has(session.id)) this.timers.set(session.id, setTimeout(update, 80));
  }
  trackCompletion(session, tool) {
    const result = completionFromTool(session, tool);
    if (!result) return;
    const reports = session.completionReports ||= [];
    const observed = terminal(result.jobState) ? { terminalObservedTurnId: tool.turnId } : {};
    const previous = reports.find(report => report.id === result.id);
    if (previous) {
      if (['watching', 'ready'].includes(previous.state)) Object.assign(previous, result, observed, { state: terminal(result.jobState) ? 'ready' : 'watching', updatedAt: Date.now(), error: undefined });
    } else {
      if (reports.length >= 100) { const stale = reports.findIndex(report => ['reported', 'failed'].includes(report.state)); if (stale >= 0) reports.splice(stale, 1); }
      if (reports.length < 100) reports.push({ ...result, ...observed, state: terminal(result.jobState) ? 'ready' : 'watching', updatedAt: Date.now() });
    }
  }
  async pollCompletionReports() {
    if (this.closed) return;
    const now = Date.now();
    await Promise.allSettled([...this.sessions.values()].map(async session => {
      if (this.deletingSessions.has(session.id)) return;
      for (const report of session.completionReports || []) {
        if (this.closed || this.deletingSessions.has(session.id) || !this.sessions.has(session.id)) return;
        if (report.state !== 'watching') continue;
        const key = `${session.id}:${report.id}`;
        const state = this.completionReads.get(key) || { failures: 0, nextAt: 0, pending: false };
        if (state.pending || state.nextAt > now) continue;
        state.pending = true; this.completionReads.set(key, state);
        try {
          const result = await this.readCompletionJob(report.serviceUrl, report.jobId);
          if (this.closed || this.deletingSessions.has(session.id) || !this.sessions.has(session.id) || report.state !== 'watching') continue;
          if (result?.jobId !== report.jobId || !result.snapshot || !['queued', 'running', 'pausing', 'paused', 'cancelling'].includes(result.jobState) && !terminal(result.jobState)) throw new Error('invalid_status');
          const changed = report.jobState !== result.jobState || JSON.stringify(report.snapshot) !== JSON.stringify(result.snapshot) || report.error;
          Object.assign(report, result, { state: terminal(result.jobState) ? 'ready' : 'watching', error: undefined });
          state.failures = 0; state.nextAt = Date.now() + 2500;
          if (changed) { report.updatedAt = Date.now(); this.publish(session, true); }
        } catch {
          state.failures++; state.nextAt = Date.now() + Math.min(60000, 2500 * 2 ** Math.min(state.failures, 5));
          if (!this.closed && !this.deletingSessions.has(session.id) && this.sessions.has(session.id) && report.error !== 'completion_status_unavailable') { report.error = 'completion_status_unavailable'; report.updatedAt = Date.now(); this.publish(session, true); }
        } finally { state.pending = false; if (report.state !== 'watching' || !this.sessions.has(session.id)) this.completionReads.delete(key); }
      }
      await this.startCompletionReport(session);
    }));
  }
  async startCompletionReport(session) {
    if (this.closed || this.deletingSessions.has(session.id) || !this.sessions.has(session.id) || session.busy || session.queuedMessages?.length) return;
    const report = (session.completionReports || []).find(item => item.state === 'ready');
    if (!report) return;
    const prompt = `PanoOne task completion report (automatic, read-only). The application observed the following real download job reaching a terminal state. Explain the result concisely in the user's language, distinguish completed, skipped-existing, failed and cancelled counts, give the output location, and explain useful next steps if incomplete. Do not create, restart, retry, cancel or otherwise mutate any download, worker or project. Do not claim failed files succeeded; do not infer causes or geography. Use these observed facts without calling tools:\n${JSON.stringify({ jobId: report.jobId, serviceUrl: report.serviceUrl, state: report.jobState, ...report.snapshot })}`;
    try { await this.request({ action: 'send', sessionId: session.id, text: prompt, _serviceUrl: report.serviceUrl, [completionPrompt]: report }); }
    catch (error) {
      if (error.message === 'turn_in_progress') return;
      report.state = 'failed'; report.error = 'completion_report_failed'; report.updatedAt = Date.now(); this.publish(session, true);
    }
  }
  async startQueuedMessage(session) {
    if (this.closed || this.deletingSessions.has(session.id) || !this.sessions.has(session.id) || session.busy || session.queuePaused) return;
    const queued = session.queuedMessages?.[0]; if (!queued) return;
    const serviceUrl = this.queuedServiceUrls.get(queued.id) || this.serviceUrls.get(session.id);
    if (!serviceUrl) { session.queuePaused = true; this.publish(session, true); return; }
    try { await this.request({ action: 'send', sessionId: session.id, queuedMessageId: queued.id, _serviceUrl: serviceUrl }); }
    catch (error) {
      if (error.message === 'turn_in_progress') return;
      session.queuePaused = true; session.queueError = error.message; this.publish(session, true);
    }
  }
  recordProcess(session, event) {
    // An idle status can update the connection badge, but cannot join a past turn.
    if (!session.busy || !session.userMessageId || !session.replyId) return false;
    const now = Date.now();
    const kind = event.kind;
    if (!['thinking', 'status', 'tool'].includes(kind)) return false;
    const text = typeof event.text === 'string' ? event.text.slice(0, MAX_PROCESS_TEXT) : undefined;
    const status = typeof event.status === 'string' ? event.status.slice(0, 512) : undefined;
    const source = typeof event.source === 'string' ? event.source.slice(0, 512) : undefined;
    const events = session.processEvents ||= [];
    const id = `${session.replyId}:${kind}:${String(event.id || randomUUID()).slice(0, 256)}`;
    if ((kind === 'thinking' || kind === 'tool') && event.countable !== false && typeof event.id === 'string' && event.id) {
      const activityId = (kind === 'tool' ? typeof event.toolId === 'string' ? event.toolId : id : typeof event.activityId === 'string' ? event.activityId : id).slice(0, 512);
      const reply = session.messages.find(message => message.id === session.replyId);
      recordReplyActivity(this.replyProcess.get(session.id), kind, activityId, Boolean(reply?.text));
    }
    const old = events.find(record => record.id === id);
    // Repeated connection/status snapshots have no new display information.
    const last = events.at(-1);
    if (!old && kind === 'status' && last?.userMessageId === session.userMessageId && last.kind === kind && last.text === text && last.status === status && last.source === source) return false;
    const nextText = event.append && old ? `${old.text || ''}${text || ''}`.slice(0, MAX_PROCESS_TEXT) : text ?? old?.text;
    const truncated = event.truncated === true || (typeof event.text === 'string' && event.text.length + (event.append ? old?.text?.length || 0 : 0) > MAX_PROCESS_TEXT) || ((event.append || event.text === undefined) && old?.truncated === true);
    if (old && old.text === nextText && old.status === (status ?? old.status) && old.truncated === (truncated || undefined)) return false;
    const record = { id, kind, userMessageId: session.userMessageId, turnId: session.replyId, createdAt: old?.createdAt || now, updatedAt: now,
      ...(nextText !== undefined ? { text: nextText } : {}), ...(status !== undefined ? { status } : {}), ...(source !== undefined ? { source } : {}),
      ...(typeof event.toolId === 'string' ? { toolId: event.toolId } : {}),
      ...(typeof event.activityId === 'string' ? { activityId: event.activityId.slice(0, 512) } : {}),
      truncated: truncated || undefined,
    };
    if (old) Object.assign(old, record); else events.push(record);
    session.processEvents = boundProcessEvents(events);
    return true;
  }
  handleEvent(session, event) {
    if (!session.busy && !['session', 'status'].includes(event.type)) return;
    if (session.status === 'connecting_client' && ['process', 'text_delta', 'text', 'tool', 'permission'].includes(event.type)) session.status = 'running';
    let message = session.messages.find(message => message.id === session.replyId);
    switch (event.type) {
      case 'session': session.nativeSessionId = event.sessionId; break;
      case 'metadata':
        if (message && modelId(event.model)) message.model = event.model;
        if (message && modelId(event.clientModel) && ['codex.thread', 'opencode.session'].includes(event.clientModelSource)) { message.clientModel = event.clientModel; message.clientModelSource = event.clientModelSource; }
        if (message && event.clearUsage === true) delete message.usage;
        if (message && usageCounts(event.usage)) message.usage = usageCounts(event.usage);
        if (message && contextSnapshot(event.context)) message.context = contextSnapshot({ ...message.context, ...event.context });
        break;
      case 'process':
        if (!this.recordProcess(session, event)) return;
        break;
      case 'text_delta':
      case 'text': {
        if (!message) break;
        if (!message.firstTextAt && typeof event.text === 'string' && event.text.length) message.firstTextAt = Date.now();
        const parts = this.responseParts.get(session.id) || new Map();
        const id = event.id || 'response';
        parts.set(id, (event.type === 'text_delta' ? (parts.get(id) || '') + (event.text || '') : String(event.text || '')).slice(0, MAX_REPLY_CHARACTERS));
        this.responseParts.set(session.id, parts);
        const response = [...parts.values()].join('\n\n');
        const nextText = response.slice(0, MAX_REPLY_CHARACTERS);
        captureReplyProcess(message, this.replyProcess.get(session.id), nextText);
        // A client can replace an earlier block. Preserve only still-valid
        // prefix boundaries; never guess offsets inside rewritten content.
        if (message.processBreaks && !nextText.startsWith(message.text)) {
          let prefix = 0; while (prefix < message.text.length && prefix < nextText.length && message.text[prefix] === nextText[prefix]) prefix++;
          message.processBreaks = message.processBreaks.filter(record => record.offset < prefix);
          if (!message.processBreaks.length) delete message.processBreaks;
        }
        message.text = nextText;
        if (response.length >= MAX_REPLY_CHARACTERS) session.error = 'response_truncated';
        break;
      }
      case 'tool': {
        const id = `${session.replyId}:${String(event.id || randomUUID()).slice(0, 256)}`;
        const old = session.tools.find(tool => tool.id === id);
        const fields = Object.fromEntries(Object.entries(event).filter(([, value]) => value !== undefined));
        const tool = { ...fields, id, userMessageId: session.userMessageId, turnId: session.replyId, createdAt: old?.createdAt || Date.now() };
        if (['running', 'inProgress', 'in_progress', 'pending'].includes(tool.status)) tool.startedAt = old?.startedAt || Date.now();
        else if (['complete', 'completed', 'failed', 'error', 'cancelled', 'interrupted'].includes(tool.status)) tool.completedAt = old?.completedAt || Date.now();
        if (event.append && old) tool.output = String(old.output || '') + String(event.output || '');
        for (const field of ['input', 'output']) if (tool[field] !== undefined && JSON.stringify(tool[field]).length > 131072) tool[field] = JSON.stringify(tool[field]).slice(0, 131072) + '\n[truncated]';
        if (old) Object.assign(old, tool); else session.tools.push(tool);
        this.trackCompletion(session, old || tool);
        session.tools = session.tools.slice(-200);
        while (session.tools.length > 1 && Buffer.byteLength(JSON.stringify(session.tools)) > 2 * 1024 * 1024) session.tools.shift();
        this.recordProcess(session, { kind: 'tool', id, toolId: id, status: tool.status, source: session.agentId, countable: typeof event.id === 'string' && Boolean(event.id) });
        break;
      }
      case 'permission': session.permissions = [...session.permissions.filter(item => item.requestId !== event.requestId), { ...event, createdAt: Date.now() }]; break;
      case 'error': session.error = String(event.message || event.text || 'agent_failed').slice(0, 2000); break;
      case 'done': {
        if (event.status === 'error') {
          const old = this.adapters.get(session.id);
          this.adapters.delete(session.id);
          this.epochs.set(session.id, (this.epochs.get(session.id) || 0) + 1);
          void old?.close().catch(() => {});
        }
        session.busy = false; session.permissions = [];
        if (event.status !== 'complete') for (const tool of session.tools) if (['running', 'inProgress'].includes(tool.status)) tool.status = 'interrupted';
        // An adapter may report recoverable protocol errors before the final
        // completion event. A completed turn must not keep that transient
        // diagnostic visible as an actionable session error. Preserve the
        // explicit response-truncated result, which is a real terminal state.
        if (event.status === 'complete' && session.error !== 'response_truncated') session.error = '';
        this.responseParts.delete(session.id);
        this.replyProcess.delete(session.id);
        if (message) message.status = event.status === 'complete' ? 'complete' : 'error';
        if (message) message.completedAt = Date.now();
        for (const report of session.completionReports || []) if (report.state === 'reporting' && report.reportReplyId === session.replyId) {
          report.state = event.status === 'complete' && message?.text.trim() ? 'reported' : 'failed';
          report.error = report.state === 'reported' ? undefined : event.status === 'cancelled' ? 'completion_report_cancelled' : 'completion_report_failed'; report.updatedAt = Date.now();
        }
        for (const report of session.completionReports || []) if (report.state === 'ready' && report.terminalObservedTurnId === session.replyId) {
          report.state = event.status === 'complete' && message?.text.trim() ? 'reported' : 'failed';
          report.error = report.state === 'reported' ? undefined : event.status === 'cancelled' ? 'completion_report_cancelled' : 'completion_report_failed';
          report.reportReplyId = session.replyId; report.reportUserMessageId = session.userMessageId; report.updatedAt = Date.now();
        }
        if (event.status !== 'complete' && session.queuedMessages?.length) session.queuePaused = true;
        queueMicrotask(() => {
          if (event.status === 'complete' && session.queuedMessages?.length) void this.startQueuedMessage(session);
          else void this.startCompletionReport(session);
        });
        break;
      }
      case 'status':
        session.status = String(event.message || event.text || event.status || '').slice(0, 500);
        if (event.status === 'permission_resolved') session.permissions = session.permissions.filter(item => item.requestId !== event.requestId);
        else this.recordProcess(session, { kind: 'status', text: session.status, status: event.status, source: session.agentId });
        break;
    }
    this.publish(session, ['done', 'permission', 'error'].includes(event.type));
  }
  async adapter(session) {
    if (this.closed) throw new Error('agent_app_closing');
    if (this.adapters.has(session.id)) return this.adapters.get(session.id);
    if (!this.candidates.length) this.candidates = await this.discovery({ bundledNode: this.bundledNode });
    const candidate = this.candidates.find(candidate => candidate.id === session.agentId && candidate.available);
    if (!candidate) throw new Error('agent_unavailable');
    const factory = this.adapterFactory || (await import(`./adapters/${candidate.id}.mjs`)).createAdapter;
    const epoch = (this.epochs.get(session.id) || 0) + 1;
    this.epochs.set(session.id, epoch);
    const runtimeDirectory = path.join(this.directory, 'runtime', session.id);
    fs.mkdirSync(runtimeDirectory, { recursive: true, mode: 0o700 });
    const serviceUrl = this.serviceUrls.get(session.id);
    const mcp = serviceUrl ? { ...this.mcp, env: { ...this.mcp.env, PANOON_SERVICE_URL: serviceUrl, PANOON_SERVICE_PINNED: '1' } } : this.mcp;
    const mcpServerName = session.mcpServerName || [...(session.tools || [])].reverse()
      .map(tool => /^mcp__(panoone-chat-[A-Za-z0-9_-]{1,19})__/.exec(tool.name || '')?.[1]).find(Boolean);
    if (mcpServerName) session.mcpServerName = mcpServerName;
    const adapter = await factory({ candidate, cwd: session.cwd, sessionId: session.nativeSessionId, sessionKey: session.id, mcpServerName, mcp, bundledNode: this.bundledNode, runtimeDirectory, reasoningEffort: session.reasoningEffort ?? null,
      emit: event => { if (this.epochs.get(session.id) === epoch) this.handleEvent(session, event); }, spawn: (command, args, options = {}) => {
        if (this.closed) throw new Error('agent_app_closing');
        const env = { ...process.env, ...candidate.env, ...options.env };
        // Coding agent output is conversation data, never inherited structured diagnostic output.
        for (const key of Object.keys(env)) if (key.startsWith('PANOON_LOG_')) delete env[key];
        const child = this.rawSpawn(command, args, { ...options, env, shell: false, windowsHide: true, ...(process.platform !== 'win32' ? { detached: true } : {}) });
        const kill = child.kill.bind(child);
        child.kill = signal => {
          if (child.exitCode != null || child.signalCode != null) return false;
          if (process.platform === 'win32' && child.pid) {
            // Array arguments target only this owned CLI tree, including its MCP descendants.
            const terminator = this.rawSpawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore' });
            terminator.once('error', () => kill(signal)); return true;
          }
          try { process.kill(-child.pid, signal || 'SIGTERM'); return true; } catch { return kill(signal); }
        };
        this.children.add(child); child.once('close', () => this.children.delete(child));
        return child;
      } });
    if (this.closed || this.epochs.get(session.id) !== epoch) { await adapter.close(); throw new Error('turn_cancelled'); }
    this.adapters.set(session.id, adapter); return adapter;
  }
  async request(request) {
    if (this.closed) throw new Error('agent_app_closing');
    const { action } = request;
    if (action === 'models') {
      const selected = request.sessionId ? this.sessions.get(request.sessionId) : undefined;
      if (request.sessionId && !selected) throw new Error('session_not_found');
      return this.models(selected?.agentId || request.agentId, selected?.cwd || request.cwd || this.directory, request.refresh === true, request.model ?? selected?.model ?? null);
    }
    if (action === 'overview') return aggregateConversationOverview(await Promise.all([...this.sessions.values()].map(session => this.readNativeMetadata(session))), { range: request.range, timeZone: request.timeZone });
    if (action === 'downloadOverview') return this.downloadOverview([...this.sessions.values()], request);
    if (action === 'discover') {
      this.candidates = await this.discovery({ bundledNode: this.bundledNode });
      // The UI cannot supply a replacement executable when sending a turn.
      return this.candidates.map(({ id, name, installed, available, version, source, loginCommand, error }) => ({ id, name, installed, available, version, path: source, loginCommand, error, auth: 'client' }));
    }
    if (action === 'list') return { sessions: [...this.sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ messages, tools, permissions, processEvents, ...session }) => ({ ...session, messages: [], tools: [], permissions: [], processEvents: [], loaded: false })), settings: this.settings };
    if (action === 'settings') {
      if (!materialNames.has(request.material)) throw new Error('invalid_material');
      this.settings.material = request.material;
      fs.writeFileSync(path.join(this.directory, 'settings.json'), JSON.stringify(this.settings), { mode: 0o600 });
      return this.settings;
    }
    if (action === 'create') {
      if (!this.candidates.length) this.candidates = await this.discovery({ bundledNode: this.bundledNode });
      if (this.closed) throw new Error('agent_app_closing');
      if (!this.candidates.some(candidate => candidate.id === request.agentId && candidate.available)) throw new Error('agent_unavailable');
      const cwd = path.resolve(String(request.cwd || this.directory));
      if (!fs.statSync(cwd).isDirectory()) throw new Error('invalid_directory');
      const now = Date.now();
      const model = await this.validateModel(request.agentId, cwd, request.model);
      const reasoningEffort = await this.validateReasoning(request.agentId, cwd, model, request.reasoningEffort);
      const session = { id: randomUUID(), agentId: request.agentId, cwd, model, reasoningEffort, title: '', messages: [], tools: [], permissions: [], processEvents: [], completionReports: [], completionMigration: 1, busy: false, createdAt: now, updatedAt: now };
      this.sessions.set(session.id, session); this.publish(session, true); return session;
    }
    const session = this.sessions.get(request.sessionId);
    if (!session) throw new Error('session_not_found');
    if (action === 'get') return this.readNativeMetadata(session);
    if (this.deletingSessions.has(session.id)) throw new Error('turn_in_progress');
    if (action === 'setModel') {
      if (session.busy) throw new Error('turn_in_progress');
      const model = await this.validateModel(session.agentId, session.cwd, request.model);
      if (session.busy || this.deletingSessions.has(session.id) || !this.sessions.has(session.id)) throw new Error('turn_in_progress');
      if (model === null && session.model != null) session.modelReset = true;
      else if (model !== null) delete session.modelReset;
      if (session.model !== model && session.reasoningEffort != null) { session.reasoningEffort = null; session.reasoningReset = true; }
      if (session.agentId === 'claude') {
        const old = this.adapters.get(session.id); this.adapters.delete(session.id);
        this.epochs.set(session.id,(this.epochs.get(session.id)||0)+1); void old?.close().catch(()=>{});
      }
      session.model = model; this.publish(session, true); return session;
    }
    if (action === 'setReasoning') {
      if (session.busy) throw new Error('turn_in_progress');
      const value = await this.validateReasoning(session.agentId, session.cwd, session.model, request.reasoningEffort);
      if (value === null && session.reasoningEffort != null && session.agentId === 'dsh') {
        const catalog = await this.models(session.agentId, session.cwd, false, session.model);
        const selected = catalog.models.find(entry => entry.id === (session.model || catalog.defaultModel));
        if (!selected?.reasoning?.defaultEffort) throw new Error('reasoning_default_unavailable');
      }
      if (session.busy || this.deletingSessions.has(session.id) || !this.sessions.has(session.id)) throw new Error('turn_in_progress');
      if (value === null && session.reasoningEffort != null) session.reasoningReset = true;
      if (session.agentId === 'claude' && value !== session.reasoningEffort) {
        const old = this.adapters.get(session.id); this.adapters.delete(session.id);
        this.epochs.set(session.id,(this.epochs.get(session.id)||0)+1); void old?.close().catch(()=>{});
      }
      session.reasoningEffort = value; this.publish(session, true); return session;
    }
    if (action === 'retryCompletionReport') {
      const report = (session.completionReports || []).find(item => item.id === request.reportId);
      if (!report || report.state !== 'failed' || !terminal(report.jobState)) throw new Error('completion_report_not_retryable');
      if (session.busy) throw new Error('turn_in_progress');
      report.state = 'ready'; report.error = undefined; report.updatedAt = Date.now(); this.publish(session, true);
      await this.startCompletionReport(session); return session;
    }
    if (action === 'send') {
      if (session.busy && request.queueIfBusy !== true) throw new Error('turn_in_progress');
      const queued = request.queuedMessageId === undefined ? undefined : session.queuedMessages?.[0];
      if (request.queuedMessageId !== undefined && (!queued || queued.id !== request.queuedMessageId)) throw new Error('queued_message_not_found');
      if (queued && session.busy) throw new Error('turn_in_progress');
      const text = queued ? queued.text : String(request.text || '').trim();
      const attachments = resolveAttachments(this.directory, queued ? queued.attachments : request.attachments);
      if ((!text && !attachments.length) || text.length > MAX_TEXT) throw new Error('invalid_prompt_length');
      if (session.messages.length >= 1000 || Buffer.byteLength(JSON.stringify(session)) > 8 * 1024 * 1024) throw new Error('conversation_full');
      // Validate the native-injected endpoint before reserving a turn. The
      // endpoint is deliberately kept out of the message payload; it only
      // selects the MCP environment used to construct the adapter.
      let nextServiceUrl;
      if (request._serviceUrl !== undefined) {
        let url;
        try { if (typeof request._serviceUrl !== 'string') throw new Error(); url = new URL(request._serviceUrl); }
        catch { throw new Error('invalid_service_url'); }
        if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash || Number(url.port) < 1024) throw new Error('invalid_service_url');
        nextServiceUrl = url.origin;
      }
      // The generic clients cannot all steer a live turn. Keep follow-ups as
      // independent, persisted prompts and dispatch only after natural success.
      if (!queued && request.queueIfBusy === true && (session.busy || session.queuedMessages?.length)) {
        const messages = session.queuedMessages ||= [];
        if (messages.length >= MAX_QUEUED_MESSAGES) throw new Error('queued_messages_full');
        const item = { id: randomUUID(), text, createdAt: Date.now(), ...(attachments.length ? { attachments: attachmentHistory(attachments) } : {}) };
        // Appending is not consent to resume retained work after stop, failure
        // or restart. Only an explicit queuedMessageId send unpauses the queue.
        messages.push(item);
        if (Buffer.byteLength(JSON.stringify(session)) > 8 * 1024 * 1024) { messages.pop(); throw new Error('conversation_full'); }
        try { this.save(session); } catch { messages.pop(); throw new Error('history_write_failed'); }
        if (nextServiceUrl) this.queuedServiceUrls.set(item.id, nextServiceUrl);
        this.publish(session, true);
        if (!session.busy && !session.queuePaused) queueMicrotask(() => void this.startQueuedMessage(session));
        return session;
      }
      const beforeQueuedSend = queued ? { messages: session.messages.length, title: session.title, userMessageId: session.userMessageId, replyId: session.replyId, status: session.status, error: session.error, queuePaused: session.queuePaused, queuedMessages: session.queuedMessages } : undefined;
      if (queued) { session.queuedMessages = session.queuedMessages.slice(1); session.queuePaused = false; delete session.queueError; }
      session.error = ''; session.status = 'connecting_client'; session.permissions = []; session.busy = true;
      this.responseParts.set(session.id, new Map());
      this.replyProcess.set(session.id, createReplyProcess());
      session.userMessageId = randomUUID();
      session.messages.push({ id: session.userMessageId, role: 'user', text, ...(attachments.length ? { attachments: attachmentHistory(attachments) } : {}), createdAt: Date.now(), status: 'complete' });
      session.replyId = randomUUID();
      session.messages.push({ id: session.replyId, role: 'assistant', text: '', createdAt: Date.now(), startedAt: Date.now(), status: 'streaming' });
      const replyId = session.replyId;
      const completion = request[completionPrompt];
      if (completion) {
        const user = session.messages.find(item => item.id === session.userMessageId);
        user.origin = 'task_completion'; user.completionReportId = completion.id;
        const assistant = session.messages.find(item => item.id === session.replyId);
        assistant.origin = 'task_completion'; assistant.completionReportId = completion.id;
        completion.state = 'reporting'; completion.error = undefined; completion.updatedAt = Date.now(); completion.reportUserMessageId = session.userMessageId; completion.reportReplyId = session.replyId;
        // Persist the reservation before starting any model operation. A failed
        // history write must not create an unrecorded, repeatable report.
        try { this.save(session); } catch {
          session.busy = false; assistant.status = 'error'; this.responseParts.delete(session.id); this.replyProcess.delete(session.id); throw new Error('history_write_failed');
        }
      } else if (genericConversationTitle(session.title)) session.title = conversationTitle(session.messages) || (attachments[0]?.name || '').slice(0, 60);
      if (beforeQueuedSend) {
        // Reserve the queued prompt on disk before a model can run; a failed
        // write leaves the original queue available for an explicit retry.
        try { this.save(session); }
        catch {
          session.messages.length = beforeQueuedSend.messages;
          const { messages, ...previous } = beforeQueuedSend; Object.assign(session, previous, { busy: false });
          this.responseParts.delete(session.id); this.replyProcess.delete(session.id);
          throw new Error('history_write_failed');
        }
        this.queuedServiceUrls.delete(queued.id);
      }
      this.publish(session, true);
      if (nextServiceUrl !== undefined && this.serviceUrls.get(session.id) !== nextServiceUrl) {
        // Reserve `busy` before touching the old adapter. A slow/blocked close
        // must not leave a window in which a second send can append a duplicate
        // turn. The previous adapter is idle between turns, so teardown can be
        // detached while the new adapter is created for this turn.
        const previous = this.adapters.get(session.id);
        this.adapters.delete(session.id);
        this.epochs.set(session.id, (this.epochs.get(session.id) || 0) + 1);
        this.serviceUrls.set(session.id, nextServiceUrl);
        void previous?.close().catch(() => {});
      }
      void (async () => {
        try {
          const adapter = await this.adapter(session);
          if (!session.busy || session.replyId !== replyId) return;
          const context = !session.nativeSessionId ? 'You are running inside PanoOne. The PanoOne MCP server is supplied for this session. Use its tools for project, metadata, area collection, network diagnostics and image downloads. Check service readiness and network routing before downloading. Ask for missing region, provider, output path and image specifications; do not invent data or completion. Respond in the user\'s language.\n\n' : '';
          const resetModel = session.modelReset === true;
          const resetReasoning = session.reasoningReset === true;
          await adapter.send({ text: context + (text || '请查看附加内容。'), sessionId: session.nativeSessionId, attachments, model: session.model, reasoningEffort: session.reasoningEffort ?? null, ...(resetReasoning ? { resetReasoning: true } : {}), ...(resetModel ? { resetModel: true } : {}) });
          if (resetReasoning && session.replyId === replyId && session.reasoningEffort === null && session.messages.find(message => message.id === replyId)?.status !== 'error') { delete session.reasoningReset; this.publish(session, true); }
          if (resetModel && session.replyId === replyId && session.model === null && session.messages.find(message => message.id === replyId)?.status !== 'error') { delete session.modelReset; this.publish(session, true); }
        } catch (error) {
          if (!session.busy || session.replyId !== replyId) return;
          const old = this.adapters.get(session.id);
          this.epochs.set(session.id, (this.epochs.get(session.id) || 0) + 1);
          this.adapters.delete(session.id);
          this.handleEvent(session, { type: 'error', message: error.message });
          this.handleEvent(session, { type: 'done', status: 'error' });
          await old?.close().catch(() => {});
        }
      })();
      return session;
    }
    if (action === 'respond') {
      if (!session.permissions.some(permission => permission.requestId === request.requestId)) throw new Error('permission_not_found');
      await this.adapters.get(session.id)?.respond({ requestId: request.requestId, approved: request.approved === true, answers: request.answers });
      session.permissions = session.permissions.filter(permission => permission.requestId !== request.requestId); this.publish(session, true); return session;
    }
    if (action === 'cancel') {
      if (session.queuedMessages?.length) session.queuePaused = true;
      if (!session.busy) { this.publish(session, true); return session; }
      this.epochs.set(session.id, (this.epochs.get(session.id) || 0) + 1);
      const adapter = this.adapters.get(session.id); this.adapters.delete(session.id);
      this.handleEvent(session, { type: 'done', status: 'cancelled' });
      session.status = 'cancelled'; this.publish(session, true);
      // A stalled CLI must not delay the stop acknowledgement or affect a newer turn.
      void (async () => {
        let timer;
        try { await Promise.race([adapter?.cancel(), new Promise(resolve => { timer = setTimeout(resolve, 1500); })]); }
        catch {} finally { clearTimeout(timer); await adapter?.close().catch(() => {}); }
      })();
      return session;
    }
    if (action === 'removeQueuedMessage') {
      const previous = session.queuedMessages || [];
      const found = previous.find(item => item.id === request.messageId);
      if (!found) throw new Error('queued_message_not_found');
      const previousPaused = session.queuePaused, previousError = session.queueError;
      session.queuedMessages = previous.filter(item => item.id !== request.messageId);
      if (!session.queuedMessages.length) { session.queuePaused = false; delete session.queueError; }
      try { this.save(session); } catch {
        session.queuedMessages = previous; session.queuePaused = previousPaused;
        if (previousError === undefined) delete session.queueError; else session.queueError = previousError;
        throw new Error('history_write_failed');
      }
      this.queuedServiceUrls.delete(found.id); delete session.queueError;
      this.publish(session, true); return session;
    }
    if (action === 'deleteMessage') {
      if (session.busy) throw new Error('turn_in_progress');
      // Removing local display history cannot rewind an external agent's native context.
      session.messages = session.messages.filter(message => message.id !== request.messageId);
      this.publish(session, true); return session;
    }
    if (action === 'deleteSession') {
      if (session.busy) throw new Error('turn_in_progress');
      this.deletingSessions.add(session.id);
      const adapter = this.adapters.get(session.id); this.adapters.delete(session.id);
      this.epochs.set(session.id, (this.epochs.get(session.id) || 0) + 1);
      try { await adapter?.close(); } finally { this.deletingSessions.delete(session.id); }
      clearTimeout(this.timers.get(session.id)); this.timers.delete(session.id);
      fs.rmSync(path.join(this.directory, session.id + '.json'), { force: true });
      for (const key of this.completionReads.keys()) if (key.startsWith(`${session.id}:`)) this.completionReads.delete(key);
      for (const item of session.queuedMessages || []) this.queuedServiceUrls.delete(item.id);
      this.sessions.delete(session.id); this.serviceUrls.delete(session.id); this.replyProcess.delete(session.id); this.responseParts.delete(session.id); return { deleted: session.id };
    }
    throw new Error('unknown_action');
  }
  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true; clearInterval(this.completionTimer); this.completionReads.clear();
    for (const timer of this.timers.values()) clearTimeout(timer);
    // Freeze callbacks and persist before any CLI teardown. A blocked adapter
    // cannot delay saving a partial reply or queued user content; a disk error
    // rejects the handshake and leaves this host alive for an explicit retry.
    for (const session of this.sessions.values()) this.epochs.set(session.id, (this.epochs.get(session.id) || 0) + 1);
    this.closePromise = (async () => {
      for (const session of this.sessions.values()) {
        if (session.busy) {
          session.status = 'cancelled';
          for (const message of session.messages) if (message.status === 'streaming') message.status = 'cancelled';
          for (const tool of session.tools || []) if (['running', 'inProgress'].includes(tool.status)) tool.status = 'cancelled';
        }
        session.busy = false; session.permissions = [];
        if (session.queuedMessages?.length) session.queuePaused = true;
        this.save(session);
      }
      await Promise.allSettled([...this.adapters.values()].map(adapter => adapter.close()));
      await Promise.allSettled([...this.children].map(child => stopTrackedChild(child)));
      this.adapters.clear();
    })().catch(error => { this.closePromise = null; throw error; });
    return this.closePromise;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const write = value => process.stdout.write(JSON.stringify(value) + '\n');
  const host = new AgentHost({ directory: process.env.PANOON_AGENT_HISTORY_DIR,
    mcp: { command: process.env.PANOON_AGENT_MCP_COMMAND, args: ['mcp'], env: bundledMcpEnvironment() },
    emit: event => write({ event }) });
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', line => {
    if (line.length > 128 * 1024) return;
    let message; try { message = JSON.parse(line); } catch { return; }
    if (message.request?.action === 'shutdown') {
      void host.close().then(() => {
        process.stdout.write(JSON.stringify({ id: message.id, result: { saved: true } }) + '\n', () => process.exit(0));
      }, error => write({ id: message.id, error: error.message }));
      return;
    }
    void host.request(message.request).then(result => write({ id: message.id, result }), error => write({ id: message.id, error: error.message }));
  });
  const closeForExit = () => void host.close().then(() => process.exit(0), error => {
    process.stderr.write(`PanoOne AGENT_HISTORY_SAVE_FAILED: ${error.message}\n`);
    process.exitCode = 1;
  });
  input.on('close', closeForExit);
  process.on('SIGTERM', closeForExit);
}
