import contextlib
import ipaddress
import os
import threading
import time
import uuid
from urllib.parse import urlsplit, urlunsplit

import requests

from runtime_logging import CONTEXT, get_logger, register_secret


_sessions = threading.local()
TEST_FIXTURE_ORIGIN_ENV = "PANOONE_TEST_FIXTURE_ORIGIN"


def _loopback(host):
    host = (host or "").strip("[]")
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def fixture_url(url, origin=None):
    """Test fixtures for the all-in-plugin goldens (M0).

    With PANOONE_TEST_FIXTURE_ORIGIN set to a plain-HTTP loopback origin, a request
    for a non-loopback host goes to <origin>/<host>[:<port>]<path>?<query>. Loopback
    targets (the service, the controller) are never rewritten.
    """
    origin = os.environ.get(TEST_FIXTURE_ORIGIN_ENV, "") if origin is None else origin
    if not origin:
        return url
    base, target = urlsplit(origin), urlsplit(url)
    if base.scheme != "http" or not _loopback(base.hostname) or base.path not in ("", "/") or base.query:
        return url
    if target.scheme not in ("http", "https") or not target.hostname or _loopback(target.hostname):
        return url
    authority = target.hostname + (f":{target.port}" if target.port else "")
    return urlunsplit(("http", base.netloc, f"/{authority}{target.path}", target.query, ""))


def thread_session():
    session = getattr(_sessions, "session", None)
    if session is None:
        session = requests.Session()
        _sessions.session = session
    return session


def service_headers(url):
    code = os.environ.get("PANOON_SERVICE_PAIRING_CODE", "")
    service_url = os.environ.get("PANOON_SERVICE_URL", "")
    if not code or not service_url:
        return {}
    requested, configured = urlsplit(url), urlsplit(service_url)
    def origin(value):
        port = value.port if value.port is not None else {"http": 80, "https": 443}.get(value.scheme.lower())
        return value.scheme.lower(), value.hostname, port
    if configured.scheme.lower() not in ("http", "https") or not configured.hostname or origin(requested) != origin(configured):
        return {}
    register_secret(code)
    return {"x-panoon-pairing-code": code}


def propagate_headers(url, observation, kwargs):
    credentials = service_headers(url)
    kwargs["headers"] = {**kwargs.get("headers", {}), **observation.headers(), **credentials}
    if credentials:
        kwargs["allow_redirects"] = False


class RequestObservation:
    def __init__(self, method, endpoint, attempt=1):
        self.logger = get_logger()
        self.context = {**CONTEXT.get(), "requestId": str(uuid.uuid4())}
        self.data = {"method": method, "endpointName": endpoint, "attempt": attempt, "bytesRead": 0, "statusCode": None}
        self.started = time.monotonic()
        self.logger.record_event("info", "network.request.started", "网络请求开始", self.data, self.context)

    def headers(self):
        result = {"X-PanoOn-Origin-Run-Id": self.logger.identity["runId"], "X-PanoOn-Request-Id": self.context["requestId"]}
        for key, header in (("traceId", "X-PanoOn-Trace-Id"), ("operationId", "X-PanoOn-Operation-Id")):
            if self.context.get(key):
                result[header] = self.context[key]
        return result

    def finish(self, error=None):
        failed = error is not None or self.data["statusCode"] is not None and self.data["statusCode"] >= 400
        self.data.update(durationMs=(time.monotonic() - self.started) * 1000, outcome="failed" if failed else "completed")
        self.logger.record_event("warn" if failed else "info", "network.request.failed" if failed else "network.request.finished",
                                 "网络请求结束", self.data, self.context, error, "NETWORK_REQUEST_FAILED")


def request(method, url, endpoint="controller", attempt=1, propagate=False, **kwargs):
    observation = RequestObservation(method, endpoint, attempt)
    if propagate:
        propagate_headers(url, observation, kwargs)
    try:
        response = thread_session().request(method, fixture_url(url), **kwargs)
        observation.data.update(statusCode=response.status_code, bytesRead=len(response.content))
    except Exception as error:
        observation.finish(error)
        raise
    observation.finish()
    return response


@contextlib.contextmanager
def stream_request(method, url, endpoint="controller", **kwargs):
    observation = RequestObservation(method, endpoint)
    propagate_headers(url, observation, kwargs)
    try:
        with thread_session().request(method, fixture_url(url), stream=True, **kwargs) as response:
            observation.data["statusCode"] = response.status_code
            yield response, observation
    except Exception as error:
        observation.finish(error)
        raise
    observation.finish()
