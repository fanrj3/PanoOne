import assert from "node:assert/strict";
import test from "node:test";
import { openCheckpoint } from "../src/checkpoint.mjs";
import { LIMITS, PluginError } from "../src/index.mjs";

/** A context whose kernel keeps one task's checkpoint in memory and pages its journal by `pageSize`. */
function kernel({ pageSize = 2 } = {}) {
  const values = new Map();
  const journal = [];
  const requests = [];
  const ctx = {
    async request(method, params) {
      requests.push([method, params]);
      assert.equal(params.taskId, "task-7");
      switch (method) {
        case "kernel.checkpoint.get": return values.has(params.key) ? { value: values.get(params.key) } : null;
        case "kernel.checkpoint.put": values.set(params.key, params.value); return null;
        case "kernel.checkpoint.append": journal.push(...params.entries); return null;
        case "kernel.checkpoint.list": {
          const start = Number(params.after ?? 0);
          const end = Math.min(journal.length, start + pageSize);
          return { entries: journal.slice(start, end), next: end < journal.length ? String(end) : null };
        }
        default: throw new Error(`unexpected ${method}`);
      }
    },
  };
  return { ctx, values, journal, requests };
}

test("a checkpoint keeps values and reads its journal back in order, one page at a time", async () => {
  const { ctx, requests } = kernel();
  const checkpoint = openCheckpoint(ctx, "task-7");
  assert.equal(await checkpoint.get("cursor"), null);
  await checkpoint.put("cursor", { page: 3 });
  assert.deepEqual(await checkpoint.get("cursor"), { page: 3 });
  const read = async () => { const entries = []; for await (const entry of checkpoint.entries()) entries.push(entry); return entries; };
  assert.deepEqual(await read(), []);
  await checkpoint.append([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }]);
  assert.deepEqual(await read(), [1, 2, 3, 4, 5].map((n) => ({ n })));
  const lists = requests.filter(([method]) => method === "kernel.checkpoint.list").map(([, params]) => params.after ?? null);
  assert.deepEqual(lists, [null, null, "2", "4"]);
});

test("appends are split into requests within the protocol limits and keep their order", async () => {
  const { ctx, journal, requests } = kernel();
  const checkpoint = openCheckpoint(ctx, "task-7");
  await checkpoint.append(Array.from({ length: 2_345 }, (_, n) => ({ n })));
  const sizes = () => requests.filter(([method]) => method === "kernel.checkpoint.append").map(([, params]) => params.entries.length);
  assert.deepEqual(sizes(), [1000, 1000, 345]);
  assert.deepEqual(journal.map(({ n }) => n), Array.from({ length: 2_345 }, (_, n) => n));

  requests.length = 0;
  const large = "x".repeat(1024 * 1024);
  await checkpoint.append(Array.from({ length: 9 }, (_, n) => ({ n, large })));
  assert.deepEqual(sizes(), [3, 3, 3], "about 4 MiB per request");
  await checkpoint.append([]);
  assert.equal(sizes().length, 3, "nothing to append sends nothing");

  await assert.rejects(checkpoint.append([{ n: 0 }, { large: "x".repeat(LIMITS.maxMessageBytes) }]),
    (error) => error instanceof PluginError && error.details.code === "entry_too_large");
});

test("a checkpoint needs the call's task ID", () => {
  assert.throws(() => openCheckpoint({ request() {} }, undefined), (error) => error instanceof PluginError && error.details.code === "missing_task_id");
});
