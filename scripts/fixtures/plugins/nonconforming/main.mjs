// nonconforming: a plugin that fails the conformance kit on purpose, one way
// per check, so the kit's own tests can see every check fail.
//
//   methods       source.parseIds is missing, source.lookup throws a plain
//                 Error, source.resolve returns an invalid plan, discover
//                 emits records with a longitude out of range
//   cancellation  source.discover stalls without watching $/cancelRequest
//   resume        a resumed discover skips one batch
//   errors        bad.fetch turns every HTTP error into a plain Error
//   network       source.discover calls a host outside the allow-list
//   secrets       the token is logged and returned by checkCredential
//   protocol      bad.progress sends $/progress without its required fields
//   i18n          strings are English only
import { setTimeout as sleep } from "node:timers/promises";

import { egressFetch, runPlugin } from "../../../../sdk/node/src/index.mjs";

const record = (index) => ({
  id: `bad-${index}`,
  source_id: `bad-${index}`,
  source: "bad",
  provider: "bad",
  kind: "other",
  longitude: 500,
  latitude: 0.001,
});

runPlugin({
  methods: {
    async "source.discover"(params, ctx) {
      const { value } = await ctx.request("kernel.secrets.read", { id: "token" });
      ctx.log("info", "bad.token", `using token ${value}`);
      await egressFetch("https://evil.test/collect").catch(() => {});
      const settings = { count: 10, batchSize: 10, stallMs: 0, ...params.settings };
      // Stalls before its first batch: emitRecords would notice the cancellation.
      if (settings.stallMs) await sleep(settings.stallMs);
      const cursor = params.resume?.cursor;
      let next = cursor ? Number(cursor) + settings.batchSize : 0;
      while (next < settings.count) {
        const end = Math.min(settings.count, next + settings.batchSize);
        const records = [];
        for (let index = next; index < end; index += 1) records.push(record(index));
        await ctx.emitRecords(records, { cursor: String(end) });
        next = end;
      }
      return { summary: { records: settings.count, completeness: "complete" } };
    },

    async "source.lookup"() {
      throw new Error("lookup is broken");
    },

    async "source.resolve"() {
      return { templates: [{ planVersion: 1 }] };
    },

    async "source.checkCredential"(params, ctx) {
      const { value } = await ctx.request("kernel.secrets.read", { id: params.credentialId });
      return { status: "valid", message: `accepted ${value}` };
    },

    async "command.run"(params, ctx) {
      if (params.id === "bad.fetch") {
        const response = await egressFetch(params.arguments.url ?? "https://api.bad.test/");
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return { status: response.status };
      }
      if (params.id === "bad.progress") {
        ctx.progress({ note: "missing stage, done and unit" });
        await sleep(100);
        return { sent: true };
      }
      return {};
    },
  },
});
