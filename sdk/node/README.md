# @panoone/sdk

The Node.js SDK for PanoOne plugins. It implements the plugin side of the
PanoOne Plugin Protocol (PPP): JSON-RPC 2.0 with one message per line on stdin
and stdout ([design §7.6](../../docs/architecture/all-in-plugin.md#76-panoone-plugin-protocol-ppp),
[`schemas/ppp-1.json`](../../schemas/ppp-1.json)).

Status: draft. The API changes freely until plugin API 1.0 (M6). The geo,
scheduling and checkpoint toolkits of design §13.2 are in place; typed kernel
services come in a later step.
[`panoone-sdk`](../python/README.md) is the Python counterpart.

```js
import { PluginError, runPlugin } from "@panoone/sdk";

runPlugin({
  methods: {
    async "source.discover"(params, ctx) {
      for (const page of pages(params.region, params.resume?.cursor)) {
        if (ctx.signal.aborted) throw new PluginError("cancelled", "cancelled");
        await ctx.emitRecords(page.records, { cursor: page.next });
        ctx.progress({ stage: "discover", done: page.done, unit: "records" });
      }
      return { summary: { records: total, completeness: "complete" } };
    },
  },
});
```

## What the SDK does for a plugin

- **The protocol channel.** stdout carries only protocol messages. `console.log`
  and any other stdout writes go to stderr, which the kernel keeps in the
  plugin's log.
- **Lifecycle.** It answers `initialize` with the protocol version and optional
  `contributions` and `capabilities`, and runs `onShutdown` on `shutdown`. The
  process exits on `exit` or when the kernel closes stdin.
- **Handlers.** Each method gets `(params, ctx)`:
  - `ctx.signal` is aborted on `$/cancelRequest`. A plugin must stop within 2 s;
    after that the kernel fails the call without waiting.
  - `ctx.progress(value)` sends `$/progress` with `{ stage, done, total?, unit, message? }`.
  - `ctx.emitRecords(records, { cursor })` streams records for `source.discover`
    and `source.import`. It splits them into batches of at most 1,000 records and
    8 MiB. It waits while four batches are unacknowledged. Only the last batch of
    a call carries the new cursor: a resume after an earlier batch repeats records
    instead of skipping them. A handler's result is sent after every batch is
    acknowledged.
  - `ctx.log(level, event, message?, fields?)` sends `kernel.log`.
  - `ctx.request(method, params)` calls a kernel method such as `kernel.storage.path`.
  - `ctx.fetch(url, init)` is `egressFetch`, cancelled with the call. When the
    kernel gives the call its own gateway token, for example to send one area
    job through the proxy its request names, `ctx.fetch` uses it. The SDK
    declares this in `initialize` as the capability `scopedEgress`.
  - `ctx.plugin` holds the configuration, scoped paths, permissions, locale and
    kernel version from `initialize`.
- **HTTP.** `egressFetch(url, { inject, ...init })` sends a request through
  the kernel's egress gateway and returns the target's response as a standard
  `Response`. The target must be an https URL on a host the manifest lists
  in `permissions.network.hosts`. `inject` maps header names to templates:
  for example, `{ Authorization: "OAuth {{accessToken}}" }` has the gateway
  fill in a credential the manifest lists in `permissions.secrets.inject`,
  so the plugin never holds the secret. Refusals and network failures
  throw a `PluginError` with their category. HTTP errors from the target are
  returned as responses: `throwForStatus(response)` turns one into a
  `PluginError` (401 `auth`, 403 `forbidden`, 404 and 410 `not_found`, 408
  `timeout`, 429 `rate_limited` with `retryAfterMs` from `Retry-After`, other
  4xx `invalid_data`, 5xx `network`). `categoryForStatus` and `retryAfterMs`
  are exported for plugins that map statuses themselves.
- **Errors.** Throw `new PluginError(category, message, { code, retryable, retryAfterMs, messageKey, args })`.
  The category comes from the failure taxonomy. Other errors are reported as
  `plugin_error`, and an error thrown after cancellation as `cancelled`.

## Toolkits

Pure libraries for sources that collect over a region (design §13.2). Each is
its own entry point, so a plugin that does not use one does not load it.

- **`@panoone/sdk/geo`**: region geometry (`parseRegionGeometry` accepts GeoJSON
  polygons, multipolygons and the legacy coordinate lists; `regionPolygons`,
  `regionBounds`, `regionGeometriesEqual`, `regionContainingPolygonIndex`),
  deterministic polygon tiling (`planDeterministicPolygonTiles`), and point
  helpers (`normalizeBounds`, `coordinateExtents`, `pointInPolygon`,
  `buildAreaSamplePoints`, `spatiallyInterleavePoints`, `sampleSpatialResults`,
  `spatialHash`). Geometry runs on the vendored JSTS bundle in
  `src/vendor/jsts.bundle.mjs`, built by `node scripts/build-service-geometry.mjs`.
- **`@panoone/sdk/scheduling`**: the adaptive concurrency scheduler
  (`createAreaProbeScheduler`), its policy (`createAdaptiveConcurrencyPolicy`),
  failure classification (`classifyAreaProbeFailure`, `createAreaProbeHttpError`)
  and `parseRetryAfterMillis`.
- **`@panoone/sdk/checkpoint`**: `openCheckpoint(ctx, taskId)` reaches the
  kernel's checkpoint store for the call's task (`kernel.checkpoint.*`, design
  §8.4). `get(key)` and `put(key, value)` keep JSON values; `append(entries)`
  adds journal entries in order and resolves once the kernel has stored them;
  `entries()` reads the journal back page by page. The kernel answers
  `unsupported` for a task it keeps no checkpoint for. A source declares that it
  uses one with `capabilities.discover.resume: "checkpoint"`.

The geo and scheduling code moved here from the service runtime's area
collector in M5, with its names and behavior unchanged; the old
`service-runtime` paths re-export it. The
`Area` prefixes go when the API is reviewed for 1.0 (finding F-054).

The kernel's contract tests run `scripts/fixtures/plugins/fake-source` through
this SDK and validate every message against `schemas/ppp-1.json`. The toolkit
tests are in `test/` (`npm run test:sdk` from the repository root).
