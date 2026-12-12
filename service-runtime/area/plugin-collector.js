// Area collection through a source plugin (M5), execution-child side.
//
// The runner calls `collect(body, options)` as it calls collectAreaMetadata. The
// child asks the controller over IPC to run the plugin's source.discover; the
// controller answers whether the plugin runs it (otherwise this falls back to the
// in-process collector), then relays the plugin's checkpoint calls, progress and
// final records. Checkpoint calls go to `options.checkpoint` (the job journal);
// progress values `{ area, value }` go to the runner's callbacks; the final records
// fill the result's success list, which the plugin leaves out of its reply, and the
// probe observations its sample results. The runner derives the ID list.
import { randomUUID } from "node:crypto";

import { collectAreaMetadata, sampleResultsFromObservations } from "./gsv-collector.js";

const COLLECTOR_OPTIONS = ["concurrency", "initialConcurrency", "schedulerMode", "fetchTimeoutMs", "searchMode",
  "legacyRequestIntervalMs", "planningMemoryBudgetBytes"];

/** The route the request names for its own requests, in the egress gateway's terms, or null for the controller's. */
export function areaRequestNetwork(body) {
  if (!body?.options || !Object.hasOwn(body.options, "proxyUrl")) return null;
  const url = String(body.options.proxyUrl ?? "").trim();
  return url ? { mode: "manual", url } : { mode: "direct" };
}

function errorFrom(value) {
  const error = new Error(String(value?.message ?? "采集插件报告了错误。"));
  for (const field of ["name", "status", "code", "retryAfterMs", "category"]) {
    if (value?.[field] !== undefined && value[field] !== null) error[field] = value[field];
  }
  return error;
}

/** `send(message)` posts to the controller; feed every controller message to `receive`. */
export function createKernelCollector(send) {
  const active = new Map();

  async function answerCheckpoint(message, checkpoint) {
    try {
      if (!checkpoint || !["list", "append"].includes(message.method)) throw new Error("采集任务已经结束。");
      const result = await checkpoint[message.method](message.params ?? {});
      send({ type: "collect-checkpoint-reply", requestId: message.requestId, callId: message.callId, ok: true, result: result ?? null });
    } catch (error) {
      send({ type: "collect-checkpoint-reply", requestId: message.requestId, callId: message.callId, ok: false,
        error: { message: String(error?.message ?? error) } });
    }
  }

  function collect(body, options = {}) {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const records = [];
      const observations = new Map(options.completedProbeObservations ?? []);
      let engine = null;
      let cancelSent = false;
      let done = false;
      const cancel = () => {
        if (cancelSent || engine !== "plugin") return;
        cancelSent = true;
        send({ type: "collect-cancel", requestId });
      };
      const timer = setInterval(() => { if (options.shouldCancel?.()) cancel(); }, 50);
      const end = (settle, value) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        active.delete(requestId);
        settle(value);
      };
      // A runner callback that throws (a journal write failure, for example) stops the collection.
      const fail = (error) => {
        cancel();
        end(reject, error);
      };
      const checkpoint = {
        list: (params) => options.checkpoint.list(params),
        append: (params) => {
          options.checkpoint.append(params);
          for (const entry of params.entries) {
            if (entry.type === "probe" && entry.observation) observations.set(entry.key, entry.observation);
          }
          return null;
        },
      };
      const progress = ({ area, value }) => {
        if (area === "plan") options.onPlan?.(value);
        else if (area === "planning") options.onPlanningProgress?.(value);
        else if (area === "scheduler") options.onSchedulerState?.(value);
        else if (area === "progress") options.onProgress?.(value);
        else if (area === "error") options.onError?.(errorFrom(value));
      };
      active.set(requestId, (message) => {
        try {
          switch (message.type) {
            case "collect-engine":
              engine = message.engine;
              if (engine !== "plugin") {
                clearInterval(timer);
                active.delete(requestId);
                done = true;
                collectAreaMetadata(body, options).then(resolve, reject);
              }
              return;
            case "collect-checkpoint":
              void answerCheckpoint(message, checkpoint);
              return;
            case "collect-progress":
              if (message.value && typeof message.value.area === "string") progress(message.value);
              return;
            case "collect-records":
              for (const record of message.records ?? []) {
                const { provider, ...item } = record;
                records.push(item);
              }
              return;
            case "collect-result": {
              const result = {};
              for (const [name, value] of Object.entries(message.result ?? {})) {
                if (name === "successResults") result[name] = records;
                else if (name === "sampleResults" && value === null) result[name] = sampleResultsFromObservations(observations);
                else result[name] = value;
              }
              end(resolve, message.result ? result : null);
              return;
            }
            case "collect-error":
              if (cancelSent || options.signal?.aborted) end(resolve, null);
              else end(reject, errorFrom(message.error));
              return;
            default:
          }
        } catch (error) {
          fail(error);
        }
      });
      const collector = Object.fromEntries(COLLECTOR_OPTIONS.filter((name) => options[name] !== undefined).map((name) => [name, options[name]]));
      send({ type: "collect-start", requestId, request: body, collector, network: areaRequestNetwork(body) });
    });
  }

  /** Handles a controller message; returns false for messages that are not about collection. */
  function receive(message) {
    if (typeof message?.type !== "string" || !message.type.startsWith("collect-")) return false;
    const handler = active.get(message.requestId);
    if (handler) handler(message);
    // A checkpoint call for a collection that already ended still gets an answer, so the plugin is not left waiting.
    else if (message.type === "collect-checkpoint") void answerCheckpoint(message, null);
    return true;
  }

  return { collect, receive };
}
