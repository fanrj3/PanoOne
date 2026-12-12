// The area job's collection relay (M5): the execution child's kernel collector and
// the controller's plugin relay, wired in one process with a stand-in plugin service.
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";

import { PluginCallError } from "../plugins/ppp-connection.js";
import { sampleResultsFromObservations } from "./gsv-collector.js";
import { areaRequestNetwork, createKernelCollector } from "./plugin-collector.js";
import { createAreaPluginRelay } from "./plugin-collection.js";

/** A plugin service whose area source `area.test` runs `discover(params, options)`. */
function plugins(discover, capabilities = { discover: { resume: "checkpoint" } }) {
  return {
    calls: [],
    async sourceCapabilities(namespace) {
      assert.equal(namespace, "area.test");
      if (capabilities instanceof Error) throw capabilities;
      return capabilities;
    },
    async discover(namespace, params, options) {
      this.calls.push({ namespace, params, network: options.network });
      return discover(params, options);
    },
  };
}

/** The child and the controller, with messages cloned and delivered on a later turn as over IPC. */
const areaSource = (service) => service && { plugins: service, namespace: "area.test" };

function wire({ service }) {
  const log = [];
  let relay = null;
  const collector = createKernelCollector((message) => {
    log.push(message);
    setImmediate(() => relay.handle(structuredClone(message)));
  });
  relay = createAreaPluginRelay({ source: areaSource(service), send: (message) => {
    log.push(message);
    setImmediate(() => collector.receive(structuredClone(message)));
  } });
  return { collector, relay, log };
}

/** The runner's side of a collection: its journal and the callbacks it passes. */
function runner(entries = []) {
  const journal = [...entries];
  const seen = { progress: [], errors: [], plans: [] };
  return {
    journal,
    seen,
    options: {
      concurrency: 8,
      fetchTimeoutMs: 1_000,
      onProgress: (value) => seen.progress.push(value),
      onPlan: (value) => seen.plans.push(value),
      onError: (error) => seen.errors.push(error),
      checkpoint: {
        list: ({ after } = {}) => after ? { entries: [], next: null } : { entries: journal.slice(), next: null },
        append: ({ entries: added }) => { journal.push(...added); },
      },
    },
  };
}

test("an area request's own proxy setting becomes the call's network route", () => {
  assert.equal(areaRequestNetwork({}), null);
  assert.equal(areaRequestNetwork({ options: { outdoorOnly: true } }), null);
  assert.deepEqual(areaRequestNetwork({ options: { proxyUrl: null } }), { mode: "direct" });
  assert.deepEqual(areaRequestNetwork({ options: { proxyUrl: " " } }), { mode: "direct" });
  assert.deepEqual(areaRequestNetwork({ options: { proxyUrl: "http://127.0.0.1:8080" } }), { mode: "manual", url: "http://127.0.0.1:8080" });
});

test("the controller keeps the in-process collector where the plugin cannot take the job", async () => {
  const engine = async (service, request = { options: {} }) => {
    const sent = [];
    const relay = createAreaPluginRelay({ source: areaSource(service), send: (message) => sent.push(message) });
    relay.handle({ type: "collect-start", requestId: "r", request, collector: {}, network: null });
    for (let turn = 0; turn < 5 && !sent.length; turn += 1) await tick();
    return sent.find((message) => message.type === "collect-engine")?.engine;
  };
  const unused = () => assert.fail("the plugin must not run");
  assert.equal(await engine(null), "legacy", "no area source");
  assert.equal(await engine(plugins(unused), { options: { noProxy: "example.test" } }), "legacy", "proxy exceptions");
  assert.equal(await engine(plugins(unused, { discover: { resume: "cursor" } })), "legacy", "a source without checkpoints");
  assert.equal(await engine(plugins(unused, null)), "legacy", "no active GSV source");
  assert.equal(await engine(plugins(unused, new Error("registry unavailable"))), "legacy", "a failing registry");
  assert.equal(await engine(plugins(async () => ({ collection: {} }))), "plugin");
});

test("the plugin collects with the job's journal and the child rebuilds the collector's result", async () => {
  const observation = { unitKind: "sample", sampleId: "s2", location: { lat: 1, lng: 2 }, searchRadiusMeters: 50,
    rootPanoId: "B", matches: [{ panoId: "B", relation: "current" }], requestAttempts: 1 };
  const service = plugins(async (params, { checkpoint, onProgress, onRecords, signal }) => {
    assert.equal(signal.aborted, false);
    const page = await checkpoint.list({});
    assert.deepEqual(page.entries.map((entry) => entry.type), ["result", "probe"]);
    await checkpoint.append({ entries: [{ type: "result", item: { panoId: "B" } }, { type: "probe", key: "s2", observation }] });
    onProgress({ area: "plan", value: { totalUnits: 2 } });
    onProgress({ area: "progress", value: { checked: 2 } });
    onProgress({ area: "error", value: { name: "HttpError", message: "upstream 500", status: 500 } });
    onRecords({ records: [{ panoId: "A", provider: "google" }] });
    onRecords({ records: [{ panoId: "B", provider: "google" }] });
    return { summary: { records: 2 }, collection: {
      successResults: null, errorResults: [], checkedLocations: 2, uniquePanoIds: null, sampleResults: null, errorCount: 0,
    } };
  });
  const { collector } = wire({ service });
  const earlier = { unitKind: "sample", sampleId: "s1", location: { lat: 0, lng: 0 }, searchRadiusMeters: 50, rootPanoId: "A", matches: [], requestAttempts: 2 };
  const side = runner([{ type: "result", item: { panoId: "A" } }, { type: "probe", key: "s1", observation: earlier }]);
  const body = { collectionMode: "sample", options: { proxyUrl: "" } };
  const result = await collector.collect(body, { ...side.options, completedProbeObservations: new Map([["s1", earlier]]) });

  assert.deepEqual(service.calls.map(({ namespace, params, network }) => [namespace, params, network]),
    [["area.test", { request: body, collector: { concurrency: 8, fetchTimeoutMs: 1_000 } }, { mode: "direct" }]]);
  assert.deepEqual(Object.keys(result), ["successResults", "errorResults", "checkedLocations", "uniquePanoIds", "sampleResults", "errorCount"],
    "the result keeps the collector's field order");
  assert.deepEqual(result.successResults, [{ panoId: "A" }, { panoId: "B" }]);
  assert.equal(result.uniquePanoIds, null, "the runner derives the ID list");
  assert.deepEqual(result.sampleResults, sampleResultsFromObservations(new Map([["s1", earlier], ["s2", observation]])));
  assert.equal(result.checkedLocations, 2);
  assert.deepEqual(side.journal.slice(2), [{ type: "result", item: { panoId: "B" } }, { type: "probe", key: "s2", observation }]);
  assert.deepEqual(side.seen.plans, [{ totalUnits: 2 }]);
  assert.deepEqual(side.seen.progress, [{ checked: 2 }]);
  assert.deepEqual(side.seen.errors.map((error) => [error.name, error.message, error.status]), [["HttpError", "upstream 500", 500]]);
});

test("cancelling the job stops the plugin call and ends the collection without a result", async () => {
  let cancel = false;
  let started;
  const running = new Promise((resolve) => { started = resolve; });
  const service = plugins(async (params, { signal }) => {
    started();
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    throw new PluginCallError("cancelled", { category: "cancelled" });
  });
  const { collector, log } = wire({ service });
  const side = runner();
  const collecting = collector.collect({ options: {} }, { ...side.options, shouldCancel: () => cancel });
  await running;
  cancel = true;
  assert.equal(await collecting, null);
  assert.ok(log.some((message) => message.type === "collect-cancel"));
});

test("a journal write the child refuses fails the plugin call and the collection", async () => {
  let appendError = null;
  const service = plugins(async (params, { checkpoint }) => {
    try {
      await checkpoint.append({ entries: [{ type: "result", item: { panoId: "A" } }] });
    } catch (error) {
      appendError = error;
      throw error;
    }
    return { collection: {} };
  });
  const { collector } = wire({ service });
  const side = runner();
  side.options.checkpoint.append = () => { throw new Error("采集插件写入了无效的 journal 记录。"); };
  await assert.rejects(collector.collect({ options: {} }, side.options), (error) => {
    assert.equal(error.category, "storage");
    assert.match(error.message, /journal/);
    return true;
  });
  assert.equal(appendError?.data?.code, "area_journal_failed");
});

test("checkpoint calls still waiting when the plugin call ends are refused", async () => {
  const sent = [];
  let outcome = null;
  const service = plugins(async (params, { checkpoint }) => {
    // The plugin asks for the journal and gives up without waiting.
    checkpoint.list({}).then(() => { outcome = "answered"; }, (error) => { outcome = error.data.category; });
    throw new PluginCallError("source failed", { category: "network", code: "gateway_unreachable" });
  });
  const relay = createAreaPluginRelay({ source: areaSource(service), send: (message) => sent.push(message) });
  relay.handle({ type: "collect-start", requestId: "r", request: { options: {} }, collector: {}, network: null });
  for (let turn = 0; turn < 10 && outcome === null; turn += 1) await tick();
  assert.equal(outcome, "cancelled");
  assert.deepEqual(sent.map((message) => message.type), ["collect-engine", "collect-checkpoint", "collect-error"]);
  assert.deepEqual(sent.at(-1).error, { message: "source failed", category: "network", code: "gateway_unreachable" });
  // A late answer for that call is dropped.
  relay.handle({ type: "collect-checkpoint-reply", requestId: "r", callId: sent[1].callId, ok: true, result: { entries: [], next: null } });
});

test("the child answers a checkpoint call for a collection that already ended", async () => {
  const sent = [];
  const collector = createKernelCollector((message) => sent.push(message));
  assert.equal(collector.receive({ type: "network-check" }), false);
  assert.equal(collector.receive({ type: "collect-checkpoint", requestId: "gone", callId: 4, method: "list", params: {} }), true);
  for (let turn = 0; turn < 5 && !sent.length; turn += 1) await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, "collect-checkpoint-reply");
  assert.equal(sent[0].ok, false);
  assert.equal(sent[0].callId, 4);
});
