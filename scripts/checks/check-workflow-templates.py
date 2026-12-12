import hashlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

from workflow_files import validate_workflow


class WorkflowTemplates(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.path = self.root / "workflow.json"
        example = ROOT / "schemas/examples/valid/workflow.mapillary-region.json"
        self.template = json.loads(example.read_text(encoding="utf-8"))
        self.parameters = {"region": {"type": "Polygon", "coordinates": [[[2, 48], [3, 48], [3, 49], [2, 48]]]},
                           "output": str(self.root / "output")}

    def validate(self):
        self.path.write_text(json.dumps(self.template), encoding="utf-8")
        return validate_workflow({"path": str(self.path), "parameters": self.parameters})

    def test_resolves_region_and_output_without_creating_project(self):
        result = self.validate()
        self.assertEqual(result["region"]["type"], "Polygon")
        self.assertEqual(result["flow"]["steps"][0]["name"], "filter_image_type")
        self.assertEqual(result["acquisition"]["outputDir"], self.parameters["output"])
        self.assertFalse(Path(self.parameters["output"]).exists())
        self.parameters.pop("region")
        with self.assertRaisesRegex(ValueError, "工作流参数无效"):
            self.validate()

    def test_referenced_flow_checks_source_and_asset_digest(self):
        flow = self.template["flow"]
        asset = self.root / "selected.txt"
        asset.write_text("one\n", encoding="utf-8")
        flow["assets"] = {asset.name: hashlib.sha256(asset.read_bytes()).hexdigest()}
        flow_file = self.root / "selection.json"
        flow_file.write_text(json.dumps(flow), encoding="utf-8")
        self.template["flow"] = flow_file.name
        self.assertEqual(self.validate()["flowPath"], str(flow_file))
        asset.write_text("two\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "流程资源校验失败"):
            self.validate()
        flow["sources"] = ["gsv"]
        flow_file.write_text(json.dumps(flow), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "数据来源与处理流程不一致"):
            self.validate()


if __name__ == "__main__":
    unittest.main(verbosity=2)
