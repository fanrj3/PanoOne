import atexit
import contextlib
import contextvars
import datetime
import json
import os
from pathlib import Path
import re
import sys
import threading
import time
import traceback
import uuid
from urllib.parse import urlsplit

EVENT_BYTES = 256 * 1024
CONTEXT = contextvars.ContextVar("panoon_diagnostics", default={})
_logger = None
_initialize_lock = threading.Lock()
_secrets = set()
_services = {}
_service_prefix = str(uuid.uuid4())
_service_lock = threading.Lock()
_identifier_fields = {"eventId", "hostId", "runId", "processInstanceId", "parentProcessInstanceId", "producerId", "errorId", "incidentId", "reportId", "originRunId", "traceId", "operationId", "parentOperationId", "requestId"}
_next_environment_refresh = 0
_secret_key = re.compile(r"authorization|cookie|token|api.?key|google.?key|password|secret|pairing.?code|license.?key|signature|credential", re.I)


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def diagnostics_directory():
    configured = os.environ.get("PANOON_DIAGNOSTICS_DIR")
    if configured:
        directory = Path(configured)
        if not directory.is_absolute():
            raise ValueError("PANOON_DIAGNOSTICS_DIR 必须为绝对路径")
        return directory
    if sys.platform == "win32":
        base = Path(os.environ["LOCALAPPDATA"])
    elif sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
    else:
        base = Path(os.environ.get("XDG_DATA_HOME", str(Path.home() / ".local" / "share")))
    return base / "PanoOn" / "diagnostics"


def windows_replace_blocked(error):
    return sys.platform == "win32" and getattr(error, "winerror", None) in (5, 32, 33)


def atomic_json(path, value):
    path = filesystem_path(path)
    temporary = path.with_name(f".{path.name}.{uuid.uuid4()}.part")
    try:
        with temporary.open("x", encoding="utf-8", newline="\n") as output:
            json.dump(value, output, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            output.flush()
            os.fsync(output.fileno())
        deadline = time.monotonic() + 0.25
        while True:
            try:
                os.replace(temporary, path)
                break
            except OSError as error:
                if not windows_replace_blocked(error) or time.monotonic() >= deadline:
                    raise
                time.sleep(0.01)
    finally:
        temporary.unlink(missing_ok=True)


def filesystem_path(path):
    absolute = os.path.abspath(path)
    if sys.platform == "win32" and not absolute.startswith("\\\\?\\"):
        drive, tail = os.path.splitdrive(absolute)
        absolute = "\\\\?\\UNC\\" + drive[2:] + tail if drive.startswith("\\\\") else "\\\\?\\" + absolute
    return Path(absolute)


def logging_settings(root):
    path = root / "settings.json"
    settings = {"level": "info", "logRetentionDays": 7, "logBudgetBytes": 64 * 1024 ** 2,
                "reportRetentionDays": 7, "reportBudgetBytes": 32 * 1024 ** 2, "reportLimit": 20, "debugExpiresAtMillis": 0}
    if not path.exists():
        return settings
    if path.stat().st_size > 1024 * 1024:
        raise ValueError("日志设置文件超过 1 MiB")
    value = json.loads(path.read_text(encoding="utf-8"))
    ranges = {"logRetentionDays": (1, 365), "reportRetentionDays": (1, 365),
              "logBudgetBytes": (16 * 1024 ** 2, 16 * 1024 ** 3),
              "reportBudgetBytes": (8 * 1024 ** 2, 4 * 1024 ** 3), "reportLimit": (1, 1000)}
    if not isinstance(value, dict) or set(value) - {"debugExpiresAtMillis"} != set(settings) - {"debugExpiresAtMillis"} or value["level"] not in ("info", "debug"):
        raise ValueError("日志设置格式无效")
    for key, (minimum, maximum) in ranges.items():
        if type(value[key]) is not int or not minimum <= value[key] <= maximum:
            raise ValueError("日志设置超出允许范围")
    value.setdefault("debugExpiresAtMillis", 0)
    if type(value["debugExpiresAtMillis"]) is not int or value["debugExpiresAtMillis"] < 0:
        raise ValueError("日志设置超出允许范围")
    if value["level"] == "debug":
        if not value["debugExpiresAtMillis"]:
            value["debugExpiresAtMillis"] = int(path.stat().st_mtime * 1000) + 1800000
        if time.time() * 1000 >= value["debugExpiresAtMillis"]:
            value["level"] = "info"
    return value


def register_secret(value):
    if isinstance(value, str) and len(value) >= 4:
        _secrets.add(value)


def _private_service(origin):
    if origin.startswith("address:") and re.fullmatch(r"service-[0-9a-f-]{36}-[1-9][0-9]*", origin[8:]):
        return origin[8:]
    if len(origin) > 1024:
        raise ValueError("日志服务地址超过长度限制")
    with _service_lock:
        if origin not in _services:
            if len(_services) >= 1024:
                raise RuntimeError("日志服务标识达到容量限制")
            _services[origin] = f"service-{_service_prefix}-{len(_services) + 1}"
        return _services[origin]


def redact_text(value):
    global _next_environment_refresh
    text = str(value)
    if time.monotonic() >= _next_environment_refresh:
        for name, secret in os.environ.items():
            if _secret_key.search(name) and len(secret) >= 6:
                _secrets.add(secret)
        _next_environment_refresh = time.monotonic() + 1
    for secret in tuple(_secrets):
        text = text.replace(secret, "[REDACTED]")
    for path, hint in [(str(Path.home()), "<USER_HOME>"), (str(Path.cwd()), "<WORKSPACE>")]:
        if len(path) > 3:
            text = text.replace(path, hint).replace(path.replace("\\", "/"), hint)
    text = re.sub(r"Bearer\s+[^\s\"'<>]+|OAuth\s+[^\s\"'<>]+|AIza[\w-]{20,}", "[REDACTED]", text, flags=re.I)
    text = re.sub(r"((?:access[_-]?token|api[_-]?key|pairing[_-]?code|license[_-]?key|password|authorization|cookie|secret)\s*[=:]\s*)[^\s,;\"'}]+", r"\1[REDACTED]", text, flags=re.I)
    def url_hint(match):
        try:
            address = urlsplit(match.group())
        except ValueError:
            return "<URL>"
        if re.fullmatch(r"/assets/[A-Za-z0-9._-]+\.js(?::\d+(?::\d+)?)?\)?", address.path):
            return f"<APP>{address.path}"
        host = address.hostname or ""
        if host in ("google.com", "graph.mapillary.com", "tiles.mapillary.com") or host.endswith((".google.com", ".googleapis.com")):
            return f"{address.scheme}://{host}/<ENDPOINT>"
        try:
            origin = f"{address.scheme}://{host}:{address.port or (443 if address.scheme == 'https' else 80)}"
        except ValueError:
            return "<URL>"
        return _private_service(origin)
    text = re.sub(r"https?://[^\s\"'<>]+", url_hint, text, flags=re.I)
    text = re.sub(r"(\b(?:hostname|host|address)[ \t]*[=:][ \t]*[\"']?)([^,\s;\"')]+)", lambda match: match[1] + _private_service("address:" + match[2]), text, flags=re.I)
    return re.sub(r"(\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)[ \t]+)([^\s,;\"')]+)", lambda match: match[1] + _private_service("address:" + match[2]), text)


def sanitize(value, limits=None, path="", seen=None, depth=0):
    limits = limits if limits is not None else {"truncated": False, "fields": []}
    seen = seen if seen is not None else set()
    def mark(reason):
        limits["truncated"] = True
        limits["fields"].append(f"{path}:{reason}")
    if depth >= 32:
        mark("depthLimit")
        return "<DEPTH_LIMIT>"
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        if path.rsplit(".", 1)[-1] in _identifier_fields and re.fullmatch(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", value):
            if value in _secrets:
                raise ValueError("诊断标识包含认证凭据")
            return value
        text = redact_text(value)
        encoded = text.encode("utf-8")
        maximum = 65536 if path.endswith(".stack") else 8192
        if len(encoded) > maximum:
            mark("stringLimit")
            return encoded[:maximum - 3].decode("utf-8", errors="ignore") + "…"
        return text
    if id(value) in seen:
        mark("circular")
        return "<CIRCULAR>"
    seen.add(id(value))
    if isinstance(value, dict):
        result = {str(key): "[REDACTED]" if _secret_key.search(str(key)) else
                  _private_service("address:" + item) if str(key).lower() in ("hostname", "host", "address") and isinstance(item, str) and item else
                  sanitize(item, limits, f"{path}.{key}", seen, depth + 1)
                  for index, (key, item) in enumerate(value.items()) if index < 128}
        if len(value) > 128:
            mark("fieldLimit")
    elif isinstance(value, (list, tuple)):
        result = [sanitize(item, limits, f"{path}.{index}", seen, depth + 1) for index, item in enumerate(value[:128])]
        if len(value) > 128:
            mark("arrayLimit")
    else:
        result = redact_text(str(value))
    seen.remove(id(value))
    return result


def normalize_error(error, code, origin):
    causes = []
    visited = set()
    current = error.__cause__ or (None if error.__suppress_context__ else error.__context__)
    while current is not None and id(current) not in visited and len(causes) < 32:
        visited.add(id(current))
        causes.append({"name": type(current).__name__, "message": str(current), "code": getattr(current, "errno", None),
                       "stack": "".join(traceback.format_exception(type(current), current, current.__traceback__))})
        current = current.__cause__ or (None if current.__suppress_context__ else current.__context__)
    identifiers = getattr(error, "panoon_diagnostics", {})
    return {"errorId": identifiers.get("errorId", str(uuid.uuid4())), "incidentId": identifiers.get("incidentId", str(uuid.uuid4())),
            "name": type(error).__name__, "code": code, "message": str(error),
            "stack": "".join(traceback.format_exception(type(error), error, error.__traceback__)),
            "causes": causes, "origin": origin, "retryable": False,
            "details": {"causeLimitReached": current is not None, "systemCode": getattr(error, "errno", None)}}


def initialize(component="metadata"):
    with _initialize_lock:
        return _initialize(component)


def _initialize(component):
    global _logger
    if _logger is None:
        from runtime_log_writer import RuntimeLogger
        _logger = RuntimeLogger(component)
        atexit.register(_logger.close)
        def unhandled(kind, error, frames):
            _logger.record_event("fatal", "process.unhandled_exception", "Python 进程异常终止", error=error, code="PYTHON_UNHANDLED_EXCEPTION")
            _logger.close(outcome="failed")
            sys.stderr.write(f"PanoOn Python exception: {redact_text(error)}\n")
        sys.excepthook = unhandled
        def thread_unhandled(args):
            unhandled(args.exc_type, args.exc_value, args.exc_traceback)
            os._exit(1)
        threading.excepthook = thread_unhandled
    return _logger


def get_logger():
    return initialize()


@contextlib.contextmanager
def operation(action, context=None):
    logger = get_logger()
    previous = CONTEXT.get()
    current = {**previous, "traceId": previous.get("traceId", str(uuid.uuid4())), "operationId": str(uuid.uuid4()), **(context or {})}
    if previous.get("operationId"):
        current["parentOperationId"] = previous["operationId"]
    token = CONTEXT.set(current)
    logger.record_event("info", "operation.started", "操作开始", {"action": action})
    try:
        yield logger
    except BaseException as error:
        item = logger.record_critical("operation.failed", "操作失败", error, "METADATA_OPERATION_FAILED", {"action": action})
        error.panoon_diagnostics = {"errorId": item["error"]["errorId"], "incidentId": item["error"]["incidentId"]}
        raise
    else:
        logger.record_event("info", "operation.finished", "操作完成", {"action": action, "outcome": "completed"})
    finally:
        CONTEXT.reset(token)


def submit_with_context(executor, function, *args, **kwargs):
    context = contextvars.copy_context()
    return executor.submit(context.run, function, *args, **kwargs)
