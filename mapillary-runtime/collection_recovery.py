import time
import threading
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

import requests

RETRY_DELAYS = (30, 60, 120, 240, 300)
STALL_SECONDS = 15 * 60


class CollectionRequestError(RuntimeError):
    def __init__(self, message, retry_after=0):
        super().__init__(message)
        self.retry_after = retry_after


def retry_after_seconds(value):
    if not value:
        return 0
    if value.isdecimal():
        return int(value)
    return max(0, (parsedate_to_datetime(value) - datetime.now(timezone.utc)).total_seconds())


class CollectionRecovery:
    def __init__(self, state, save, emit):
        self.state = state
        self.save = save
        self.emit = emit
        self.lock = threading.Lock()
        if self.state.get("status") == "failed":
            self.state.update(consecutiveFailures=0, recoveryAttempt=False, lastProgressAtMillis=int(time.time() * 1000), nextRetryAtMillis=None, status="running")
        self.state.setdefault("consecutiveFailures", 0)
        self.state.setdefault("lastProgressAtMillis", int(time.time() * 1000))

    def progress(self):
        with self.lock:
            self.state.update(consecutiveFailures=0, lastProgressAtMillis=int(time.time() * 1000),
                              nextRetryAtMillis=None, status="running", recoveryAttempt=False)
            self.save()

    def run(self, operation):
        while True:
            try:
                return operation()
            except (CollectionRequestError, requests.ConnectionError, requests.Timeout) as error:
                failures = self.state["consecutiveFailures"] + int(self.state.get("recoveryAttempt", False))
                self.state.update(consecutiveFailures=failures, lastError=str(error), recoveryAttempt=True)
                elapsed = time.time() - self.state["lastProgressAtMillis"] / 1000
                if failures >= 5 or elapsed >= STALL_SECONDS:
                    self.state.update(status="failed", nextRetryAtMillis=None)
                    self.save()
                    raise RuntimeError("元信息自动恢复已停止：连续失败达到 5 次或连续 15 分钟没有有效进展。" + str(error)) from error
                delay = max(RETRY_DELAYS[failures], getattr(error, "retry_after", 0))
                deadline = self.state["lastProgressAtMillis"] / 1000 + STALL_SECONDS
                retry_at = min(time.time() + delay, deadline)
                self.state.update(status="waiting", nextRetryAtMillis=int(retry_at * 1000))
                self.save()
                self.emit(stage="recovering", recovery=dict(self.state))
                while time.time() < retry_at:
                    time.sleep(min(1, retry_at - time.time()))
                if time.time() >= deadline:
                    self.state.update(status="failed", nextRetryAtMillis=None)
                    self.save()
                    raise RuntimeError("元信息自动恢复已停止：连续 15 分钟没有有效进展。") from error
