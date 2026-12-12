"""防回归：区域元信息采集默认走旧版 Street View Download 360 兼容 grid。

dense-rpc-grid + rpc 在 30m 间距下会把 Google 请求推到约 400 rps，约十分钟后触发限流，
因此 sessions.py 与 quick.py 必须默认 fast-geophoto + geophoto + legacyCompatibility，
同时尊重调用方显式传入的策略。显式策略字段既接受 camelCase（桌面/服务端 JSON），也接受
snake_case（命令行风格）；非法的 searchMode / legacyCompatibility 直接报错。
"""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

import area_policy  # noqa: E402


COORDINATES = [[145.04, -37.81], [145.05, -37.81], [145.05, -37.82], [145.04, -37.82]]


def source(**overrides):
    value = {"crawlingDistanceMeters": 30.0, "outdoorOnly": True, "includeHistory": False,
             "proxyUrl": "http://127.0.0.1:7890"}
    value.update(overrides)
    return value


class AreaStrategyDefaultTests(unittest.TestCase):
    def test_default_is_legacy_streetviewdownload_grid(self):
        batch_source = source()
        payload = area_policy.google_area_payload({}, batch_source, COORDINATES, "out/google")
        self.assertEqual(payload["strategy"], "fast-geophoto")
        self.assertEqual(payload["options"]["searchType"], "SVV_TILE_RPC_PHOTO")
        self.assertEqual(payload["options"]["searchMode"], "geophoto")
        self.assertIs(payload["options"]["legacyCompatibility"], True)
        self.assertEqual(payload["outputDir"], "out/google")
        self.assertEqual(payload["boundsCoordinates"], [{"lng": lng, "lat": lat} for lng, lat in COORDINATES])
        self.assertEqual(payload["crawlingDistanceMeters"], 30.0)
        self.assertEqual(payload["options"]["proxyUrl"], "http://127.0.0.1:7890")
        # 生效策略写回批次来源，便于清单展示与重试沿用。
        self.assertEqual((batch_source["strategy"], batch_source["searchMode"],
                          batch_source["legacyCompatibility"]), ("fast-geophoto", "geophoto", True))

    def test_empty_request_resolves_to_legacy_policy(self):
        self.assertEqual(area_policy.resolve_area_collection_policy({}, {}),
                         ("fast-geophoto", "geophoto", True))
        self.assertEqual(area_policy.resolve_area_collection_policy(),
                         ("fast-geophoto", "geophoto", True))

    def test_explicit_request_strategy_is_honored(self):
        payload = area_policy.google_area_payload(
            {"strategy": "dense-rpc-grid", "searchMode": "rpc", "legacyCompatibility": False},
            source(),
            COORDINATES,
            "out/google",
        )
        self.assertEqual(payload["strategy"], "dense-rpc-grid")
        self.assertEqual(payload["options"]["searchMode"], "rpc")
        self.assertIs(payload["options"]["legacyCompatibility"], False)

    def test_explicit_dense_rpc_survives_options_shaped_payload(self):
        payload = area_policy.google_area_payload(
            {"strategy": "dense-rpc-grid",
             "options": {"searchMode": "rpc", "legacyCompatibility": False}},
            source(),
            COORDINATES,
            "out",
        )
        self.assertEqual(payload["strategy"], "dense-rpc-grid")
        self.assertEqual(payload["options"]["searchMode"], "rpc")
        self.assertIs(payload["options"]["legacyCompatibility"], False)

    def test_explicit_strategy_alone_derives_search_mode(self):
        payload = area_policy.google_area_payload({"strategy": "dense-rpc-grid"}, source(), COORDINATES, "out")
        self.assertEqual(payload["options"]["searchMode"], "rpc")
        self.assertIs(payload["options"]["legacyCompatibility"], True)

    def test_options_shaped_request_is_honored(self):
        payload = area_policy.google_area_payload(
            {"options": {"searchMode": "rpc", "legacyCompatibility": False}},
            source(),
            COORDINATES,
            "out",
        )
        self.assertEqual(payload["strategy"], "dense-rpc-grid")
        self.assertEqual(payload["options"]["searchMode"], "rpc")
        self.assertIs(payload["options"]["legacyCompatibility"], False)

    def test_snake_case_policy_fields_are_accepted(self):
        payload = area_policy.google_area_payload(
            {"options": {"search_mode": "rpc", "legacy_compatibility": False}},
            source(),
            COORDINATES,
            "out",
        )
        self.assertEqual(payload["strategy"], "dense-rpc-grid")
        self.assertEqual(payload["options"]["searchMode"], "rpc")
        self.assertIs(payload["options"]["legacyCompatibility"], False)

    def test_explicit_legacy_compatibility_false_is_honored_without_changing_grid(self):
        payload = area_policy.google_area_payload(
            {"legacyCompatibility": False}, source(), COORDINATES, "out")
        self.assertEqual(payload["strategy"], "fast-geophoto")
        self.assertEqual(payload["options"]["searchMode"], "geophoto")
        self.assertIs(payload["options"]["legacyCompatibility"], False)

    def test_invalid_search_mode_is_rejected(self):
        for request in ({"searchMode": "dense"}, {"search_mode": "rpc-and-more"},
                        {"options": {"searchMode": "turbo"}}):
            with self.subTest(request=request):
                with self.assertRaises(ValueError) as raised:
                    area_policy.resolve_area_collection_policy({}, request)
                self.assertIn("searchMode", str(raised.exception))

    def test_invalid_legacy_compatibility_is_rejected(self):
        with self.assertRaises(ValueError) as raised:
            area_policy.resolve_area_collection_policy({}, {"legacyCompatibility": "yes"})
        self.assertIn("legacyCompatibility", str(raised.exception))

    def test_payload_builder_propagates_policy_validation(self):
        with self.assertRaises(ValueError):
            area_policy.google_area_payload({"searchMode": "turbo"}, source(), COORDINATES, "out")

    def test_saved_source_policy_is_reused_and_request_wins(self):
        stored = source(strategy="hybrid", searchMode="geophoto", legacyCompatibility=False)
        payload = area_policy.google_area_payload({}, stored, COORDINATES, "out")
        self.assertEqual(payload["strategy"], "hybrid")
        self.assertIs(payload["options"]["legacyCompatibility"], False)
        overridden = area_policy.google_area_payload({"strategy": "fast-geophoto"}, stored, COORDINATES, "out")
        self.assertEqual(overridden["strategy"], "fast-geophoto")

    def test_call_sites_do_not_hardcode_the_collection_strategy(self):
        # 根因回归：采集请求体只能由 area_policy.google_area_payload 组装，
        # 调用点不得再写死任一策略字面量（否则 UI/调用方传入的策略会被吞掉）。
        for name in ("sessions.py", "quick.py"):
            text = (ROOT / "mapillary-runtime" / name).read_text(encoding="utf-8")
            self.assertIn("google_area_payload(", text, f"{name} must build the payload through area_policy")
            self.assertNotIn('"dense-rpc-grid"', text, f"{name} must not hardcode the dense RPC strategy")
            self.assertNotIn("'dense-rpc-grid'", text, f"{name} must not hardcode the dense RPC strategy")
            self.assertNotIn('"fast-geophoto"', text, f"{name} must not hardcode the legacy strategy")


if __name__ == "__main__":
    unittest.main()
