"""Offline regression for same-named files and mislabelled legacy downloads."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mapillary-runtime"))
from sessions import run_session


def request(action, **fields):
    result = {}
    run_session(dict(fields, action=action), None, lambda **event: result.update(event))
    return result["workspace"]


class FolderDownloadsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.diagnostics = tempfile.TemporaryDirectory()
        cls.environment = patch.dict(os.environ, {"PANOON_DIAGNOSTICS_DIR": cls.diagnostics.name,
                                                  "PANOON_DEV_SKIP_DIAGNOSTIC_ACL": "1"})
        cls.environment.start()

    @classmethod
    def tearDownClass(cls):
        from runtime_logging import get_logger
        get_logger().close()
        cls.environment.stop()
        cls.diagnostics.cleanup()

    def test_each_part_uses_its_own_revision_across_retries(self):
        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp) / "parts"
            for name, image_id in [("part2", "23002"), ("part10", "23010")]:
                folder = source / name
                folder.mkdir(parents=True)
                (folder / "metadata.json").write_text(json.dumps([{
                    "id": image_id, "geometry": {"type": "Point", "coordinates": [139.2, 35.5]},
                    "captured_at": 1710000000000, "is_pano": False,
                }]), encoding="utf-8")
            (source / "manifest.json").write_text('{"parts": ["part2", "part10"]}', encoding="utf-8")
            project = request("session_create", parentDir=temp, name="batch-test")["workspaceDir"]
            def scan():
                return request("session_scan_download_folder", workspaceDir=project, folder=str(source))["rows"]
            def queue(row):
                return request("session_queue_download_file", workspaceDir=project, folder=str(source),
                               relativePath=row["relativePath"], sha256=row["sha256"],
                               config={"provider": "mapillary"}, serverUrl="http://127.0.0.1:38787")
            rows = scan()
            self.assertEqual([r["name"] for r in rows], ["part2", "part10"])
            queue(rows[1])
            queue(rows[0])
            final = queue(rows[1])
            jobs = final["manifest"]["downloads"]
            self.assertEqual([(job["name"], job["state"]) for job in jobs],
                             [("part10", "queued"), ("part2", "queued")])
            self.assertNotEqual(jobs[0]["revision"], jobs[1]["revision"])
            for job, expected in zip(jobs, ["23010", "23002"]):
                self.assertEqual(json.loads((Path(project) / job["inputPath"]).read_bytes())[0]["id"], expected)
            self.assertEqual([r["revisions"] for r in scan()], [[jobs[1]["revision"]], [jobs[0]["revision"]]])
            (source / rows[0]["relativePath"]).write_text("[]", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "已更改"):
                queue(rows[0])


if __name__ == "__main__":
    unittest.main()
