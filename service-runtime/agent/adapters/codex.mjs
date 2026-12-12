import { boundedStderr, jsonLines, launch, makePending, mcpServer, stopChild, toolEvent, writeJson } from './shared.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { isImageInput, withAttachmentPaths } from './attachment-input.mjs';
import { modelId, subtractUsage, usageCounts } from '../models.mjs';

// Each app-server receives process-local configuration; the user's config and auth stay untouched.
export function codexArguments(mcp, { sqliteDirectory } = {}) {
  const server = mcpServer(mcp);
  const entries = {
    'mcp_servers.panoone.command': server.command,
    'mcp_servers.panoone.args': server.args,
    'mcp_servers.panoone.required': true,
    'mcp_servers.panoone.enabled': true,
    'mcp_servers.panoone.startup_timeout_sec': 30,
    'mcp_servers.panoone.tool_timeout_sec': 180,
    'mcp_servers.panoone.default_tools_approval_mode': 'writes',
  };
  if (sqliteDirectory) {
    if (!path.isAbsolute(sqliteDirectory)) throw new Error('Codex SQLite directory must be absolute.');
    entries.sqlite_home = sqliteDirectory;
  }
  if (server.cwd) entries['mcp_servers.panoone.cwd'] = server.cwd;
  for (const [key, value] of Object.entries(server.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Invalid MCP environment variable name.');
    entries[`mcp_servers.panoone.env.${key}`] = String(value);
  }
  return ['app-server', '--stdio', ...Object.entries(entries).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`])];
}

export async function createAdapter(options) {
  const { candidate, cwd, emit, spawn, mcp, instructions, systemPrompt, requestTimeoutMs, sqliteDirectory } = options;
  const args = codexArguments(mcp, { sqliteDirectory });
  // State isolation is opt-in; ordinary PanoOne conversations reuse CLI state.
  // A fresh SQLite DB can trigger Codex's global rollout backfill at startup.
  if (sqliteDirectory) fs.mkdirSync(sqliteDirectory, { recursive: true, mode: 0o700 });
  const child = launch(candidate, args, { cwd, spawn });
  const stderr = boundedStderr(child);
  const pending = makePending(requestTimeoutMs);
  const permissions = new Map();
  const streamed = new Set();
  let nextId = 0;
  let sessionId = options.sessionId;
  let turnId;
  let active = false;
  let sending = false;
  let closed = false;
  let threadLoaded = false;
  let defaultModel;
  let resolvedThreadModel;
  let cumulativeUsage;
  let usageBaseline;
  let newThread = !sessionId;
  let explicitModel = false;
  let explicitReasoning = false;
  const protocolDiagnostics = options.debugProtocol === true || process.env.PANOON_AGENT_PROTOCOL_DIAGNOSTICS === '1';
  const request = (method, params) => {
    const id = ++nextId;
    if (protocolDiagnostics) emit({ type: 'status', status: 'request_started', message: method });
    return pending.wait(id, () => writeJson(child, { id, method, params })).then((result) => {
      if (protocolDiagnostics) emit({ type: 'status', status: 'request_completed', message: `${method} completed` });
      return result;
    }, (error) => { throw new Error(`${method}: ${error.message}`); });
  };
  const finish = (status, error) => {
    if (!active) return;
    active = false;
    turnId = undefined;
    permissions.clear();
    if (error) emit({ type: 'error', message: error });
    emit({ type: 'done', status });
  };
  const fail = (error) => {
    pending.rejectAll(error);
    if (closed) return;
    closed = true;
    finish('error', error.message);
    void stopChild(child).catch(() => {});
  };
  const handleRequest = (message) => {
    const params = message.params ?? {};
    const requestId = String(message.id);
    const supported = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval', 'item/tool/requestUserInput', 'tool/requestUserInput', 'mcpServer/elicitation/request'];
    if (!supported.includes(message.method)) {
      writeJson(child, { id: message.id, error: { code: -32601, message: 'Unsupported host request.' } });
      return;
    }
    permissions.set(requestId, message);
    emit({ type: 'permission', requestId, title: params.reason ?? params.message ?? params.command ?? 'Codex 请求确认', reason: params.reason ?? params.justification, details: params, kind: message.method, questions: params.questions });
  };
  const onMessage = (message) => {
    if (message.id != null && !message.method) { pending.settle(message.id, message.result, message.error); return; }
    if (message.id != null && message.method) { handleRequest(message); return; }
    const params = message.params ?? {};
    if (params.threadId && sessionId && params.threadId !== sessionId) return;
    switch (message.method) {
      case 'turn/started': turnId = params.turn?.id; break;
      case 'model/rerouted':
        if (active && (!params.turnId || params.turnId === turnId) && modelId(params.toModel)) emit({ type: 'metadata', model: params.toModel });
        break;
      case 'thread/tokenUsage/updated': {
        const convert = value => value && usageCounts({ ...value,
          ...(Number.isSafeInteger(value.cachedInputTokens) ? { cacheReadTokens: value.cachedInputTokens } : {}),
          ...(Number.isSafeInteger(value.reasoningOutputTokens) ? { reasoningTokens: value.reasoningOutputTokens } : {}) });
        const total = convert(params.tokenUsage?.total);
        if (!total) break;
        if (active && params.turnId === turnId) {
          const usage = subtractUsage(total, usageBaseline);
          if (usage) emit({ type: 'metadata', usage });
          emit({ type: 'metadata', context: { source: 'codex.tokenUsage', observedAt: Date.now(), lastRequest: convert(params.tokenUsage?.last), cumulativeUsage: total, contextWindow: params.tokenUsage?.modelContextWindow } });
        }
        cumulativeUsage = total;
        break;
      }
      case 'item/agentMessage/delta':
        streamed.add(params.itemId);
        emit({ type: 'text_delta', id: params.itemId, text: params.delta ?? '' }); break;
      case 'item/reasoning/summaryTextDelta':
        if (typeof params.delta === 'string') emit({ type: 'process', kind: 'thinking', id: `${params.itemId}:summary:${params.summaryIndex ?? 0}`, activityId: params.itemId, text: params.delta, append: true, source: 'codex.reasoning_summary', status: 'inProgress' });
        break;
      case 'item/started':
      case 'item/completed': {
        const item = params.item;
        if (!item) break;
        if (item.type === 'agentMessage' && message.method === 'item/completed') {
          if (!streamed.has(item.id)) emit({ type: 'text', id: item.id, text: item.text ?? '' });
          streamed.delete(item.id);
        } else if (item.type === 'reasoning' && message.method === 'item/completed') {
          // Only the public summary is display content. Never inspect raw/encrypted reasoning.
          for (const [index, text] of (Array.isArray(item.summary) ? item.summary : []).entries()) {
            if (typeof text === 'string') emit({ type: 'process', kind: 'thinking', id: `${item.id}:summary:${index}`, activityId: item.id, text, source: 'codex.reasoning_summary', status: 'completed' });
          }
        } else if (['mcpToolCall', 'commandExecution', 'fileChange', 'dynamicToolCall', 'webSearch'].includes(item.type)) {
          emit(toolEvent(item, message.method === 'item/started' ? 'inProgress' : 'completed'));
        }
        break;
      }
      case 'item/commandExecution/outputDelta': emit({ type: 'tool', id: params.itemId, name: 'command', output: params.delta, status: 'inProgress', append: true }); break;
      case 'turn/completed': {
        const status = params.turn?.status;
        finish(status === 'completed' ? 'complete' : status === 'interrupted' ? 'cancelled' : 'error', params.turn?.error?.message); break;
      }
      case 'serverRequest/resolved': permissions.delete(String(params.requestId)); emit({ type: 'status', status: 'permission_resolved', requestId: String(params.requestId) }); break;
      case 'mcpServer/startupStatus/updated': emit({ type: 'status', status: `mcp_${params.status}`, message: params.error ?? params.name }); break;
      case 'warning': emit({ type: 'status', status: 'warning', message: params.message }); break;
      case 'error': if (!params.willRetry) finish('error', params.error?.message ?? 'Codex request failed.'); else emit({ type: 'status', status: 'retrying', message: params.error?.message }); break;
    }
  };
  jsonLines(child.stdout, onMessage, fail);
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('close', (code) => {
    const error = new Error(`Codex connection closed${code ? ` (${code})` : ''}.${stderr() ? ` ${stderr()}` : ''}`);
    pending.rejectAll(error);
    if (!closed) finish('error', error.message);
    closed = true;
  });
  try {
    await request('initialize', { clientInfo: { name: 'panoone', title: 'PanoOne', version: options.version ?? '0.6.1' } });
    writeJson(child, { method: 'initialized', params: {} });
  } catch (error) { closed = true; await stopChild(child); throw error; }
  return {
    async models() {
      const models = []; let cursor; const seen = new Set();
      for (let page = 0; page < 20; page++) {
        const result = await request('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) });
        for (const value of result.data || []) if (modelId(value.model ?? value.id) && value.hidden !== true) models.push({ id: value.model ?? value.id, name: value.displayName, description: value.description, default: value.isDefault === true, reasoning: { efforts: (Array.isArray(value.supportedReasoningEfforts) ? value.supportedReasoningEfforts : []).map(effort => ({ id: effort.reasoningEffort, description: effort.description })), defaultEffort: value.defaultReasoningEffort } });
        cursor = result.nextCursor;
        if (!cursor || seen.has(cursor)) break; seen.add(cursor);
      }
      const catalogDefault = models.find(value => value.default)?.id;
      let configuredEffort;
      try {
        const result = await request('config/read', { cwd, includeLayers: false });
        defaultModel = modelId(result.config?.model) ? result.config.model : catalogDefault;
        configuredEffort = result.config?.model_reasoning_effort;
      } catch { defaultModel = undefined; }
      if (defaultModel && !models.some(value=>value.id===defaultModel)) {
        // Custom providers may accept a configured model absent from the native
        // picker. These are client parameters, not a claim of model capability.
        const efforts=[...new Set(models.flatMap(value=>value.reasoning?.efforts.map(e=>e.id)||[]))];
        if (modelId(configuredEffort) && !efforts.includes(configuredEffort)) efforts.push(configuredEffort);
        models.unshift({id:defaultModel,name:defaultModel,reasoningStatus:'unknown',...(modelId(configuredEffort)&&efforts.length?{reasoning:{efforts:efforts.map(id=>({id})),defaultEffort:configuredEffort,source:'client_parameter'}}:{})});
      }
      for (const value of models) value.default = value.id === defaultModel;
      return { models, canSelect: models.length > 0, source: 'client', ...(defaultModel ? { defaultModel } : {}) };
    },
    async send({ text, sessionId: selectedSession, attachments = [], model, resetModel = false, reasoningEffort, resetReasoning = false }) {
      if (closed) throw new Error('Codex connection is closed. Start the conversation again.');
      if (active || sending) throw new Error('Wait for the current Codex reply or cancel it.');
      if (typeof text !== 'string' || !text.trim()) throw new Error('Message is empty.');
      sending = true;
      active = true;
      streamed.clear();
      usageBaseline = cumulativeUsage ?? (newThread ? { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 } : undefined);
      try {
        let selectedModel = model;
        if (selectedModel === null && (explicitModel || resetModel)) {
          const result = await request('config/read', { cwd, includeLayers: false });
          selectedModel = modelId(result.config?.model) ? result.config.model : undefined;
          if (!selectedModel) { await this.models(); selectedModel = defaultModel; }
          if (!selectedModel) throw new Error('model_default_unavailable');
        }
        let effort = reasoningEffort;
        if (effort == null && (explicitReasoning || resetReasoning)) {
          const result = await request('config/read', { cwd, includeLayers: false });
          const catalog = await this.models();
          const reasoning = catalog.models.find(entry => entry.id === (selectedModel || catalog.defaultModel))?.reasoning;
          const configured = result.config?.model_reasoning_effort;
          effort = reasoning?.efforts?.some(entry => entry.id === configured) ? configured : reasoning?.defaultEffort;
          if (typeof effort !== 'string' || !effort) throw new Error('reasoning_default_unavailable');
        }
        if (!threadLoaded) {
          sessionId = selectedSession ?? sessionId;
          const params = { cwd, approvalPolicy: 'on-request', sandbox: 'workspace-write' };
          if (modelId(selectedModel)) params.model = selectedModel;
          if (instructions ?? systemPrompt) params.developerInstructions = instructions ?? systemPrompt;
          const result = sessionId
            ? await request('thread/resume', { ...params, threadId: sessionId, excludeTurns: true })
            : await request('thread/start', params);
          sessionId = result.thread.id;
          resolvedThreadModel = modelId(result.model) ? result.model : modelId(result.thread?.model) ? result.thread.model : undefined;
          threadLoaded = true;
          emit({ type: 'session', sessionId });
        } else if (selectedSession && selectedSession !== sessionId) throw new Error('A conversation cannot switch Codex sessions.');
        const input = [{ type: 'text', text: withAttachmentPaths(text, attachments) }, ...attachments.filter(isImageInput).map(attachment => ({ type: 'localImage', path: attachment.path }))];
        const result = await request('turn/start', { threadId: sessionId, input, ...(modelId(selectedModel) ? { model: selectedModel } : {}), ...(typeof effort === 'string' && effort ? { effort } : {}) });
        if (active) turnId = result.turn.id;
        const confirmedModel = modelId(result.turn?.model) ? result.turn.model : modelId(selectedModel) ? selectedModel : resolvedThreadModel;
        if (active && confirmedModel) emit({ type: 'metadata', clientModel: confirmedModel, clientModelSource: 'codex.thread' });
        if (confirmedModel) resolvedThreadModel = confirmedModel;
        newThread = false;
        explicitModel = model != null;
        explicitReasoning = reasoningEffort != null;
      } catch (error) { finish('error', error.message); throw error; }
      finally { sending = false; }
    },
    async respond({ requestId, approved, answers }) {
      const message = permissions.get(String(requestId));
      if (!message) throw new Error('This permission request is no longer active.');
      const params = message.params ?? {};
      let result;
      if (message.method === 'mcpServer/elicitation/request') result = { action: approved ? 'accept' : 'decline', content: approved ? (answers ?? null) : null };
      else if (message.method === 'item/permissions/requestApproval') result = { permissions: approved ? params.permissions : {}, scope: 'turn' };
      else if (/requestUserInput$/.test(message.method)) {
        const supplied = answers ?? {};
        result = { answers: Object.fromEntries((params.questions ?? []).map((question) => {
          const answer = supplied[question.id];
          const fallback = question.options?.find((option) => approved ? /accept|allow|同意|允许/i.test(option.label) : /decline|cancel|拒绝|取消/i.test(option.label))?.label;
          return [question.id, { answers: Array.isArray(answer) ? answer : [String(answer ?? fallback ?? (approved ? 'Accept' : 'Decline'))] }];
        })) };
      } else result = { decision: approved ? 'accept' : 'decline' };
      writeJson(child, { id: message.id, result });
      permissions.delete(String(requestId));
    },
    async cancel() {
      if (!active) return;
      if (turnId) await request('turn/interrupt', { threadId: sessionId, turnId });
      else { closed = true; await stopChild(child); finish('cancelled'); }
    },
    async close() { closed = true; pending.rejectAll(new Error('Codex connection closed.')); await stopChild(child); finish('cancelled'); },
  };
}

export default createAdapter;
