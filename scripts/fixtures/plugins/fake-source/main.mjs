// fake-source: the synthetic source plugin of the kernel contract tests
// (design §20.3). Its records are deterministic, and settings switch on
// failures, slowness and crashes:
//
//   source.discover settings:
//     count       records to emit (default 10)
//     batchSize   records per emitRecords call (default 1000)
//     delayMs     wait after each emitRecords call (default 0)
//     failAt      throw a retryable `network` error once this many records are out
//     crashAt     exit the process once this many records are out
//     ignoreCancel  keep going after $/cancelRequest
//
// A resume cursor is the number of records already emitted.
import { setTimeout as sleep } from "node:timers/promises";

import { egressFetch, PluginError, runPlugin, throwForStatus } from "../../../../sdk/node/src/index.mjs";

import { fakeRecord } from "./records.mjs";

const cancelled = () => new PluginError("cancelled", "cancelled");

// One image per record from the fake CDN (design §8.3.1).
const PLAN = {
  planVersion: 1,
  asset: { kind: "image" },
  stages: [],
  fetch: { strategy: "single", url: "https://images.cdn.fake.test/{record.id}.jpg" },
  output: { template: "settings.namingTemplate" },
};

runPlugin({
  capabilities: { fake: true },
  // Registered when the plugin starts, to test runtime registration (design §7.4).
  contributions: {
    tools: [{ name: "fake.runtime", description: "Registered by fake-source at start.", inputSchema: { type: "object" } }],
  },
  methods: {
    async "source.discover"(params, ctx) {
      const settings = { count: 10, batchSize: 1000, delayMs: 0, ...params.settings };
      const start = Number(params.resume?.cursor ?? 0) || 0;
      const watch = settings.ignoreCancel ? undefined : ctx.signal;
      ctx.progress({ stage: "discover", done: start, total: settings.count, unit: "records" });
      for (let next = start; next < settings.count;) {
        if (watch?.aborted) throw cancelled();
        if (settings.crashAt !== undefined && next >= settings.crashAt) process.exit(3);
        if (settings.failAt !== undefined && next >= settings.failAt) {
          throw new PluginError("network", "fake-source failed on purpose", { code: "fake_failure", retryable: true, retryAfterMs: 10 });
        }
        const end = Math.min(settings.count, next + settings.batchSize);
        const records = [];
        for (let index = next; index < end; index += 1) records.push(fakeRecord(index, params.region));
        await ctx.emitRecords(records, { cursor: String(end) });
        next = end;
        ctx.progress({ stage: "discover", done: next, total: settings.count, unit: "records" });
        if (settings.delayMs) {
          try {
            await sleep(settings.delayMs, undefined, watch ? { signal: watch } : undefined);
          } catch {
            throw cancelled();
          }
        }
      }
      return { summary: { records: settings.count - start, completeness: "complete" } };
    },

    async "source.parseIds"(params) {
      const ids = [];
      const invalid = [];
      String(params.text ?? "").split(/\r?\n/).forEach((line, index) => {
        const value = line.trim();
        if (!value) return;
        if (/^fake-\d{6}$/.test(value)) ids.push(value);
        else invalid.push({ line: index + 1, source: value, reason: "not a fake-source ID" });
      });
      return { ids, invalid };
    },

    async "source.lookup"(params) {
      const records = [];
      const missing = [];
      for (const id of params.ids ?? []) {
        const match = /^fake-(\d{6})$/.exec(id);
        if (match) records.push(fakeRecord(Number(match[1]), null));
        else missing.push({ id, reason: "not_found" });
      }
      return { records, missing };
    },

    async "source.resolve"() {
      return { templates: [PLAN] };
    },

    async "source.checkCredential"(params) {
      if (params.credentialId !== "apiKey") throw new PluginError("invalid_data", `fake-source has no credential ${params.credentialId}`, { code: "unknown_credential" });
      return { status: "unknown", message: "fake-source does not check keys" };
    },

    async "postprocess.run"(params) {
      if (params.postprocessor !== "fake-post") throw new PluginError("invalid_data", `fake-source has no post-processor ${params.postprocessor}`, { code: "unknown_postprocessor" });
      return { files: params.files };
    },

    async "tool.call"(params) {
      if (params.name === "fake.echo" || params.name === "fake.runtime") {
        return { content: [{ type: "text", text: JSON.stringify(params.arguments) }], structuredContent: params.arguments };
      }
      if (params.name === "fake.search") {
        const records = Array.from({ length: 3 }, (_, index) => fakeRecord(index, params.arguments.region));
        return { content: [{ type: "text", text: `${records.length} fake records` }], structuredContent: { records } };
      }
      throw new PluginError("unsupported", `fake-source has no tool ${params.name}`, { code: "unknown_tool" });
    },

    async "command.run"(params, ctx) {
      const args = params.arguments ?? {};
      switch (params.id) {
        case "fake.env":
          return { env: { ...process.env }, cwd: process.cwd(), plugin: ctx.plugin };
        case "fake.sleep":
          try {
            await sleep(args.ms ?? 60_000, undefined, args.ignoreCancel ? undefined : { signal: ctx.signal });
          } catch {
            throw cancelled();
          }
          return { slept: args.ms };
        case "fake.crash":
          process.exit(args.code ?? 3);
          break;
        case "fake.stdout":
          // Stray writes must not reach the protocol stream.
          console.log("console.log from fake-source");
          process.stdout.write("stdout.write from fake-source\n");
          return { wrote: true };
        case "fake.kernel":
          return { result: await ctx.request(args.method, args.params ?? null).catch((error) => ({ error: { category: error.category, message: error.message } })) };
        case "fake.fetch": {
          // Through the egress gateway; args.inject is { header: template }.
          // With args.check, an error status throws (error-code mapping).
          const response = await (args.direct ? egressFetch(args.url, { inject: args.inject }) : ctx.fetch(args.url, { inject: args.inject }));
          if (args.check) throwForStatus(response);
          return { status: response.status, body: await response.text() };
        }
        case "fake.log":
          ctx.log("info", "fake.event", "hello from fake-source", { answer: 42 });
          return { logged: true };
        default:
          throw new PluginError("unsupported", `fake-source has no command ${params.id}`, { code: "unknown_command" });
      }
    },
  },
});
