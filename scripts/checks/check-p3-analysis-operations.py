import copy
import math
import sys
import unittest
from collections import Counter
from datetime import date, datetime, timezone
from pathlib import Path

import numpy as np


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

import operations
from operation_geometry import grid_index


PROVIDERS = ("google", "mapillary")
EARTH_RADIUS = 6371008.8
BASE_LATITUDE, BASE_LONGITUDE = 31.2304, 121.4737
HISTORY_RADIUS = 30.0
HISTORY_MIN_CAPTURES = 3
DENSITY_SPACING = 100.0
ANNOTATION_KEYS = ("history_group", "history_count", "history_span_days", "history_newest")

# 历史用例：3 个空间簇（簇内相距数米，跨簇相距约 180–400 米）。
# a 有 4 个不同时相（最新时相 2 条记录，验证去重计数与 latest_only 多条输出），
# b 有 3 个不同时相（b1–b2 相距约 20 米 = radius/2 到 radius 之间，验证邻域半径无 1/2 换算），
# c 有 2 个不同时相（min_captures=3 时不达标）。
# 元组：(簇, 向北米, 向东米, Google date（年, 月, 日或 None）, Mapillary captured_at（年, 月, 日, 时）)
HISTORY_LAYOUT = [
    ("a", 0.0, 0.0, (2020, 1, 15), (2020, 1, 15, 3)),
    ("a", 3.0, 4.0, (2020, 3, 1), (2020, 3, 1, 6)),
    ("a", 1.0, -3.0, (2021, 6, 10), (2021, 6, 10, 12)),
    ("a", -2.0, 2.0, (2022, 2, 28), (2022, 2, 28, 9)),
    ("a", 2.0, 1.0, (2022, 2, 28), (2022, 2, 28, 21)),
    ("b", 200.0, 0.0, (2022, 5, None), (2022, 5, 1, 0)),
    ("b", 220.0, 0.0, (2022, 8, 20), (2022, 8, 20, 18)),
    ("b", 221.0, 2.0, (2022, 12, 31), (2022, 12, 31, 23)),
    ("c", 400.0, 0.0, (2023, 2, 14), (2023, 2, 14, 1)),
    ("c", 402.0, -3.0, (2023, 5, 1), (2023, 5, 1, 8)),
]

# 无效时间记录（追加在 10 条之后）：Google 缺月份 / 非法日期；Mapillary 缺 captured_at / 时间戳无法解析。
INVALID_LAYOUT = [
    ({"year": 2020}, None),
    ({"year": 2020, "month": 2, "day": 30}, 10 ** 18),
]

# 手工归属：记录序号、不同时相数、时相跨度（(年, 月, 日或 1) 转 date 手算）、最晚时相记录
HISTORY_GROUPS = {
    "a": {"indices": [0, 1, 2, 3, 4], "count": 4, "span": (date(2022, 2, 28) - date(2020, 1, 15)).days, "newest": [3, 4]},
    "b": {"indices": [5, 6, 7], "count": 3, "span": (date(2022, 12, 31) - date(2022, 5, 1)).days, "newest": [7]},
    "c": {"indices": [8, 9], "count": 2, "span": (date(2023, 5, 1) - date(2023, 2, 14)).days, "newest": [9]},
}

# 密度用例：(向北米, 向东米)；p 格 3 条、q 格 2 条、r 格 1 条，格内相距数米、跨格相距 300 米。
DENSITY_LAYOUT = {
    "p": [(0.0, -250.0), (0.0, -253.0), (0.0, -247.0)],
    "q": [(0.0, 150.0), (0.0, 153.0)],
    "r": [(0.0, 450.0)],
}


def offset(latitude, longitude, north=0.0, east=0.0):
    return (round(latitude + north / 111320.0, 7),
            round(longitude + east / (111320.0 * math.cos(math.radians(latitude))), 7))


def record_id(provider, index):
    return f"google-{index:04d}" if provider == "google" else f"100000000{index:06d}"


def milliseconds(year, month, day, hour=0):
    return datetime(year, month, day, hour, tzinfo=timezone.utc).timestamp() * 1000


def haversine(latitude, longitude, other_latitude, other_longitude):
    latitude, longitude = math.radians(latitude), math.radians(longitude)
    other_latitude, other_longitude = math.radians(other_latitude), math.radians(other_longitude)
    delta_latitude, delta_longitude = latitude - other_latitude, longitude - other_longitude
    value = math.sin(delta_latitude / 2) ** 2 + math.cos(other_latitude) * math.cos(latitude) * math.sin(delta_longitude / 2) ** 2
    return 2 * EARTH_RADIUS * math.asin(math.sqrt(min(1.0, max(0.0, value))))


def build_history_records(provider):
    records = []
    for index, (_, north, east, google_parts, mapillary_parts) in enumerate(HISTORY_LAYOUT):
        latitude, longitude = offset(BASE_LATITUDE, BASE_LONGITUDE, north, east)
        row = {"id": record_id(provider, index), "provider": provider, "latitude": latitude, "longitude": longitude}
        if provider == "google":
            row["date"] = {"year": google_parts[0], "month": google_parts[1]}
            if google_parts[2] is not None:
                row["date"]["day"] = google_parts[2]
            if index == 0:
                # 与 date 不一致的 captured_at：Google 以 date 为准
                row["captured_at"] = milliseconds(1999, 1, 1)
            elif index == 5:
                # 无法解析的 captured_at：Google 不读取该字段，不应导致崩溃
                row["captured_at"] = 10 ** 18
        else:
            row["captured_at"] = milliseconds(*mapillary_parts)
        records.append(row)
    for index, (google_date, captured_at) in enumerate(INVALID_LAYOUT, len(HISTORY_LAYOUT)):
        latitude, longitude = offset(BASE_LATITUDE, BASE_LONGITUDE, 1.0, 1.0)
        row = {"id": record_id(provider, index), "provider": provider, "latitude": latitude, "longitude": longitude}
        if provider == "google":
            row["date"] = dict(google_date)
        else:
            row["captured_at"] = captured_at
        records.append(row)
    return records


def build_density_records(provider):
    records = []
    index = 0
    for points in DENSITY_LAYOUT.values():
        for north, east in points:
            latitude, longitude = offset(BASE_LATITUDE, BASE_LONGITUDE, north, east)
            records.append({"id": record_id(provider, index), "provider": provider, "latitude": latitude, "longitude": longitude})
            index += 1
    return records


def density_layout(records, spacing):
    base_latitude = sum(math.radians(row["latitude"]) for row in records) / len(records)
    base_longitude = sum(math.radians(row["longitude"]) for row in records) / len(records)
    layout = {}
    for row in records:
        x = EARTH_RADIUS * (math.radians(row["longitude"]) - base_longitude) * math.cos(base_latitude)
        y = EARTH_RADIUS * (math.radians(row["latitude"]) - base_latitude)
        layout[row["id"]] = (math.floor(x / spacing), math.floor(y / spacing))
    return layout


def expected_history(clusters):
    expected = {}
    for number, cluster in enumerate(clusters, 1):
        group = HISTORY_GROUPS[cluster]
        for index in group["indices"]:
            expected[index] = {"history_group": f"h{number}", "history_count": group["count"],
                               "history_span_days": group["span"], "history_newest": index in group["newest"]}
    return expected


class AnalysisOperations(unittest.TestCase):
    history = {}
    density = {}
    index_by_id = {}

    @classmethod
    def setUpClass(cls):
        for provider in PROVIDERS:
            cls.history[provider] = build_history_records(provider)
            cls.density[provider] = build_density_records(provider)
            cls.index_by_id[provider] = {record_id(provider, index): index
                                         for index in range(len(HISTORY_LAYOUT) + len(INVALID_LAYOUT))}

    def history_step(self, mode="mark", min_captures=HISTORY_MIN_CAPTURES, **overrides):
        step = {"name": "analyze_history", "radius": HISTORY_RADIUS, "min_captures": min_captures, "mode": mode}
        step.update(overrides)
        return step

    def density_step(self, mode="mark", min_count=2, **overrides):
        step = {"name": "analyze_density", "spacing": DENSITY_SPACING, "mode": mode, "min_count": min_count}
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
        identifiers = [row["id"] for row in result]
        self.assertEqual(len(identifiers), len(set(identifiers)))
        self.assertTrue(set(identifiers) <= {row["id"] for row in records})
        order = {row["id"]: index for index, row in enumerate(sorted(records, key=lambda row: row["id"]))}
        positions = [order[identifier] for identifier in identifiers]
        self.assertEqual(positions, sorted(positions))
        return result, report

    def observed_history(self, provider, result):
        return {self.index_by_id[provider][row["id"]]: {key: row[key] for key in ANNOTATION_KEYS}
                for row in result if "history_group" in row}

    def test_catalog_registers_analysis_operations(self):
        for provider in PROVIDERS:
            catalog = {item["name"]: item for item in operations.catalog(provider)}
            for name in ("analyze_history", "analyze_density"):
                with self.subTest(provider=provider, operation=name):
                    self.assertIn(name, catalog)
                    item = catalog[name]
                    self.assertEqual(len(item["labels"]), 4)
                    self.assertTrue(all(isinstance(label, str) and label.strip() for label in item["labels"]))
                    self.assertEqual(item["requiredFields"], ["latitude", "longitude"])
                    self.assertEqual(item["operationSource"], {"kind": "builtin"})
                    self.assertTrue({field["key"] for field in item["fields"]} <= set(item["defaults"]))
            history = {field["key"]: field for field in catalog["analyze_history"]["fields"]}
            self.assertEqual([field["key"] for field in catalog["analyze_history"]["fields"]], ["radius", "min_captures", "mode"])
            self.assertEqual(history["radius"]["type"], "number")
            self.assertGreater(history["radius"]["min"], 0)
            self.assertEqual((history["min_captures"]["type"], history["min_captures"]["integer"], history["min_captures"]["min"]), ("number", True, 1))
            self.assertEqual(history["mode"]["choices"], ["mark", "history_only", "latest_only"])
            self.assertEqual(set(history["mode"]["choiceLabels"]), set(history["mode"]["choices"]))
            self.assertEqual(catalog["analyze_history"]["defaults"],
                             {"name": "analyze_history", "radius": 15, "min_captures": 2, "mode": "mark"})
            density = {field["key"]: field for field in catalog["analyze_density"]["fields"]}
            self.assertEqual([field["key"] for field in catalog["analyze_density"]["fields"]], ["spacing", "mode", "min_count"])
            self.assertGreater(density["spacing"]["min"], 0)
            self.assertEqual((density["min_count"]["type"], density["min_count"]["integer"], density["min_count"]["min"]), ("number", True, 1))
            self.assertEqual(density["mode"]["choices"], ["mark", "dense", "sparse"])
            self.assertEqual(set(density["mode"]["choiceLabels"]), set(density["mode"]["choices"]))
            self.assertEqual(catalog["analyze_density"]["defaults"],
                             {"name": "analyze_density", "spacing": 50, "mode": "mark", "min_count": 2})

    def test_history_mark_annotations(self):
        for provider in PROVIDERS:
            records = self.history[provider]
            result, report = self.assert_result(provider, self.history_step(), records)
            with self.subTest(provider=provider):
                self.assertEqual([row["id"] for row in result], [record_id(provider, index) for index in range(10)])
                self.assertEqual(self.observed_history(provider, result), expected_history(["a", "b"]))
                self.assertEqual(report["unsupported"], 2)
                self.assertEqual(report["filtered"], 0)
                self.assertEqual(report["after"], 10)
                # c 簇不达标：保留记录但不含任何 history_* 标注
                self.assertFalse(any("history_group" in row for row in result
                                     if self.index_by_id[provider][row["id"]] in HISTORY_GROUPS["c"]["indices"]))

    def test_history_group_membership_is_geometric(self):
        for provider in PROVIDERS:
            records = self.history[provider]
            by_cluster = {}
            for index, (cluster, _, _, _, _) in enumerate(HISTORY_LAYOUT):
                by_cluster.setdefault(cluster, []).append(index)
            with self.subTest(provider=provider):
                for indices in by_cluster.values():
                    for left in indices:
                        for right in indices:
                            if left < right:
                                distance = haversine(records[left]["latitude"], records[left]["longitude"],
                                                     records[right]["latitude"], records[right]["longitude"])
                                self.assertLess(distance, HISTORY_RADIUS)
                clusters = sorted(by_cluster)
                for left_cluster, right_cluster in zip(clusters, clusters[1:]):
                    for left in by_cluster[left_cluster]:
                        for right in by_cluster[right_cluster]:
                            distance = haversine(records[left]["latitude"], records[left]["longitude"],
                                                 records[right]["latitude"], records[right]["longitude"])
                            self.assertGreater(distance, HISTORY_RADIUS)

    def test_history_radius_uses_full_neighborhood(self):
        # b1–b2 相距约 20 米：radius=30 时应连通成一组（若误用 radius/2=15 会拆开且不再达标）
        for provider in PROVIDERS:
            records = self.history[provider]
            distance = haversine(records[5]["latitude"], records[5]["longitude"],
                                 records[6]["latitude"], records[6]["longitude"])
            with self.subTest(provider=provider):
                self.assertGreater(distance, HISTORY_RADIUS / 2)
                self.assertLess(distance, HISTORY_RADIUS)
                result, _ = self.assert_result(provider, self.history_step(mode="history_only"), records)
                self.assertEqual([row["id"] for row in result], [record_id(provider, index) for index in range(8)])

    def test_history_modes(self):
        for provider in PROVIDERS:
            records = self.history[provider]
            with self.subTest(provider=provider, mode="history_only"):
                result, report = self.assert_result(provider, self.history_step(mode="history_only"), records)
                self.assertEqual([row["id"] for row in result], [record_id(provider, index) for index in range(8)])
                self.assertTrue(all("history_group" in row for row in result))
                self.assertEqual(report["filtered"], 2)
            with self.subTest(provider=provider, mode="latest_only"):
                result, report = self.assert_result(provider, self.history_step(mode="latest_only"), records)
                self.assertEqual([row["id"] for row in result], [record_id(provider, index) for index in (3, 4, 7)])
                self.assertTrue(all("history_group" in row and row["history_newest"] for row in result))
                self.assertEqual(report["filtered"], 7)

    def test_history_min_captures(self):
        for provider in PROVIDERS:
            records = self.history[provider]
            with self.subTest(provider=provider, min_captures=2):
                result, _ = self.assert_result(provider, self.history_step(min_captures=2), records)
                self.assertEqual(self.observed_history(provider, result), expected_history(["a", "b", "c"]))
                groups = {self.index_by_id[provider][row["id"]]: row for row in result}
                self.assertEqual(groups[8]["history_group"], "h3")
                self.assertEqual(groups[8]["history_count"], 2)
                self.assertEqual(groups[8]["history_span_days"], HISTORY_GROUPS["c"]["span"])
            with self.subTest(provider=provider, min_captures=5):
                result, report = self.assert_result(provider, self.history_step(min_captures=5), records)
                self.assertEqual(len(result), 10)
                self.assertFalse(any("history_group" in row for row in result))
                empty, empty_report = self.assert_result(provider, self.history_step(mode="history_only", min_captures=5), records)
                self.assertEqual(empty, [])
                self.assertEqual(empty_report["filtered"], 10)
                self.assertEqual(empty_report["after"], 0)

    def test_history_excludes_invalid_time(self):
        reasons = {"google": {"date.day": 1, "date.year_month": 1}, "mapillary": {"captured_at": 2}}
        details = {
            "google": {record_id("google", 10): ["missing_or_invalid:date.year_month"],
                       record_id("google", 11): ["missing_or_invalid:date.day"]},
            "mapillary": {record_id("mapillary", 10): ["missing:captured_at"],
                          record_id("mapillary", 11): ["missing_or_invalid:captured_at"]},
        }
        for provider in PROVIDERS:
            result, report = self.assert_result(provider, self.history_step(), self.history[provider])
            with self.subTest(provider=provider):
                self.assertEqual(report["unsupported"], 2)
                self.assertEqual(report["unsupportedReasons"], reasons[provider])
                self.assertEqual({item["id"]: item["reasons"] for item in report["excludedRecords"]}, details[provider])
                self.assertTrue(set(details[provider]).isdisjoint(row["id"] for row in result))

    def test_empty_input(self):
        for provider in PROVIDERS:
            for step in (self.history_step(), self.density_step()):
                with self.subTest(provider=provider, operation=step["name"]):
                    result, report = self.assert_result(provider, step, [])
                    self.assertEqual(result, [])
                    self.assertEqual(report["before"], 0)
                    self.assertEqual(report["after"], 0)

    def test_density_mark_annotations(self):
        for provider in PROVIDERS:
            records = self.density[provider]
            result, report = self.assert_result(provider, self.density_step(), records)
            with self.subTest(provider=provider):
                self.assertEqual([row["id"] for row in result], [row["id"] for row in records])
                layout = density_layout(records, DENSITY_SPACING)
                counts = Counter(layout[row["id"]] for row in records)
                self.assertEqual(sorted(counts.values()), [1, 2, 3])
                self.assertEqual(report["unsupported"], 0)
                per_km2 = (DENSITY_SPACING / 1000) ** 2
                for row in result:
                    key = layout[row["id"]]
                    self.assertEqual(row["density_cell"], f"{key[0]}:{key[1]}")
                    self.assertEqual(row["density_count"], counts[key])
                    self.assertEqual(row["density_per_km2"], round(counts[key] / per_km2, 1))
                self.assertEqual({row["density_cell"]: (row["density_count"], row["density_per_km2"]) for row in result},
                                 {f"{key[0]}:{key[1]}": (count, round(count / per_km2, 1)) for key, count in counts.items()})
                cells = [row["density_cell"] for row in result]
                self.assertEqual(len(set(cells[:3])), 1)
                self.assertEqual(len(set(cells[3:5])), 1)
                self.assertEqual(len({cells[0], cells[3], cells[5]}), 3)

    def test_density_modes(self):
        for provider in PROVIDERS:
            records = self.density[provider]
            layout = density_layout(records, DENSITY_SPACING)
            counts = Counter(layout[row["id"]] for row in records)
            with self.subTest(provider=provider, mode="dense", min_count=2):
                result, report = self.assert_result(provider, self.density_step("dense", 2), records)
                expected = [row["id"] for row in records if counts[layout[row["id"]]] >= 2]
                self.assertEqual([row["id"] for row in result], expected)
                self.assertEqual(report["filtered"], len(records) - len(expected))
            with self.subTest(provider=provider, mode="sparse", min_count=2):
                result, _ = self.assert_result(provider, self.density_step("sparse", 2), records)
                expected = [row["id"] for row in records if counts[layout[row["id"]]] <= 2]
                self.assertEqual([row["id"] for row in result], expected)
            with self.subTest(provider=provider, mode="dense", min_count=3):
                result, _ = self.assert_result(provider, self.density_step("dense", 3), records)
                self.assertEqual(len(result), 3)
                self.assertTrue(all(row["density_count"] == 3 for row in result))
            with self.subTest(provider=provider, mode="sparse", min_count=1):
                result, _ = self.assert_result(provider, self.density_step("sparse", 1), records)
                self.assertEqual(len(result), 1)
                self.assertEqual(result[0]["density_count"], 1)
            # mark 与子集模式的分格计数互不影响（同一次执行内先聚合后过滤）
            marks, _ = self.execute(provider, self.density_step(), records)
            self.assertEqual(len(marks), len(records))

    def test_grid_helper_matches_resample_projection(self):
        records = self.density["mapillary"]
        coordinates = np.radians([[row["latitude"], row["longitude"]] for row in records])
        origin_latitude, origin_longitude = coordinates[:, 0].mean(), coordinates[:, 1].mean()
        x, y, cells = grid_index(coordinates, DENSITY_SPACING)
        for index in range(len(records)):
            expected_x = EARTH_RADIUS * (coordinates[index, 1] - origin_longitude) * math.cos(origin_latitude)
            expected_y = EARTH_RADIUS * (coordinates[index, 0] - origin_latitude)
            self.assertAlmostEqual(x[index], expected_x, places=6)
            self.assertAlmostEqual(y[index], expected_y, places=6)
            self.assertEqual((int(cells[index][0]), int(cells[index][1])),
                             (math.floor(expected_x / DENSITY_SPACING), math.floor(expected_y / DENSITY_SPACING)))

    def test_defaults_and_determinism(self):
        for provider in PROVIDERS:
            for records, step in ((self.history[provider], {"name": "analyze_history"}),
                                  (self.density[provider], {"name": "analyze_density"})):
                preserved = copy.deepcopy(records)
                with self.subTest(provider=provider, operation=step["name"]):
                    first, report = self.assert_result(provider, step, records)
                    second, _ = self.execute(provider, step, records)
                    self.assertEqual(first, second)
                    self.assertEqual(records, preserved)
                    expected_unsupported = 2 if step["name"] == "analyze_history" else 0
                    self.assertEqual(report["unsupported"], expected_unsupported)

    def test_parameter_validation(self):
        records = self.history["mapillary"]
        invalid = [
            {"name": "analyze_history", "radius": 0},
            {"name": "analyze_history", "min_captures": 0},
            {"name": "analyze_history", "min_captures": 1.5},
            {"name": "analyze_history", "mode": "filter"},
            {"name": "analyze_history", "unknown": 1},
            {"name": "analyze_density", "spacing": 0},
            {"name": "analyze_density", "min_count": 0},
            {"name": "analyze_density", "min_count": 2.5},
            {"name": "analyze_density", "mode": "grid"},
            {"name": "analyze_density", "unknown": 1},
        ]
        for step in invalid:
            with self.subTest(step=step), self.assertRaises(ValueError):
                self.execute("mapillary", step, records)


def main():
    print(f"P3 analysis operations check: synthetic data google/mapillary, history radius {HISTORY_RADIUS:g} m, density spacing {DENSITY_SPACING:g} m")
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(AnalysisOperations)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
