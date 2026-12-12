import copy
import json
import shutil
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

import operations
from fetch import FetchManager
from session_sources import normalize_record
from sessions import run_session


PROVIDERS = ("google", "mapillary")
COUNT = 60
BASE_LATITUDE, BASE_LONGITUDE = 31.2304, 121.4737
OPS = ("==", "!=", ">", ">=", "<", "<=", "contains", "not_contains", "empty", "not_empty")


def build_items(provider, count=COUNT):
    items = []
    for index in range(count):
        if provider == "mapillary":
            item = {
                "id": str(200000000000 + index),
                "captured_at": (datetime(2018, 1, 1, tzinfo=timezone.utc) + timedelta(days=index * 37)).isoformat(),
                "geometry": {"type": "Point", "coordinates": [round(BASE_LONGITUDE + index * 0.0001, 6), round(BASE_LATITUDE + index * 0.0001, 6)]},
                "is_pano": index % 3 == 0,
                "camera_type": ("spherical", "perspective", "fisheye")[index % 3],
                "creator": ("User_A", "user_b", "GUEST")[index % 3],
                "heading": None if index % 7 == 0 else round(index * 6.0, 1),
                "width": 2048 if index % 2 == 0 else 1024,
                "height": 1024,
                "sequence": f"seq-{index % 5}",
            }
        else:
            item = {
                "id": f"google-{index:04d}",
                "latitude": round(BASE_LATITUDE + index * 0.0001, 6),
                "longitude": round(BASE_LONGITUDE + index * 0.0001, 6),
                "date": {"year": 2018 + index % 8, "month": 1 + index % 12, "day": 1 + index % 28},
                "heading": None if index % 7 == 0 else round(index * 6.0, 1),
                "width": 2048 if index % 2 == 0 else 1024,
                "height": 1024,
                "capture_type": ("current", "historic")[index % 2],
                "camera_type": ("spherical", "perspective", "fisheye")[index % 3],
                "creator": ("User_A", "user_b", "GUEST")[index % 3],
            }
        if index % 11 == 0:
            item.pop("creator", None)
        elif index % 13 == 0:
            item["creator"] = ""
        if index % 17 == 0:
            item.pop("heading", None)
        items.append(item)
    return items


def keyvalue_step(conditions, logic="and"):
    return {"name": "filter_by_keyvalue", "logic": logic, "conditions": conditions}


class KeyvalueFilter(unittest.TestCase):
    records = {}
    overrides = {}

    @classmethod
    def setUpClass(cls):
        cls.records = {provider: [normalize_record(item, provider) for item in build_items(provider)] for provider in PROVIDERS}

    def execute(self, provider, step, records=None):
        source = self.records[provider] if records is None else records
        events = []

        def emit(**value):
            events.append(value)

        result, reports, dependencies = operations.execute_steps(source, [step], provider, emit)
        self.assertEqual(dependencies, [])
        self.assertEqual(len(reports), 1)
        self.assertTrue(events)
        self.assertEqual(events[-1]["images"], len(result))
        return result, reports[0]

    def assert_conserved(self, provider, step, records=None):
        source = self.records[provider] if records is None else records
        preserved = copy.deepcopy(source)
        result, report = self.execute(provider, step, records)
        self.assertEqual(source, preserved, "处理操作修改了输入记录")
        self.assertEqual(report["before"], len(source))
        self.assertEqual(report["before"], report["unsupported"] + report["filtered"] + report["after"])
        self.assertEqual(report["after"], len(result))
        self.assertEqual(report["unsupported"], len(report["excludedRecords"]))
        identifiers = [row["id"] for row in result]
        self.assertEqual(len(identifiers), len(set(identifiers)))
        self.assertTrue(set(identifiers) <= {row["id"] for row in source})
        return result, report

    def expected_ids(self, provider, predicate, records=None):
        source = self.records[provider] if records is None else records
        return {row["id"] for row in source if predicate(row)}

    def test_catalog_contract(self):
        for provider in PROVIDERS:
            catalog = {item["name"]: item for item in operations.catalog(provider)}
            with self.subTest(provider=provider):
                self.assertIn("filter_by_keyvalue", catalog)
                item = catalog["filter_by_keyvalue"]
                self.assertEqual(len(item["labels"]), 4)
                self.assertTrue(all(isinstance(label, str) and label.strip() for label in item["labels"]))
                self.assertEqual(item["operationSource"], {"kind": "builtin"})
                self.assertEqual(item["defaults"], {"name": "filter_by_keyvalue", "logic": "and", "conditions": []})
                self.assertEqual([field["key"] for field in item["fields"]], ["logic", "conditions"])
                self.assertEqual(item["fields"][0]["type"], "choice")
                self.assertEqual(item["fields"][0]["choices"], ["and", "or"])
                self.assertEqual(set(item["fields"][0]["choiceLabels"]), {"and", "or"})
                self.assertEqual(item["fields"][1]["type"], "json")
                self.assertEqual(item["requiredFields"], [])

    def test_parameter_validation(self):
        invalid = [
            keyvalue_step([]),
            keyvalue_step([{"key": "", "op": "==", "value": 1}]),
            keyvalue_step([{"key": "heading", "op": "~", "value": 1}]),
            keyvalue_step([{"key": "heading", "op": "=="}]),
            keyvalue_step([{"key": "heading", "op": "==", "value": None}]),
            keyvalue_step([{"key": "heading", "op": "contains"}]),
            keyvalue_step([{"key": "heading", "op": "==", "value": 1}], logic="xor"),
            {"name": "filter_by_keyvalue", "conditions": [{"key": "heading", "op": "empty"}], "logic": "and", "unknown": 1},
            {"name": "filter_by_keyvalue", "conditions": "[]"},
            {"name": "filter_by_keyvalue"},
        ]
        for step in invalid:
            with self.subTest(step=step), self.assertRaises(ValueError):
                self.execute("mapillary", step)

    def test_equality_numeric_and_string(self):
        for provider in PROVIDERS:
            records = self.records[provider]
            year_key = "date.year" if provider == "google" else "captured_at"
            if provider == "google":
                target = records[3]["date"]["year"]
                expected = {row["id"] for row in records if row.get("date", {}).get("year") == target}
            else:
                target = records[3]["captured_at"]
                expected = {row["id"] for row in records if row.get("captured_at") == target}
            with self.subTest(provider=provider, case="number"):
                result, _ = self.assert_conserved(provider, keyvalue_step([{"key": year_key, "op": "==", "value": target}]))
                self.assertEqual({row["id"] for row in result}, expected)
            with self.subTest(provider=provider, case="numeric string"):
                result, _ = self.assert_conserved(provider, keyvalue_step([{"key": year_key, "op": "==", "value": str(target)}]))
                self.assertEqual({row["id"] for row in result}, expected)
            with self.subTest(provider=provider, case="not equal"):
                result, _ = self.assert_conserved(provider, keyvalue_step([{"key": year_key, "op": "!=", "value": target}]))
                self.assertEqual({row["id"] for row in result}, {row["id"] for row in records} - expected)
            with self.subTest(provider=provider, case="string"):
                result, _ = self.assert_conserved(provider, keyvalue_step([{"key": "camera_type", "op": "==", "value": "spherical"}]))
                self.assertEqual({row["id"] for row in result}, self.expected_ids(provider, lambda row: row.get("camera_type") == "spherical"))

    def test_range_operators(self):
        for provider in PROVIDERS:
            records = self.records[provider]
            with self.subTest(provider=provider, case=">="):
                result, _ = self.assert_conserved(provider, keyvalue_step([{"key": "width", "op": ">=", "value": 2048}]))
                self.assertEqual({row["id"] for row in result}, self.expected_ids(provider, lambda row: row.get("width", 0) >= 2048))
            with self.subTest(provider=provider, case="< numeric string"):
                result, _ = self.assert_conserved(provider, keyvalue_step([{"key": "width", "op": "<", "value": "2048"}]))
                self.assertEqual({row["id"] for row in result}, self.expected_ids(provider, lambda row: row.get("width", 0) < 2048))
            with self.subTest(provider=provider, case="range on text target"):
                result, report = self.assert_conserved(provider, keyvalue_step([{"key": "width", "op": ">", "value": "wide"}]))
                self.assertEqual(result, [])
                self.assertEqual(report["filtered"], report["eligible"])
            with self.subTest(provider=provider, case="<= inclusive"):
                result, _ = self.assert_conserved(provider, keyvalue_step([{"key": "heading", "op": "<=", "value": 12.0}]))
                self.assertEqual({row["id"] for row in result}, self.expected_ids(provider, lambda row: row.get("heading") is not None and row["heading"] <= 12.0))

    def test_contains_casefold(self):
        for provider in PROVIDERS:
            records = self.records[provider]
            expected = self.expected_ids(provider, lambda row: isinstance(row.get("creator"), str) and "user" in row["creator"].casefold())
            with self.subTest(provider=provider, case="contains"):
                result, _ = self.assert_conserved(provider, keyvalue_step([{"key": "creator", "op": "contains", "value": "USER"}]))
                self.assertEqual({row["id"] for row in result}, expected)
            with self.subTest(provider=provider, case="not_contains"):
                result, report = self.assert_conserved(provider, keyvalue_step([{"key": "creator", "op": "not_contains", "value": "guest"}]))
                eligible = {row["id"] for row in records if row.get("creator") not in (None, "")}
                guest = {row["id"] for row in records if isinstance(row.get("creator"), str) and "guest" in row["creator"].casefold()}
                self.assertEqual({row["id"] for row in result}, eligible - guest)
                self.assertEqual(report["unsupported"], len(records) - len(eligible))
            with self.subTest(provider=provider, case="empty target"):
                result, report = self.assert_conserved(provider, keyvalue_step([{"key": "creator", "op": "contains", "value": ""}]))
                eligible = {row["id"] for row in records if row.get("creator") not in (None, "")}
                self.assertEqual({row["id"] for row in result}, eligible)

    def test_empty_not_empty(self):
        for provider in PROVIDERS:
            records = self.records[provider]
            empty = self.expected_ids(provider, lambda row: row.get("heading") in (None, ""))
            with self.subTest(provider=provider, case="empty"):
                result, report = self.assert_conserved(provider, keyvalue_step([{"key": "heading", "op": "empty"}]))
                self.assertEqual({row["id"] for row in result}, empty)
                self.assertEqual(report["unsupported"], 0)
            with self.subTest(provider=provider, case="not_empty"):
                result, report = self.assert_conserved(provider, keyvalue_step([{"key": "heading", "op": "not_empty"}]))
                self.assertEqual({row["id"] for row in result}, {row["id"] for row in records} - empty)
                self.assertEqual(report["unsupported"], 0)
            with self.subTest(provider=provider, case="missing key is empty"):
                result, _ = self.assert_conserved(provider, keyvalue_step([{"key": "no_such_field", "op": "empty"}]))
                self.assertEqual(len(result), len(records))
                result, _ = self.assert_conserved(provider, keyvalue_step([{"key": "no_such_field", "op": "not_empty"}]))
                self.assertEqual(result, [])

    def test_and_or(self):
        for provider in PROVIDERS:
            conditions = [{"key": "camera_type", "op": "==", "value": "spherical"}, {"key": "width", "op": ">=", "value": 2048}]
            spherical = self.expected_ids(provider, lambda row: row.get("camera_type") == "spherical")
            wide = self.expected_ids(provider, lambda row: row.get("width", 0) >= 2048)
            with self.subTest(provider=provider, case="and"):
                result, _ = self.assert_conserved(provider, keyvalue_step(conditions, "and"))
                self.assertEqual({row["id"] for row in result}, spherical & wide)
            with self.subTest(provider=provider, case="or"):
                result, _ = self.assert_conserved(provider, keyvalue_step(conditions, "or"))
                self.assertEqual({row["id"] for row in result}, spherical | wide)
            with self.subTest(provider=provider, case="or with empty"):
                result, _ = self.assert_conserved(provider, keyvalue_step([{"key": "heading", "op": "empty"}, {"key": "camera_type", "op": "==", "value": "fisheye"}], "or"))
                fisheye = self.expected_ids(provider, lambda row: row.get("camera_type") == "fisheye")
                empty = self.expected_ids(provider, lambda row: row.get("heading") in (None, ""))
                self.assertEqual({row["id"] for row in result}, empty | fisheye)

    def test_missing_field_unsupported_reason(self):
        for provider in PROVIDERS:
            records = self.records[provider]
            missing = sum(row.get("creator") in (None, "") for row in records)
            result, report = self.assert_conserved(provider, keyvalue_step([{"key": "creator", "op": "contains", "value": "a"}]))
            self.assertEqual(report["unsupported"], missing)
            self.assertEqual(report["unsupportedReasons"].get("creator"), missing)
            self.assertEqual(report["unsupportedDetails"].get("missing:creator"), missing)
            expected = self.expected_ids(provider, lambda row: isinstance(row.get("creator"), str) and row["creator"] and "a" in row["creator"].casefold())
            self.assertEqual({row["id"] for row in result}, expected)
            # empty/not_empty 不进入 requirements：缺失字段不产生 unsupported，由条件语义判定
            _, report = self.assert_conserved(provider, keyvalue_step([{"key": "creator", "op": "not_empty"}, {"key": "heading", "op": "not_empty"}]))
            self.assertEqual(report["unsupported"], 0)
            # 混合条件：比较类字段仍按引擎排除缺失记录，empty/not_empty 字段不排除
            missing_heading = sum(row.get("heading") in (None, "") for row in records)
            result, report = self.assert_conserved(provider, keyvalue_step([{"key": "creator", "op": "not_empty"}, {"key": "heading", "op": ">=", "value": 0}]))
            self.assertEqual(report["unsupported"], missing_heading)
            self.assertEqual(report["unsupportedDetails"].get("missing:heading"), missing_heading)
            expected = {row["id"] for row in records if row.get("creator") not in (None, "") and row.get("heading") is not None and not isinstance(row.get("heading"), bool) and row["heading"] >= 0}
            self.assertEqual({row["id"] for row in result}, expected)

    def test_records_are_not_modified(self):
        for provider in PROVIDERS:
            preserved = copy.deepcopy(self.records[provider])
            self.assert_conserved(provider, keyvalue_step([{"key": "camera_type", "op": "==", "value": "spherical"}]))
            self.assert_conserved(provider, keyvalue_step([{"key": "heading", "op": "empty"}]))
            self.assertEqual(self.records[provider], preserved)


class SessionPreview(unittest.TestCase):
    directory = None

    @classmethod
    def setUpClass(cls):
        cls.directory = Path(tempfile.mkdtemp(prefix="panoon-p4-keyvalue-"))
        cls.items = build_items("mapillary")
        cls.fixture = cls.directory / "mapillary-input.json"
        cls.fixture.write_text(json.dumps(cls.items, ensure_ascii=False), encoding="utf-8")
        cls.events = []
        cls.root = cls.directory / "sessions"
        cls.root.mkdir()
        cls.workspace = cls.request({"action": "session_import", "parentDir": str(cls.root), "provider": "mapillary",
                                     "name": "P4 键值筛选检查", "inputPaths": [str(cls.fixture)]})
        cls.session = Path(cls.workspace["workspaceDir"])

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.directory, ignore_errors=True)

    @classmethod
    def request(cls, request):
        cls.events.clear()
        run_session(request, FetchManager, lambda **event: cls.events.append(event))
        return cls.events[-1]["workspace"]

    def run_session_action(self, action, **parameters):
        return self.request(dict(action=action, workspaceDir=str(self.session), **parameters))

    def test_preview_matches_process_without_writes(self):
        steps = [keyvalue_step([{"key": "heading", "op": "not_empty"}, {"key": "width", "op": ">=", "value": 2048}], "and")]
        manifest_before = (self.session / "session.json").read_bytes()
        revisions_before = len(json.loads(manifest_before)["revisions"])
        processed_before = sorted(path.name for path in (self.session / "processed").iterdir())
        preview = self.run_session_action("session_preview", revision="raw", steps=steps)
        self.assertEqual((self.session / "session.json").read_bytes(), manifest_before, "预览修改了 session 清单")
        self.assertEqual(len(json.loads((self.session / "session.json").read_text(encoding="utf-8"))["revisions"]), revisions_before)
        self.assertEqual(sorted(path.name for path in (self.session / "processed").iterdir()), processed_before, "预览写入处理结果")
        self.assertIsInstance(preview["after"], int)
        self.assertGreaterEqual(preview["after"], 0)
        self.assertGreaterEqual(preview["elapsedMs"], 0)
        self.assertEqual(len(preview["report"]), len(steps))
        self.assertLessEqual(len(preview["hitPoints"]), 2000)
        self.assertTrue(all(isinstance(point, list) and len(point) == 2 for point in preview["hitPoints"]))
        processed = self.run_session_action("session_process", revision="raw", name="P4 对照结果", steps=steps)
        self.assertEqual(preview["after"], processed["summary"]["count"], "预览命中数与真实处理不一致")
        self.assertEqual(preview["report"], processed["report"], "预览报告与真实处理不一致")
        self.assertEqual(preview["hitPoints"], processed["points"], "预览命中点与真实处理不一致")
        self.assertEqual(len(json.loads((self.session / "session.json").read_text(encoding="utf-8"))["revisions"]), revisions_before + 1)

    def test_preview_chain_prefix(self):
        steps = [{"name": "normalize_fields"}, keyvalue_step([{"key": "camera_type", "op": "contains", "value": "SPHER"}], "or")]
        preview = self.run_session_action("session_preview", revision="raw", steps=steps)
        processed = self.run_session_action("session_process", revision="raw", name="P4 链式结果", steps=steps)
        self.assertEqual(preview["after"], processed["summary"]["count"])
        self.assertEqual(preview["report"], processed["report"])
        self.assertEqual(len(preview["report"]), 2)

    def test_preview_validation(self):
        invalid = [
            {"revision": "raw", "steps": []},
            {"revision": "raw", "steps": [{"name": "no_such_operation"}]},
            {"revision": "raw", "steps": [keyvalue_step([])]},
        ]
        for request in invalid:
            with self.subTest(request=request), self.assertRaises(ValueError):
                self.run_session_action("session_preview", **request)
        with self.subTest(request="missing steps"), self.assertRaises(ValueError):
            self.run_session_action("session_preview")

    def test_preview_rejects_unknown_revision(self):
        with self.assertRaises(ValueError):
            self.run_session_action("session_preview", revision="missing-revision", steps=[keyvalue_step([{"key": "heading", "op": "empty"}])])


def main():
    print(f"P4 key/value filter check: synthetic data google/mapillary {COUNT} records each")
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(KeyvalueFilter)
    suite.addTests(unittest.defaultTestLoader.loadTestsFromTestCase(SessionPreview))
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
