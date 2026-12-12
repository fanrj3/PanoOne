from collections import deque
from copy import deepcopy
import json
import time


SUMMARY_SECONDS = 30
RECENT_BYTES = 512 * 1024
RECENT_EVENTS = 256


def group_key(item):
    context, data = item.get("context", {}), item.get("data", {})
    return json.dumps([context.get("jobId"), context.get("taskId"), item.get("component"),
                       data.get("endpointName"), data.get("action"), data.get("stage"), data.get("childPid")])


def error_key(item):
    error = item.get("error") or {}
    summary = item.get("data", {}).get("summary")
    return json.dumps([group_key(item), item.get("context", {}).get("executionId"), error.get("code"),
                       error.get("name"), item.get("data", {}).get("statusCode"), item.get("level"), item["event"],
                       None if error else summary.get("text", item["message"]) if isinstance(summary, dict) else item["message"]])


class LogPolicy:
    def __init__(self):
        self.recent = deque()
        self.recent_bytes = 0
        self.groups = {}
        self.errors = {}
        self.started = time.monotonic()

    def confirmed(self, item):
        previous = self.errors.get(error_key(item))
        if previous and previous["last"].get("error") and item.get("error"):
            previous["last"]["error"]["incidentId"] = item["error"]["incidentId"]

    def receipt(self, item):
        previous = self.errors.get(error_key(item))
        if previous and previous["last"].get("error") and item.get("error"):
            item["error"]["incidentId"] = previous["last"]["error"]["incidentId"]
        return item

    def remember(self, item):
        size = len(json.dumps(item, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        if size > RECENT_BYTES:
            return
        while len(self.recent) >= RECENT_EVENTS or self.recent_bytes + size > RECENT_BYTES:
            self.recent_bytes -= self.recent.popleft()[1]
        self.recent.append((deepcopy(item), size))
        self.recent_bytes += size

    def summarize(self, item):
        key = group_key(item)
        if len(self.groups) >= 63 and key not in self.groups:
            key = "other"
        data, context = item.get("data", {}), item.get("context", {})
        group = self.groups.setdefault(key, {"jobId": context.get("jobId"), "taskId": context.get("taskId"),
            "component": item.get("component"), "endpointName": data.get("endpointName"), "action": data.get("action"),
            "stage": data.get("stage"), "combined": key == "other", "count": 0, "successCount": 0, "failedCount": 0,
            "retryCount": 0, "bytesRead": 0, "bytesWritten": 0, "durationMs": 0,
            "minimumDurationMs": None, "maximumDurationMs": 0, "lastProgress": None})
        group["count"] += 1
        if not item["event"].endswith(".started"):
            failed = item.get("error") or (data.get("statusCode") or 0) >= 400 or data.get("outcome") in ("failed", "httpError", "retryableFailure")
            if failed or data.get("outcome") != "cancelled" and item["event"].endswith(".finished"):
                group["failedCount" if failed else "successCount"] += 1
            if (data.get("attempt") or 0) > 1:
                group["retryCount"] += 1
            for field in ("bytesRead", "bytesWritten"):
                if isinstance(data.get(field), (int, float)):
                    group[field] += data[field]
            if isinstance(data.get("durationMs"), (int, float)):
                duration = data["durationMs"]
                group["durationMs"] += duration
                group["minimumDurationMs"] = min(duration if group["minimumDurationMs"] is None else group["minimumDurationMs"], duration)
                group["maximumDurationMs"] = max(group["maximumDurationMs"], duration)
        if isinstance(data.get("completed"), (int, float)):
            group["lastProgress"] = {"completed": data["completed"], "total": data.get("total")}

    def observe(self, item, debug):
        output = self.drain(False)
        routine = item["level"] in ("info", "debug") and item.get("data", {}).get("outcome") != "cancelled" and (
            item["event"].startswith(("network.", "file.")) or item["event"] == "operation.progress"
            or item["message"] == "元信息处理进度"
            or item.get("data", {}).get("action") in ("sync_download_progress", "get_distributed_job", "check_service_status"))
        if (item["event"].endswith(".finished") and not item.get("error") and item["level"] in ("info", "debug")
                and item["data"].get("outcome") not in ("cancelled", "failed", "httpError", "retryableFailure")
                and (item["data"].get("statusCode") or 0) < 400):
            for key, previous in list(self.errors.items()):
                if group_key(previous["last"]) != group_key(item):
                    continue
                if previous["count"]:
                    event = deepcopy(previous["last"])
                    event["generated"] = True
                    event["data"]["summary"] = {"occurrences": previous["count"], "repeated": True}
                    output.append(event)
                del self.errors[key]
        if routine:
            self.summarize(item)
            if debug:
                output.append(item)
            else:
                self.remember(item)
            return output
        if item["level"] in ("warn", "error"):
            self.summarize(item)
            key = error_key(item)
            previous = self.errors.get(key)
            if previous:
                if item.get("error") and previous["last"].get("error"):
                    item["error"]["incidentId"] = previous["last"]["error"]["incidentId"]
                if item.get("error"):
                    previous["last"] = deepcopy(item)
                    previous["updated"] = time.monotonic()
                    output.append(item)
                    return output
                previous["count"] += 1
                previous["last"] = deepcopy(item)
                return output
            if len(self.errors) >= 64:
                output.extend(self.drain(True))
                self.errors.clear()
            self.errors[key] = {"last": deepcopy(item), "count": 0, "updated": time.monotonic()}
        if item["level"] in ("error", "fatal"):
            job, operation = item["context"].get("jobId"), item["context"].get("operationId")
            retained = deque()
            for recent, size in self.recent:
                if not job and not operation or job and recent["context"].get("jobId") == job or operation and recent["context"].get("operationId") == operation:
                    output.append(recent)
                    self.recent_bytes -= size
                else:
                    retained.append((recent, size))
            self.recent = retained
        output.append(item)
        return output

    def drain(self, force):
        output = []
        elapsed = time.monotonic() - self.started
        if not force and elapsed < SUMMARY_SECONDS:
            return output
        retained = deque()
        for item, size in self.recent:
            related = any(not error["last"]["context"].get("jobId") and not error["last"]["context"].get("operationId")
                or any(error["last"]["context"].get(key) and error["last"]["context"].get(key) == item["context"].get(key)
                       for key in ("jobId", "operationId")) for error in self.errors.values())
            if related:
                output.append(item)
                self.recent_bytes -= size
            else:
                retained.append((item, size))
        self.recent = retained
        if self.groups:
            output.append({"generated": True, "level": "info", "event": "telemetry.summary", "message": "任务运行统计",
                           "data": {"windowMs": elapsed * 1000, "summary": {"groups": list(self.groups.values())}}, "context": {}, "error": None})
            self.groups.clear()
        for key, repeated in list(self.errors.items()):
            if repeated["count"]:
                item = deepcopy(repeated["last"])
                summary = item["data"].get("summary")
                item["data"]["summary"] = {**(summary if isinstance(summary, dict) else {}), "occurrences": repeated["count"], "repeated": True}
                item["generated"] = True
                output.append(item)
                repeated["count"] = 0
                repeated["updated"] = time.monotonic()
            elif time.monotonic() - repeated["updated"] >= 60:
                del self.errors[key]
        self.started = time.monotonic()
        return output
