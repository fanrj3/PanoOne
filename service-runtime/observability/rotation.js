import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { jsonlRecords } from "./jsonl.js";
import { atomicJson } from "./storage.js";

export async function recordRotation(directory, path) {
  let bytes;
  try { bytes = (await stat(path)).size; }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  const ranges = new Map(), ids = new Set();
  let unknown = false, from = null, to = null;
  for await (const record of jsonlRecords(path)) {
    const event = record.value;
    if (!event || typeof event.eventId !== "string" || typeof event.producerId !== "string" || !Number.isSafeInteger(event.sequence)) { unknown = true; continue; }
    ids.add(event.eventId);
    const previous = ranges.get(event.producerId) ?? [event.sequence, event.sequence];
    ranges.set(event.producerId, [Math.min(previous[0], event.sequence), Math.max(previous[1], event.sequence)]);
    if (typeof event.timestamp === "string") { from = from === null || from > event.timestamp ? event.timestamp : from; to = to === null || to < event.timestamp ? event.timestamp : to; }
  }
  const target = join(directory, "rotation.json");
  let state;
  try { state = JSON.parse(await readFile(target, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; state = { ranges: [], omittedRangeCount: 0 }; }
  state.ranges.push({ reason: "retention", timestamp: new Date().toISOString(), bytes, eventCount: ids.size, unknownEventCount: unknown, from, to,
    producerRanges: [...ranges].map(([producerId, [fromSequence, toSequence]]) => ({ producerId, fromSequence, toSequence })) });
  if (state.ranges.length > 512) { state.ranges.shift(); state.omittedRangeCount += 1; }
  await atomicJson(target, state);
}
