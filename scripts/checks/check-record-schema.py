import json
from contextlib import closing
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

from metadata_index import collect_fields, inspect_records
from sessions import run_session
from workspace import record_time


class RecordSchema(unittest.TestCase):
    def test_mapillary_project_checks_each_saved_records_thumbnail(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            records = [
                {"id": "123", "provider": "mapillary", "geometry": {"type": "Point", "coordinates": [1, 2]},
                 "is_pano": False, "width": 1600, "height": 800, "thumb_256_url": "https://scontent.fbcdn.net/123.jpg"},
                {"id": "456", "provider": "mapillary", "geometry": {"type": "Point", "coordinates": [1, 2]},
                 "is_pano": True, "width": 2000, "height": 1000, "thumb_1024_url": "https://scontent.fbcdn.net/456.jpg"},
            ]
            source = root / "records.json"
            source.write_text(json.dumps(records), encoding="utf-8")
            events = []
            def emit(**event):
                events.append(event)
            run_session({"action": "session_import", "parentDir": str(root), "name": "Mixed variants", "provider": "mapillary",
                         "inputPaths": [str(source)]}, None, emit)
            workspace = events[-1]["workspace"]
            for bounds, compatible in [([0, 0], True), ([240, 120], True), ([300, 150], False)]:
                run_session({"action": "session_inspect", "workspaceDir": workspace["workspaceDir"],
                             "revision": workspace["revision"], "mapillaryAcquisitionBounds": bounds}, None, emit)
                self.assertIs(events[-1]["workspace"]["mapillaryAcquisitionReady"], compatible)

    def test_plugin_import_counts_invalid_records_and_indexes_canonical_identity(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            records = [{"id": "abc", "source": "fixture", "kind": "observation"},
                       {"id": "bad id", "source": "fixture"},
                       {"id": "elsewhere", "source": "different"}, "invalid"]
            source = root / "records.jsonl"
            source.write_text("".join(json.dumps(row) + "\n" for row in records), encoding="utf-8")
            events = []
            run_session({"action": "session_import", "parentDir": str(root), "name": "fixture", "provider": "fixture",
                         "inputPaths": [str(source)], "pluginRecords": True}, None, lambda **event: events.append(event))
            workspace = next(event["workspace"] for event in events if "workspace" in event)
            self.assertEqual(sum(workspace["source"]["rejectedRecords"].values()), 3)
            self.assertEqual(workspace["summary"]["count"], 1)
            row = workspace["rows"][0]
            self.assertEqual((row["id"], row["source"], row["key"], row["kind"]),
                             ("abc", "fixture", "fixture:abc", "observation"))
            saved = json.loads(Path(workspace["files"]["json"]).read_bytes())
            self.assertEqual(saved[0]["source"], saved[0]["provider"])
            self.assertNotIn("key", saved[0])

    def test_stale_index_rebuilds_without_changing_legacy_record_bytes(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            images = root / "images.json"
            payload = b'[{"id":"item","provider":"google","is_pano":true}]'
            images.write_bytes(payload)
            with closing(sqlite3.connect(root / "images-index.sqlite")) as index:
                with index:
                    index.execute("CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT)")
                    index.execute("INSERT INTO metadata VALUES ('state', '{\"version\":2}')")
            workspace = inspect_records(root, 1, ["provider"], collect_fields, record_time)
            self.assertEqual(workspace["rows"], [{"provider": "google", "id": "item", "source": "gsv",
                                                 "key": "gsv:item", "kind": "panorama"}])
            self.assertEqual(images.read_bytes(), payload)


if __name__ == "__main__":
    unittest.main(verbosity=2)
