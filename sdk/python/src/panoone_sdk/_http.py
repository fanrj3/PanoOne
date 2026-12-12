"""HTTP through the kernel's egress gateway (design §7.7), with the standard library only."""

from __future__ import annotations

import json
import os
import threading
import time
from dataclasses import dataclass, field
from email.utils import parsedate_to_datetime
from http.client import HTTPConnection, HTTPException
from typing import Any, Mapping
from urllib.parse import urlsplit

_local = threading.local()


@dataclass
class EgressResponse:
    """The target's response: status, headers (lowercase names) and body."""

    status: int
    headers: dict[str, str] = field(default_factory=dict)
    body: bytes = b""

    def text(self, encoding: str = "utf-8") -> str:
        return self.body.decode(encoding)

    def json(self) -> Any:
        return json.loads(self.body)

    def raise_for_status(self, *, code: str | None = None, message: str | None = None) -> "EgressResponse":
        """Raises PluginError for an error status, as ``throwForStatus`` does in the Node.js SDK."""
        from . import PluginError  # noqa: PLC0415 - avoids an import cycle

        category = category_for_status(self.status)
        if category is None:
            return self
        raise PluginError(category, message or f"the server answered {self.status}", code=code or f"http_{self.status}",
                          retryable=self.status in (408, 429) or self.status >= 500,
                          retry_after_ms=retry_after_ms(self.headers.get("retry-after")))


def category_for_status(status: int) -> str | None:
    """The failure category for a target's HTTP status, or None below 400 (see the Node.js SDK)."""
    if status < 400:
        return None
    if status == 401:
        return "auth"
    if status == 403:
        return "forbidden"
    if status in (404, 410):
        return "not_found"
    if status == 408:
        return "timeout"
    if status == 429:
        return "rate_limited"
    return "network" if status >= 500 else "invalid_data"


def retry_after_ms(value: str | None, now: float | None = None) -> int | None:
    """Milliseconds to wait for a ``Retry-After`` value (seconds or an HTTP date), or None."""
    if not value:
        return None
    try:
        return max(0, round(float(value) * 1000))
    except ValueError:
        pass
    try:
        when = parsedate_to_datetime(value).timestamp()
    except (TypeError, ValueError):
        return None
    return max(0, round((when - (time.time() if now is None else now)) * 1000))


_next_gateway = iter(range(1 << 62))


def _gateway_for_thread() -> str | None:
    # The gateway runs several threads; each plugin thread keeps to one of their URLs, taken in turn.
    gateways = [url for url in (os.environ.get("PANOONE_EGRESS_URLS") or os.environ.get("PANOONE_EGRESS_URL") or "").split(",") if url]
    if not gateways:
        return None
    if getattr(_local, "gateways", None) != gateways:
        _local.gateways = gateways
        _local.gateway_index = next(_next_gateway) % len(gateways)
    return gateways[_local.gateway_index]


def _connection(gateway: str, timeout: float) -> HTTPConnection:
    # One keep-alive connection per thread; the gateway keeps idle connections longer than this client does.
    connection = getattr(_local, "connection", None)
    if connection is None or getattr(_local, "gateway", None) != gateway:
        parts = urlsplit(gateway)
        connection = HTTPConnection(parts.hostname, parts.port, timeout=timeout)
        _local.connection = connection
        _local.gateway = gateway
    connection.timeout = timeout
    if connection.sock is not None:
        connection.sock.settimeout(timeout)
    return connection


def egress_fetch(url: str, *, method: str = "GET", headers: Mapping[str, str] | None = None, body: bytes | str | None = None,
                 inject: Mapping[str, str] | None = None, inject_query: Mapping[str, str] | None = None,
                 timeout: float = 120, _egress_token: str | None = None) -> EgressResponse:
    """Sends a request through the egress gateway and returns the target's response.

    ``inject`` maps header names to templates with ``{{credentialId}}``
    placeholders, which the gateway fills from ``permissions.secrets.inject``;
    ``inject_query`` does the same for query parameters.
    Gateway refusals and network failures raise PluginError with their category;
    HTTP errors from the target are returned.
    """
    from . import PluginError  # noqa: PLC0415 - avoids an import cycle

    gateway = _gateway_for_thread()
    token = _egress_token or os.environ.get("PANOONE_EGRESS_TOKEN")
    if not gateway or not token:
        raise PluginError("unsupported", 'this plugin has no egress gateway; it needs permissions.network.mode "gateway"', code="no_gateway")
    sent = {str(name): str(value) for name, value in (headers or {}).items()}
    sent["X-PanoOne-Target"] = str(url)
    sent["X-PanoOne-Token"] = token
    if isinstance(body, str):
        body = body.encode("utf-8")
    connection = _connection(gateway, timeout)
    for attempt in (1, 2):
        try:
            connection.putrequest(method, "/", skip_accept_encoding=True)
            for name, value in sent.items():
                connection.putheader(name, value)
            for name, template in (inject or {}).items():
                connection.putheader("X-PanoOne-Inject", f"{name}={template}")
            for name, template in (inject_query or {}).items():
                connection.putheader("X-PanoOne-Inject-Query", f"{name}={template}")
            if body is not None:
                connection.putheader("Content-Length", str(len(body)))
            connection.endheaders(body)
            response = connection.getresponse()
            data = response.read()
            break
        except TimeoutError as error:
            connection.close()
            raise PluginError("timeout", "the egress request timed out", code="gateway_timeout", retryable=True) from error
        except (ConnectionError, HTTPException, OSError) as error:
            connection.close()
            if attempt == 2:
                raise PluginError("network", f"the egress gateway is unreachable: {error}", code="gateway_unreachable", retryable=True) from error
    result = EgressResponse(response.status, {name.lower(): value for name, value in response.getheaders()}, data)
    category = result.headers.get("x-panoone-error")
    if category:
        try:
            error = result.json().get("error", {})
        except ValueError:
            error = {}
        raise PluginError(category, error.get("message") or f"the egress gateway answered {result.status}", code=error.get("code"),
                          retryable=category in ("network", "timeout", "proxy"))
    return result
