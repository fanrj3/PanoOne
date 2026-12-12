"""Offline regressions for the metadata runtime's shared diagnostic locks.

Run with the runtime build environment; no project outside the temporary test
directory is opened and no download or network request is made.
"""
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid
from unittest.mock import patch

REPOSITORY = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPOSITORY / "mapillary-runtime"))

from runtime_log_capacity import reserve_events
from runtime_log_writer import RuntimeLogger, directory_lock


class MetadataCapacityContention(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="panoon-metadata-locks-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name) / "logs"
        self.root.mkdir()
        for name in ("runs", "incidents", "reports", "staging", "error-refs"):
            (self.root / name).mkdir()
        self.directory = self.root / "runs" / "run" / "processes" / "process"
        self.directory.mkdir(parents=True)

    def cleanup_logger(self):
        # Exercise real retention code without creating a writer or threads.
        logger = RuntimeLogger.__new__(RuntimeLogger)
        logger.root = self.root
        from runtime_logging import logging_settings
        logger.settings = logging_settings(self.root)
        return logger

    def test_capacity_defers_immediately_and_recovers(self):
        with directory_lock(self.root / "capacity.guard"):
            started = time.monotonic()
            self.assertEqual(reserve_events(self.root, self.directory, 512), 0)
            self.assertLess(time.monotonic() - started, 2)
            omission = json.loads((self.root / "capacity-omission.json").read_text(encoding="utf-8"))
            self.assertEqual(omission["cause"], "capacityContention")
            self.assertTrue(omission["unknownEventCount"])
            self.assertFalse((self.root / "capacity.json").exists())
        self.assertGreaterEqual(reserve_events(self.root, self.directory, 512), 512)

    def test_scheduled_cleanup_does_not_wait_for_unneeded_capacity_lock(self):
        logger = self.cleanup_logger()
        with directory_lock(self.root / "retention.guard"), directory_lock(self.root / "capacity.guard"):
            started = time.monotonic()
            self.assertFalse(logger.cleanup(scheduled=True))
            self.assertLess(time.monotonic() - started, 2)

    def test_scheduled_cleanup_defers_when_capacity_is_busy(self):
        logger = self.cleanup_logger()
        with directory_lock(self.root / "capacity.guard"):
            started = time.monotonic()
            self.assertFalse(logger.cleanup(scheduled=True))
            self.assertLess(time.monotonic() - started, 2)

    def test_scheduled_cleanup_defers_when_incident_index_is_busy_then_recovers(self):
        self.directory.rmdir()
        self.directory.parent.rmdir()
        self.directory.parent.parent.rmdir()
        logger = self.cleanup_logger()
        with directory_lock(self.root / "incidents.guard"):
            started = time.monotonic()
            self.assertFalse(logger.cleanup(scheduled=True))
            self.assertLess(time.monotonic() - started, 2)
        self.assertTrue(logger.cleanup(scheduled=True))

    def test_capacity_does_not_hide_corrupt_ledger_or_write_failure(self):
        (self.root / "capacity.json").write_text("{", encoding="utf-8")
        with self.assertRaises(json.JSONDecodeError):
            reserve_events(self.root, self.directory, 512)
        with directory_lock(self.root / "capacity.guard"), patch(
                "runtime_log_capacity.atomic_json", side_effect=PermissionError("disk-write-failed")):
            with self.assertRaisesRegex(PermissionError, "disk-write-failed"):
                reserve_events(self.root, self.directory, 512)

    def test_writer_survives_former_fatal_timeout_preserves_error_and_resumes(self):
        # A separate process is essential: a writer failure calls os._exit(74).
        worker = r'''
import json, sys, time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from runtime_log_writer import RuntimeLogger
logger = RuntimeLogger(root=Path(sys.argv[2]))
critical = logger.record_critical("operation.failed", "contention-error", RuntimeError("preserved-critical-cause"), "TEST_CRITICAL")
logger.flush_logs()
print(json.dumps({"ready": True, "directory": str(logger.directory), "critical": critical["eventId"]}), flush=True)
sys.stdin.readline()
time.sleep(1.1)
event = logger.record_event("info", "operation.started", "normal-writing-resumed")
logger.flush_logs()
logger.close()
print(json.dumps({"resumed": event["eventId"]}), flush=True)
'''
        with directory_lock(self.root / "capacity.guard"):
            child = subprocess.Popen([sys.executable, "-c", worker,
                str(REPOSITORY / "mapillary-runtime"), str(self.root)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                encoding="utf-8", env={**os.environ, "PYTHONIOENCODING": "utf-8"},
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
            self.addCleanup(lambda: child.kill() if child.poll() is None else None)
            output = queue.Queue()
            threading.Thread(target=lambda: output.put(child.stdout.readline()), daemon=True).start()
            ready = json.loads(output.get(timeout=15))
            self.assertTrue(ready["ready"])
            time.sleep(6.1)
            self.assertIsNone(child.poll(), "The writer exited while only the ledger lock was busy")
            emergency = (Path(ready["directory"]) / "emergency.jsonl").read_text(encoding="utf-8")
            self.assertIn(ready["critical"], emergency)
            self.assertIn("preserved-critical-cause", emergency)
        stdout, stderr = child.communicate("resume\n", timeout=30)
        self.assertEqual(child.returncode, 0, stderr)
        self.assertNotIn("LOG_WRITE_FAILED", stderr)
        resumed = json.loads(stdout)["resumed"]
        events = (Path(ready["directory"]) / "events.jsonl").read_text(encoding="utf-8")
        self.assertIn(resumed, events)
        self.assertFalse((Path(ready["directory"]) / "fatal.jsonl").exists())

    def test_managed_metadata_finalizes_only_its_own_incident(self):
        run_id = str(uuid.uuid4())
        other_id = str(uuid.uuid4())
        other_path = self.root / "incidents" / f"{other_id}.json"
        other_record = json.dumps({"incidentId": other_id, "runId": run_id, "state": "pending", "context": {}})
        other_path.write_text(other_record, encoding="utf-8")
        env = {"PANOON_LOG_RUN_ID": run_id, "PANOON_LOG_PARENT_PROCESS_ID": str(uuid.uuid4())}
        with patch.dict(os.environ, env), patch.object(RuntimeLogger, "recover_processes") as recover:
            logger = RuntimeLogger(component="metadata", root=self.root)
            try:
                own = logger.record_critical("operation.failed", "metadata test", ValueError("own error"), "TEST_ERROR")
                logger.record_event("info", "operation.finished", "operation complete")
            finally:
                logger.close()
            recover.assert_not_called()
        self.assertEqual(other_path.read_text(encoding="utf-8"), other_record)
        incident_id = own["error"]["incidentId"]
        incident = json.loads((self.root / "incidents" / f"{incident_id}.json").read_text(encoding="utf-8"))
        self.assertEqual(incident["state"], "ready")
        self.assertEqual(incident["archivedEventId"], own["eventId"])

    def test_real_session_open_survives_capacity_contention(self):
        # fetch.py is the exact entry point frozen into the desktop sidecar.
        try:
            import jsonschema, ijson, shapely, streetlevel, mapbox_vector_tile, mercantile
        except ImportError as error:
            self.skipTest(f"Use the runtime build Python for session_open: {error}")
        project = Path(self.temporary.name) / "项目 中文 with spaces"
        project.mkdir()
        env = {**os.environ, "PYTHONIOENCODING": "utf-8",
               "PANOON_DIAGNOSTICS_DIR": str(self.root)}
        with directory_lock(self.root / "capacity.guard"):
            child = subprocess.Popen([sys.executable, str(REPOSITORY / "mapillary-runtime" / "fetch.py")],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                encoding="utf-8", env=env,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
            self.addCleanup(lambda: child.kill() if child.poll() is None else None)
            # Keep the global lock across the old five-second fatal boundary.
            time.sleep(6.1)
            self.assertIsNone(child.poll(), "Metadata initialization died before receiving session_open")
            request = {"action": "session_open", "workspaceDir": str(project), "operationModules": []}
            stdout, stderr = child.communicate(json.dumps(request), timeout=30)
        self.assertEqual(child.returncode, 0, stderr)
        self.assertNotIn("LOG_WRITE_FAILED", stderr)
        self.assertTrue((project / "session.json").is_file())
        self.assertIn("workspace", stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
