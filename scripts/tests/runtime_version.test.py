import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mapillary-runtime"))
import runtime_version


class RuntimeAppVersionTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.addCleanup(patch.stopall)
        patch.object(runtime_version, "__file__", str(self.root / "source" / "runtime_version.py")).start()
        patch.object(runtime_version.sys, "executable", str(self.root / "resources" / "panoon-mapillary-runtime" / "panoon-mapillary.exe")).start()
        patch.dict(os.environ, {"PANOON_APP_VERSION": ""}).start()

    def manifest(self, path, version):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"version": version}), encoding="utf-8")

    def test_inherited_application_version_takes_precedence(self):
        self.manifest(self.root / "package.json", "0.6.0")
        with patch.dict(os.environ, {"PANOON_APP_VERSION": "0.6.0-host"}):
            self.assertEqual(runtime_version.app_version(), "0.6.0-host")

    def test_source_runtime_uses_application_package(self):
        self.manifest(self.root / "package.json", "0.6.0")
        self.assertEqual(runtime_version.app_version(), "0.6.0")

    def test_packaged_runtime_uses_sibling_service_package(self):
        self.manifest(self.root / "resources" / "service-runtime" / "package.json", "0.6.0")
        self.assertEqual(runtime_version.app_version(), "0.6.0")

    def test_bundled_runtime_uses_the_application_service_package(self):
        runtime = self.root / "resources" / "python-runtime"
        (runtime / "mapillary-runtime").mkdir(parents=True)
        (runtime / "runtime.json").write_text("{}", encoding="utf-8")
        patch.object(runtime_version, "__file__", str(runtime / "mapillary-runtime" / "runtime_version.py")).start()
        patch.object(runtime_version.sys, "executable", str(runtime / "python" / "python.exe")).start()
        self.manifest(self.root / "resources" / "service-runtime" / "package.json", "0.6.0")
        self.assertEqual(runtime_version.app_version(), "0.6.0")

    def test_missing_or_invalid_manifest_reports_unknown(self):
        (self.root / "package.json").write_text("invalid", encoding="utf-8")
        self.assertEqual(runtime_version.app_version(), "unknown")


if __name__ == "__main__":
    unittest.main()
