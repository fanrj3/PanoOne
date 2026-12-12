import argparse
import copy
import csv
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

import operations
import workspace
from session_sources import load_source_records, normalize_record


def write_csv(path, fields, rows):
    with path.open("w", encoding="utf-8", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields)
        writer.writeheader()
        writer.writerows(rows)


def prepare_inputs(directory, provider, records):
    prefix = directory / provider
    reference = prefix.with_name(f"{provider}-reference.csv")
    located = [row for row in records if row.get("longitude") is not None and row.get("latitude") is not None]
    write_csv(reference, ["latitude", "longitude"], [{key: row[key] for key in ("latitude", "longitude")} for row in located])
    ids = prefix.with_name(f"{provider}-ids.txt")
    ids.write_text("\n".join(row["id"] for row in records), encoding="utf-8")
    sequences = prefix.with_name(f"{provider}-sequences.txt")
    sequences.write_text("\n".join(sorted({row["sequence"] for row in records if row.get("sequence")})), encoding="utf-8")
    labels = prefix.with_name(f"{provider}-labels.csv")
    actual_types = {row["id"]: row["image_type"] for row in records}
    write_csv(labels, ["source_id", "image_type"], [{"source_id": key, "image_type": value} for key, value in actual_types.items()])
    shape = prefix.with_name(f"{provider}-shape.geojson")
    if located:
        west = max(-180.0, min(row["longitude"] for row in located) - 0.01)
        east = min(180.0, max(row["longitude"] for row in located) + 0.01)
        south = max(-90.0, min(row["latitude"] for row in located) - 0.01)
        north = min(90.0, max(row["latitude"] for row in located) + 0.01)
    else:
        west, south, east, north = 0.0, 0.0, 1.0, 1.0
    shape.write_text(json.dumps({"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {}, "geometry": {"type": "Polygon", "coordinates": [
            [[west, south], [east, south], [east, north], [west, north], [west, south]]]}}]}), encoding="utf-8")
    years = sorted({row["year"] for row in records if row.get("year")})
    return {
        "filter_year": {"years": years or [2026]},
        "filter_by_polygon": {"polygon": {"type": "Polygon", "coordinates": [[[-180, -90], [180, -90], [180, 90], [-180, 90], [-180, -90]]]}},
        "filter_by_csv_points": {"csv_path": str(reference), "radius": 20},
        "filter_by_sequence_txt": {"txt_path": str(sequences)},
        "filter_by_ids": {"txt_path": str(ids)},
        "filter_by_labels": {"path": str(labels), "id_field": "source_id", "label_field": "image_type", "value": records[0]["image_type"]},
        "filter_date_range": {"from": "0001-01", "to": "9999-12"},
        "filter_by_keyvalue": {"conditions": [{"key": "year", "op": "not_empty"}]},
        "filter_by_shape": {"shape_path": str(shape), "buffer": 1},
    }


class RealSessionOperations(unittest.TestCase):
    records = {}
    overrides = {}
    reports = []
    sample_path = ROOT / "examples/metadata-operations/camera_type.py"

    def execute(self, provider, step):
        def emit(**value):
            self.reports.append(dict(value, provider=provider))
        return operations.execute_steps(self.records[provider], [step], provider, emit)

    def test_builtin_operations(self):
        for provider, records in self.records.items():
            preserved = copy.deepcopy(records)
            for operation in operations.catalog(provider):
                step = dict(operation["defaults"], **self.overrides[provider].get(operation["name"], {}))
                with self.subTest(provider=provider, operation=operation["name"]):
                    if operation["name"] == "select_group_images":
                        with self.assertRaisesRegex(ValueError, "缺少 sampleResults"):
                            self.execute(provider, step)
                        continue
                    result, reports, dependencies = self.execute(provider, step)
                    report = reports[0]
                    self.assertEqual(report["before"], len(records))
                    self.assertEqual(report["before"], report["unsupported"] + report["filtered"] + report["after"])
                    self.assertEqual(report["unsupported"], len(report["excludedRecords"]))
                    self.assertTrue({row["id"] for row in result} <= {row["id"] for row in records})
                    for dependency in dependencies:
                        actual_hash = hashlib.sha256(Path(dependency["path"]).read_bytes()).hexdigest()
                        self.assertEqual(actual_hash, dependency["sha256"])
            self.assertEqual(records, preserved)
        google_names = {item["name"] for item in operations.catalog("google")}
        self.assertNotIn("sample_by_sequence", google_names)
        self.assertNotIn("only_pano", google_names)

    def test_existing_mapillary_processing(self):
        # process_step 是 CLI/TUI 的单步适配入口：旧步骤名仍需被规范化并与引擎结果一致。
        records = self.records["mapillary"]
        steps = [
            {"name": "deduplicate"},
            {"name": "sample_count", "count": 4, "seed": 42},
            {"name": "sample_by_frac", "frac": 0.3, "seed": 42},
        ]
        if all(isinstance(row.get("is_pano"), bool) for row in records):
            steps.extend([{"name": "only_pano"}, {"name": "only_perspective"}])
        if all(row.get("year") for row in records):
            steps.append(dict(name="filter_year", **self.overrides["mapillary"]["filter_year"]))
        if all(row.get("sequence") for row in records):
            steps.extend([{"name": "sample_by_sequence", "sample_per_sequence": 1, "seed": 42},
                          {"name": "filter_by_random_sequence", "keep_count": 3, "seed": 42}])
        if all(row.get("latitude") is not None and row.get("longitude") is not None for row in records):
            steps.append({"name": "filter_by_interval", "interval": 50})
        for step in steps:
            with self.subTest(operation=step["name"]):
                actual, _, _ = self.execute("mapillary", step)
                expected = workspace.process_step(copy.deepcopy(records), step)
                self.assertEqual(sorted(row["id"] for row in actual), sorted(row["id"] for row in expected))

    def assert_workspace_parity(self, steps):
        """同一 fixture 分别走 operations 引擎与 CLI/TUI 的 workspace 处理链，比对结果与报告。"""
        records = self.records["mapillary"]
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / "dataset"
            root.mkdir()
            workspace.write_json(root / "dataset.json", {
                "version": 1, "provider": "mapillary", "createdAt": "2026-10-09T00:00:00+00:00",
                "source": {"kind": "import", "paths": []}, "summary": workspace.summary(records), "revisions": []})
            (root / "raw").mkdir()
            workspace.write_json(root / "raw" / "images.json", records)
            raw = workspace.read_json(root / "raw" / "images.json")
            events = []
            workspace.run_workspace({"action": "process", "workspaceDir": str(root), "steps": steps},
                                    None, lambda **event: events.append(event))
            inspected = events[-1]["workspace"]
            cli_records = workspace.read_json(Path(inspected["files"]["json"]))
            cli_dependencies = workspace.read_json(Path(root) / "processed" / inspected["revision"] / "dependencies.json")
        engine_records, engine_reports, engine_dependencies = operations.execute_steps(
            copy.deepcopy(raw), operations.normalize_steps(steps), "mapillary", lambda **event: None)
        engine_records = sorted(engine_records, key=lambda row: row["id"])
        self.assertEqual([row["id"] for row in cli_records], [row["id"] for row in engine_records])
        self.assertEqual(cli_records, engine_records)
        self.assertEqual(inspected["report"], engine_reports)
        self.assertEqual(cli_dependencies, engine_dependencies)
        self.assertEqual(inspected["recipe"], operations.normalize_steps(steps))
        self.assertEqual(inspected["summary"]["count"], len(engine_records))
        for report in inspected["report"]:
            self.assertEqual(report["before"], report["unsupported"] + report["filtered"] + report["after"])
            self.assertEqual(report["before"], report["after"] + report["removed"])

    def test_cli_workspace_parity(self):
        records = self.records["mapillary"]
        overrides = self.overrides["mapillary"]
        located = [row for row in records if row["latitude"] is not None and row["longitude"] is not None]
        p3_p4 = [
            {"name": "filter_by_shape", **overrides["filter_by_shape"]},
            {"name": "resample_grid", "spacing": 100, "keep": "newest"},
            {"name": "analyze_history", "radius": 15, "min_captures": 2},
            {"name": "analyze_density", "spacing": 50},
            {"name": "split_by_time", "unit": "year"},
            {"name": "split_by_grid", "spacing": 50},
            {"name": "filter_by_keyvalue", "conditions": [{"key": "year", "op": "not_empty"}]},
        ]
        if located:
            p3_p4.append({"name": "filter_by_point_distance", "latitude": located[0]["latitude"],
                          "longitude": located[0]["longitude"], "radius": 100000})
        p3_p4.append({"name": "filter_by_labels", **overrides["filter_by_labels"]})
        chains = {
            "legacy": [
                {"name": "deduplicate"},
                {"name": "only_perspective"},
                {"name": "filter_year", **overrides["filter_year"]},
                {"name": "sample_count", "count": 4, "seed": 42},
                {"name": "sample_by_frac", "frac": 0.5, "seed": 42},
                {"name": "filter_by_csv_points", **overrides["filter_by_csv_points"]},
                {"name": "filter_by_interval", "interval": 50},
            ],
            "p3-p4": p3_p4,
        }
        for chain, steps in chains.items():
            with self.subTest(chain=chain):
                self.assert_workspace_parity(steps)

    def test_google_date_precision(self):
        records = self.records["google"]
        for precision in ("month", "day"):
            start, end = ("0001-01", "9999-12") if precision == "month" else ("0001-01-01", "9999-12-31")
            actual, reports, _ = self.execute("google", {"name": "filter_date_range", "precision": precision, "from": start, "to": end})
            expected = [row for row in records if row["date"].get("year") and row["date"].get("month")
                        and (precision == "month" or row["date"].get("day"))]
            self.assertEqual(sorted(row["id"] for row in actual), sorted(row["id"] for row in expected))
            self.assertEqual(reports[0]["unsupported"], len(records) - len(expected))

    def test_real_missing_fields(self):
        for provider, records in self.records.items():
            for key, step in (("heading", {"name": "filter_heading"}), ("depth_map", {"name": "remove_missing_fields", "required_fields": ["depth_map"]})):
                with self.subTest(provider=provider, field=key):
                    _, reports, _ = self.execute(provider, step)
                    missing = sum(row.get(key) is None or row.get(key) == "" for row in records)
                    self.assertGreaterEqual(reports[0]["unsupported"], missing)
                    self.assertGreaterEqual(reports[0]["unsupportedReasons"].get(key, 0), missing)

    def test_parameter_validation(self):
        invalid = [
            {"name": "sample_count", "count": 1.5},
            {"name": "sample_count", "count": -1},
            {"name": "filter_year", "years": [True]},
            {"name": "sample_by_frac", "frac": 1.5},
            {"name": "filter_date_range", "precision": "day", "from": "2026-02-30", "to": "2026-03-01"},
        ]
        for step in invalid:
            with self.subTest(step=step), self.assertRaises(ValueError):
                self.execute("mapillary", step)
        with self.assertRaises(ValueError):
            self.execute("google", {"name": "sample_by_sequence"})

    def test_registered_custom_file(self):
        dependencies = operations.load_custom_operations([str(self.sample_path)])
        self.assertEqual(dependencies, operations.load_custom_operations([str(self.sample_path)]))
        self.assertEqual(dependencies[0]["sha256"], hashlib.sha256(self.sample_path.read_bytes()).hexdigest())
        result, reports, _ = self.execute("mapillary", {"name": "user_camera_type", "camera_type": "spherical"})
        expected = [row for row in self.records["mapillary"] if row.get("camera_type") == "spherical"]
        self.assertEqual(sorted(row["id"] for row in result), sorted(row["id"] for row in expected))
        source = reports[0]["operationSource"]
        self.assertEqual(source, dict(kind="custom", **dependencies[0]))
        self.assertIn("user_camera_type", {item["name"] for item in operations.catalog("mapillary")})
        self.assertNotIn("user_camera_type", {item["name"] for item in operations.catalog("google")})


def main():
    parser = argparse.ArgumentParser(description="使用真实 Google 与 Mapillary 元信息验证 session 处理操作")
    parser.add_argument("--google-input", type=Path, required=True)
    parser.add_argument("--mapillary-input", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    output = args.output.expanduser().resolve()
    input_paths = {args.google_input.expanduser().resolve(), args.mapillary_input.expanduser().resolve()}
    if output in input_paths:
        raise ValueError("报告输出路径必须与元信息输入路径不同")
    output.parent.mkdir(parents=True, exist_ok=True)
    directory = output.parent / f"{output.stem}-inputs"
    directory.mkdir(exist_ok=True)
    sources = {}
    for provider, source in (("google", args.google_input), ("mapillary", args.mapillary_input)):
        source = source.expanduser().resolve()
        records = [normalize_record(row, provider) for row in load_source_records(source)]
        if not records:
            raise ValueError(f"{provider} 验证文件需要包含真实影像元信息记录")
        RealSessionOperations.records[provider] = records
        RealSessionOperations.overrides[provider] = prepare_inputs(directory, provider, records)
        sources[provider] = {"path": str(source), "sha256": hashlib.sha256(source.read_bytes()).hexdigest(), "count": len(records)}
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(RealSessionOperations)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    output.write_text(json.dumps({"sources": sources, "passed": result.wasSuccessful(), "tests": result.testsRun,
                                  "operations": RealSessionOperations.reports}, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
