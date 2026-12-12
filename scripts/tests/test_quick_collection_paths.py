import sys
import unittest
import uuid
from pathlib import Path

repository = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(repository / "mapillary-runtime"))

from quick import run_quick_fetch


class QuickCollectionPathsTest(unittest.TestCase):
    def setUp(self):
        self.directory = repository / ".integration" / "quick-paths" / str(uuid.uuid4())
        self.directory.mkdir(parents=True)
        self.request = {
            "provider": "google", "outputPath": str(self.directory / "result.json"),
            "bbox": [145, -37.84, 145.04, -37.81], "serviceUrl": "http://127.0.0.1:1",
        }

    def test_rejects_path_components_in_collection_identifier(self):
        for value in ("../outside", "..\\outside", str(self.directory / "outside")):
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    run_quick_fetch({**self.request, "collectionRequestId": value}, print, None)
        self.assertFalse((self.directory / "outside").exists())

    def test_reports_actual_unwritable_collection_directory(self):
        blocker = self.directory / "ordinary-file"
        blocker.write_text("采集目录验证", encoding="utf-8")
        with self.assertRaises((FileExistsError, NotADirectoryError)):
            run_quick_fetch({**self.request, "collectionOutputDir": str(blocker),
                             "collectionRequestId": str(uuid.uuid4())}, print, None)


if __name__ == "__main__":
    unittest.main()
