import copy
import math
import random
import sys
import unittest
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

import operations


PROVIDERS = ("google", "mapillary")
EARTH_RADIUS = 6371008.8
SEED = 20261009
COUNT = 520
BASE_LATITUDE, BASE_LONGITUDE = 31.2304, 121.4737
SPAN = 0.004
GRID_SPACING = 80.0


def haversine(latitude, longitude, center_latitude, center_longitude):
    latitude, longitude = math.radians(latitude), math.radians(longitude)
    center_latitude, center_longitude = math.radians(center_latitude), math.radians(center_longitude)
    delta_latitude, delta_longitude = latitude - center_latitude, longitude - center_longitude
    value = math.sin(delta_latitude / 2) ** 2 + math.cos(center_latitude) * math.cos(latitude) * math.sin(delta_longitude / 2) ** 2
    return 2 * EARTH_RADIUS * math.asin(math.sqrt(min(1.0, max(0.0, value))))


def time_key(row):
    if row.get("captured_at") is not None:
        return float(row["captured_at"])
    value = row.get("date") or {}
    return datetime(value["year"], value["month"], value.get("day") or 1, tzinfo=timezone.utc).timestamp() * 1000


def build_records(provider, count=COUNT, seed=SEED):
    rng = random.Random(seed)
    records = []
    for index in range(count):
        row = {"id": f"100000000{index:06d}" if provider == "mapillary" else f"google-{index:04d}",
               "provider": provider,
               "latitude": round(BASE_LATITUDE + rng.uniform(-SPAN, SPAN), 7),
               "longitude": round(BASE_LONGITUDE + rng.uniform(-SPAN, SPAN), 7)}
        if index % 37 == 0:
            # 无时间记录：newest 模式应被引擎排除并记录原因
            row["captured_at"] = None
            if provider == "google":
                row["date"] = {}
        else:
            captured = 1700000000000 + rng.randrange(0, 365 * 24 * 3600 * 1000)
            if provider == "google":
                if index % 73 == 0:
                    captured = None  # 仅有日期精度，覆盖 date 回退路径
                stamp = captured if captured is not None else 1700000000000 + rng.randrange(0, 365 * 24 * 3600 * 1000)
                parsed = datetime.fromtimestamp(stamp / 1000, tz=timezone.utc)
                row["date"] = {"year": parsed.year, "month": parsed.month, "day": parsed.day}
            row["captured_at"] = captured
        records.append(row)
    return records


def sorted_by_id(records):
    return sorted(records, key=lambda row: row["id"])


def grid_layout(records, spacing, origin=None):
    if origin is None:
        base_latitude = sum(math.radians(row["latitude"]) for row in records) / len(records)
        base_longitude = sum(math.radians(row["longitude"]) for row in records) / len(records)
    else:
        base_latitude, base_longitude = math.radians(origin[0]), math.radians(origin[1])
    layout = {}
    for row in records:
        x = EARTH_RADIUS * (math.radians(row["longitude"]) - base_longitude) * math.cos(base_latitude)
        y = EARTH_RADIUS * (math.radians(row["latitude"]) - base_latitude)
        layout[row["id"]] = (math.floor(x / spacing), math.floor(y / spacing), x, y)
    return layout


def grid_expected(records, spacing, origin, keep):
    layout = grid_layout(records, spacing, origin)
    groups = {}
    for row in sorted_by_id(records):
        groups.setdefault(layout[row["id"]][:2], []).append(row)
    selected = set()
    for rows in groups.values():
        if keep == "first":
            selected.add(rows[0]["id"])
        elif keep == "newest":
            selected.add(max(rows, key=time_key)["id"])
        else:
            center_x = sum(layout[row["id"]][2] for row in rows) / len(rows)
            center_y = sum(layout[row["id"]][3] for row in rows) / len(rows)
            nearest = min(rows, key=lambda row: ((layout[row["id"]][2] - center_x) ** 2 + (layout[row["id"]][3] - center_y) ** 2, row["id"]))
            selected.add(nearest["id"])
    return selected, layout


class BaseOperations(unittest.TestCase):
    records = {}

    @classmethod
    def setUpClass(cls):
        cls.records = {provider: build_records(provider, seed=SEED + index) for index, provider in enumerate(PROVIDERS)}

    def execute(self, provider, step, records=None):
        source = self.records[provider] if records is None else records

        def emit(**value):
            return None

        result, reports, dependencies = operations.execute_steps(source, [step], provider, emit)
        self.assertEqual(dependencies, [])
        self.assertEqual(len(reports), 1)
        return result, reports[0]

    def assert_result(self, provider, step, records=None):
        source = self.records[provider] if records is None else records
        result, report = self.execute(provider, step, records)
        self.assertEqual(report["before"], len(source))
        self.assertEqual(report["before"], report["unsupported"] + report["filtered"] + report["after"])
        self.assertEqual(report["after"], len(result))
        self.assertEqual(report["unsupported"], len(report["excludedRecords"]))
        identifiers = [row["id"] for row in result]
        self.assertEqual(len(identifiers), len(set(identifiers)))
        self.assertTrue(set(identifiers) <= {row["id"] for row in source})
        return result, report

    def test_catalog_registers_operations(self):
        for provider in PROVIDERS:
            catalog = {item["name"]: item for item in operations.catalog(provider)}
            for name in ("filter_by_point_distance", "resample_grid"):
                with self.subTest(provider=provider, operation=name):
                    self.assertIn(name, catalog)
                    item = catalog[name]
                    self.assertEqual(len(item["labels"]), 4)
                    self.assertTrue(all(isinstance(label, str) and label.strip() for label in item["labels"]))
                    self.assertEqual(item["requiredFields"], ["latitude", "longitude"])
                    self.assertEqual(item["operationSource"], {"kind": "builtin"})
                    self.assertTrue({field["key"] for field in item["fields"]} <= set(item["defaults"]))
            point = {field["key"]: field for field in catalog["filter_by_point_distance"]["fields"]}
            self.assertEqual([field["key"] for field in catalog["filter_by_point_distance"]["fields"]],
                             ["latitude", "longitude", "radius", "mode"])
            self.assertEqual((point["latitude"]["type"], point["latitude"]["min"], point["latitude"]["max"]), ("number", -90, 90))
            self.assertEqual((point["longitude"]["type"], point["longitude"]["min"], point["longitude"]["max"]), ("number", -180, 180))
            self.assertEqual(point["radius"]["type"], "number")
            self.assertGreater(point["radius"]["min"], 0)
            self.assertEqual(point["mode"]["choices"], ["include", "exclude"])
            self.assertEqual(set(point["mode"]["choiceLabels"]), {"include", "exclude"})
            self.assertEqual(catalog["filter_by_point_distance"]["defaults"]["mode"], "include")

            grid = {field["key"]: field for field in catalog["resample_grid"]["fields"]}
            self.assertEqual([field["key"] for field in catalog["resample_grid"]["fields"]],
                             ["spacing", "origin", "origin_latitude", "origin_longitude", "keep"])
            self.assertGreater(grid["spacing"]["min"], 0)
            self.assertEqual(grid["origin"]["choices"], ["auto", "manual"])
            self.assertEqual(grid["origin_latitude"]["visibleWhen"], {"origin": "manual"})
            self.assertEqual(grid["origin_longitude"]["visibleWhen"], {"origin": "manual"})
            self.assertEqual(grid["keep"]["choices"], ["first", "newest", "center"])
            self.assertEqual(catalog["resample_grid"]["defaults"]["keep"], "first")

    def test_filter_by_point_distance(self):
        for provider in PROVIDERS:
            records = self.records[provider]
            center_latitude = sum(row["latitude"] for row in records) / len(records)
            center_longitude = sum(row["longitude"] for row in records) / len(records)
            distances = {row["id"]: haversine(row["latitude"], row["longitude"], center_latitude, center_longitude) for row in records}
            ordered = sorted(distances.values())
            middle = len(ordered) // 2
            self.assertGreater(ordered[middle - 1], ordered[0])
            radius = (ordered[middle - 1] + ordered[middle]) / 2
            expected_include = {identifier for identifier, value in distances.items() if value <= radius}
            expected_exclude = set(distances) - expected_include
            self.assertTrue(expected_include and expected_exclude)
            step = {"name": "filter_by_point_distance", "latitude": center_latitude, "longitude": center_longitude, "radius": radius}
            include, include_report = self.assert_result(provider, dict(step, mode="include"))
            exclude, exclude_report = self.assert_result(provider, dict(step, mode="exclude"))
            self.assertEqual({row["id"] for row in include}, expected_include)
            self.assertEqual({row["id"] for row in exclude}, expected_exclude)
            self.assertEqual(include_report["unsupported"], 0)
            self.assertEqual(include_report["filtered"], len(records) - len(expected_include))
            self.assertEqual(exclude_report["filtered"], len(records) - len(expected_exclude))
            # 抽样核对：最近/最远各取 3 条，手算距离与 include/exclude 归属一致
            inside_sample = sorted(expected_include, key=lambda identifier: distances[identifier])[:3]
            outside_sample = sorted(expected_exclude, key=lambda identifier: distances[identifier], reverse=True)[:3]
            sample = inside_sample + outside_sample
            self.assertGreaterEqual(len(sample), 3)
            for identifier in sample:
                self.assertEqual(identifier in expected_include, distances[identifier] <= radius, identifier)

    def test_resample_grid_first_and_center(self):
        for provider in PROVIDERS:
            records = self.records[provider]
            layout = grid_layout(records, GRID_SPACING, None)
            cell_count = len({layout[row["id"]][:2] for row in records})
            with self.subTest(provider=provider, keep="first"):
                result, report = self.assert_result(provider, {"name": "resample_grid", "spacing": GRID_SPACING, "origin": "auto", "keep": "first"})
                expected, _ = grid_expected(records, GRID_SPACING, None, "first")
                self.assertEqual({row["id"] for row in result}, expected)
                self.assertEqual(report["unsupported"], 0)
                counts = Counter(layout[row["id"]][:2] for row in result)
                self.assertTrue(all(count == 1 for count in counts.values()))
                self.assertEqual(len(counts), cell_count)
            with self.subTest(provider=provider, keep="center"):
                result, report = self.assert_result(provider, {"name": "resample_grid", "spacing": GRID_SPACING, "origin": "auto", "keep": "center"})
                self.assertEqual(report["unsupported"], 0)
                counts = Counter(layout[row["id"]][:2] for row in result)
                self.assertTrue(all(count == 1 for count in counts.values()))
                self.assertEqual(len(counts), cell_count)
                groups = {}
                for row in records:
                    groups.setdefault(layout[row["id"]][:2], []).append(row)
                selected = {row["id"] for row in result}
                for cell, rows in groups.items():
                    chosen = next(identifier for identifier in selected if layout[identifier][:2] == cell)
                    center_x = sum(layout[row["id"]][2] for row in rows) / len(rows)
                    center_y = sum(layout[row["id"]][3] for row in rows) / len(rows)
                    squared = {row["id"]: (layout[row["id"]][2] - center_x) ** 2 + (layout[row["id"]][3] - center_y) ** 2 for row in rows}
                    # 对半对称格等距离并列时允许任一条（容差 1e-6 平方米）
                    self.assertLessEqual(squared[chosen], min(squared.values()) + 1e-6, cell)

    def test_resample_grid_manual_origin(self):
        for provider in PROVIDERS:
            step = {"name": "resample_grid", "spacing": GRID_SPACING, "origin": "manual",
                    "origin_latitude": BASE_LATITUDE, "origin_longitude": BASE_LONGITUDE, "keep": "first"}
            result, _ = self.assert_result(provider, step)
            expected, layout = grid_expected(self.records[provider], GRID_SPACING, (BASE_LATITUDE, BASE_LONGITUDE), "first")
            self.assertEqual({row["id"] for row in result}, expected)
            counts = Counter(layout[row["id"]][:2] for row in result)
            self.assertTrue(all(count == 1 for count in counts.values()))

    def test_resample_grid_newest(self):
        for provider in PROVIDERS:
            records = self.records[provider]
            if provider == "google":
                eligible = [row for row in records if row.get("date")]
                reason = "date"
            else:
                eligible = [row for row in records if row.get("captured_at") is not None]
                reason = "captured_at"
            with self.subTest(provider=provider):
                result, report = self.assert_result(provider, {"name": "resample_grid", "spacing": GRID_SPACING, "origin": "auto", "keep": "newest"})
                self.assertEqual(report["unsupported"], len(records) - len(eligible))
                self.assertEqual(report["unsupportedReasons"].get(reason), len(records) - len(eligible))
                expected, _ = grid_expected(eligible, GRID_SPACING, None, "newest")
                self.assertEqual({row["id"] for row in result}, expected)
                self.assertEqual(len(result), len(expected))

    def test_defaults_and_input_preservation(self):
        for provider in PROVIDERS:
            preserved = copy.deepcopy(self.records[provider])
            for name in ("filter_by_point_distance", "resample_grid"):
                self.assert_result(provider, {"name": name})
            self.assertEqual(self.records[provider], preserved)

    def test_parameter_validation(self):
        invalid = [
            {"name": "filter_by_point_distance", "radius": 0},
            {"name": "filter_by_point_distance", "latitude": 91},
            {"name": "filter_by_point_distance", "longitude": -180.5},
            {"name": "filter_by_point_distance", "mode": "keep"},
            {"name": "filter_by_point_distance", "unknown": 1},
            {"name": "resample_grid", "spacing": 0},
            {"name": "resample_grid", "keep": "all"},
            {"name": "resample_grid", "origin": "manual", "origin_latitude": 95},
        ]
        for step in invalid:
            with self.subTest(step=step), self.assertRaises(ValueError):
                self.execute("mapillary", step)


def main():
    print(f"P3 base operations check: synthetic data google/mapillary {COUNT} records each, grid spacing {GRID_SPACING:g} m")
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(BaseOperations)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
