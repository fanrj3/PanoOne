import contextlib
import json
import logging
import logging.handlers
import os
from pathlib import Path
import queue
import shutil
import subprocess
import sys
import threading
import time
import uuid
import errno
import weakref
if sys.platform == "win32":
    import ctypes
    import msvcrt
else:
    import fcntl

from runtime_logging import CONTEXT, EVENT_BYTES, atomic_json, diagnostics_directory, filesystem_path, logging_settings, normalize_error, redact_text, sanitize, utc_now, windows_replace_blocked
from runtime_log_policy import LogPolicy
from runtime_log_capacity import reserve_events
from runtime_version import app_version


_local_locks = weakref.WeakValueDictionary()
_lock_registry = threading.Lock()
_process_leases = set()
WRITE_LOCK_SECONDS = 30
WRITE_CONFIRM_SECONDS = 120


_WINDOWS_DIRECTORY_SECURITY_SCRIPT = """
$ErrorActionPreference='Stop'
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$principals=@(@('S-1-5-18',$sid) | Select-Object -Unique)
function Test-PrivateDirectoryAcl($acl) {
  if (-not $acl.AreAccessRulesProtected) { return $false }
  $rules=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]))
  if ($rules.Count -ne $principals.Count) { return $false }
  foreach ($principal in $principals) {
    $matching=@($rules | Where-Object { $_.IdentityReference.Value -eq $principal })
    if ($matching.Count -ne 1) { return $false }
    $rule=$matching[0]
    if ($rule.IsInherited -or $rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or $rule.FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl -or $rule.InheritanceFlags -ne ([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit) -or $rule.PropagationFlags -ne [System.Security.AccessControl.PropagationFlags]::None) { return $false }
  }
  return $true
}
$acl=[System.IO.Directory]::GetAccessControl($env:PANOON_ACL_DIRECTORY,[System.Security.AccessControl.AccessControlSections]::Access)
if (Test-PrivateDirectoryAcl $acl) { Write-Output 'reused'; exit 0 }
$private=New-Object System.Security.AccessControl.DirectorySecurity
$sddl='D:P'+(($principals | ForEach-Object { '(A;OICI;FA;;;'+$_+')' }) -join '')
$private.SetSecurityDescriptorSddlForm($sddl,[System.Security.AccessControl.AccessControlSections]::Access)
[System.IO.Directory]::SetAccessControl($env:PANOON_ACL_DIRECTORY,$private)
$verified=[System.IO.Directory]::GetAccessControl($env:PANOON_ACL_DIRECTORY,[System.Security.AccessControl.AccessControlSections]::Access)
if (-not (Test-PrivateDirectoryAcl $verified)) { throw 'Diagnostic directory ACL verification failed' }
Write-Output 'hardened'
"""


def secure_diagnostics_directory(path):
    if sys.platform != "win32":
        path.chmod(0o700)
        return None
    powershell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    result = subprocess.run([str(powershell), "-NoProfile", "-NonInteractive", "-Command", _WINDOWS_DIRECTORY_SECURITY_SCRIPT],
                            check=True, timeout=WRITE_LOCK_SECONDS, env={**os.environ, "PANOON_ACL_DIRECTORY": str(path)},
                            creationflags=subprocess.CREATE_NO_WINDOW, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    action = result.stdout.decode("ascii").strip()
    if action not in ("reused", "hardened"):
        raise RuntimeError("Windows diagnostic directory security check returned an invalid result")
    return action


def try_file_lock(stream):
    stream.seek(0)
    try:
        if sys.platform == "win32":
            msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
        elif sys.platform == "darwin":
            fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        else:
            fcntl.lockf(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError as error:
        if error.errno in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
            return False
        raise


def _directory_mutex(path):
    key = str(path.resolve())
    with _lock_registry:
        local = _local_locks.get(key)
        if local is None:
            local = threading.Lock()
            _local_locks[key] = local
    return local


@contextlib.contextmanager
def try_directory_lock(path):
    local = _directory_mutex(path)
    if not local.acquire(blocking=False):
        yield False
        return
    try:
        with path.with_name(path.name + ".lock").open("a+b") as stream:
            yield try_file_lock(stream)
    finally:
        local.release()


@contextlib.contextmanager
def directory_lock(path, timeout=WRITE_LOCK_SECONDS):
    deadline = time.monotonic() + timeout
    local = _directory_mutex(path)
    if not local.acquire(timeout=timeout):
        raise TimeoutError(f"等待诊断文件锁超过允许时间：{path}")
    try:
        with path.with_name(path.name + ".lock").open("a+b") as stream:
            while not try_file_lock(stream):
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"等待诊断文件锁超过允许时间：{path}")
                time.sleep(0.01)
            yield True
    finally:
        local.release()


def open_snapshot_source(path):
    if sys.platform != "win32":
        return path.open("rb")
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateFileW.argtypes = [ctypes.c_wchar_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_void_p,
                                  ctypes.c_ulong, ctypes.c_ulong, ctypes.c_void_p]
    kernel.CreateFileW.restype = ctypes.c_void_p
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    # 允许日志文件在快照读取期间继续写入、改名和删除。
    handle = kernel.CreateFileW(str(path), 0x80000000, 0x7, None, 3, 0x80, None)
    if handle == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        descriptor = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except BaseException:
        kernel.CloseHandle(handle)
        raise
    return os.fdopen(descriptor, "rb")


def process_lease_running(directory, pid, protocol):
    if protocol != "os-v1":
        return process_running(pid)
    path = directory / "process.lock"
    if str(path) in _process_leases:
        return True
    try:
        stream = path.open("r+b")
    except FileNotFoundError:
        return process_running(pid)
    with stream:
        return not try_file_lock(stream)


def process_running(pid):
    if sys.platform == "win32":
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.restype = ctypes.c_void_p
        handle = kernel.OpenProcess(0x1000, False, pid)
        if not handle:
            return ctypes.get_last_error() != 87
        kernel.CloseHandle.argtypes = [ctypes.c_void_p]
        kernel.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong)]
        code = ctypes.c_ulong()
        try:
            if not kernel.GetExitCodeProcess(handle, ctypes.byref(code)):
                raise ctypes.WinError(ctypes.get_last_error())
            return code.value == 259
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


@contextlib.contextmanager
def export_slot(root):
    deadline = time.monotonic() + 60
    while True:
        for index in range(2):
            manager = directory_lock(root / f"export-{index}.guard", timeout=0)
            try:
                manager.__enter__()
            except TimeoutError:
                continue
            try:
                yield
            finally:
                manager.__exit__(None, None, None)
            return
        if time.monotonic() >= deadline:
            raise TimeoutError("报告生成队列等待超过 60 秒")
        time.sleep(0.02)


def read_process_state(directory):
    with directory_lock(directory / "snapshot.guard"), open_snapshot_source(directory / "process.json") as source:
        return json.load(source)


class StrictFileHandler(logging.handlers.RotatingFileHandler):
    def _open(self):
        return open(self.baseFilename, self.mode, encoding=self.encoding, errors=self.errors, newline="\n")

    def handleError(self, record):
        raise

    def shouldRollover(self, record):
        if self.stream is None:
            self.stream = self._open()
        return self.stream.tell() > 0 and self.stream.tell() + len((self.format(record) + self.terminator).encode("utf-8")) > self.maxBytes

    def doRollover(self):
        directory = Path(self.baseFilename).parent
        oldest = directory / f"events.jsonl.{self.backupCount}"
        if oldest.exists():
            ranges, count, unknown = {}, 0, False
            with oldest.open("rb") as source:
                for line in source:
                    try:
                        event = json.loads(line)
                        producer, sequence = event["producerId"], event["sequence"]
                    except (ValueError, KeyError):
                        unknown = True
                        continue
                    count += 1
                    first, last = ranges.get(producer, (sequence, sequence))
                    ranges[producer] = (min(first, sequence), max(last, sequence))
            path = directory / "rotation.json"
            state = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {"ranges": [], "omittedRangeCount": 0}
            state["ranges"].append({"reason": "retention", "timestamp": utc_now(), "bytes": oldest.stat().st_size,
                                    "eventCount": count, "unknownEventCount": unknown,
                                    "producerRanges": [{"producerId": producer, "fromSequence": first, "toSequence": last}
                                                       for producer, (first, last) in ranges.items()]})
            if len(state["ranges"]) > 512:
                state["ranges"].pop(0)
                state["omittedRangeCount"] += 1
            atomic_json(path, state)
        super().doRollover()


class RuntimeLogger:
    def __init__(self, component="metadata", root=None, version=None, file_bytes=2 * 1024 * 1024):
        version = version if version is not None else app_version()
        self.root = Path(root) if root is not None else diagnostics_directory()
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        secure_diagnostics_directory(self.root)
        self.root = filesystem_path(self.root)
        self.settings = logging_settings(self.root)
        for name in ("runs", "incidents", "reports", "staging", "error-refs"):
            (self.root / name).mkdir(exist_ok=True, mode=0o700)
        with directory_lock(self.root / "identity.guard"):
            installation = self.root / "installation.json"
            if not installation.exists():
                atomic_json(installation, {"hostId": str(uuid.uuid4())})
            host_id = json.loads(installation.read_text(encoding="utf-8"))["hostId"]
        run_id = str(uuid.UUID(os.environ["PANOON_LOG_RUN_ID"])) if os.environ.get("PANOON_LOG_RUN_ID") else str(uuid.uuid4())
        parent = str(uuid.UUID(os.environ["PANOON_LOG_PARENT_PROCESS_ID"])) if os.environ.get("PANOON_LOG_PARENT_PROCESS_ID") else None
        process_id = str(uuid.UUID(os.environ["PANOON_LOG_PROCESS_ID"])) if os.environ.get("PANOON_LOG_PROCESS_ID") else str(uuid.uuid4())
        self.identity = {"hostId": host_id, "runId": run_id, "processInstanceId": process_id,
                         "parentProcessInstanceId": parent, "pid": os.getpid(), "component": component,
                         "version": version, "buildId": os.environ.get("PANOON_BUILD_ID", ""), "startedAt": utc_now(), "leaseProtocol": "os-v1"}
        # Desktop metadata helpers share the parent's diagnostic root. The
        # owning process recovers historical incidents; each helper still
        # persists and finalizes the errors produced by its own operation.
        self.managed_metadata = component == "metadata" and parent is not None
        self.directory = self.root / "runs" / run_id / "processes" / self.identity["processInstanceId"]
        self.directory.mkdir(parents=True, mode=0o700)
        self.lease = (self.directory / "process.lock").open("x+b")
        if not try_file_lock(self.lease):
            raise RuntimeError("进程日志已经存在写入者")
        _process_leases.add(str(self.directory / "process.lock"))
        run_file = self.directory.parent.parent / "run.json"
        if not run_file.exists():
            atomic_json(run_file, {"identity": self.identity, "state": "running"})
        self.handler = StrictFileHandler(self.directory / "events.jsonl", maxBytes=file_bytes, backupCount=7, encoding="utf-8")
        self.handler.setFormatter(logging.Formatter("%(message)s"))
        self.queue = queue.Queue(maxsize=4096)
        self.capacity = threading.Condition()
        self.queued_bytes = 0
        self.sequence = 0
        self.persisted = 0
        self.written = 0
        self.failure = None
        self.maintenance_failure = None
        self.closed = False
        self.started = time.monotonic()
        self.pending_reports = set()
        self.report_condition = threading.Condition()
        self.scheduled_reports = {}
        self.active_reports = set()
        self.dirty_reports = set()
        self.last_reports = {}
        self.finalizing_reports = False
        self.submit_lock = threading.Lock()
        self.policy = LogPolicy()
        self.validator = None
        self.thread = threading.Thread(target=self._write_loop, name="panoon-log-writer", daemon=True)
        self._save_process("running")
        self.thread.start()
        self.report_threads = [threading.Thread(target=self._report_loop, name="panoon-report", daemon=True) for _ in range(2)]
        for thread in self.report_threads:
            thread.start()
        self.record_event("info", "application.started", "应用启动", {"version": version, "runtimeVersion": sys.version.split()[0], "os": sys.platform})
        self.flush_logs()
        try:
            if not self.managed_metadata:
                self.recover_processes()
        except OSError as error:
            if not windows_replace_blocked(error):
                raise
            # Leave the old process pending for the next recovery pass.
            self._note_maintenance_failure(error)
        self.maintenance_stop = threading.Event()
        self.maintenance_thread = threading.Thread(target=self._maintenance_loop, name="panoon-log-maintenance", daemon=True)
        self.maintenance_thread.start()

    def _save_process(self, state):
        atomic_json(self.directory / "process.json", {"identity": self.identity, "state": state,
                    "lastPersistedSequence": self.persisted, "updatedAt": utc_now(), "unconfirmedRange": None})

    def _sync(self, closed=False):
        self.handler.flush()
        if self.handler.stream is not None:
            os.fsync(self.handler.stream.fileno())
        self.persisted = self.written
        self._save_process("closed" if closed else "running")

    def _write_loop(self):
        synchronized = time.monotonic()
        reserved_bytes = 0
        next_capacity_check = 0
        try:
            while True:
                try:
                    kind, item, size, number, confirmed = self.queue.get(timeout=0.25)
                except queue.Empty:
                    kind, item, size, number, confirmed = "tick", None, 0, self.persisted, None
                batch = [(kind, item, size, number, confirmed)]
                batch_bytes = size
                while kind == "event" and confirmed is None and len(batch) < 100 and batch_bytes < 256 * 1024:
                    try:
                        kind, item, size, number, confirmed = self.queue.get_nowait()
                    except queue.Empty:
                        break
                    batch.append((kind, item, size, number, confirmed))
                    batch_bytes += size
                required = sum(size for kind, item, size, number, confirmed in batch if kind == "event")
                if reserved_bytes < required and time.monotonic() >= next_capacity_check:
                    reserved_bytes = reserve_events(self.root, self.directory, required)
                    if reserved_bytes == 0:
                        next_capacity_check = time.monotonic() + 1
                with directory_lock(self.directory / "snapshot.guard"):
                    for kind, item, size, number, confirmed in batch:
                        if kind == "event":
                            if reserved_bytes >= size:
                                self.handler.emit(logging.LogRecord("panoon", logging.INFO, "", 0, item, (), None))
                                reserved_bytes -= size
                            self.written = max(self.written, number)
                            with self.capacity:
                                self.queued_bytes -= size
                                self.capacity.notify_all()
                        if confirmed is not None or time.monotonic() - synchronized >= 1:
                            self._sync(kind == "close")
                            if kind == "close":
                                self.lease.close()
                                _process_leases.discard(str(self.directory / "process.lock"))
                            synchronized = time.monotonic()
                            if confirmed is not None:
                                confirmed.set()
                        if kind == "close":
                            self.handler.close()
                            return
        except BaseException as error:
            self._fail(error)

    def _maintenance_loop(self):
        # Maintenance failures are reported as a warning and never stop the
        # writer: a busy lock, scanner or transient ACL error must remain
        # traceable without losing ordinary log delivery.
        while not self.maintenance_stop.wait(5):
            try:
                self.settings = logging_settings(self.root)
                self._flush_policy(False)
                if self.managed_metadata:
                    continue
                with try_directory_lock(self.root / "maintenance.guard") as acquired:
                    if not acquired:
                        continue
                    path = self.root / "maintenance.json"
                    if path.exists():
                        completed = json.loads(path.read_text(encoding="utf-8"))["completedAtMillis"]
                        if not isinstance(completed, int):
                            raise ValueError("日志维护时间无效")
                        if time.time() * 1000 - completed < 5000:
                            continue
                    if self.cleanup(scheduled=True):
                        atomic_json(path, {"completedAtMillis": int(time.time() * 1000)})
                        self.maintenance_failure = None
            except Exception as error:
                self._note_maintenance_failure(error)

    def _note_maintenance_failure(self, error):
        message = redact_text(error)
        if self.maintenance_failure != message:
            sys.stderr.write(f"PanoOn LOG_MAINTENANCE_FAILED {message}\n")
        self.maintenance_failure = message

    def _fail(self, error):
        self.failure = redact_text(error)
        try:
            limits = {"truncated": False, "fields": []}
            event = sanitize({"schemaVersion": 1, "eventId": str(uuid.uuid4()), "timestamp": utc_now(),
                "monotonicMs": (time.monotonic() - self.started) * 1000, "sequence": 1, "level": "fatal", "event": "process.logging_failed",
                "message": "运行日志写入失败", **{key: self.identity[key] for key in ("hostId", "runId", "processInstanceId", "pid", "component", "parentProcessInstanceId")},
                "producerId": str(uuid.uuid4()), "context": {}, "data": {"lastPersistedSequence": self.persisted},
                "error": normalize_error(error, "LOG_WRITE_FAILED", "writer"), "contentLimits": {"truncated": False, "fields": []}}, limits)
            event["contentLimits"] = limits
            if len(json.dumps(event, ensure_ascii=False).encode("utf-8")) > EVENT_BYTES - 1024:
                limits["truncated"] = True
                limits["fields"].append("error.causes:sizeLimit")
            while len(json.dumps(event, ensure_ascii=False).encode("utf-8")) > EVENT_BYTES - 1024 and event["error"]["causes"]:
                event["error"]["causes"].pop()
            with (self.directory / "fatal.jsonl").open("a", encoding="utf-8", newline="\n") as output:
                output.write(json.dumps(event, ensure_ascii=False) + "\n"); output.flush(); os.fsync(output.fileno())
        except BaseException as failure:
            sys.stderr.write(f"PanoOn EMERGENCY_WRITE_FAILED: {redact_text(failure)}\n")
        sys.stderr.write(f"PanoOn LOG_WRITE_FAILED: {self.failure}\n")
        sys.stderr.flush()
        os._exit(74)

    def _enqueue(self, kind, item=None, size=0, number=0, critical=False):
        if self.failure or self.closed:
            raise RuntimeError(self.failure or "运行日志已经关闭")
        deadline = time.monotonic() + 5
        confirmed = threading.Event() if critical else None
        with self.capacity:
            while self.queued_bytes + size > 8 * 1024 * 1024:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("LOG_BACKPRESSURE_TIMEOUT")
                self.capacity.wait(remaining)
            self.queued_bytes += size
        self.queue.put((kind, item, size, number, confirmed), timeout=max(0.001, deadline - time.monotonic()))
        if confirmed is not None:
            deadline = time.monotonic() + WRITE_CONFIRM_SECONDS
            while not confirmed.wait(0.05):
                if self.failure:
                    raise RuntimeError(self.failure)
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"日志保存确认超过 {WRITE_CONFIRM_SECONDS} 秒")

    def record_event(self, level, event, message, data=None, context=None, error=None, code="OPERATION_FAILED"):
        if level == "debug" and self.settings["level"] != "debug" and not (os.environ.get("PANOON_LOG_LEVEL") == "debug" and time.monotonic() - self.started < 1800):
            return None
        with self.submit_lock:
            self.sequence += 1
            limits = {"truncated": False, "fields": []}
            item = {"schemaVersion": 1, "eventId": str(uuid.uuid4()), "timestamp": utc_now(),
                    "monotonicMs": max(0, (time.monotonic() - self.started) * 1000), "sequence": self.sequence,
                    "level": level, "component": self.identity["component"], "event": event, "message": sanitize(message, limits),
                    **{key: self.identity[key] for key in ("hostId", "runId", "processInstanceId", "pid", "parentProcessInstanceId")},
                    "producerId": self.identity["processInstanceId"], "context": sanitize({**CONTEXT.get(), **(context or {})}, limits, "context"),
                    "data": sanitize(data or {}, limits, "data"), "error": sanitize(normalize_error(error, code, event), limits, "error") if error is not None else None,
                    "contentLimits": limits}
            critical = level in ("error", "fatal")
            if critical and item["error"] is None:
                raise ValueError("error 和 fatal 事件必须提供原始错误")
            text = json.dumps(item, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            size = len(text.encode("utf-8")) + 1
            if size > EVENT_BYTES - 1024:
                limits["originalBytes"] = size
                limits["truncated"] = True
                limits["fields"].extend(["data:sizeLimit", "error.causes:sizeLimit"])
                item["data"] = {"summary": "<SIZE_LIMIT>"}
                while len(json.dumps(item, ensure_ascii=False).encode("utf-8")) > EVENT_BYTES - 1024 and item["error"] and item["error"]["causes"]:
                    item["error"]["causes"].pop()
                    details = item["error"]["details"]
                    details["omittedCauseCount"] = details.get("omittedCauseCount", 0) + 1
                text = json.dumps(item, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
                size = len(text.encode("utf-8")) + 1
                limits["retainedBytes"] = size
                text = json.dumps(item, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
                size = len(text.encode("utf-8")) + 1
            if size > EVENT_BYTES:
                raise ValueError("LOG_EVENT_TOO_LARGE")
            if self.validator is not None:
                self.validator.validate(item)
            debug = self.settings["level"] == "debug" or os.environ.get("PANOON_LOG_LEVEL") == "debug" and time.monotonic() - self.started < 1800
            for value in self.policy.observe(item, debug):
                self._persist(value)
            self.policy.receipt(item)
        if event == "application.closed":
            self._flush_policy(True)
        if event in ("operation.finished", "application.closed") and not self.managed_metadata:
            for path in (self.root / "incidents").glob("*.json"):
                incident = json.loads(path.read_text(encoding="utf-8"))
                related = (item["context"].get("jobId") and item["context"]["jobId"] == incident["context"].get("jobId")
                           or item["context"].get("operationId") and item["context"]["operationId"] == incident["context"].get("operationId"))
                clean = incident["state"] == "ready" and incident.get("archivedEventId") == incident.get("lastEventId") and incident.get("archivedEventId")
                if not clean and incident["runId"] == self.identity["runId"] and (related or event == "application.closed"):
                    self.schedule_report(incident["incidentId"], True)
        return item

    def _persist(self, item):
        if item.pop("generated", False):
            self.sequence += 1
            item.update(schemaVersion=1, eventId=str(uuid.uuid4()), timestamp=item.get("timestamp", utc_now()),
                        monotonicMs=max(0, (time.monotonic() - self.started) * 1000), sequence=self.sequence,
                        producerId=self.identity["processInstanceId"],
                        contentLimits={"truncated": False, "fields": []})
            for key in ("hostId", "runId", "processInstanceId", "pid", "component", "parentProcessInstanceId"):
                item[key] = self.identity[key]
        if self.validator is not None:
            self.validator.validate(item)
        critical = item["level"] in ("error", "fatal")
        if critical:
            from runtime_reports import assign_incident
            assign_incident(self, item)
            self.policy.confirmed(item)
        text = json.dumps(item, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        size = len(text.encode("utf-8")) + 1
        if size > EVENT_BYTES:
            raise ValueError("LOG_EVENT_TOO_LARGE")
        if critical:
            with (self.directory / "emergency.jsonl").open("a", encoding="utf-8", newline="\n") as output:
                output.write(text + "\n")
                output.flush()
                os.fsync(output.fileno())
        self._enqueue("event", text, size, item["sequence"], critical)
        if critical:
            self.schedule_report(item["error"]["incidentId"], item["level"] == "fatal")

    def _flush_policy(self, force):
        with self.submit_lock:
            for item in self.policy.drain(force):
                self._persist(item)

    def record_critical(self, event, message, error, code, data=None, context=None):
        return self.record_event("error", event, message, data, context, error, code)

    def flush_logs(self):
        self._enqueue("flush", critical=True)
        return self.persisted

    def close(self, outcome="completed"):
        if self.closed:
            return
        self.maintenance_stop.set()
        self.maintenance_thread.join(timeout=60)
        if self.maintenance_thread.is_alive():
            raise TimeoutError("日志维护尚未完成关闭")
        self.record_event("info", "application.closed", "应用关闭", {"outcome": outcome})
        deadline = time.monotonic() + 60
        with self.report_condition:
            self.finalizing_reports = True
            self.report_condition.notify_all()
        while self.pending_reports:
            if time.monotonic() >= deadline:
                raise TimeoutError("错误报告尚未完成保存")
            time.sleep(0.01)
        self._enqueue("close", critical=True)
        self.thread.join(timeout=5)
        if self.thread.is_alive():
            raise TimeoutError("运行日志尚未完成关闭")
        self.closed = True
        if not self.identity["parentProcessInstanceId"]:
            atomic_json(self.directory.parent.parent / "run.json", {"identity": self.identity, "state": "closed", "endedAt": utc_now()})

    def get_logging_status(self):
        return {"directory": str(self.root), "runId": self.identity["runId"], "processInstanceId": self.identity["processInstanceId"],
                "queuedBytes": self.queued_bytes, "queuedEvents": self.queue.qsize(), "lastPersistedSequence": self.persisted,
                "failure": self.failure, "maintenanceFailure": self.maintenance_failure,
                "pendingReports": len(self.pending_reports)}

    def recover_processes(self):
        from runtime_reports import assign_incident
        manager = directory_lock(self.root / "recovery.guard", timeout=0)
        try:
            manager.__enter__()
        except TimeoutError:
            return
        try:
            for run in (self.root / "runs").iterdir():
                for directory in (run / "processes").iterdir():
                    path = directory / "process.json"
                    if directory == self.directory or not path.exists():
                        continue
                    state = read_process_state(directory)
                    if state["state"] not in ("running", "abnormal") or state.get("recoveryComplete") or process_lease_running(directory, state["identity"]["pid"], state["identity"].get("leaseProtocol")):
                        continue
                    state.update(state="abnormal", unconfirmedRange={"afterSequence": state["lastPersistedSequence"],
                                 "lastAcceptedSequence": None, "reason": "进程结束，未保存正常关闭标记"})
                    atomic_json(path, state)
                    recovered = False
                    for name in ("emergency.jsonl", "fatal.jsonl", "panic.jsonl"):
                        emergency = directory / name
                        if not emergency.exists():
                            continue
                        with emergency.open("rb") as source:
                            while True:
                                line = source.readline(EVENT_BYTES + 1)
                                if not line:
                                    break
                                if len(line) > EVENT_BYTES:
                                    raise ValueError("紧急日志记录超过 256 KiB")
                                try:
                                    event = json.loads(line)
                                except ValueError:
                                    continue
                                if event.get("error", {}).get("incidentId"):
                                    if assign_incident(self, event, recovering=True):
                                        self.schedule_report(event["error"]["incidentId"], True)
                                    recovered = True
                    if not recovered:
                        self.record_critical("process.abnormal_exit", "检测到未正常结束的进程", RuntimeError("结束原因未知"),
                                             "PROCESS_ABNORMAL_EXIT", {"source": directory.name, "lastPersistedSequence": state["lastPersistedSequence"]},
                                             {"originRunId": state["identity"]["runId"]})
                    state["recoveryComplete"] = True
                    atomic_json(path, state)
                states = [read_process_state(path.parent) for path in (run / "processes").glob("*/process.json")]
                if run.name != self.identity["runId"] and states and all(state["state"] == "closed" or state.get("recoveryComplete") for state in states):
                    path = run / "run.json"
                    state = json.loads(path.read_text(encoding="utf-8"))
                    if state["state"] != "closed":
                        state.update(state="closed", outcome="abnormal", endedAt=utc_now())
                        atomic_json(path, state)
            for path in (self.root / "incidents").glob("*.json"):
                state = json.loads(path.read_text(encoding="utf-8"))
                if state["state"] in ("pending", "collecting"):
                    self.schedule_report(state["incidentId"], True)
        finally:
            manager.__exit__(None, None, None)

    def _cleanup_staging(self):
        with contextlib.ExitStack() as locks:
            for index in range(2):
                if not locks.enter_context(try_directory_lock(self.root / f"export-{index}.guard")):
                    return
            directory = (self.root / "staging").resolve()
            for source in directory.iterdir():
                if not source.is_dir() or source.is_symlink():
                    continue
                try:
                    uuid.UUID(source.name)
                except ValueError:
                    continue
                if source.resolve().parent != directory:
                    raise ValueError("报告生成文件清理范围无效")
                shutil.rmtree(source)

    def cleanup(self, scheduled=False):
        manager = try_directory_lock if scheduled else directory_lock
        with contextlib.ExitStack() as locks:
            # Test each optional lock before acquiring another one. A compound
            # with statement still enters later contexts when a try-lock fails.
            if not locks.enter_context(manager(self.root / "retention.guard")):
                return False
            if not locks.enter_context(manager(self.root / "capacity.guard")):
                return False
            settings = self.settings
            self._cleanup_staging()
            reports = sorted((self.root / "reports").glob("*.json"), key=lambda path: path.stat().st_mtime)
            report_bytes = sum(path.stat().st_size for path in reports)
            count = len(reports)
            for path in reports:
                metadata = path.stat()
                if time.time() - metadata.st_mtime > settings["reportRetentionDays"] * 86400 or report_bytes > settings["reportBudgetBytes"] or count > settings["reportLimit"]:
                    path.unlink()
                    report_bytes -= metadata.st_size
                    count -= 1
            incidents = [json.loads(path.read_text(encoding="utf-8")) for path in (self.root / "incidents").glob("*.json")]
            def usage(directory):
                total = 0
                for parent, directories, files in os.walk(directory, followlinks=False):
                    directories[:] = [name for name in directories if not name.endswith(".guard")]
                    for name in files:
                        path = Path(parent) / name
                        try:
                            if path.is_file() and not path.is_symlink():
                                total += path.stat().st_size
                        except FileNotFoundError:
                            continue
                return total
            used = usage(self.root) - usage(self.root / "reports")
            runs = sorted((self.root / "runs").iterdir(), key=lambda path: (path / "run.json").stat().st_mtime)
            for run in runs:
                state = json.loads((run / "run.json").read_text(encoding="utf-8"))
                states = [read_process_state(path.parent) for path in (run / "processes").glob("*/process.json")]
                protected = any(state["state"] == "running" or state["state"] == "abnormal" and not state.get("recoveryComplete") for state in states)
                protected = protected or any(process_lease_running(run / "processes" / item["identity"]["processInstanceId"],
                                                                 item["identity"]["pid"], item["identity"].get("leaseProtocol")) for item in states)
                pending = any(item["runId"] == run.name and (item["revision"] == 0 or item["state"] in ("pending", "collecting")) for item in incidents)
                expired = time.time() - (run / "run.json").stat().st_mtime > settings["logRetentionDays"] * 86400
                if state["state"] == "closed" and not protected and not pending and (expired or used > settings["logBudgetBytes"]):
                    if run.resolve().parent != (self.root / "runs").resolve():
                        raise ValueError("日志清理范围无效")
                    size = usage(run)
                    shutil.rmtree(run)
                    used -= size
                    atomic_json(self.root / "retention.json", {"reason": "retention", "runId": run.name, "bytes": size,
                                "eventCount": None, "sequenceRange": None, "unknownReason": "历史文件已经超过保存范围", "timestamp": utc_now()})
            for path in (self.root / "reports").glob("*.index"):
                index = json.loads(path.read_text(encoding="utf-8"))
                if index.get("legacyRoot"):
                    continue
                if Path(index["filename"]).name != index["filename"]:
                    raise ValueError("报告文件标识无效")
                if not (self.root / "reports" / index["filename"]).exists():
                    path.unlink()
            with manager(self.root / "incidents.guard") as acquired:
                if not acquired:
                    return False
                for incident in incidents:
                    if incident["state"] in ("pending", "collecting") or incident["revision"] == 0 or time.time() * 1000 - incident["lastSeenAtMillis"] < settings["reportRetentionDays"] * 86400_000:
                        continue
                    if not (self.root / "runs" / incident["runId"]).exists() and not (self.root / "reports" / f"{incident['reportId']}.index").exists():
                        (self.root / "incidents" / f"{incident['incidentId']}.json").unlink()
                for path in (self.root / "error-refs").glob("*.json"):
                    reference = json.loads(path.read_text(encoding="utf-8"))
                    if not (self.root / "runs" / reference["runId"]).exists() and not (self.root / "incidents" / f"{reference['incidentId']}.json").exists():
                        path.unlink()
            remote = self.root / "remote"
            if remote.exists():
                for process in remote.iterdir():
                    if not process.is_dir():
                        continue
                    for source in process.iterdir():
                        state_path = source / "source.json"
                        if not state_path.is_file():
                            continue
                        state = json.loads(state_path.read_text(encoding="utf-8"))
                        if state.get("controllerRunId") and not (self.root / "runs" / state["controllerRunId"]).exists():
                            if source.resolve().parent != process.resolve():
                                raise ValueError("远程日志清理范围无效")
                            shutil.rmtree(source)
                    if not any(process.iterdir()):
                        process.rmdir()
            return True

    def schedule_report(self, incident_id, force=False):
        with self.report_condition:
            if len(self.pending_reports) >= 4096 and incident_id not in self.pending_reports:
                raise RuntimeError("错误报告队列达到容量限制")
            self.dirty_reports.add(incident_id)
            self.pending_reports.add(incident_id)
            if incident_id not in self.active_reports:
                self.scheduled_reports.setdefault(incident_id, time.monotonic() + 30)
                if force:
                    self.scheduled_reports[incident_id] = time.monotonic()
            elif force:
                self.scheduled_reports[incident_id] = time.monotonic()
            self.report_condition.notify_all()

    def _report_loop(self):
        from runtime_reports import create_report
        while True:
            with self.report_condition:
                while True:
                    ready = next((key for key, due in self.scheduled_reports.items()
                                  if key not in self.active_reports and (self.finalizing_reports or due <= time.monotonic())), None)
                    if ready is not None:
                        incident_id = ready
                        self.active_reports.add(incident_id)
                        self.scheduled_reports.pop(incident_id)
                        self.dirty_reports.discard(incident_id)
                        break
                    self.report_condition.wait(0.1)
            try:
                create_report(self, {"scope": "incident", "incidentId": incident_id})
            except BaseException as error:
                path = self.root / "incidents" / f"{incident_id}.json"
                with directory_lock(self.root / "incidents.guard"):
                    incident = json.loads(path.read_text(encoding="utf-8"))
                    incident.update(state="failed", exportError=redact_text(error))
                    atomic_json(path, incident)
                sys.stderr.write(f"PanoOn REPORT_EXPORT_FAILED: {redact_text(error)}\n")
            finally:
                with self.report_condition:
                    self.active_reports.remove(incident_id)
                    self.last_reports[incident_id] = time.monotonic()
                    if incident_id in self.dirty_reports:
                        self.scheduled_reports.setdefault(incident_id, time.monotonic() + 30)
                    else:
                        self.pending_reports.remove(incident_id)
                    self.report_condition.notify_all()
