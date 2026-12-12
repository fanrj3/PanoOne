import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Event
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

from sessions import run_session, session_lock


def request(action, **params):
    events = []
    run_session(dict(params, action=action), None, lambda **event: events.append(event))
    return next(event["workspace"] for event in events if "workspace" in event)


class ProjectV4(unittest.TestCase):
    def test_acquisition_inspection_waits_for_a_short_project_write(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            project = request("session_create", parentDir=str(root), name="acquisition")
            workspace = Path(project["workspaceDir"])
            session_id = project["manifest"]["id"]
            inspecting = Event()

            def observed_lock(*args, **kwargs):
                self.assertGreater(kwargs.get("timeout", 0), 0)
                inspecting.set()
                return session_lock(*args, **kwargs)

            with ThreadPoolExecutor(max_workers=1) as executor:
                with session_lock(workspace, session_id):
                    with patch("sessions.session_lock", side_effect=observed_lock):
                        running = executor.submit(request, "session_inspect", workspaceDir=str(workspace))
                        self.assertTrue(inspecting.wait(timeout=2))
                self.assertEqual(running.result(timeout=3)["manifest"]["id"], session_id)

    def test_open_migrates_v2_and_v3_and_restore_archives_v4(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            for version in (2, 3):
                with self.subTest(version=version):
                    created = request("session_create", parentDir=str(root), name=f"test {version}")
                    project = Path(created["workspaceDir"])
                    path = project / "session.json"
                    original = created["manifest"]
                    original["version"] = version
                    del original["recordSchema"], original["plugins"]
                    payload = json.dumps(original, indent=4).encode() + b"\r\n"
                    path.write_bytes(payload)
                    opened = request("session_open", workspaceDir=str(project))
                    self.assertEqual(opened["manifest"]["version"], 4)
                    self.assertEqual(opened["manifest"]["recordSchema"], 1)
                    self.assertEqual((project / f"session.v{version}.json").read_bytes(), payload)
                    migrated = path.read_bytes()
                    result = request("session_restore_manifest", workspaceDir=str(project), version=version)
                    self.assertEqual(Path(result["archivedManifest"]).read_bytes(), migrated)
                    self.assertEqual(path.read_bytes(), payload)

    def test_source_and_processing_plugin_pins_are_recorded(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            input_file = root / "records.json"
            input_file.write_text('[{"id":"test","is_pano":true,"elevation":435}]', encoding="utf-8")
            identity = {"namespace": "fixture", "plugin": "example.fixture", "version": "1.0.0", "sha256": "c" * 64,
                        "geometry": "point", "fields": [
                            {"name": "elevation", "type": "number", "label": {"en": "Elevation"}, "unit": "m"},
                            {"name": "is_pano", "type": "boolean", "label": {"en": "Panorama"}},
                        ]}
            imported = request("session_import", parentDir=str(root), name="records", provider="fixture",
                               inputPaths=[str(input_file)], pluginRecords=True, sourcePlugin=identity)
            project = imported["workspaceDir"]
            self.assertEqual(imported["manifest"]["plugins"]["example.fixture"]["sha256"], "c" * 64)
            self.assertEqual(imported["source"]["version"], "1.0.0")
            elevation = next(item for item in imported["fields"] if item["key"] == "elevation")
            self.assertEqual(elevation, {"key": "elevation", "declaredType": "number", "label": {"en": "Elevation"},
                                         "unit": "m", "count": 1, "types": {"number": 1.0}, "examples": [435]})
            self.assertEqual(imported["rows"][0]["elevation"], 435)
            processed = request("session_process", workspaceDir=project, steps=[{"name": "filter_image_type"}])
            operations = processed["manifest"]["plugins"]["panoone.ops-core"]
            dependencies = Path(processed["files"]["json"]).with_name("dependencies.json")
            self.assertIn({"plugin": "panoone.ops-core", **operations}, json.loads(dependencies.read_bytes()))


if __name__ == "__main__":
    unittest.main(verbosity=2)
