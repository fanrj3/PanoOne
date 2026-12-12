"""输入格式检查：JSONL、列映射（columnMap）、session_file_columns 探测与导入链路。"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mapillary-runtime"))

from fetch import FetchManager
from quick import run_quick, write_records
from sessions import run_session
from session_sources import apply_column_map, file_columns, load_source_records


def write(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def read_records(workspace):
    return json.loads(Path(workspace["files"]["json"]).read_text(encoding="utf-8-sig"))


class InputFormats(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.events = []

    def tearDown(self):
        self.temporary.cleanup()

    def emit(self, **event):
        self.events.append(event)

    def run_action(self, action, **parameters):
        self.events.clear()
        run_session(dict(action=action, **parameters), FetchManager, self.emit)
        return self.events[-1]["workspace"]

    def test_jsonl_records_and_errors(self):
        path = write(self.root / "images.jsonl", "\n".join([
            json.dumps({"id": "1000000000000001", "latitude": 48.1, "longitude": 11.5}),
            "",
            json.dumps({"panoid": "1000000000000002", "lat": 48.2, "lon": 11.6}),
        ]) + "\n")
        records = load_source_records(path)
        self.assertEqual(len(records), 2)
        self.assertEqual(records[1]["panoid"], "1000000000000002")
        bad = write(self.root / "bad.jsonl", "{not json}\n")
        with self.assertRaises(ValueError):
            load_source_records(bad)
        rows = write(self.root / "rows-not-objects.jsonl", "[1, 2]\n")
        with self.assertRaises(ValueError):
            load_source_records(rows)

    def test_file_columns_variants(self):
        csv_path = write(self.root / "points.csv", "item,lat,lon\nA1,1.5,2.5\n")
        columns = file_columns(csv_path)
        self.assertEqual(columns["kind"], "csv")
        self.assertEqual(columns["columns"], ["item", "lat", "lon"])
        self.assertEqual(columns["sample"]["item"], "A1")
        jsonl_path = write(self.root / "rows.jsonl", json.dumps({"pano_id": "77", "x": 1}) + "\n")
        self.assertEqual(file_columns(jsonl_path)["columns"], ["pano_id", "x"])
        geojson_path = write(self.root / "points.geojson", json.dumps({
            "type": "FeatureCollection",
            "features": [{"type": "Feature", "properties": {"name": "a"}, "geometry": {"type": "Point", "coordinates": [1, 2]}}],
        }))
        columns = file_columns(geojson_path)
        self.assertEqual(columns["kind"], "geojson")
        self.assertIn("geometry", columns["columns"])
        self.assertIn("name", columns["columns"])

    def test_column_map_validation(self):
        with self.assertRaises(ValueError):
            apply_column_map({"a": 1}, {"unknown_target": "a"})
        with self.assertRaises(ValueError):
            apply_column_map({"a": 1}, {"id": 5})
        mapped = apply_column_map({"a": "7", "b": ""}, {"id": "a", "latitude": "b"})
        self.assertEqual(mapped["id"], "7")
        self.assertNotIn("latitude", mapped)

    def test_import_with_column_map(self):
        csv_path = write(self.root / "custom.csv", "编号,纬度,经度\n5001,48.11,11.51\n5002,48.12,11.52\n")
        with self.assertRaises(ValueError):
            self.run_action("session_import", parentDir=str(self.root / "fail-parent"), provider="google",
                            name="未映射", inputPaths=[str(csv_path)])
        imported = self.run_action("session_import", parentDir=str(self.root / "mapped-parent"), provider="google",
                                   name="映射导入", inputPaths=[str(csv_path)],
                                   columnMap={"id": "编号", "latitude": "纬度", "longitude": "经度"})
        self.assertEqual(imported["summary"]["count"], 2)
        records = read_records(imported)
        self.assertEqual([row["id"] for row in records], ["5001", "5002"])
        self.assertAlmostEqual(records[0]["latitude"], 48.11, places=6)
        self.assertAlmostEqual(records[1]["longitude"], 11.52, places=6)

    def test_import_directory_includes_jsonl(self):
        directory = self.root / "bundle"
        write(directory / "a.jsonl", json.dumps({"id": "6001", "latitude": 1.0, "longitude": 2.0}) + "\n")
        imported = self.run_action("session_import", parentDir=str(self.root / "dir-parent"), provider="mapillary",
                                   name="目录导入", inputPaths=[str(directory)])
        self.assertEqual(imported["summary"]["count"], 1)
        records = read_records(imported)
        self.assertEqual(records[0]["id"], "6001")
        self.assertEqual(records[0]["provider"], "mapillary")


    def test_quick_process_file_to_file(self):
        csv_path = write(self.root / "input.csv", "id,latitude,longitude,year\n7001,48.1,11.5,2019\n7002,48.2,11.6,2020\n7003,48.3,11.7,2020\n")
        output = self.root / "out" / "filtered.json"
        events = []
        run_quick({"action": "quick_process", "provider": "google", "inputPaths": [str(csv_path)],
                   "steps": [{"name": "filter_year", "years": [2020]}], "outputPath": str(output)},
                  lambda **event: events.append(event))
        result = events[-1]["workspace"]
        self.assertEqual(result["count"], 2)
        self.assertTrue(output.is_file())
        records = json.loads(output.read_text(encoding="utf-8-sig"))
        self.assertEqual([row["id"] for row in records], ["7002", "7003"])
        self.assertEqual(result["report"][0]["before"], 3)
        self.assertEqual(result["report"][0]["after"], 2)
        self.assertEqual(result["summary"]["count"], 2)

    def test_quick_process_with_column_map_and_jsonl_output(self):
        csv_path = write(self.root / "custom2.csv", "编号,纬度,经度\n9001,10.0,20.0\n9002,11.0,21.0\n")
        output = self.root / "mapped.jsonl"
        run_quick({"action": "quick_process", "provider": "google", "inputPaths": [str(csv_path)],
                   "columnMap": {"id": "编号", "latitude": "纬度", "longitude": "经度"},
                   "steps": [], "outputPath": str(output)}, lambda **event: None)
        lines = [json.loads(line) for line in output.read_text(encoding="utf-8").splitlines() if line.strip()]
        self.assertEqual([row["id"] for row in lines], ["9001", "9002"])
        self.assertAlmostEqual(lines[0]["longitude"], 20.0, places=6)

    def test_quick_export_formats(self):
        records = [{"id": "8001", "latitude": 1.0, "longitude": 2.0}, {"id": "8002", "latitude": 3.0, "longitude": 4.0}]
        txt = self.root / "ids.txt"
        run_quick({"action": "quick_export", "records": records, "outputPath": str(txt), "format": "txt"}, lambda **event: None)
        self.assertEqual(txt.read_text(encoding="utf-8").split(), ["8001", "8002"])
        csv_out = self.root / "ids.csv"
        run_quick({"action": "quick_export", "records": records, "outputPath": str(csv_out)}, lambda **event: None)
        self.assertIn("8001", csv_out.read_text(encoding="utf-8-sig"))
        geojson_out = self.root / "points.geojson"
        run_quick({"action": "quick_export", "records": records, "outputPath": str(geojson_out)}, lambda **event: None)
        data = json.loads(geojson_out.read_text(encoding="utf-8-sig"))
        self.assertEqual(data["type"], "FeatureCollection")
        self.assertEqual(len(data["features"]), 2)
        source = write(self.root / "source.jsonl", json.dumps({"panoid": "8101", "lat": 5.0, "lon": 6.0}) + "\n")
        converted = self.root / "converted.txt"
        run_quick({"action": "quick_export", "inputPaths": [str(source)], "outputPath": str(converted), "format": "txt"},
                  lambda **event: None)
        self.assertEqual(converted.read_text(encoding="utf-8").split(), ["8101"])
        with self.assertRaises(ValueError):
            write_records(self.root / "x.bad", records)
        with self.assertRaises(ValueError):
            run_quick({"action": "quick_process", "provider": "google", "inputPaths": [str(self.root / "input.csv")]},
                      lambda **event: None)


    def test_quick_fetch_mapillary_with_stub(self):
        def fake_manager(request):
            class Manager:
                def __init__(self):
                    self.cache = Path(request["outputDir"])

                def run(self):
                    target = self.cache / "images.json"
                    target.write_text(json.dumps([{
                        "id": "9000000000000001", "captured_at": 1609459200000,
                        "computed_geometry": {"type": "Point", "coordinates": [2.0, 1.0]},
                    }]), encoding="utf-8")
                    return target
            return Manager()

        output = self.root / "crawl.json"
        events = []
        run_quick({"action": "quick_fetch", "provider": "mapillary",
                   "boundsCoordinates": [[1.0, 0.5], [3.0, 0.5], [3.0, 1.5], [1.0, 1.5]],
                   "outputPath": str(output), "crawlingDistanceMeters": 30},
                  lambda **event: events.append(event), fake_manager)
        self.assertEqual(events[-1]["workspace"]["count"], 1)
        records = json.loads(output.read_text(encoding="utf-8-sig"))
        self.assertEqual(records[0]["id"], "9000000000000001")
        with self.assertRaises(ValueError):
            run_quick({"action": "quick_fetch", "provider": "mapillary", "boundsCoordinates": [[1.0, 0.5], [3.0, 0.5]],
                       "outputPath": str(output)}, lambda **event: None, fake_manager)


if __name__ == "__main__":
    print("input formats check: jsonl, column map, file columns, directory import, quick process/export")
    unittest.main(verbosity=2)
