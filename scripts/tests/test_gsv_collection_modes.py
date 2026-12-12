import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

from area_policy import google_area_payload, google_collection_parameters
from sessions import source_parameters, validate_region_service_capabilities


COORDINATES = [[145, -37.84], [145.04, -37.84], [145.04, -37.81], [145, -37.81]]


class GsvCollectionTests(unittest.TestCase):
    def test_payload_preserves_all_sample_options(self):
        for multiplier in (0.5, 1, 2):
            for history in (False, True):
                for adjacent in (False, True):
                    request = {"collectionMode": "sample", "collectionPlannerVersion": "gsv-collection-units-v2", "samplingIntervalMeters": 100,
                               "radiusMultiplier": multiplier, "includeHistory": history,
                               "includeAdjacent": adjacent, "boundsCoordinates": COORDINATES}
                    source = source_parameters(request)
                    payload = google_area_payload(request, source, COORDINATES, "output")
                    self.assertEqual(payload["searchRadiusMeters"], 100 * multiplier)
                    self.assertEqual(payload["crawlingDistanceMeters"], 100)
                    self.assertIs(payload["includeHistory"], history)
                    self.assertIs(payload["includeAdjacent"], adjacent)
                    self.assertEqual(payload["options"]["searchMode"], "rpc")
                    self.assertIs(payload["options"]["legacyCompatibility"], False)
                    self.assertEqual(source["samplingIntervalMeters"], 100)

    def test_tile_parameters_and_validation(self):
        parameters = google_collection_parameters({"collectionMode": "tile", "collectionPlannerVersion": "gsv-collection-units-v2"})
        self.assertIsNone(parameters["searchRadiusMeters"])
        self.assertIs(parameters["includeHistory"], False)
        self.assertIs(parameters["includeAdjacent"], False)
        for values in ({"samplingIntervalMeters": float("nan")}, {"radiusMultiplier": 3},
                       {"includeHistory": "true"}, {"searchRadiusMeters": 50}):
            with self.assertRaises(ValueError):
                google_collection_parameters({"collectionMode": "sample", "collectionPlannerVersion": "gsv-collection-units-v2", **values})
        with self.assertRaises(ValueError):
            google_collection_parameters({"collectionMode": "tile", "collectionPlannerVersion": "gsv-collection-units-v2", "includeAdjacent": True})

    def test_started_collection_parameters_are_preserved(self):
        source = {**google_collection_parameters({"collectionMode": "sample", "collectionPlannerVersion": "gsv-collection-units-v2"}), "startedAt": "2026-10-30"}
        self.assertEqual(google_collection_parameters({}, source)["searchRadiusMeters"], 100)
        with self.assertRaisesRegex(ValueError, "新批次"):
            google_collection_parameters({"includeHistory": False}, source)
        self.assertIs(google_collection_parameters({"restart": True, "includeHistory": False}, source)["includeHistory"], False)

    def test_service_capability_is_required(self):
        with self.assertRaisesRegex(ValueError, "采集模式"):
            validate_region_service_capabilities({}, {"collectionMode": "sample", "collectionPlannerVersion": "gsv-collection-units-v1"})
        validate_region_service_capabilities({"features": ["gsv-collection-modes-v1"]}, {"collectionMode": "tile", "collectionPlannerVersion": "gsv-collection-units-v1"})

    def test_collection_mode_requires_explicit_planner_version(self):
        with self.assertRaisesRegex(ValueError, "collectionPlannerVersion"):
            google_collection_parameters({"collectionMode": "sample"})
        with self.assertRaisesRegex(ValueError, "collectionPlannerVersion"):
            validate_region_service_capabilities({"features": ["gsv-collection-modes-v1"]}, {"collectionMode": "tile"})

    def test_boundary_version_is_preserved_for_existing_batches(self):
        current = google_collection_parameters({"collectionMode": "sample", "collectionPlannerVersion": "gsv-collection-units-v2"})
        self.assertEqual(current["collectionPlannerVersion"], "gsv-collection-units-v2")
        self.assertEqual(current["resultBoundaryPolicy"], "query-unit")
        source = {"collectionMode": "sample", "startedAt": "2026-10-30"}
        legacy = google_collection_parameters({}, source)
        self.assertEqual(legacy["collectionPlannerVersion"], "gsv-collection-units-v1")
        self.assertEqual(legacy["resultBoundaryPolicy"], "region")
        with self.assertRaisesRegex(ValueError, "新批次"):
            google_collection_parameters({"collectionPlannerVersion": "gsv-collection-units-v2"}, source)
        with self.assertRaisesRegex(ValueError, "宽容边界"):
            validate_region_service_capabilities({"features": ["gsv-collection-modes-v1"]}, current)
        validate_region_service_capabilities({"features": ["gsv-collection-modes-v1", "gsv-query-unit-boundary-v1"]}, current)


if __name__ == "__main__":
    unittest.main()
