import { boundedStderr, jsonLines, launch, makePending, mcpServer, stopChild, writeJson } from './shared.mjs';
import { emitPathOnly, isImageInput, readImageBase64, withAttachmentPaths } from './attachment-input.mjs';
import { addUsage, anthropicUsage, modelId } from '../models.mjs';

export function claudeArguments({ mcp, sessionId, instructions, systemPrompt, catalogOnly, reasoningEffort }) {
  const args = [
    '--print', '--output-format', 'stream-json', '--input-format', 'stream-json',
    '--verbose', '--include-partial-messages', '--permission-prompt-tool', 'stdio',
    '--permission-mode', 'default', '--mcp-config', JSON.stringify({ mcpServers: catalogOnly ? {} : { panoone: { type: 'stdio', ...mcpServer(mcp) } } }),
  ];
  if (catalogOnly) args.push('--strict-mcp-config');
  if (!catalogOnly && typeof reasoningEffort === 'string' && reasoningEffort) args.push('--effort',reasoningEffort);
  if (sessionId) args.push(`--resume=${sessionId}`);
  if (instructions ?? systemPrompt) args.push('--append-system-prompt', instructions ?? systemPrompt);
  return args;
}

// The control messages mirror Anthropic's official SDK transport without installing an SDK.
export async function createAdapter(options) {
  const { candidate, cwd, spawn, emit, requestTimeoutMs } = options;
  const child = launch(candidate, claudeArguments(options), { cwd, spawn, env: { CLAUDECODE: undefined } });
  const stderr = boundedStderr(child);
  const pending = makePending(requestTimeoutMs);
  const permissions = new Map();
  const streamed = new Set();
  const tools = new Map();
  let nextId = 0;
  let active = false;
  let closed = false;
  let cancelled = false;
  let sessionId = options.sessionId;
  let messageId;
  let initialization;
  let selectedModel;
  const reportedUsage = new Map();
  let usageIncomplete = false;
  const request = (data) => {
    const id = `panoone_${++nextId}`;
    return pending.wait(id, () => writeJson(child, { type: 'control_request', request_id: id, request: data }));
  };
  const finish = (status, error) => {
    if (!active) return;
    active = false;
    permissions.clear();
    if (error) emit({ type: 'error', message: error });
    emit({ type: 'done', status });
  };
  const fail = (error) => {
    pending.rejectAll(error);
    if (closed) return;
    closed = true;
    finish(cancelled ? 'cancelled' : 'error', cancelled ? undefined : error.message);
    void stopChild(child).catch(() => {});
  };
  const rememberSession = (id) => {
    if (id && id !== sessionId) { sessionId = id; emit({ type: 'session', sessionId }); }
  };
  const answerControl = (id, response, error) => writeJson(child, {
    type: 'control_response', response: { subtype: error ? 'error' : 'success', request_id: id, ...(error ? { error } : { response }) },
  });
  const onMessage = (message) => {
    if (message.type === 'control_response') {
      const response = message.response ?? {};
      pending.settle(response.request_id, response.response, response.subtype === 'error' ? new Error(response.error ?? 'Claude control request failed.') : undefined);
      return;
    }
    if (message.type === 'control_request') {
      const request = message.request ?? {};
      if (request.subtype !== 'can_use_tool') { answerControl(message.request_id, undefined, `Unsupported host control request: ${request.subtype}`); return; }
      const requestId = String(message.request_id);
      permissions.set(requestId, message);
      emit({ type: 'permission', requestId, title: request.title ?? request.display_name ?? `允许 ${request.tool_name}？`, reason: request.reason ?? request.justification ?? request.decision_reason, details: request, kind: 'tool', name: request.tool_name, input: request.input });
      return;
    }
    if (message.type === 'control_cancel_request') {
      permissions.delete(String(message.request_id));
      emit({ type: 'status', status: 'permission_resolved', requestId: String(message.request_id) });
      return;
    }
    rememberSession(message.session_id);
    if (message.type === 'stream_event' && !message.parent_tool_use_id) {
      const event = message.event ?? {};
      if (event.type === 'message_start') { messageId = event.message?.id; if (modelId(event.message?.model)) emit({ type: 'metadata', model: event.message.model }); }
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
        const id = messageId ?? message.uuid;
        streamed.add(id);
        emit({ type: 'text_delta', id, text: event.delta.text ?? '' });
      }
      // The readable thinking field is an explicit client stream block; signatures and
      // redacted_thinking are opaque and are never forwarded to display history.
      if (event.type === 'content_block_start' && event.content_block?.type === 'thinking') {
        emit({ type: 'process', kind: 'thinking', id: `${messageId ?? message.uuid}:thinking:${event.index ?? 0}`, text: typeof event.content_block.thinking === 'string' ? event.content_block.thinking : '', source: 'claude.thinking', status: 'inProgress' });
      }
      if (event.type === 'content_block_delta' && event.delta?.type === 'thinking_delta' && typeof event.delta.thinking === 'string') {
        emit({ type: 'process', kind: 'thinking', id: `${messageId ?? message.uuid}:thinking:${event.index ?? 0}`, text: event.delta.thinking, append: true, source: 'claude.thinking', status: 'inProgress' });
      }
      return;
    }
    if (message.type === 'assistant') {
      if (!message.parent_tool_use_id && modelId(message.message?.model)) emit({ type: 'metadata', model: message.message.model });
      if (!message.parent_tool_use_id && typeof message.message?.id === 'string') {
        const usage = anthropicUsage(message.message.usage);
        if (!usage) { usageIncomplete = true; emit({ type: 'metadata', clearUsage: true }); }
        else if (!usageIncomplete) { reportedUsage.set(message.message.id, usage); const sum = [...reportedUsage.values()].reduce(addUsage, undefined); if (sum) emit({ type: 'metadata', usage: sum }); }
        if (usage) emit({ type: 'metadata', context: { source: 'claude.message', observedAt: Date.now(), lastRequest: usage } });
      }
      for (const [index, block] of (message.message?.content ?? []).entries()) {
        if (block.type === 'text' && !message.parent_tool_use_id && !streamed.has(message.message.id)) emit({ type: 'text', id: message.message.id, text: block.text ?? '' });
        else if (block.type === 'thinking' && !message.parent_tool_use_id && typeof block.thinking === 'string') emit({ type: 'process', kind: 'thinking', id: `${message.message.id}:thinking:${index}`, text: block.thinking, source: 'claude.thinking', status: 'completed' });
        else if (block.type === 'tool_use') {
          tools.set(block.id, block.name);
          emit({ type: 'tool', id: block.id, name: block.name, input: block.input, status: 'inProgress' });
        }
      }
      if (message.error) emit({ type: 'error', message: typeof message.error === 'string' ? message.error : JSON.stringify(message.error) });
      return;
    }
    if (message.type === 'user' && Array.isArray(message.message?.content)) {
      for (const block of message.message.content) {
        if (block.type === 'tool_result') emit({ type: 'tool', id: block.tool_use_id, name: tools.get(block.tool_use_id) ?? 'tool', output: block.content, status: block.is_error ? 'failed' : 'completed' });
      }
      return;
    }
    if (message.type === 'result') {
      const modelUsage = message.modelUsage && typeof message.modelUsage === 'object' ? Object.values(message.modelUsage) : [];
      const windows = [...new Set(modelUsage.map(value => value?.contextWindow).filter(value => Number.isSafeInteger(value) && value > 0))];
      if (windows.length === 1) emit({ type: 'metadata', context: { source: 'claude.message', observedAt: Date.now(), contextWindow: windows[0] } });
      const interrupted = cancelled || ['aborted_streaming', 'aborted_tools'].includes(message.terminal_reason);
      const error = message.is_error ? (message.errors?.join('\n') || message.result || `Claude stopped: ${message.subtype}`) : undefined;
      finish(interrupted ? 'cancelled' : error ? 'error' : 'complete', interrupted ? undefined : error);
      return;
    }
    if (message.type === 'system') {
      if (message.subtype === 'init') for (const server of message.mcp_servers ?? []) emit({ type: 'status', status: `mcp_${server.status}`, message: server.name });
      else if (message.subtype === 'status') emit({ type: 'status', status: message.status ?? message.subtype });
    }
  };
  jsonLines(child.stdout, onMessage, fail);
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('close', (code) => {
    const error = new Error(`Claude connection closed${code ? ` (${code})` : ''}.${stderr() ? ` ${stderr()}` : ''}`);
    pending.rejectAll(error);
    if (!closed) finish(cancelled ? 'cancelled' : 'error', cancelled ? undefined : error.message);
    closed = true;
  });
  try { initialization = await request({ subtype: 'initialize', hooks: null }); }
  catch (error) { closed = true; await stopChild(child); throw error; }
  return {
    async models() {
      const models = (Array.isArray(initialization?.models) ? initialization.models : []).filter(value => modelId(value.value ?? value.id)).map(value => {
        const levels = value.supportsEffort === true && Array.isArray(value.supportedEffortLevels) ? value.supportedEffortLevels.filter(modelId) : [];
        return { id: value.value ?? value.id, name: value.displayName ?? value.name, description: value.description, reasoningStatus:levels.length?'supported':value.supportsEffort===false?'unsupported':'unknown', ...(levels.length?{reasoning:{efforts:levels.map(id=>({id}))}}:{}) };
      });
      return { models, canSelect: models.length > 0, source: models.length ? 'client' : 'unavailable', ...(models.some(value=>value.id==='default')?{defaultModel:'default'}:{}) };
    },
    async send({ text, sessionId: selectedSession, attachments = [], model, resetModel = false }) {
      if (closed) throw new Error('Claude connection is closed. Start the conversation again.');
      if (active) throw new Error('Wait for the current Claude reply or cancel it.');
      if (selectedSession && selectedSession !== sessionId) throw new Error('A conversation cannot switch Claude sessions.');
      if (typeof text !== 'string' || !text.trim()) throw new Error('Message is empty.');
      active = true;
      cancelled = false;
      streamed.clear();
      tools.clear();
      reportedUsage.clear();
      usageIncomplete = false;
      messageId = undefined;
      try {
        if (model !== undefined && (model !== selectedModel || resetModel) && (model !== null || selectedModel !== undefined || resetModel)) { await request({ subtype: 'set_model', ...(model === null ? {} : { model }) }); selectedModel = model; }
        const images = attachments.filter(attachment => isImageInput(attachment) && attachment.size <= 5 * 1024 * 1024);
        const fallback = attachments.filter(attachment => isImageInput(attachment) && attachment.size > 5 * 1024 * 1024);
        emitPathOnly(emit, fallback, '超过 Claude 单图 5 MiB 限制的图片已作为本地路径提供；本轮未作为图片输入发送。');
        const content = attachments.length ? [{ type: 'text', text: withAttachmentPaths(text, attachments) }, ...images.map(attachment => ({ type: 'image', source: { type: 'base64', media_type: attachment.mimeType, data: readImageBase64(attachment, 5 * 1024 * 1024) } }))] : text;
        writeJson(child, { type: 'user', session_id: sessionId ?? '', message: { role: 'user', content }, parent_tool_use_id: null });
      }
      catch (error) { finish('error', error.message); throw error; }
    },
    async respond({ requestId, approved, answers }) {
      const message = permissions.get(String(requestId));
      if (!message) throw new Error('This permission request is no longer active.');
      const input = message.request.input ?? {};
      // AskUserQuestion also reaches can_use_tool; preserve the original questions and attach answers.
      const updatedInput = answers && message.request.tool_name === 'AskUserQuestion' ? { ...input, answers } : input;
      answerControl(message.request_id, approved ? { behavior: 'allow', updatedInput } : { behavior: 'deny', message: '用户在 PanoOne 中拒绝了此操作。' });
      permissions.delete(String(requestId));
    },
    async cancel() {
      if (!active) return;
      cancelled = true;
      await request({ subtype: 'interrupt' });
    },
    async close() { closed = true; pending.rejectAll(new Error('Claude connection closed.')); await stopChild(child); finish('cancelled'); },
  };
}

export default createAdapter;
