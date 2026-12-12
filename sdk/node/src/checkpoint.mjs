// Checkpoint toolkit (design §8.4, §13.2): a source keeps state for one task in
// the kernel's checkpoint store through kernel.checkpoint.*, so a later call for
// the same task can continue where the last one stopped. Values and journal
// entries are JSON. The journal is append-only and is read back in pages; the
// kernel answers `unsupported` for a task it keeps no checkpoint for.
import { LIMITS, PluginError } from "./index.mjs";

const APPEND_ENTRIES = 1000;
const APPEND_BYTES = 4 * 1024 * 1024;

/**
 * The checkpoint of task `taskId` (the call's `params.taskId`), through `ctx.request`:
 *
 *   const checkpoint = openCheckpoint(ctx, params.taskId);
 *   for await (const entry of checkpoint.entries()) restore(entry);
 *   await checkpoint.append([{ type: "probe", key }]);
 */
export function openCheckpoint(ctx, taskId) {
  if (!taskId) throw new PluginError("invalid_data", "a checkpoint needs the call's taskId", { code: "missing_task_id" });
  const call = (method, params) => ctx.request(`kernel.checkpoint.${method}`, { taskId, ...params });
  return {
    /** The value stored under `key`, or null. */
    async get(key) {
      return (await call("get", { key }))?.value ?? null;
    },
    async put(key, value) {
      await call("put", { key, value });
    },
    /** Appends entries in order, in requests within the protocol limits; resolves once the kernel has stored them. */
    async append(entries) {
      let chunk = [];
      let bytes = 0;
      for (const entry of entries) {
        const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (size > LIMITS.maxMessageBytes - 1024) {
          throw new PluginError("invalid_data", "a checkpoint entry is larger than the protocol limit", { code: "entry_too_large" });
        }
        if (chunk.length && (chunk.length >= APPEND_ENTRIES || bytes + size > APPEND_BYTES)) {
          await call("append", { entries: chunk });
          chunk = [];
          bytes = 0;
        }
        chunk.push(entry);
        bytes += size;
      }
      if (chunk.length) await call("append", { entries: chunk });
    },
    /** The journal's entries in the order they were appended, read one page at a time. */
    async *entries() {
      let after = null;
      do {
        const page = await call("list", after === null ? {} : { after });
        for (const entry of page?.entries ?? []) yield entry;
        after = page?.next ?? null;
      } while (after !== null);
    },
  };
}
