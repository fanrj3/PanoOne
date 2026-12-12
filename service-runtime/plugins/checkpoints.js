// Task checkpoints (design §8.4): the kernel side of kernel.checkpoint.*.
//
// A plugin reaches the checkpoint of a task only while the kernel has bound a
// store to that task. The caller that starts the task decides where its state
// lives: an area job binds its existing journal, so jobs that began before the
// collector became a plugin resume from the same file. Requests for a task
// without a binding, or for a method its store does not offer, answer
// `unsupported`.
//
// A store implements any of:
//   get({ key })                -> { value }      (null when absent)
//   put({ key, value })         -> null
//   list({ after })             -> { entries, next }  (journal page; next is null at the end)
//   append({ entries })         -> null           (resolves once the entries are stored)
import { PluginCallError } from "./ppp-connection.js";

export const CHECKPOINT_METHODS = Object.freeze(["get", "put", "list", "append"]);

const key = (pluginId, taskId) => `${pluginId}\u0000${taskId}`;

export class CheckpointRouter {
  #stores = new Map();

  /** Binds `store` to the plugin's task until the returned function is called. */
  bind(pluginId, taskId, store) {
    const id = key(pluginId, taskId);
    if (this.#stores.has(id)) throw new Error(`task ${taskId} of ${pluginId} already has a checkpoint`);
    this.#stores.set(id, store);
    return () => {
      if (this.#stores.get(id) === store) this.#stores.delete(id);
    };
  }

  /** The plugin host's `kernelMethods` for kernel.checkpoint.*. */
  methods() {
    return Object.fromEntries(CHECKPOINT_METHODS.map((name) => [`kernel.checkpoint.${name}`,
      (params, { pluginId }) => this.#call(name, params, pluginId)]));
  }

  async #call(name, params, pluginId) {
    const { taskId, ...rest } = params ?? {};
    const store = typeof taskId === "string" ? this.#stores.get(key(pluginId, taskId)) : undefined;
    if (!store) {
      throw new PluginCallError(`task ${taskId} has no checkpoint in this kernel`, { category: "unsupported", code: "checkpoint_unavailable" });
    }
    if (typeof store[name] !== "function") {
      throw new PluginCallError(`the checkpoint of task ${taskId} does not offer ${name}`, { category: "unsupported", code: "checkpoint_method_unavailable" });
    }
    if (name === "append" && !Array.isArray(rest.entries)) {
      throw new PluginCallError("kernel.checkpoint.append needs an entries array", { category: "invalid_data", code: "invalid_checkpoint_entries" });
    }
    if ((name === "get" || name === "put") && typeof rest.key !== "string") {
      throw new PluginCallError(`kernel.checkpoint.${name} needs a key`, { category: "invalid_data", code: "invalid_checkpoint_key" });
    }
    return (await store[name](rest)) ?? null;
  }
}
