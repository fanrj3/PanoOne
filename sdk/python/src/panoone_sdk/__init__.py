"""panoone-sdk: the Python SDK for PanoOne plugins.

It implements the plugin side of the PanoOne Plugin Protocol (PPP, design
§7.6): JSON-RPC 2.0 with one message per line on stdin and stdout.

    from panoone_sdk import PluginError, run_plugin

    async def discover(params, ctx):
        for page in pages(params["region"], (params.get("resume") or {}).get("cursor")):
            await ctx.emit_records(page.records, cursor=page.next)
            ctx.progress({"stage": "discover", "done": page.done, "unit": "records"})
        return {"summary": {"records": total, "completeness": "complete"}}

    run_plugin(methods={"source.discover": discover})

Handlers are ``async def handler(params, ctx)``. Cancellation (``$/cancelRequest``)
cancels the handler's task, so ``asyncio.CancelledError`` is raised at its next
``await``. Run blocking work with ``asyncio.to_thread``.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import threading
from typing import Any, Awaitable, Callable, Mapping

from ._http import EgressResponse, category_for_status, egress_fetch, retry_after_ms

__all__ = ["CATEGORIES", "LIMITS", "PROTOCOL_VERSION", "EgressResponse", "KernelError", "PluginError", "category_for_status",
           "egress_fetch", "retry_after_ms", "run_plugin"]

PROTOCOL_VERSION = "1.0"
LIMITS = {"records_per_batch": 1000, "max_message_bytes": 8 * 1024 * 1024, "max_unacknowledged_batches": 4}
CATEGORIES = frozenset({
    "network", "timeout", "proxy", "auth", "forbidden", "rate_limited", "not_found", "expired",
    "invalid_data", "storage", "plugin_error", "plugin_disabled", "cancelled", "unsupported",
})

_METHOD_NOT_FOUND = -32601
_INTERNAL_ERROR = -32603
_REQUEST_CANCELLED = -32800
_PLUGIN_ERROR = -32000
_BATCH_ROOM = LIMITS["max_message_bytes"] - 1024


class PluginError(Exception):
    """An error with a failure category from the kernel's taxonomy (design §8.6)."""

    def __init__(self, category: str, message: str, *, code: str | None = None, retryable: bool | None = None,
                 retry_after_ms: int | None = None, message_key: str | None = None, args: Mapping[str, Any] | None = None):
        super().__init__(message)
        self.category = category if category in CATEGORIES else "plugin_error"
        details = {"code": code, "retryable": retryable, "retryAfterMs": retry_after_ms, "messageKey": message_key, "args": args}
        self.details = {key: value for key, value in details.items() if value is not None}


class KernelError(Exception):
    """An error the kernel returned to a plugin → kernel request."""

    def __init__(self, error: Mapping[str, Any] | None):
        error = error or {}
        super().__init__(error.get("message", "kernel request failed"))
        self.code = error.get("code")
        self.data = error.get("data") or {}
        self.category = self.data.get("category", "plugin_error")


def _dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _wire_error(error: BaseException) -> dict:
    if isinstance(error, PluginError):
        return {"code": _PLUGIN_ERROR, "message": str(error), "data": {"category": error.category, **error.details}}
    if isinstance(error, asyncio.CancelledError):
        return {"code": _REQUEST_CANCELLED, "message": "cancelled", "data": {"category": "cancelled"}}
    return {"code": _INTERNAL_ERROR, "message": str(error) or type(error).__name__, "data": {"category": "plugin_error"}}


class _Stream:
    """Batch numbering and acknowledgements of one streaming call."""

    def __init__(self, cursor: Any):
        self.next_batch = 1
        self.unacked: set[int] = set()
        self.changed = asyncio.Event()
        self.cursor = cursor


class Context:
    """What a handler gets besides its params."""

    def __init__(self, runtime: "_Runtime", request_id: Any, task_id: str | None, egress_token: str | None = None):
        self._runtime = runtime
        self.id = request_id
        self.task_id = task_id
        self.plugin = runtime.plugin
        self._egress_token = egress_token

    def progress(self, value: Mapping[str, Any]) -> None:
        """Sends ``$/progress`` with ``{stage, done, total?, unit, message?}``."""
        self._runtime.notify("$/progress", {"token": self.id, "value": value})

    async def emit_records(self, records: list[Mapping[str, Any]], *, cursor: str | None = None) -> None:
        """Streams records within the protocol limits, waiting while four batches are unacknowledged.

        Only the last batch carries the new cursor; earlier ones carry the previous
        cursor, so a resume repeats records instead of skipping them.
        """
        await self._runtime.emit_records(self.task_id, records, cursor)

    def log(self, level: str, event: str, message: str | None = None, fields: Mapping[str, Any] | None = None) -> None:
        params: dict[str, Any] = {"level": level, "event": event}
        if message:
            params["message"] = message
        if fields:
            params["fields"] = dict(fields)
        if self.task_id:
            params["taskId"] = self.task_id
        self._runtime.notify("kernel.log", params)

    async def request(self, method: str, params: Any = None) -> Any:
        """Calls a kernel method, such as ``kernel.storage.path``."""
        return await self._runtime.request(method, params)

    async def fetch(self, url: str, **options: Any) -> EgressResponse:
        """``egress_fetch`` in a worker thread, so the event loop keeps running."""
        return await asyncio.to_thread(egress_fetch, url, _egress_token=self._egress_token, **options)


class _Runtime:
    def __init__(self, methods, contributions, capabilities, on_initialize, on_shutdown, protocol_out):
        self.methods = dict(methods or {})
        self.contributions = contributions
        self.capabilities = capabilities
        self.on_initialize = on_initialize
        self.on_shutdown = on_shutdown
        self.out = protocol_out
        self.write_lock = threading.Lock()
        self.plugin: dict[str, Any] = {}
        self.incoming: dict[Any, asyncio.Task] = {}
        self.outgoing: dict[int, asyncio.Future] = {}
        self.streams: dict[str, _Stream] = {}
        self.next_id = 1
        self.finished = False
        self.loop: asyncio.AbstractEventLoop | None = None
        self.done: asyncio.Future | None = None

    # Output ---------------------------------------------------------------
    def write_text(self, text: str) -> None:
        if self.finished:
            return
        data = (text + "\n").encode("utf-8")
        with self.write_lock:
            self.out.write(data)
            self.out.flush()

    def send(self, message: Mapping[str, Any]) -> None:
        self.write_text(_dumps(message))

    def notify(self, method: str, params: Any) -> None:
        self.send({"jsonrpc": "2.0", "method": method, "params": params})

    async def request(self, method: str, params: Any) -> Any:
        request_id = self.next_id
        self.next_id += 1
        future = asyncio.get_running_loop().create_future()
        self.outgoing[request_id] = future
        self.send({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
        return await future

    # Records --------------------------------------------------------------
    async def _wait(self, stream: _Stream, condition: Callable[[], bool]) -> None:
        while not condition():
            if self.finished:
                raise PluginError("plugin_error", "the kernel connection closed")
            stream.changed.clear()
            await stream.changed.wait()

    async def emit_records(self, task_id: str | None, records, cursor: str | None) -> None:
        if not task_id:
            raise PluginError("invalid_data", "emit_records needs the call's taskId")
        stream = self.streams.setdefault(task_id, _Stream(None))
        batches: list[list[str]] = []
        current: list[str] = []
        size = 0
        for record in records:
            text = _dumps(record)
            length = len(text.encode("utf-8")) + 1
            if length > _BATCH_ROOM:
                raise PluginError("invalid_data", "a record is larger than the protocol limit", code="record_too_large")
            if current and (len(current) >= LIMITS["records_per_batch"] or size + length > _BATCH_ROOM):
                batches.append(current)
                current, size = [], 0
            current.append(text)
            size += length
        if current or not batches:
            batches.append(current)
        task_json = _dumps(task_id)
        for index, batch_records in enumerate(batches):
            await self._wait(stream, lambda: len(stream.unacked) < LIMITS["max_unacknowledged_batches"])
            batch = stream.next_batch
            stream.next_batch += 1
            stream.unacked.add(batch)
            last = index == len(batches) - 1
            batch_cursor = cursor if last else stream.cursor
            # Records are serialized once; the message is assembled around them.
            self.write_text(
                '{"jsonrpc":"2.0","method":"records.emit","params":{"taskId":' + task_json
                + ',"batch":' + str(batch) + ',"records":[' + ",".join(batch_records) + '],"cursor":' + _dumps(batch_cursor) + "}}"
            )
            if last:
                stream.cursor = cursor

    async def flush_records(self, task_id: str) -> None:
        stream = self.streams.get(task_id)
        if stream:
            await self._wait(stream, lambda: not stream.unacked)

    # Incoming -------------------------------------------------------------
    async def handle_request(self, message: Mapping[str, Any]) -> None:
        request_id, method, params = message.get("id"), message.get("method"), message.get("params")
        if method == "initialize":
            params = params or {}
            self.plugin.update({
                "config": params.get("config") or {},
                "paths": params.get("paths") or {},
                "permissions": params.get("permissions") or {},
                "locale": params.get("locale") or "en",
                "kernel_version": params.get("kernelVersion") or "",
            })
            extra = {}
            if self.on_initialize:
                extra = await _maybe_await(self.on_initialize(self.plugin)) or {}
            result: dict[str, Any] = {"protocolVersion": PROTOCOL_VERSION}
            contributions = extra.get("contributions", self.contributions)
            capabilities = extra.get("capabilities", self.capabilities)
            if contributions:
                result["contributions"] = contributions
            result["capabilities"] = {**(capabilities or {}), "scopedEgress": True}
            self.send({"jsonrpc": "2.0", "id": request_id, "result": result})
            return
        if method == "shutdown":
            if self.on_shutdown:
                await _maybe_await(self.on_shutdown())
            self.send({"jsonrpc": "2.0", "id": request_id, "result": None})
            return
        handler = self.methods.get(method)
        if handler is None:
            self.send({"jsonrpc": "2.0", "id": request_id, "error": {
                "code": _METHOD_NOT_FOUND, "message": f"this plugin does not offer {method}", "data": {"category": "unsupported"}}})
            return
        task_id = params.get("taskId") if isinstance(params, dict) else None
        if task_id:
            self.streams[task_id] = _Stream((params.get("resume") or {}).get("cursor"))
        ctx = Context(self, request_id, task_id, message.get("egressToken"))
        try:
            result = await _maybe_await(handler(params, ctx))
            if task_id:
                await self.flush_records(task_id)
            self.send({"jsonrpc": "2.0", "id": request_id, "result": result})
        except asyncio.CancelledError as error:
            self.send({"jsonrpc": "2.0", "id": request_id, "error": _wire_error(error)})
        except Exception as error:  # noqa: BLE001 - every failure goes back to the kernel
            self.send({"jsonrpc": "2.0", "id": request_id, "error": _wire_error(error)})
        finally:
            self.incoming.pop(request_id, None)
            if task_id:
                self.streams.pop(task_id, None)

    def handle_line(self, line: bytes) -> None:
        try:
            message = json.loads(line)
        except ValueError:
            sys.stderr.write(f"ignored a line that is not JSON: {line[:200]!r}\n")
            return
        method = message.get("method")
        if isinstance(method, str) and "id" in message:
            self.incoming[message["id"]] = asyncio.ensure_future(self.handle_request(message))
            return
        if isinstance(method, str):
            params = message.get("params") or {}
            if method == "$/cancelRequest":
                task = self.incoming.get(params.get("id"))
                if task:
                    # One loop step later: a task cancelled before it starts never
                    # enters its try block, and its request would go unanswered.
                    self.loop.call_soon(task.cancel)
            elif method == "records.ack":
                stream = self.streams.get(params.get("taskId"))
                if stream:
                    stream.unacked.discard(params.get("batch"))
                    stream.changed.set()
            elif method == "exit":
                self.finish()
            return
        future = self.outgoing.pop(message.get("id"), None)
        if future and not future.done():
            if "error" in message:
                future.set_exception(KernelError(message["error"]))
            else:
                future.set_result(message.get("result"))

    def finish(self) -> None:
        if self.finished:
            return
        self.finished = True
        for task in list(self.incoming.values()):
            task.cancel()
        for stream in self.streams.values():
            stream.changed.set()
        for future in self.outgoing.values():
            if not future.done():
                future.set_exception(KernelError({"message": "the kernel connection closed"}))
        if self.done and not self.done.done():
            self.done.set_result(0)


async def _maybe_await(value: Any) -> Any:
    if asyncio.iscoroutine(value) or isinstance(value, asyncio.Future):
        return await value
    return value


def _reader(runtime: _Runtime, stream) -> None:
    loop = runtime.loop
    try:
        for line in _lines(stream):
            if line.strip():
                loop.call_soon_threadsafe(runtime.handle_line, line)
    finally:
        loop.call_soon_threadsafe(runtime.finish)


def _lines(stream):
    """Lines from a stream, or from fd 0 with os.read when stream is None.

    Reading the file descriptor directly holds no buffer lock, so the
    interpreter can always shut down while this thread waits for input.
    """
    if stream is not None:
        yield from stream
        return
    pending = b""
    while True:
        chunk = os.read(0, 1 << 16)
        if not chunk:
            if pending:
                yield pending
            return
        pending += chunk
        *complete, pending = pending.split(b"\n")
        yield from complete


def _protect_stdout():
    """Keeps the protocol on a private copy of fd 1 and points fd 1 at stderr.

    print(), sys.stdout and writes by C extensions to fd 1 then reach stderr,
    which the kernel keeps in the plugin log.
    """
    sys.stdout.flush()
    protocol = os.fdopen(os.dup(1), "wb", buffering=0)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return protocol


def run_plugin(*, methods: Mapping[str, Callable[..., Awaitable[Any] | Any]], contributions: Mapping[str, Any] | None = None,
               capabilities: Mapping[str, Any] | None = None, on_initialize: Callable | None = None,
               on_shutdown: Callable | None = None, input_stream=None, output_stream=None) -> int:
    """Runs the plugin until the kernel sends ``exit`` or closes stdin. Returns the exit code."""
    stdio = input_stream is None and output_stream is None
    protocol_out = output_stream if output_stream is not None else _protect_stdout()
    runtime = _Runtime(methods, contributions, capabilities, on_initialize, on_shutdown, protocol_out)
    source = input_stream

    async def main() -> int:
        runtime.loop = asyncio.get_running_loop()
        runtime.done = runtime.loop.create_future()
        threading.Thread(target=_reader, args=(runtime, source), name="ppp-reader", daemon=True).start()
        return await runtime.done

    code = asyncio.run(main())
    if stdio:
        # The kernel asked the plugin to exit (or closed stdin): leave now,
        # without waiting on threads that are still reading or fetching.
        for stream in (protocol_out, sys.stderr):
            try:
                stream.flush()
            except (OSError, ValueError):
                pass
        os._exit(code)
    return code
