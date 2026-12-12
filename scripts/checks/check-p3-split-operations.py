import copy
import math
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
BASE_LATITUDE, BASE_LONGITUDE = 31.2304, 121.4737
GRID_SPACING = 100.0

# 时间用例（前 6 条）与无效时间用例（后 3 条）。
# 元组：(向北米, 向东米, Google date（年, 月, 日或 None）, Mapillary captured_at（年, 月, 日, 时, 分）)
# 第 0 条 UTC 为 2019-12-31 23:30，+8 时区本地时间为 2020 年，用于检查时间按 UTC 解析。
TIME_LAYOUT = [
    (0.0, 0.0, (2019, 12, 31), (2019, 12, 31, 23, 30)),
    (1.0, 2.0, (2019, 12, 31), (2020, 1, 1, 0, 30)),
    (2.0, -1.0, (2020, 2, None), (2020, 2, 29, 12, 0)),
    (3.0, 1.0, (2020, 2, 29), (2021, 6, 15, 8, 0)),
    (4.0, 0.0, (2020, None, None), (2021, 6, 15, 9, 0)),
    (5.0, -2.0, (2021, 11, 7), (2021, 11, 7, 15, 0)),
]

INVALID_TIME_LAYOUT = [
    ({"month": 5}, None),                                # 缺少年份 / 缺少 captured_at
    ({"year": 2020, "month": 13}, 10 ** 18),             # 月份无效 / 时间戳无法解析
    ({"year": 2020, "month": 2, "day": 30}, "invalid"),  # 日期无效 / 时间戳非数值
]

GOOGLE_TIME_GROUPS = {
    "year": {"2019": [0, 1], "2020": [2, 3, 4], "2021": [5]},
    "month": {"2019-12": [0, 1], "2020-02": [2, 3], "2021-11": [5]},
}
MAPILLARY_TIME_GROUPS = {
    "year": {"2019": [0], "2020": [1, 2], "2021": [3, 4, 5]},
    "month": {"2019-12": [0], "2020-01": [1], "2020-02": [2], "2021-06": [3, 4], "2021-11": [5]},
}

# 网格用例：(向北米, 向东米)；left 格 3 条、middle 格 2 条、right 格 1 条。
GRID_LAYOUT = [(0.0, -250.0), (0.0, -253.0), (0.0, -247.0),
               (0.0, 150.0), (0.0, 153.0),
               (0.0, 450.0)]


def offset(latitude, longitude, north=0.0, east=0.0):
    return (round(latitude + north / 111320.0, 7),
            round(longitude + east / (111320.0 * math.cos(math.radians(latitude))), 7))


def record_id(provider, index):
    return f"google-{index:04d}" if provider == "google" else f"100000000{index:06d}"


def milliseconds(year, month, day, hour=0, minute=0):
    return datetime(year, month, day, hour, minute, tzinfo=timezone.utc).timestamp() * 1000


def build_time_records(provider):
    records = []
    for index, (north, east, google_parts, mapillary_parts) in enumerate(TIME_LAYOUT):
        latitude, longitude = offset(BASE_LATITUDE, BASE_LONGITUDE, north, east)
        row = {"id": record_id(provider, index), "provider": provider, "latitude": latitude, "longitude": longitude}
        if provider == "google":
            year, month, day = google_parts
            row["date"] = {"year": year, "month": month, "day": day}
            if index == 0:
                # 与 date 不一致的 captured_at：Google 以 date 为准
                row["captured_at"] = milliseconds(1999, 1, 1)
        else:
            row["captured_at"] = milliseconds(*mapillary_parts)
        records.append(row)
    for index, (google_date, captured_at) in enumerate(INVALID_TIME_LAYOUT, len(TIME_LAYOUT)):
        latitude, longitude = offset(BASE_LATITUDE, BASE_LONGITUDE, 1.0, 1.0)
        row = {"id": record_id(provider, index), "provider": provider, "latitude": latitude, "longitude": longitude}
        if provider == "google":
            row["date"] = dict(google_date)
            row["captured_at"] = milliseconds(2025, 1, 1)
        else:
            row["captured_at"] = captured_at
        records.append(row)
    return records


def build_grid_records(provider):
    records = []
    for index, (north, east) in enumerate(GRID_LAYOUT):
        latitude, longitude = offset(BASE_LATITUDE, BASE_LONGITUDE, north, east)
        records.append({"id": record_id(provider, index), "provider": provider, "latitude": latitude, "longitude": longitude})
    return records


def grid_layout(records, spacing):
    base_latitude = sum(math.radians(row["latitude"]) for row in records) / len(records)
    base_longitude = sum(math.radians(row["longitude"]) for row in records) / len(records)
    layout = {}
    for row in records:
        x = EARTH_RADIUS * (math.radians(row["longitude"]) - base_longitude) * math.cos(base_latitude)
        y = EARTH_RADIUS * (math.radians(row["latitude"]) - base_latitude)
        layout[row["id"]] = f"{math.floor(x / spacing)}:{math.floor(y / spacing)}"
    return layout


def expected_groups(layout):
    return {index: name for name, indices in layout.items() for index in indices}


class SplitOperations(unittest.TestCase):
    time_records = {}
    grid_records = {}
    index_by_id = {}

    @classmethod
    def setUpClass(cls):
        for provider in PROVIDERS:
            cls.time_records[provider] = build_time_records(provider)
            cls.grid_records[provider] = build_grid_records(provider)
            cls.index_by_id[provider] = {record_id(provider, index): index
                                         for index in range(len(TIME_LAYOUT) + len(INVALID_TIME_LAYOUT))}

    def time_step(self, unit="year", **overrides):
        step = {"name": "split_by_time", "unit": unit}
        step.update(overrides)
        return step

    def grid_step(self, spacing=GRID_SPACING, **overrides):
        step = {"name": "split_by_grid", "spacing": spacing}
        step.update(overrides)
        return step

    def execute(self, provider, step, records):
        def emit(**value):
            return None

        result, reports, dependencies = operations.execute_steps(records, [step], provider, emit)
        self.assertEqual(dependencies, [])
        self.assertEqual(len(reports), 1)
        return result, reports[0]

    def assert_result(self, provider, step, records):
        result, report = self.execute(provider, step, records)
        self.assertEqual(report["before"], len(records))
        self.assertEqual(report["before"], report["unsupported"] + report["filtered"] + report["after"])
        self.assertEqual(report["after"], len(result))
        self.assertEqual(report["unsupported"], len(report["excludedRecords"]))
        self.assertEqual(report["filtered"], 0)
        identifiers = [row["id"] for row in result]
        self.assertEqual(len(identifiers), len(set(identifiers)))
        self.assertTrue(set(identifiers) <= {row["id"] for row in records})
        order = {row["id"]: index for index, row in enumerate(sorted(records, key=lambda row: row["id"]))}
        positions = [order[identifier] for identifier in identifiers]
        self.assertEqual(positions, sorted(positions))
        return result, report

    def observed_groups(self, provider, result, field):
        return {self.index_by_id[provider][row["id"]]: row[field] for row in result}

    def test_catalog_registers_split_operations(self):
        for provider in PROVIDERS:
            catalog = {item["name"]: item for item in operations.catalog(provider)}
            for name in ("split_by_time", "split_by_grid"):
                with self.subTest(provider=provider, operation=name):
                    self.assertIn(name, catalog)
                    item = catalog[name]
                    self.assertEqual(len(item["labels"]), 4)
                    self.assertTrue(all(isinstance(label, str) and label.strip() for label in item["labels"]))
                    self.assertEqual(item["operationSource"], {"kind": "builtin"})
                    self.assertTrue({field["key"] for field in item["fields"]} <= set(item["defaults"]))
            self.assertEqual(catalog["split_by_time"]["requiredFields"], [])
            self.assertEqual([field["key"] for field in catalog["split_by_time"]["fields"]], ["unit"])
            self.assertEqual(catalog["split_by_time"]["fields"][0]["choices"], ["year", "month"])
            self.assertEqual(set(catalog["split_by_time"]["fields"][0]["choiceLabels"]), {"year", "month"})
            self.assertEqual(catalog["split_by_time"]["defaults"], {"name": "split_by_time", "unit": "year"})
            self.assertEqual(catalog["split_by_grid"]["requiredFields"], ["latitude", "longitude"])
            self.assertEqual([field["key"] for field in catalog["split_by_grid"]["fields"]], ["spacing"])
            self.assertGreater(catalog["split_by_grid"]["fields"][0]["min"], 0)
            self.assertEqual(catalog["split_by_grid"]["defaults"], {"name": "split_by_grid", "spacing": 50})
        self.assertEqual(operations._registry["split_by_time"].split_field, "time_group")
        self.assertEqual(operations._registry["split_by_grid"].split_field, "grid_group")
        for name, operation in operations._registry.items():
            if name not in ("split_by_time", "split_by_grid"):
                with self.subTest(operation=name):
                    self.assertIsNone(operation.split_field)
        example = operations.Operation("example", ("甲", "乙", "丙", "丁"), ("google",), lambda rows, params, context: rows)
        self.assertIsNone(example.split_field)

    def test_final_split_field(self):
        self.assertEqual(operations.final_split_field([{"name": "split_by_time"}]), "time_group")
        self.assertEqual(operations.final_split_field([{"name": "deduplicate"}, {"name": "split_by_grid", "spacing": 10}]), "grid_group")
        self.assertIsNone(operations.final_split_field([{"name": "deduplicate"}]))
        self.assertIsNone(operations.final_split_field([{"name": "split_by_time"}, {"name": "deduplicate"}]))
        self.assertIsNone(operations.final_split_field([]))
        self.assertIsNone(operations.final_split_field(None))
        self.assertIsNone(operations.final_split_field([{"name": "unknown"}]))

    def test_split_by_time_groups(self):
        for provider in PROVIDERS:
            layouts = GOOGLE_TIME_GROUPS if provider == "google" else MAPILLARY_TIME_GROUPS
            records = self.time_records[provider]
            for unit in ("year", "month"):
                result, report = self.assert_result(provider, self.time_step(unit), records)
                with self.subTest(provider=provider, unit=unit):
                    self.assertEqual(self.observed_groups(provider, result, "time_group"), expected_groups(layouts[unit]))
                    included = sum(len(indices) for indices in layouts[unit].values())
                    self.assertEqual(report["unsupported"], len(records) - included)

    def test_split_by_time_provider_time_sources(self):
        google = self.time_records["google"]
        # Google 忽略 captured_at：第 0 条 date 为 2019 年，captured_at 为 1999 年
        self.assertEqual(datetime.fromtimestamp(google[0]["captured_at"] / 1000, tz=timezone.utc).year, 1999)
        result, _ = self.assert_result("google", self.time_step(), google)
        groups = {row["id"]: row["time_group"] for row in result}
        self.assertEqual(groups[record_id("google", 0)], "2019")
        # Mapillary 按 UTC 解析：第 0 条 UTC 为 2019 年（+8 本地为 2020 年），第 1 条为 2020 年
        mapillary = self.time_records["mapillary"]
        self.assertEqual(datetime.fromtimestamp(mapillary[0]["captured_at"] / 1000, tz=timezone.utc).year, 2019)
        result, _ = self.assert_result("mapillary", self.time_step(), mapillary)
        groups = {row["id"]: row["time_group"] for row in result}
        self.assertEqual(groups[record_id("mapillary", 0)], "2019")
        self.assertEqual(groups[record_id("mapillary", 1)], "2020")

    def test_split_by_time_excludes_invalid(self):
        details = {
            "google": {
                "year": {record_id("google", 6): ["missing_or_invalid:date.year_month"],
                         record_id("google", 7): ["missing_or_invalid:date.year_month"],
                         record_id("google", 8): ["missing_or_invalid:date.day"]},
                "month": {record_id("google", 4): ["missing_or_invalid:date.year_month"],
                          record_id("google", 6): ["missing_or_invalid:date.year_month"],
                          record_id("google", 7): ["missing_or_invalid:date.year_month"],
                          record_id("google", 8): ["missing_or_invalid:date.day"]},
            },
            "mapillary": {
                "year": {record_id("mapillary", 6): ["missing:captured_at"],
                         record_id("mapillary", 7): ["missing_or_invalid:captured_at"],
                         record_id("mapillary", 8): ["invalid:captured_at"]},
            },
        }
        details["mapillary"]["month"] = details["mapillary"]["year"]
        reasons = {
            "google": {"year": {"date.year_month": 2, "date.day": 1}, "month": {"date.year_month": 3, "date.day": 1}},
            "mapillary": {"year": {"captured_at": 3}, "month": {"captured_at": 3}},
        }
        for provider in PROVIDERS:
            for unit in ("year", "month"):
                result, report = self.assert_result(provider, self.time_step(unit), self.time_records[provider])
                with self.subTest(provider=provider, unit=unit):
                    self.assertEqual({item["id"]: item["reasons"] for item in report["excludedRecords"]}, details[provider][unit])
                    self.assertEqual(report["unsupportedReasons"], reasons[provider][unit])
                    self.assertTrue(set(details[provider][unit]).isdisjoint(row["id"] for row in result))

    def test_split_annotations_preserve_fields(self):
        for provider in PROVIDERS:
            records = {row["id"]: row for row in self.time_records[provider]}
            result, _ = self.execute(provider, self.time_step("month"), self.time_records[provider])
            for row in result:
                with self.subTest(provider=provider, id=row["id"]):
                    self.assertEqual({key: value for key, value in row.items() if key != "time_group"}, records[row["id"]])

    def test_split_by_grid_groups(self):
        for provider in PROVIDERS:
            records = self.grid_records[provider]
            result, report = self.assert_result(provider, self.grid_step(), records)
            layout = grid_layout(records, GRID_SPACING)
            with self.subTest(provider=provider):
                self.assertEqual(report["unsupported"], 0)
                self.assertEqual([row["id"] for row in result], [row["id"] for row in records])
                for row in result:
                    self.assertEqual(row["grid_group"], layout[row["id"]])
                counts = Counter(layout[row["id"]] for row in records)
                self.assertEqual(sorted(counts.values()), [1, 2, 3])
                self.assertEqual(sorted({layout[row["id"]] for row in result}), sorted(counts))

    def test_split_by_grid_spacing_changes_partition(self):
        records = self.grid_records["mapillary"]
        fine, _ = self.assert_result("mapillary", self.grid_step(50), records)
        coarse, _ = self.assert_result("mapillary", self.grid_step(100), records)
        fine_layout, coarse_layout = grid_layout(records, 50), grid_layout(records, 100)
        for row in fine:
            self.assertEqual(row["grid_group"], fine_layout[row["id"]])
        for row in coarse:
            self.assertEqual(row["grid_group"], coarse_layout[row["id"]])
        self.assertGreater(len({row["grid_group"] for row in fine}), len({row["grid_group"] for row in coarse}))
        self.assertEqual({row["id"] for row in fine}, {row["id"] for row in coarse})

    def test_empty_input(self):
        for provider in PROVIDERS:
            for step in (self.time_step(), self.grid_step()):
                with self.subTest(provider=provider, operation=step["name"]):
                    result, report = self.assert_result(provider, step, [])
                    self.assertEqual(result, [])
                    self.assertEqual(report["before"], 0)
                    self.assertEqual(report["unsupported"], 0)
                    self.assertEqual(report["after"], 0)

    def test_defaults_determinism_and_input_preservation(self):
        for provider in PROVIDERS:
            for records, step in ((self.time_records[provider], {"name": "split_by_time"}),
                                  (self.grid_records[provider], {"name": "split_by_grid"})):
                preserved = copy.deepcopy(records)
                with self.subTest(provider=provider, operation=step["name"]):
                    first, report = self.assert_result(provider, step, records)
                    second, _ = self.execute(provider, step, records)
                    self.assertEqual(first, second)
                    self.assertEqual(records, preserved)
                    self.assertEqual(report["unsupported"], 3 if step["name"] == "split_by_time" else 0)

    def test_parameter_validation(self):
        records = self.time_records["mapillary"]
        invalid = [
            {"name": "split_by_time", "unit": "day"},
            {"name": "split_by_time", "unit": 2020},
            {"name": "split_by_time", "unknown": 1},
            {"name": "split_by_grid", "spacing": 0},
            {"name": "split_by_grid", "spacing": -10},
            {"name": "split_by_grid", "spacing": "50"},
            {"name": "split_by_grid", "unknown": 1},
        ]
        for step in invalid:
            with self.subTest(step=step), self.assertRaises(ValueError):
                self.execute("mapillary", step, records)


def main():
    print(f"P3 split operations check: synthetic data google/mapillary, grid spacing {GRID_SPACING:g} m")
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(SplitOperations)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
