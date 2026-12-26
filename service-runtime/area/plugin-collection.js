// Area collection through a source plugin (M5), controller side.
//
// `source` is the service's area source, `{ plugins, namespace }` (the plugin
// service and the source's namespace), or null. An execution child that starts a
// collection sends `collect-start`. The controller answers `collect-engine`:
// "plugin" when a source service is configured. Only source-tree tools with
// no plugin service can run a legacy collector in the child.
// For "plugin" the controller runs source.discover with the job's own request,
// answers the plugin's kernel.checkpoint calls by asking the child (which owns
// the journal), and relays progress, the final records and the reply.
import { PluginCallError } from "../plugins/ppp-connection.js";

export function createAreaPluginRelay({ source, send }) {
  const calls = new Map();
  let nextCallId = 0;
  let closed = false;

  async function engineFor(request) {
    if (!source?.plugins) return "legacy";
    try {
      const capabilities = await source.plugins.sourceCapabilities(source.namespace);
      if (capabilities?.discover?.resume !== "checkpoint") return "legacy";
      if (source.hasMapsKey || Object.hasOwn(request.options ?? {}, "noProxy")) {
        // Only the source checkout can still use the old in-process API-key path.
        if (!await source.plugins.isInstalledSource?.(source.namespace)) return "legacy";
      }
      return "plugin";
    } catch {
      return "legacy";
    }
  }

  async function start({ requestId, request, collector, network }) {
    const engine = await engineFor(request);
    if (closed) return;
    if (engine !== "plugin") return send({ type: "collect-engine", requestId, engine });
    const call = { controller: new AbortController(), pending: new Map() };
    calls.set(requestId, call);
    send({ type: "collect-engine", requestId, engine });
    const ask = (method) => (params) => new Promise((resolve, reject) => {
      const callId = ++nextCallId;
      call.pending.set(callId, { resolve, reject });
      send({ type: "collect-checkpoint", requestId, callId, method, params });
    });
    try {
      let pluginRequest = request;
      if (request.options?.proxyUrl || request.options?.noProxy) {
        const { proxyUrl, noProxy, ...options } = request.options;
        pluginRequest = { ...request, options };
      }
      const reply = await source.plugins.discover(source.namespace, { request: pluginRequest, collector }, {
        signal: call.controller.signal,
        network: network ?? undefined,
        checkpoint: { list: ask("list"), append: ask("append") },
        onProgress: (value) => send({ type: "collect-progress", requestId, value }),
        onRecords: ({ records }) => { send({ type: "collect-records", requestId, records }); },
      });
      send({ type: "collect-result", requestId, result: reply?.collection ?? null });
    } catch (error) {
      send({ type: "collect-error", requestId, error: { message: String(error?.message ?? error),
        category: error?.data?.category ?? null, code: error?.data?.code ?? error?.code ?? null } });
    } finally {
      calls.delete(requestId);
      for (const { reject } of call.pending.values()) {
        reject(new PluginCallError("the area collection ended", { category: "cancelled", code: "collection_ended" }));
      }
    }
  }

  return {
    /** Handles a child message; returns false for messages that are not about collection. */
    handle(message) {
      if (typeof message?.type !== "string" || !message.type.startsWith("collect-")) return false;
      if (message.type === "collect-start") void start(message);
      else if (message.type === "collect-cancel") calls.get(message.requestId)?.controller.abort();
      else if (message.type === "collect-checkpoint-reply") {
        const call = calls.get(message.requestId);
        const pending = call?.pending.get(message.callId);
        if (pending) {
          call.pending.delete(message.callId);
          if (message.ok) pending.resolve(message.result);
          else pending.reject(new PluginCallError(String(message.error?.message ?? "the area journal refused the entries"),
            { category: "storage", code: "area_journal_failed" }));
        }
      }
      return true;
    },
    /** Stops every collection, for a child that exited. */
    close() {
      closed = true;
      for (const { controller } of calls.values()) controller.abort();
    },
  };
}
