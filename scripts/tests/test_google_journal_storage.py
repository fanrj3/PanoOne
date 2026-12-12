import json
import os
import sys
import unittest
import uuid
from pathlib import Path

import ijson
from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

from google_storage import GoogleJournalCache, download_google_result
from runtime_logging import get_logger


class GoogleJournalStorageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ.setdefault("PANOON_DIAGNOSTICS_DIR",
            str(ROOT / ".integration" / "google-journal-storage" / "diagnostics" / uuid.uuid4().hex))
        with (ROOT / "service-runtime" / "observability" / "runtime-event.schema.json").open(encoding="utf-8") as stream:
            cls.validator = Draft202012Validator(json.load(stream))

    def setUp(self):
        self.directory = ROOT / ".integration" / "google-journal-storage" / uuid.uuid4().hex
        self.directory.mkdir(parents=True)
        self.job_id = str(uuid.uuid4())
        self.execution_id = str(uuid.uuid4())

    def snapshot(self, state="ready", committed=0, **result):
        return {"jobId": self.job_id, "executionId": self.execution_id,
                "result": {"journalState": state, "journalBytes": committed, **result}}

    def recorded_error(self, error):
        logger = get_logger()
        logger.flush_logs()
        with (logger.directory / "events.jsonl").open("rb") as stream:
            events = list(ijson.items(stream, "", multiple_values=True, use_float=True))
        for event in events:
            self.validator.validate(event)
        return next(event for event in events if event["event"] == "journal.sync.failed"
                    and event["error"]["errorId"] == error.panoon_diagnostics["errorId"])

    def write_cache(self, records):
        data = "".join(json.dumps(record, ensure_ascii=False) + "\n" for record in records).encode("utf-8")
        (self.directory / "google-journal.ndjson").write_bytes(data)
        (self.directory / "google-journal-state.json").write_text(
            json.dumps({"jobId": self.job_id, "committedBytes": len(data)}), encoding="utf-8")

    def test_supported_versions_survive_reopening(self):
        for version in (1, 2, 3):
            with self.subTest(version=version):
                header = {"type": "header", "version": version}
                if version >= 2:
                    header.update(plannerVersion="polygon-components-v2", geometryFingerprint="sha256:region")
                if version == 3:
                    header.update(collectionPlannerVersion="gsv-collection-units-v1",
                                  collectionPlanFingerprint="sha256:collection")
                self.write_cache([header])
                cache = GoogleJournalCache(self.directory, self.job_id)
                self.assertEqual(cache.records(), [])
                self.assertEqual(GoogleJournalCache(self.directory, self.job_id).records(), [])
                stored = json.loads(cache.path.read_text(encoding="utf-8"))
                self.assertEqual(stored, header)

    def test_unsupported_versions_are_rejected(self):
        for version in (0, 4, "3", None):
            with self.subTest(version=version):
                self.write_cache([{"type": "header", "version": version}])
                with self.assertRaisesRegex(ValueError, "版本记录"):
                    GoogleJournalCache(self.directory, self.job_id).records()

    def test_repeated_header_and_invalid_records_are_rejected(self):
        invalid_records = (
            {"type": "header", "version": 3},
            {"type": "result", "item": {}},
            {"type": "probe"},
            {"type": "unknown"},
        )
        for record in invalid_records:
            with self.subTest(record=record):
                self.write_cache([{"type": "header", "version": 3}, record])
                with self.assertRaises(ValueError):
                    GoogleJournalCache(self.directory, self.job_id).records()

    def test_cached_job_identity_is_required(self):
        self.write_cache([{"type": "header", "version": 3}])
        with self.assertRaisesRegex(ValueError, "采集任务不一致"):
            GoogleJournalCache(self.directory, str(uuid.uuid4()))

    def test_confirmed_bytes_must_exist(self):
        self.write_cache([{"type": "header", "version": 3}])
        path = self.directory / "google-journal.ndjson"
        path.write_bytes(path.read_bytes()[:-1])
        with self.assertRaisesRegex(ValueError, "缺少已经确认的记录"):
            GoogleJournalCache(self.directory, self.job_id)

    def test_checking_preserves_confirmed_cache(self):
        self.write_cache([{"type": "header", "version": 3}])
        cache = GoogleJournalCache(self.directory, self.job_id)
        before = cache.path.read_bytes(), cache.state_path.read_bytes()
        snapshot = self.snapshot("checking", None, journalCheckProgress={"checkedBytes": 0, "totalBytes": cache.offset})
        self.assertEqual(cache.check_state(snapshot), "checking")
        with self.assertRaisesRegex(RuntimeError, "检查尚未完成"):
            cache.sync("http://127.0.0.1:1", "/v1/area/jobs/" + self.job_id, snapshot)
        self.assertEqual((cache.path.read_bytes(), cache.state_path.read_bytes()), before)
        self.assertFalse((self.directory / "google-journal-download.part").exists())
        cache.sync("http://127.0.0.1:1", "/v1/area/jobs/" + self.job_id, self.snapshot(committed=cache.offset))
        self.assertEqual((cache.path.read_bytes(), cache.state_path.read_bytes()), before)

    def test_empty_ready_journal_does_not_create_cache_files(self):
        cache = GoogleJournalCache(self.directory, self.job_id)
        cache.sync("http://127.0.0.1:1", "/v1/area/jobs/" + self.job_id, self.snapshot())
        self.assertEqual(cache.offset, 0)
        self.assertFalse(cache.path.exists())
        self.assertFalse(cache.state_path.exists())

    def test_failed_journal_reports_service_error_and_lengths(self):
        self.write_cache([{"type": "header", "version": 3}])
        cache = GoogleJournalCache(self.directory, self.job_id)
        with self.assertRaisesRegex(RuntimeError, "已经确认的 journal 前缀缺失") as caught:
            cache.check_state(self.snapshot("failed", 0, journalError="已经确认的 journal 前缀缺失"))
        event = self.recorded_error(caught.exception)
        self.assertEqual(event["data"]["summary"], {"journalBytes": 0, "committedBytes": cache.offset,
            "jobId": self.job_id, "executionId": self.execution_id, "journalState": "failed"})
        self.assertEqual(event["error"]["code"], "AREA_JOURNAL_SYNC_FAILED")

    def test_invalid_journal_lengths_are_rejected_before_transfer(self):
        cache = GoogleJournalCache(self.directory, self.job_id)
        for committed in (None, True, False, -1, 1.5, "0"):
            with self.subTest(committed=committed):
                with self.assertRaisesRegex(ValueError, "非负整数"):
                    cache.sync("http://127.0.0.1:1", "/v1/area/jobs/" + self.job_id, self.snapshot(committed=committed))
                self.assertEqual(cache.offset, 0)
                self.assertFalse(cache.path.exists())
                self.assertFalse(cache.state_path.exists())

    def test_shorter_ready_journal_reports_both_lengths(self):
        self.write_cache([{"type": "header", "version": 3}])
        cache = GoogleJournalCache(self.directory, self.job_id)
        before = cache.path.read_bytes(), cache.state_path.read_bytes()
        with self.assertRaisesRegex(ValueError, "小于本地已确认长度") as caught:
            cache.sync("http://127.0.0.1:1", "/v1/area/jobs/" + self.job_id, self.snapshot())
        event = self.recorded_error(caught.exception)
        self.assertEqual(event["data"]["summary"], {"journalBytes": 0, "committedBytes": cache.offset,
            "jobId": self.job_id, "executionId": self.execution_id, "journalState": "ready"})
        self.assertEqual((cache.path.read_bytes(), cache.state_path.read_bytes()), before)

    def test_missing_journal_state_requires_service_capability(self):
        cache = GoogleJournalCache(self.directory, self.job_id)
        snapshot = self.snapshot()
        del snapshot["result"]["journalState"]
        with self.assertRaisesRegex(RuntimeError, "area-journal-recovery-v1"):
            cache.check_state(snapshot)

    def test_unknown_journal_state_is_rejected(self):
        cache = GoogleJournalCache(self.directory, self.job_id)
        with self.assertRaisesRegex(ValueError, "状态无效"):
            cache.check_state(self.snapshot("unknown"))

    def test_boolean_local_length_is_rejected(self):
        (self.directory / "google-journal-state.json").write_text(
            json.dumps({"jobId": self.job_id, "committedBytes": False}), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "本地 journal 缓存长度无效"):
            GoogleJournalCache(self.directory, self.job_id)

    def test_result_download_requires_ready_journal(self):
        for state, message in (("checking", "检查尚未完成"), ("failed", "已经确认的 journal 前缀缺失")):
            with self.subTest(state=state):
                with self.assertRaisesRegex(RuntimeError, message):
                    download_google_result("http://127.0.0.1:1", "/result", self.directory,
                        self.snapshot(state, None, journalError="已经确认的 journal 前缀缺失"))
                self.assertFalse((self.directory / "google-result-download.part").exists())
                self.assertFalse((self.directory / "google-result.json").exists())

    def test_result_download_requires_recovery_capability(self):
        snapshot = self.snapshot()
        del snapshot["result"]["journalState"]
        with self.assertRaisesRegex(RuntimeError, "area-journal-recovery-v1"):
            download_google_result("http://127.0.0.1:1", "/result", self.directory, snapshot)


if __name__ == "__main__":
    unittest.main()
