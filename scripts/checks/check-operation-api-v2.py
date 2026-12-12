import sys
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

from extension_packages import read_package
from operations import catalog, execute_steps, load_custom_operations, register_operation, validate_steps
from panoon_sdk import API_VERSION, OPERATION_API_VERSION, Operation, OperationV2
from source_catalog import CATALOGS


LABELS = {"zh-CN": "测试", "en": "Test", "es": "Prueba", "ja": "テスト"}
TIMED_SOURCE = {
    "label": "Timed source",
    "fields": {"id", "captured_at", "time", "time.year"},
    "time": {"field": "captured_at", "nativePrecision": "timestamp"},
    "operationDefaults": {},
    "operationChoices": {},
}
UNTIMED_SOURCE = dict(TIMED_SOURCE, label="Untimed source", fields={"id"}, time={})


def names(source):
    return {item["name"] for item in catalog(source)}


def discard_event(**_event):
    pass


class OperationApiV2(unittest.TestCase):
    def setUp(self):
        patcher = patch.dict(CATALOGS, {"timed": TIMED_SOURCE, "untimed": UNTIMED_SOURCE})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_builtin_catalog_and_pipeline_use_source_capabilities(self):
        self.assertIn("filter_year", names("timed"))
        self.assertNotIn("filter_year", names("untimed"))
        self.assertNotIn("split_by_grid", names("timed"))
        entry = next(item for item in catalog("timed") if item["name"] == "filter_year")
        self.assertEqual(entry["plugin"], "panoone.ops-core")
        self.assertEqual(entry["labels"], ["按年份筛选", "Filter years", "Filtrar años", "撮影年で絞り込み"])
        steps = [{"name": "filter_year", "years": [2024]}]
        matched = {"id": "match", "provider": "timed", "captured_at": 1704067200000}
        records = [matched, {"id": "older", "provider": "timed", "captured_at": 1672531200000},
                   {"id": "no-time", "provider": "timed"}]

        self.assertEqual(validate_steps(records, steps, "timed")["steps"][0]["eligible"], 2)
        selected, reports, _ = execute_steps(records, steps, "timed", discard_event)
        self.assertEqual(selected, [matched])
        self.assertNotIn("year", records[0])
        self.assertEqual(reports[0]["unsupportedDetails"], {"missing:year": 1})
        for run in (validate_steps, lambda rows, steps, source: execute_steps(rows, steps, source, discard_event)):
            with self.assertRaisesRegex(ValueError, "filter_year"):
                run([], steps, "untimed")

    def test_legacy_provider_is_passed_to_v1_callbacks(self):
        def check_source(params, provider):
            self.assertEqual(provider, "google")

        def check_context(rows, params, context):
            self.assertEqual(context.provider, "google")
            self.assertEqual(context.source, "gsv")
            return rows

        register_operation(Operation("test_v1_google", tuple(LABELS.values()), ("google",), check_context,
                                     validate=check_source))
        self.assertEqual(API_VERSION, 1)
        self.assertIn("test_v1_google", names("gsv"))
        self.assertNotIn("test_v1_google", names("mapillary"))
        self.assertNotIn("test_v1_google", names("timed"))
        record = {"id": "old", "provider": "google"}
        rows, _, _ = execute_steps([record], [{"name": "test_v1_google"}], "gsv", discard_event)
        self.assertEqual(rows, [record])

    def test_existing_v1_extension_package_runs(self):
        package, manifest, _ = read_package(ROOT / "examples" / "metadata-operations" / "capture-year")
        load_custom_operations([str(package / manifest["entrypoint"])])
        self.assertIn("user_capture_year", names("gsv"))
        self.assertIn("user_capture_year", names("mapillary"))
        self.assertNotIn("user_capture_year", names("timed"))
        source_record = {"id": "old", "provider": "google", "year": 2024}
        rows, _, dependencies = execute_steps([source_record], [{"name": "user_capture_year"}], "gsv", discard_event)
        self.assertEqual(rows[0]["selection_label"], "capture-year-selection")
        self.assertEqual(Path(dependencies[0]["path"]).name, "settings.json")

    def test_v2_schema_and_source_allowlist(self):
        schema = {"type": "object", "required": ["limit"], "additionalProperties": False,
                  "properties": {"limit": {"type": "integer", "minimum": 1, "default": 2}}}

        def validate(params, source):
            self.assertEqual(source, "timed")

        def execute(rows, params, context):
            self.assertEqual(context.source, "timed")
            return rows[:params["limit"]]

        register_operation(OperationV2(name="test_v2_limit", labels=LABELS, requires=("time.year",),
                                       sources=["timed"], fields=schema, validate=validate, execute=execute))
        entry = next(item for item in catalog("timed") if item["name"] == "test_v2_limit")
        self.assertEqual(entry["apiVersion"], OPERATION_API_VERSION)
        self.assertEqual(entry["parameterSchema"], schema)
        self.assertEqual(entry["defaults"]["limit"], 2)
        self.assertEqual(entry["sources"], ["timed"])
        self.assertNotIn("test_v2_limit", names("gsv"))
        self.assertNotIn("test_v2_limit", names("untimed"))

        records = [{"id": str(index), "provider": "timed"} for index in range(3)]
        steps = [{"name": "test_v2_limit"}]
        rows, _, _ = execute_steps(records, steps, "timed", discard_event)
        self.assertEqual(rows, records[:2])
        with self.assertRaisesRegex(ValueError, "limit"):
            validate_steps(records, [dict(steps[0], limit=0)], "timed")


if __name__ == "__main__":
    unittest.main(verbosity=2)
