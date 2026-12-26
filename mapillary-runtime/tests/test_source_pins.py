import hashlib
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import project_manifest as projects


class SourcePins(unittest.TestCase):
    def test_installed_source_without_a_bundled_copy(self):
        plugin = "panoone.gsv"
        version = "0.1.0"
        with TemporaryDirectory() as folder, patch.dict(os.environ, PANOONE_PLUGINS_DIR=folder), \
                patch.object(projects, "__file__", str(Path(folder) / "runtime/project_manifest.py")):
            root = Path(folder)
            install = root / "packages" / plugin / version / "plugin.json"
            install.parent.mkdir(parents=True)
            contents = json.dumps({"id": plugin, "version": version}).encode()
            install.write_bytes(contents)
            digest = hashlib.sha256(contents).hexdigest()
            registry = {"version": 1, "plugins": {plugin: {version: {"packageHash": digest}}}}
            project = {"plugins": {}}
            projects.pin_import_source(project, "google", {}, {
                "namespace": "gsv", "plugin": plugin, "version": version, "sha256": digest,
            })
            self.assertIsNone(projects.bundled_pin(plugin))
            with self.assertRaises(ValueError):
                projects.require_source_pin(project, plugin)
            (root / "installed.json").write_text(json.dumps(registry))
            projects.require_source_pin(project, plugin)
            install.write_bytes(contents + b"\n")
            with self.assertRaises(ValueError):
                projects.require_source_pin(project, plugin)
            install.write_bytes(contents)
            registry["disabled"] = {plugin: True}
            (root / "installed.json").write_text(json.dumps(registry))
            with self.assertRaises(ValueError):
                projects.require_source_pin(project, plugin)

    def test_bundled_mapillary_does_not_need_the_install_registry(self):
        plugin = "panoone.mapillary"
        with patch.object(projects, "_installed_plugins_dir", side_effect=AssertionError):
            project = {"plugins": {}}
            projects.apply_source_identity(project, "mapillary", {})
            self.assertIn(plugin, project["plugins"])
            projects.require_source_pin(project, plugin)


if __name__ == "__main__":
    unittest.main()
