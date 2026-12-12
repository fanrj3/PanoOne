import copy
import hashlib
import json
import math
import shutil
import sys
import tempfile
import unittest
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

import operations
import shapefile
from fetch import FetchManager
from session_sources import normalize_record
from sessions import run_session


EARTH_RADIUS = 6371008.8
BASE_LATITUDE, BASE_LONGITUDE = 31.2304, 121.4737
GRID = 0.001
PROVIDERS = ("google", "mapillary")
COUNT = 48  # 8 行 × 6 列，最后一条缺少坐标
WEST, SOUTH = BASE_LONGITUDE + 0.0005, BASE_LATITUDE + 0.0005
EAST, NORTH = BASE_LONGITUDE + 0.0025, BASE_LATITUDE + 0.0035
POINT_LONGITUDE, POINT_LATITUDE = BASE_LONGITUDE + 0.004, BASE_LATITUDE + 0.004


def haversine(latitude1, longitude1, latitude2, longitude2):
    phi1, phi2 = math.radians(latitude1), math.radians(latitude2)
    delta_phi = math.radians(latitude2 - latitude1)
    delta_lambda = math.radians(longitude2 - longitude1)
    value = math.sin(delta_phi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(delta_lambda / 2) ** 2
    return 2 * EARTH_RADIUS * math.asin(math.sqrt(min(1.0, value)))


def build_items(provider, count=COUNT):
    items = []
    for index in range(count):
        row, column = index % 8, index // 8
        latitude = BASE_LATITUDE + row * GRID
        longitude = BASE_LONGITUDE + column * GRID
        if provider == "mapillary":
            item = {
                "id": str(300000000000 + index),
                "captured_at": (datetime(2019, 1, 1, tzinfo=timezone.utc) + timedelta(days=index * 11)).isoformat(),
                "geometry": {"type": "Point", "coordinates": [round(longitude, 6), round(latitude, 6)]},
                "is_pano": index % 3 == 0,
                "sequence": f"seq-{index % 4}",
                "heading": round(index * 7.0, 1),
                "width": 2048,
                "height": 1024,
            }
        else:
            item = {
                "id": f"google-{index:04d}",
                "latitude": round(latitude, 6),
                "longitude": round(longitude, 6),
                "date": {"year": 2019 + index % 5, "month": 1 + index % 12, "day": 1 + index % 28},
                "heading": round(index * 7.0, 1),
                "width": 2048,
                "height": 1024,
                "capture_type": ("current", "historic")[index % 2],
            }
        if index == count - 1:
            item.pop("geometry", None)
            item.pop("latitude", None)
            item.pop("longitude", None)
        items.append(item)
    return items


def polygon_collection():
    ring = [[WEST, SOUTH], [EAST, SOUTH], [EAST, NORTH], [WEST, NORTH], [WEST, SOUTH]]
    return {"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {}, "geometry": {"type": "Polygon", "coordinates": [ring]}}]}


def point_collection():
    return {"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {}, "geometry": {"type": "Point", "coordinates": [BASE_LONGITUDE, BASE_LATITUDE]}},
        {"type": "Feature", "properties": {}, "geometry": {"type": "Point", "coordinates": [POINT_LONGITUDE, POINT_LATITUDE]}}]}


def write_polygon_shapefile(path):
    writer = shapefile.Writer(str(path))
    writer.field("name", "C")
    # 外环使用顺时针方向，避免 pyshp 的 GeoJSON 方向告警。
    writer.poly([[[WEST, SOUTH], [WEST, NORTH], [EAST, NORTH], [EAST, SOUTH], [WEST, SOUTH]]])
    writer.record("polygon")
    writer.close()


def shape_step(shape_path, buffer=0, mode="include"):
    return {"name": "filter_by_shape", "shape_path": str(shape_path), "buffer": buffer, "mode": mode}


def coordinate_count(value):
    if isinstance(value, dict):
        return sum(coordinate_count(item) for item in value.values())
    if isinstance(value, (list, tuple)):
        if (len(value) >= 2 and all(isinstance(item, (int, float)) and not isinstance(item, bool) for item in value[:2])
                and not isinstance(value[0], (list, tuple, dict))):
            return 1
        return sum(coordinate_count(item) for item in value)
    return 0


class ShapeFixtures(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.directory = Path(tempfile.mkdtemp(prefix="panoon-p4-shape-"))
        cls.geojson = cls.directory / "polygon.geojson"
        cls.geojson.write_text(json.dumps(polygon_collection(), ensure_ascii=False), encoding="utf-8")
        cls.points_geojson = cls.directory / "points.geojson"
        cls.points_geojson.write_text(json.dumps(point_collection(), ensure_ascii=False), encoding="utf-8")
        cls.shp = cls.directory / "polygon.shp"
        write_polygon_shapefile(cls.shp)
        cls.archive = cls.directory / "polygon.zip"
        with zipfile.ZipFile(cls.archive, "w") as archive:
            for name in ("polygon.shp", "polygon.shx", "polygon.dbf"):
                archive.write(cls.directory / name, name)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.directory, ignore_errors=True)


class ShapeFilter(ShapeFixtures):
    records = {}
    overrides = {}

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.records = {provider: [normalize_record(item, provider) for item in build_items(provider)] for provider in PROVIDERS}

    def execute(self, provider, step, records=None):
        source = self.records[provider] if records is None else records
        events = []

        def emit(**value):
            events.append(value)

        result, reports, dependencies = operations.execute_steps(source, [step], provider, emit)
        self.assertEqual(len(reports), 1)
        self.assertTrue(events)
        self.assertEqual(events[-1]["images"], len(result))
        return result, reports[0], dependencies

    def assert_conserved(self, provider, step, records=None):
        source = self.records[provider] if records is None else records
        preserved = copy.deepcopy(source)
        result, report, dependencies = self.execute(provider, step, records)
        self.assertEqual(source, preserved, "处理操作修改了输入记录")
        self.assertEqual(report["before"], len(source))
        self.assertEqual(report["before"], report["unsupported"] + report["filtered"] + report["after"])
        self.assertEqual(report["after"], len(result))
        self.assertEqual(report["unsupported"], len(report["excludedRecords"]))
        identifiers = [row["id"] for row in result]
        self.assertEqual(len(identifiers), len(set(identifiers)))
        self.assertTrue(set(identifiers) <= {row["id"] for row in source})
        return result, report, dependencies

    def expected_ids(self, provider, predicate, records=None):
        source = self.records[provider] if records is None else records
        return {row["id"] for row in source if predicate(row)}

    def test_catalog_contract(self):
        for provider in PROVIDERS:
            catalog = {item["name"]: item for item in operations.catalog(provider)}
            with self.subTest(provider=provider):
                self.assertIn("filter_by_shape", catalog)
                item = catalog["filter_by_shape"]
                self.assertEqual(len(item["labels"]), 4)
                self.assertTrue(all(isinstance(label, str) and label.strip() for label in item["labels"]))
                self.assertEqual(item["operationSource"], {"kind": "builtin"})
                self.assertEqual(item["defaults"], {"name": "filter_by_shape", "shape_path": "", "buffer": 0, "mode": "include"})
                self.assertEqual([field["key"] for field in item["fields"]], ["shape_path", "buffer", "mode"])
                self.assertEqual(item["fields"][0]["type"], "file")
                self.assertEqual(item["fields"][1]["type"], "number")
                self.assertEqual(item["fields"][2]["choices"], ["include", "exclude"])
                self.assertEqual(item["requiredFields"], ["latitude", "longitude"])

    def test_parameter_validation(self):
        invalid = [
            {"name": "filter_by_shape"},
            shape_step(self.geojson, buffer=-1),
            shape_step(self.geojson, buffer="50"),
            shape_step(self.geojson, mode="inside"),
            {"name": "filter_by_shape", "shape_path": str(self.geojson), "unknown": 1},
        ]
        for step in invalid:
            with self.subTest(step=step), self.assertRaises(ValueError):
                self.execute("mapillary", step)
        with self.subTest(step="missing file"), self.assertRaises(OSError):
            self.execute("mapillary", shape_step(self.directory / "missing.geojson"))

    def test_dependency_records_shape_hash(self):
        result, _, dependencies = self.assert_conserved("mapillary", shape_step(self.geojson))
        self.assertEqual(len(dependencies), 1)
        self.assertEqual(dependencies[0]["path"], str(self.geojson.resolve()))
        self.assertEqual(dependencies[0]["sha256"], hashlib.sha256(self.geojson.read_bytes()).hexdigest())
        self.assertEqual(len(result), 6)

    def test_polygon_buffer_zero_include_and_exclude(self):
        for provider in PROVIDERS:
            expected = {row["id"] for row in self.records[provider]
                        if row["latitude"] is not None and 1 <= round((row["latitude"] - BASE_LATITUDE) / GRID) <= 3
                        and 1 <= round((row["longitude"] - BASE_LONGITUDE) / GRID) <= 2}
            self.assertEqual(len(expected), 6)
            with self.subTest(provider=provider, case="include"):
                result, report, _ = self.assert_conserved(provider, shape_step(self.geojson))
                self.assertEqual({row["id"] for row in result}, expected)
                self.assertEqual(report["unsupported"], 1)
                self.assertEqual(report["unsupportedDetails"].get("missing:latitude"), 1)
            with self.subTest(provider=provider, case="exclude"):
                result, _, _ = self.assert_conserved(provider, shape_step(self.geojson, mode="exclude"))
                eligible = {row["id"] for row in self.records[provider] if row["latitude"] is not None}
                self.assertEqual({row["id"] for row in result}, eligible - expected)

    def test_polygon_buffer_expands_and_monotonic(self):
        expected = {row["id"] for row in self.records["mapillary"]
                    if row["latitude"] is not None and 0 <= round((row["latitude"] - BASE_LATITUDE) / GRID) <= 4
                    and 0 <= round((row["longitude"] - BASE_LONGITUDE) / GRID) <= 3}
        self.assertEqual(len(expected), 20)
        previous = None
        for buffer in (0, 60, 120, 300):
            with self.subTest(buffer=buffer):
                result, _, _ = self.assert_conserved("mapillary", shape_step(self.geojson, buffer=buffer))
                identifiers = {row["id"] for row in result}
                if buffer == 120:
                    self.assertEqual(identifiers, expected)
                if previous is not None:
                    self.assertTrue(previous <= identifiers, f"buffer={buffer} 结果不是 buffer={previous} 的超集")
                previous = identifiers

    def test_point_shape_matches_haversine(self):
        for provider in PROVIDERS:
            located = [row for row in self.records[provider] if row["latitude"] is not None]
            for buffer in (150, 300, 0):
                expected = {row["id"] for row in located if min(
                    haversine(row["latitude"], row["longitude"], BASE_LATITUDE, BASE_LONGITUDE),
                    haversine(row["latitude"], row["longitude"], POINT_LATITUDE, POINT_LONGITUDE)) <= buffer}
                with self.subTest(provider=provider, buffer=buffer):
                    result, report, _ = self.assert_conserved(provider, shape_step(self.points_geojson, buffer=buffer))
                    self.assertEqual({row["id"] for row in result}, expected)
                    self.assertEqual(report["unsupported"], 1)
            with self.subTest(provider=provider, buffer=150, case="exclude"):
                result, _, _ = self.assert_conserved(provider, shape_step(self.points_geojson, buffer=150, mode="exclude"))
                inside = {row["id"] for row in located if min(
                    haversine(row["latitude"], row["longitude"], BASE_LATITUDE, BASE_LONGITUDE),
                    haversine(row["latitude"], row["longitude"], POINT_LATITUDE, POINT_LONGITUDE)) <= 150}
                self.assertEqual({row["id"] for row in result}, {row["id"] for row in located} - inside)

    def test_missing_coordinates_unsupported(self):
        result, report, _ = self.assert_conserved("mapillary", shape_step(self.geojson, buffer=1000))
        self.assertEqual(report["unsupported"], 1)
        self.assertEqual(report["unsupportedReasons"].get("latitude"), 1)
        self.assertEqual(report["excludedRecords"][0]["id"], self.records["mapillary"][-1]["id"])
        self.assertEqual(len(result), len(self.records["mapillary"]) - 1)

    def test_records_are_not_modified(self):
        for provider in PROVIDERS:
            preserved = copy.deepcopy(self.records[provider])
            self.assert_conserved(provider, shape_step(self.geojson, buffer=120))
            self.assert_conserved(provider, shape_step(self.points_geojson, buffer=150))
            self.assertEqual(self.records[provider], preserved)


class SessionShapeLoad(ShapeFixtures):
    directory = None

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.fixture = cls.directory / "mapillary-input.json"
        cls.fixture.write_text(json.dumps(build_items("mapillary"), ensure_ascii=False), encoding="utf-8")
        cls.events = []
        cls.root = cls.directory / "sessions"
        cls.root.mkdir()
        cls.workspace = cls.request({"action": "session_import", "parentDir": str(cls.root), "provider": "mapillary",
                                     "name": "P4 形状检查", "inputPaths": [str(cls.fixture)]})
        cls.session = Path(cls.workspace["workspaceDir"])

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.directory, ignore_errors=True)

    @classmethod
    def request(cls, request):
        cls.events.clear()
        run_session(request, FetchManager, lambda **event: cls.events.append(event))
        return cls.events[-1]["workspace"]

    def run_session_action(self, action, **parameters):
        return self.request(dict(action=action, workspaceDir=str(self.session), **parameters))

    def load(self, path):
        return self.run_session_action("session_shape_load", path=str(path))

    def assert_load_contract(self, result, feature_count, vertex_count):
        target = Path(result["shapePath"])
        self.assertTrue(target.is_file())
        self.assertTrue(target.is_relative_to(self.session / "source" / "shapes"))
        self.assertEqual(target.suffix, ".geojson")
        self.assertEqual(result["sha256"], hashlib.sha256(target.read_bytes()).hexdigest())
        self.assertEqual(result["featureCount"], feature_count)
        self.assertEqual(result["vertexCount"], vertex_count)
        for actual, expected in zip(result["bbox"], [WEST, SOUTH, EAST, NORTH]):
            self.assertAlmostEqual(actual, expected, places=9)
        self.assertEqual(result["geometry"]["type"], "FeatureCollection")
        self.assertEqual(len(result["geometry"]["features"]), feature_count)

    def test_geojson_load_and_sha_stability(self):
        manifest_before = (self.session / "session.json").read_bytes()
        result = self.load(self.geojson)
        self.assert_load_contract(result, 1, 5)
        self.assertEqual(result["geometry"]["features"][0]["geometry"]["type"], "Polygon")
        content = Path(result["shapePath"]).read_bytes()
        again = self.load(self.geojson)
        self.assertEqual(again["sha256"], result["sha256"])
        self.assertEqual(again["shapePath"], result["shapePath"])
        self.assertEqual(Path(again["shapePath"]).read_bytes(), content)
        self.assertEqual((self.session / "session.json").read_bytes(), manifest_before, "形状加载修改了 session 清单")

    def test_shp_and_zip_load_share_normalized_content(self):
        from_shp = self.load(self.shp)
        self.assert_load_contract(from_shp, 1, 5)
        from_zip = self.load(self.archive)
        self.assert_load_contract(from_zip, 1, 5)
        self.assertEqual(from_zip["sha256"], from_shp["sha256"], "相同几何的 shp 与 zip 需要得到相同规范化内容")
        self.assertEqual(from_zip["shapePath"], from_shp["shapePath"])
        self.assertEqual(from_zip["geometry"], from_shp["geometry"])

    def test_zip_with_directory_entries(self):
        nested = self.directory / "nested.zip"
        with zipfile.ZipFile(nested, "w") as archive:
            archive.writestr("shapes/", b"")
            for name in ("polygon.shp", "polygon.shx", "polygon.dbf"):
                archive.write(self.directory / name, f"shapes/{name}")
        result = self.load(nested)
        self.assert_load_contract(result, 1, 5)
        self.assertEqual(result["sha256"], self.load(self.shp)["sha256"])

    def test_zip_slip_rejected(self):
        slip = self.directory / "slip.zip"
        with zipfile.ZipFile(slip, "w") as archive:
            archive.writestr("../escape.shp", b"x")
        with self.assertRaises(ValueError) as context:
            self.load(slip)
        self.assertIn("不安全", str(context.exception))
        self.assertFalse((self.directory / "escape.shp").exists())

    def test_zip_absolute_path_rejected(self):
        slip = self.directory / "absolute.zip"
        with zipfile.ZipFile(slip, "w") as archive:
            archive.writestr("C:/escape.shp", b"x")
        with self.assertRaises(ValueError) as context:
            self.load(slip)
        self.assertIn("不安全", str(context.exception))

    def test_zip_limits_and_whitelist(self):
        unsupported = self.directory / "unsupported.zip"
        with zipfile.ZipFile(unsupported, "w") as archive:
            archive.writestr("polygon.shp", b"x")
            archive.writestr("notes.txt", b"x")
        with self.assertRaises(ValueError) as context:
            self.load(unsupported)
        self.assertIn("不支持", str(context.exception))
        crowded = self.directory / "crowded.zip"
        with zipfile.ZipFile(crowded, "w") as archive:
            for index in range(33):
                archive.writestr(f"part-{index:02d}.cpg", b"x")
        with self.assertRaises(ValueError) as context:
            self.load(crowded)
        self.assertIn("条目超过", str(context.exception))

    def test_unsupported_extension_and_missing_file(self):
        with self.assertRaises(ValueError) as context:
            self.load(self.directory / "notes.txt")
        self.assertIn("形状文件需要使用", str(context.exception))
        with self.assertRaises(ValueError) as context:
            self.load(self.directory / "missing.geojson")
        self.assertIn("不存在", str(context.exception))

    def test_invalid_geojson_rejected(self):
        empty = self.directory / "empty.geojson"
        empty.write_text('{"type": "Point", "coordinates": []}', encoding="utf-8")
        with self.assertRaises(ValueError) as context:
            self.load(empty)
        self.assertIn("没有有效几何", str(context.exception))
        broken = self.directory / "broken.geojson"
        broken.write_text('{"type": "Point", "coordinates": [NaN, 0]}', encoding="utf-8")
        with self.assertRaises(ValueError) as context:
            self.load(broken)
        self.assertIn("无效几何", str(context.exception))
        outside = self.directory / "outside.geojson"
        outside.write_text('{"type": "Point", "coordinates": [200, 95]}', encoding="utf-8")
        with self.assertRaises(ValueError) as context:
            self.load(outside)
        self.assertIn("WGS84", str(context.exception))

    def test_preview_feature_cap(self):
        many = self.directory / "many-points.geojson"
        features = [{"type": "Feature", "properties": {}, "geometry": {
            "type": "Point", "coordinates": [BASE_LONGITUDE + (index % 100) * 0.001, BASE_LATITUDE + (index // 100) * 0.001]}}
            for index in range(6000)]
        many.write_text(json.dumps({"type": "FeatureCollection", "features": features}), encoding="utf-8")
        result = self.load(many)
        self.assertEqual(result["featureCount"], 6000)
        self.assertEqual(result["vertexCount"], 6000)
        self.assertLessEqual(len(result["geometry"]["features"]), 5000)
        self.assertGreater(len(result["geometry"]["features"]), 0)


class SessionShapePreview(ShapeFixtures):
    directory = None

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.fixture = cls.directory / "mapillary-input.json"
        cls.fixture.write_text(json.dumps(build_items("mapillary"), ensure_ascii=False), encoding="utf-8")
        cls.events = []
        cls.root = cls.directory / "sessions"
        cls.root.mkdir()
        cls.workspace = cls.request({"action": "session_import", "parentDir": str(cls.root), "provider": "mapillary",
                                     "name": "P4 形状预览检查", "inputPaths": [str(cls.fixture)]})
        cls.session = Path(cls.workspace["workspaceDir"])
        cls.shape = cls.request({"action": "session_shape_load", "workspaceDir": str(cls.session), "path": str(cls.geojson)})
        cls.point_shape = cls.request({"action": "session_shape_load", "workspaceDir": str(cls.session), "path": str(cls.points_geojson)})

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.directory, ignore_errors=True)

    @classmethod
    def request(cls, request):
        cls.events.clear()
        run_session(request, FetchManager, lambda **event: cls.events.append(event))
        return cls.events[-1]["workspace"]

    def run_session_action(self, action, **parameters):
        return self.request(dict(action=action, workspaceDir=str(self.session), **parameters))

    def test_preview_matches_process_without_writes(self):
        steps = [shape_step(self.shape["shapePath"], buffer=120)]
        manifest_before = (self.session / "session.json").read_bytes()
        processed_before = sorted(path.name for path in (self.session / "processed").iterdir())
        preview = self.run_session_action("session_preview", revision="raw", steps=steps)
        self.assertEqual((self.session / "session.json").read_bytes(), manifest_before, "预览修改了 session 清单")
        self.assertEqual(sorted(path.name for path in (self.session / "processed").iterdir()), processed_before, "预览写入处理结果")
        self.assertIsInstance(preview["after"], int)
        self.assertGreaterEqual(preview["elapsedMs"], 0)
        self.assertEqual(len(preview["report"]), 1)
        self.assertIsNotNone(preview["bufferGeometry"], "线/面形状预览需要返回 buffer 几何")
        self.assertIn(preview["bufferGeometry"]["type"], ("Polygon", "MultiPolygon"))
        self.assertLessEqual(coordinate_count(preview["bufferGeometry"]), 4000)
        processed = self.run_session_action("session_process", revision="raw", name="P4 形状对照结果", steps=steps)
        self.assertEqual(preview["after"], processed["summary"]["count"], "预览命中数与真实处理不一致")
        self.assertEqual(preview["report"], processed["report"], "预览报告与真实处理不一致")
        self.assertEqual(preview["hitPoints"], processed["points"], "预览命中点与真实处理不一致")
        self.assertEqual(preview["after"], 20)

    def test_point_shape_preview_has_no_buffer_geometry(self):
        steps = [shape_step(self.point_shape["shapePath"], buffer=150)]
        preview = self.run_session_action("session_preview", revision="raw", steps=steps)
        self.assertIsNone(preview["bufferGeometry"], "点状形状由前端使用米制圆渲染")
        self.assertEqual(preview["after"], 13)

    def test_zero_buffer_preview_has_no_buffer_geometry(self):
        steps = [shape_step(self.shape["shapePath"], buffer=0)]
        preview = self.run_session_action("session_preview", revision="raw", steps=steps)
        self.assertIsNone(preview["bufferGeometry"])
        self.assertEqual(preview["after"], 6)


def main():
    print(f"P4 shape filter check: synthetic data google/mapillary {COUNT} records each")
    loader = unittest.defaultTestLoader
    suite = loader.loadTestsFromTestCase(ShapeFilter)
    suite.addTests(loader.loadTestsFromTestCase(SessionShapeLoad))
    suite.addTests(loader.loadTestsFromTestCase(SessionShapePreview))
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
