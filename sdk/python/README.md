# panoone-sdk (Python)

The Python SDK for PanoOne plugins. It implements the plugin side of the
PanoOne Plugin Protocol (PPP): JSON-RPC 2.0 with one message per line on stdin
and stdout ([design §7.6](../../docs/architecture/all-in-plugin.md#76-panoone-plugin-protocol-ppp),
[`schemas/ppp-1.json`](../../schemas/ppp-1.json)). It needs Python 3.12 or
later and only the standard library.

Status: M1 draft. The API changes freely until plugin API 1.0 (M6). It mirrors
[`@panoone/sdk`](../node/README.md) for Node.js.

```python
from panoone_sdk import PluginError, run_plugin

async def discover(params, ctx):
    for page in pages(params["region"], (params.get("resume") or {}).get("cursor")):
        await ctx.emit_records(page.records, cursor=page.next)
        ctx.progress({"stage": "discover", "done": page.done, "unit": "records"})
    return {"summary": {"records": total, "completeness": "complete"}}

run_plugin(methods={"source.discover": discover})
```

## What the SDK does for a plugin

- **The protocol channel.** The protocol moves to a private copy of file
  descriptor 1, and descriptor 1 then points at stderr. `print`,
  `sys.stdout` and writes by C extensions all reach stderr, which the kernel
  keeps in the plugin's log.
- **Lifecycle.** It answers `initialize` with the protocol version and optional
  `contributions` and `capabilities` (or what `on_initialize(plugin)` returns),
  and runs `on_shutdown` on `shutdown`. The process exits on `exit` or when the
  kernel closes stdin, without waiting for threads that are still working.
- **Handlers.** Each method is `async def handler(params, ctx)`; a plain
  function works too. Handlers run on one asyncio event loop, so run blocking
  work with `asyncio.to_thread`.
  - `$/cancelRequest` cancels the handler's task: `asyncio.CancelledError` is
    raised at its next `await`. A plugin must stop within 2 s; after that the
    kernel fails the call without waiting.
  - `ctx.progress(value)` sends `$/progress` with `{stage, done, total?, unit, message?}`.
  - `await ctx.emit_records(records, cursor=...)` streams records for
    `source.discover` and `source.import`. It splits them into batches of at
    most 1,000 records and 8 MiB, and waits while four batches are
    unacknowledged. Only the last batch of a call carries the new cursor: a
    resume after an earlier batch repeats records instead of skipping them. A
    handler's result is sent after every batch is acknowledged.
  - `ctx.log(level, event, message=None, fields=None)` sends `kernel.log`.
  - `await ctx.request(method, params)` calls a kernel method such as
    `kernel.storage.path`, and raises `KernelError` (with `.category`) when the
    kernel refuses.
  - `await ctx.fetch(url, ...)` is `egress_fetch` in a worker thread.
  - `ctx.plugin` holds the configuration, scoped paths, permissions, locale and
    kernel version from `initialize`.
- **HTTP.** `egress_fetch(url, method="GET", headers=None, body=None, inject=None)`
  sends a request through the kernel's egress gateway and returns an
  `EgressResponse` (`status`, `headers` with lowercase names, `body`, `text()`,
  `json()`). The rules are the Node.js SDK's: an https target on a host in
  `permissions.network.hosts`, and `inject` templates such as
  `{"Authorization": "OAuth {{accessToken}}"}` for credentials listed in
  `permissions.secrets.inject`. Refusals and network failures raise
  `PluginError` with their category; HTTP errors from the target are returned.
  `response.raise_for_status()` turns one into a `PluginError` with the Node.js
  SDK's mapping, and `category_for_status` and `retry_after_ms` are exported.
  Cancelling the call does not abort a request that is already in flight.
- **Errors.** Raise `PluginError(category, message, code=..., retryable=..., retry_after_ms=..., message_key=..., args=...)`.
  The category comes from the failure taxonomy. Other exceptions are reported
  as `plugin_error`, and cancellation as `cancelled`.

The kernel's tests (`service-runtime/plugins/python-sdk.test.js`) run
`scripts/fixtures/plugins/fake-source-py` through this SDK, validate every
message against `schemas/ppp-1.json`, and check that its records are identical
to the Node.js fake-source's.
