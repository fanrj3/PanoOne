import { StringDecoder } from "node:string_decoder";
import { emitPathOnly, isImageInput, readImageBase64, withAttachmentPaths } from './attachment-input.mjs';
import { modelId } from '../models.mjs';
import { readAcpCatalog } from './acp-catalog.mjs';
import { stopChild } from './shared.mjs';

const toolStatus = (value) => value === "completed" ? "complete" : value === "failed" ? "error" : "running";
const toolOutput = (content) => Array.isArray(content)
  ? content.map((block) => block.content?.text ?? block.text ?? "").filter(Boolean).join("\n") : content;

// ACP stdio keeps permission decisions interactive and scopes the bundled MCP
// server to this session, without editing OpenCode's global configuration.
export async function createAdapter({ candidate, cwd, mcp, emit, spawn, sessionId }) {
  const child = spawn(candidate.executable, [...(candidate.args ?? []), "acp"], {
    cwd, env: { ...process.env, ...(candidate.env ?? {}) },
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false,
  });
  let sequence = 0, buffer = "", stderr = "", closed = false, running = false, cancelled = false;
  let currentSession = sessionId;
  let sessionReady = false;
  let capabilities;
  let modelConfiguration;
  let confirmedModel;
  let selectedModel;
  let selectedReasoning;
  let thoughtSequence = 0, thoughtId;
  const pending = new Map();
  const permissions = new Map();
  const decoder = new StringDecoder("utf8");
  const send = (value) => {
    if (closed) throw new Error("OpenCode ACP connection is closed");
    child.stdin.write(JSON.stringify(value) + "\n");
  };
  const request = (method, params, timeoutMs = 30000) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timeout = timeoutMs ? setTimeout(() => {
      pending.delete(id);
      reject(new Error(`OpenCode ACP ${method} timed out`));
    }, timeoutMs) : undefined;
    timeout?.unref?.();
    pending.set(id, { resolve, reject, timeout });
    try { send({ jsonrpc: "2.0", id, method, params }); }
    catch (error) { clearTimeout(timeout); pending.delete(id); reject(error); }
  });
  const fail = (error) => {
    if (closed) return;
    closed = true;
    for (const item of pending.values()) { clearTimeout(item.timeout); item.reject(error); }
    pending.clear();
    permissions.clear();
  };
  const handle = (message) => {
    if (closed) return;
    if (message.id !== undefined && !message.method) {
      const item = pending.get(message.id);
      if (!item) return;
      clearTimeout(item.timeout);
      pending.delete(message.id);
      if (message.error) item.reject(new Error(message.error.message ?? "OpenCode ACP request failed"));
      else item.resolve(message.result);
      return;
    }
    if (message.method === "session/request_permission" && message.id !== undefined) {
      if (!running || message.params?.sessionId !== currentSession) {
        send({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } });
        return;
      }
      const key = String(message.id);
      permissions.set(key, { id: message.id, options: message.params?.options ?? [] });
      emit({ type: "permission", requestId: key,
        title: message.params?.toolCall?.title ?? "OpenCode requests permission",
        reason: message.params?.toolCall?.reason,
        description: message.params?.toolCall?.description,
        name: message.params?.toolCall?.name,
        input: message.params?.toolCall?.rawInput,
        details: message.params?.toolCall?.rawInput ?? message.params?.toolCall?.content ?? "",
      });
      return;
    }
    if (message.id !== undefined) {
      // We advertise no client filesystem or terminal capabilities. Never
      // execute an unexpected agent request using the host's privileges.
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Client capability is not available" } });
      return;
    }
    if (message.method !== "session/update") return;
    const update = message.params?.update;
    if (!update || message.params?.sessionId !== currentSession) return;
    if (update.sessionUpdate !== "agent_thought_chunk") thoughtId = undefined;
    switch (update.sessionUpdate) {
      case 'usage_update':
        // ACP reports context occupancy; it is not per-turn billable usage.
        if (running) emit({ type: 'metadata', context: { source: 'opencode.usage_update', observedAt: Date.now(), usedTokens: update.used, contextWindow: update.size } });
        break;
      case "agent_thought_chunk":
        // ACP exposes this readable text specifically to the consuming client UI.
        if (update.content?.type === "text" && typeof update.content.text === "string") {
          thoughtId ??= `thought-${++thoughtSequence}`;
          emit({ type: "process", kind: "thinking", id: thoughtId, text: update.content.text, append: true, source: "opencode.agent_thought_chunk", status: "inProgress" });
        }
        break;
      case "agent_message_chunk":
        if (update.content?.type === "text") emit({ type: "text_delta", text: update.content.text });
        break;
      case "tool_call":
      case "tool_call_update":
        emit({ type: "tool", id: update.toolCallId,
          ...(update.title ?? update.kind ? { name: update.title ?? update.kind } : {}),
          ...(update.rawInput !== undefined ? { input: update.rawInput } : {}),
          ...(update.content !== undefined ? { output: toolOutput(update.content) } : {}),
          ...(update.status !== undefined ? { status: toolStatus(update.status) } : {}),
        });
        break;
      case "current_mode_update": emit({ type: "status", status: "running", text: update.currentModeId }); break;
      case 'config_option_update':
        if (Array.isArray(update.configOptions)) modelConfiguration = { configOptions: update.configOptions };
        break;
    }
  };
  child.stdout.on("data", (chunk) => {
    buffer += decoder.write(chunk);
    let offset;
    while ((offset = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, offset).trim();
      buffer = buffer.slice(offset + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      handle(message);
    }
    if (Buffer.byteLength(buffer) > 16 * 1024 * 1024) {
      fail(new Error("OpenCode ACP event exceeded the 16 MB message limit"));
      child.kill();
    }
  });
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
  child.stdin.on("error", (error) => fail(error));
  child.once("error", (error) => fail(error));
  child.once("close", (code) => fail(new Error(stderr.trim() || `OpenCode ACP exited (${code ?? "unknown"})`)));
  try {
    const result = await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "PanoOne", version: "0.6.1" },
    }, 20000);
    capabilities = result.agentCapabilities ?? {};
    if (result.protocolVersion !== 1) throw new Error("This OpenCode ACP protocol version is not supported");
  } catch (error) {
    fail(error);
    child.kill();
    throw error;
  }
  const mcpServers = [{ name: "panoone", command: mcp.command, args: mcp.args ?? [],
    env: Object.entries(mcp.env ?? {}).map(([name, value]) => ({ name, value: String(value) })),
  }];
  const catalog = result => {
    const thought = (result?.configOptions || []).find(value => value.category === 'thought_level' && value.type === 'select');
    const reasoning = thought ? { efforts: (thought.options || []).filter(value => modelId(value.value)).map(value => ({ id: value.value, name: value.name, description: value.description })), defaultEffort: thought.currentValue } : undefined;
    const config = (result?.configOptions || []).find(value => value.category === 'model' && value.type === 'select');
    if (config) {
      const flatten = options => options.flatMap(value => Array.isArray(value.options) ? flatten(value.options) : [value]);
      return { models: flatten(config.options || []).filter(value => modelId(value.value)).map(value => ({ id: value.value, name: value.name, description: value.description, default: value.value === config.currentValue, reasoningStatus: value.value === config.currentValue ? (reasoning ? 'supported' : 'unsupported') : 'unknown', ...(value.value === config.currentValue && reasoning ? { reasoning } : {}) })), canSelect: true, source: 'client', ...(modelId(config.currentValue) ? { defaultModel: config.currentValue } : {}), configId: config.id };
    }
    const models = (result?.models?.availableModels || []).filter(value => modelId(value.modelId)).map(value => ({ id: value.modelId, name: value.name, description: value.description, default: value.modelId === result.models.currentModelId }));
    return { models, canSelect: models.length > 0, source: models.length ? 'client' : 'unavailable', ...(modelId(result?.models?.currentModelId) ? { defaultModel: result.models.currentModelId } : {}) };
  };
  return {
    async models({model} = {}) {
      if (model != null) return readAcpCatalog({candidate,cwd,spawn,model});
      // Catalog-only sessions have no MCP servers or prompt. Delete exactly
      // the empty session created by this request; never a user session.
      if (!capabilities.sessionCapabilities?.delete) return { models: [], canSelect: false, source: 'unavailable' };
      const result = await request('session/new', { cwd, mcpServers: [] });
      try { return catalog(result); }
      finally { if (result.sessionId && capabilities.sessionCapabilities?.delete) await request('session/delete', { sessionId: result.sessionId }); }
    },
    async send({ text, sessionId: resumeId, attachments = [], model, resetModel = false, reasoningEffort, resetReasoning = false }) {
      if (closed) throw new Error("OpenCode ACP connection is closed");
      if (running) throw new Error("An OpenCode turn is already running");
      running = true;
      cancelled = false;
      thoughtId = undefined;
      try {
        if (resumeId && resumeId !== currentSession) { currentSession = resumeId; sessionReady = false; }
        if (!sessionReady) {
          const params = { cwd, mcpServers };
          if (currentSession) {
            if (!capabilities.loadSession) throw new Error("This OpenCode version cannot restore ACP sessions");
            // Do not present replayed assistant chunks as a new answer.
            const id = currentSession;
            currentSession = undefined;
            try { const result = await request("session/load", { ...params, sessionId: id }); modelConfiguration = result; }
            finally { currentSession = id; }
          } else {
            const result = await request("session/new", params);
            modelConfiguration = result;
            if (!result.sessionId) throw new Error("OpenCode did not return an ACP session ID");
            currentSession = result.sessionId;
          }
          sessionReady = true;
          confirmedModel = catalog(modelConfiguration).defaultModel;
          emit({ type: "session", sessionId: currentSession });
        }
        if (model !== undefined && (model !== selectedModel || resetModel) && (model !== null || selectedModel !== undefined || resetModel)) {
          const target = model ?? (await this.models()).defaultModel;
          if (!modelId(target)) throw new Error('model_default_unavailable');
          const available = catalog(modelConfiguration);
          if (available.configId) {
            const result = await request('session/set_config_option', { sessionId: currentSession, configId: available.configId, value: target });
            modelConfiguration = result;
          } else if (modelConfiguration?.models) await request('session/set_model', { sessionId: currentSession, modelId: target });
          else throw new Error('model_selection_unavailable');
          selectedModel = model;
          confirmedModel = target;
        } else if (model === null) selectedModel = null;
        if (reasoningEffort != null || selectedReasoning != null || resetReasoning) {
          const config = (modelConfiguration?.configOptions || []).find(value => value.category === 'thought_level' && value.type === 'select');
          let target = reasoningEffort;
          if (target == null) {
            // A restored session's currentValue can be our previous override.
            // Read the client's disposable default session rather than treating
            // that persisted override as its configured default.
            const currentModel = catalog(modelConfiguration).defaultModel;
            const defaults = await this.models({ model: currentModel });
            target = defaults.models.find(value => value.id === currentModel)?.reasoning?.defaultEffort;
            if (!target) throw new Error('reasoning_default_unavailable');
          }
          if (!config || !modelId(target) || !(config.options || []).some(value => value.value === target)) throw new Error('reasoning_effort_unavailable');
          if (target !== selectedReasoning || resetReasoning) modelConfiguration = await request('session/set_config_option', { sessionId: currentSession, configId: config.id, value: target });
          selectedReasoning = reasoningEffort;
        }
        if (cancelled) { emit({ type: "done", status: "cancelled" }); return; }
        emit({ type: "status", status: "running", text: "OpenCode ACP" });
        const images = attachments.filter(isImageInput);
        const canSendImages = capabilities.promptCapabilities?.image === true;
        if (!canSendImages) emitPathOnly(emit, images, '当前 OpenCode 未声明 ACP 图片输入能力，图片已作为本地路径提供。');
        const prompt = [{ type: "text", text: withAttachmentPaths(text, attachments) }, ...(canSendImages ? images.map(attachment => ({ type: 'image', mimeType: attachment.mimeType, data: readImageBase64(attachment) })) : [])];
        const result = await request("session/prompt", { sessionId: currentSession, prompt }, 0);
        if (modelId(confirmedModel)) emit({ type: 'metadata', clientModel: confirmedModel, clientModelSource: 'opencode.session' });
        const status = cancelled || result.stopReason === "cancelled" ? "cancelled" : result.stopReason === "end_turn" ? "complete" : "error";
        if (status === "error") emit({ type: "error", text: `OpenCode stopped: ${result.stopReason ?? "unknown reason"}` });
        emit({ type: "done", status });
      } catch (error) {
        if (!cancelled) emit({ type: "error", text: error.message });
        emit({ type: "done", status: cancelled ? "cancelled" : "error" });
      } finally { running = false; }
    },
    async respond({ requestId, approved }) {
      const item = permissions.get(String(requestId));
      if (!item) throw new Error("This OpenCode permission request is no longer pending");
      permissions.delete(String(requestId));
      // A UI approval authorizes this request only, never a persistent rule.
      const preferred = approved ? ["allow_once"] : ["reject_once", "reject_always"];
      const option = preferred.map((kind) => item.options.find((value) => value.kind === kind)).find(Boolean);
      send({ jsonrpc: "2.0", id: item.id, result: { outcome: option
        ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } } });
    },
    async cancel() {
      if (!running || closed) return;
      cancelled = true;
      for (const [id] of permissions) await this.respond({ requestId: id, approved: false });
      if (currentSession) send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: currentSession } });
    },
    async close() {
      if (closed) return;
      await this.cancel();
      await stopChild(child);
      fail(new Error("OpenCode ACP connection was closed"));
    },
  };
}
