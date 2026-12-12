import json
import hashlib
import sys
import tempfile
import unittest
from pathlib import Path

from shapely.geometry import Point, Polygon, box
from shapely.errors import GEOSException

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

from area_policy import google_area_payload
from checkpoint_store import CollectionCheckpointStore
from fetch import FIELDS, discovery_directory, region_cache_key, region_tiles
from project_manifest import PROJECT_VERSION
from session_sources import region_geometry, region_parameters
from sessions import (create_batch, initialize_session, read_manifest, save_manifest, source_parameters,
                      validate_region_service_capabilities)


FIRST = [[10.0, 20.0], [10.08, 20.0], [10.08, 20.08], [10.0, 20.08], [10.0, 20.0]]
HOLE = [[10.02, 20.02], [10.06, 20.02], [10.06, 20.06], [10.02, 20.06], [10.02, 20.02]]
SECOND = [[120.0, 30.0], [120.02, 30.0], [120.02, 30.02], [120.0, 30.02], [120.0, 30.0]]
MULTI = {"type": "MultiPolygon", "coordinates": [[FIRST, HOLE], [SECOND]]}


class MultiPolygonRegions(unittest.TestCase):
    def test_complete_geometry_contains_both_components_and_excludes_hole(self):
        region = region_geometry({"regionGeometry": MULTI})
        self.assertEqual(region.geom_type, "MultiPolygon")
        self.assertTrue(region.covers(Point(10.01, 20.01)))
        self.assertTrue(region.covers(Point(120.01, 30.01)))
        self.assertFalse(region.covers(Point(10.04, 20.04)))
        self.assertFalse(region.covers(Point(60.0, 25.0)))
        parameters = region_parameters({"regionGeometry": MULTI})
        self.assertNotIn("boundsCoordinates", parameters)
        self.assertTrue(region.equals(region_geometry(parameters)))

    def test_legacy_inputs_and_conflicting_ranges(self):
        region = region_geometry({"boundsCoordinates": FIRST})
        self.assertTrue(region.equals(region_geometry({"bbox": [10, 20, 10.08, 20.08]})))
        geometry = {"type": "Polygon", "coordinates": [FIRST]}
        self.assertTrue(region.equals(region_geometry({"regionGeometry": geometry, "boundsCoordinates": FIRST})))
        with self.assertRaisesRegex(ValueError, "范围不一致"):
            region_geometry({"regionGeometry": MULTI, "boundsCoordinates": FIRST})
        self.assertEqual(region_parameters({"regionGeometry": MULTI, "bbox": [0, 0, 1, 1]})["bbox"],
                         [10.0, 20.0, 120.02, 30.02])

    def test_overlapping_components_are_combined_and_invalid_polygon_is_rejected(self):
        overlap = [[10.04, 20.0], [10.12, 20.0], [10.12, 20.08], [10.04, 20.08], [10.04, 20.0]]
        region = region_geometry({"regionGeometry": {"type": "MultiPolygon", "coordinates": [[FIRST], [overlap]]}})
        self.assertEqual(region.geom_type, "Polygon")
        self.assertAlmostEqual(region.area, 0.12 * 0.08)
        invalid = {"type": "Polygon", "coordinates": [[[10, 20], [11, 21], [10, 21], [11, 20], [10, 20]]]}
        with self.assertRaises(ValueError):
            region_geometry({"regionGeometry": invalid})
        with self.assertRaises(ValueError):
            region_geometry({"regionGeometry": {"type": "MultiPolygon", "coordinates": []}})

    def test_geometry_coordinates_require_two_finite_numbers(self):
        for ring in [
            [[False, 0], [1, 0], [1, 1], [False, 0]],
            [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 0, 1]],
            [[float("nan"), 0], [1, 0], [1, 1], [float("nan"), 0]],
        ]:
            with self.subTest(ring=ring):
                with self.assertRaises((ValueError, GEOSException)):
                    region_geometry({"regionGeometry": {"type": "Polygon", "coordinates": [ring]}})

    def test_component_tiles_are_unique_and_do_not_include_gap(self):
        region = region_geometry({"regionGeometry": MULTI})
        tiles = region_tiles(region)
        keys = {(tile.z, tile.x, tile.y) for tile in tiles}
        self.assertEqual(len(keys), len(tiles))
        component_tiles = set()
        for polygon in region.geoms:
            component_tiles.update((tile.z, tile.x, tile.y) for tile in region_tiles(polygon))
        self.assertEqual(keys, component_tiles)
        self.assertLess(len(tiles), 100)

    def test_cache_key_preserves_complete_geometry_and_is_order_independent(self):
        region = region_geometry({"regionGeometry": MULTI})
        reordered = {"type": "MultiPolygon", "coordinates": [[list(reversed(SECOND))],
                     [list(reversed(FIRST)), list(reversed(HOLE))]]}
        self.assertEqual(region_cache_key(region), region_cache_key(region_geometry({"regionGeometry": reordered})))
        without_hole = {"type": "MultiPolygon", "coordinates": [[FIRST], [SECOND]]}
        self.assertNotEqual(region_cache_key(region), region_cache_key(region_geometry({"regionGeometry": without_hole})))
        self.assertNotEqual(region_cache_key(region), region_cache_key(region_geometry({"boundsCoordinates": FIRST})))

    def test_legacy_mapillary_cache_is_preserved(self):
        directory = ROOT / ".integration" / "test-temp"
        directory.mkdir(parents=True, exist_ok=True)
        for request, original in [({"boundsCoordinates": FIRST}, Polygon(FIRST)),
                                  ({"bbox": [10, 20, 10.08, 20.08]}, box(10, 20, 10.08, 20.08))]:
            with self.subTest(request=request), tempfile.TemporaryDirectory(dir=directory) as temporary:
                output = Path(temporary)
                key = hashlib.sha256(json.dumps([3, list(original.exterior.coords), FIELDS]).encode()).hexdigest()[:24]
                previous = output / "mapillary" / ".discovery" / key
                previous.mkdir(parents=True)
                checkpoints = CollectionCheckpointStore(previous / "checkpoints.sqlite")
                checkpoints.update("sequence", "1", "unfinished", after="cursor")
                checkpoints.connection.close()
                project = initialize_session(output / "project")
                manifest = read_manifest(project)
                create_batch(project, manifest, {"provider": "mapillary"}, {"kind": "area", **request})
                manifest["version"] = 2
                (project / "session.json").write_text(json.dumps(manifest), encoding="utf-8")
                source = read_manifest(project)["batches"][0]["source"]
                self.assertEqual(source["boundsCoordinates"], [list(point) for point in original.exterior.coords])
                self.assertIn("regionGeometry", source)
                region = region_geometry(source)
                current = discovery_directory(output, region, source)
                self.assertEqual(current.name, region_cache_key(region))
                self.assertTrue((current / "checkpoints.sqlite").is_file())
                checkpoints = CollectionCheckpointStore(current / "checkpoints.sqlite")
                self.assertEqual(checkpoints.connection.execute("SELECT after_cursor FROM work WHERE kind = 'sequence' AND key = '1'").fetchone()[0], "cursor")
                checkpoints.connection.close()

    def test_google_request_contains_complete_geometry(self):
        source = source_parameters({"regionGeometry": MULTI})
        payload = google_area_payload({}, source, source, ROOT / ".integration" / "multipolygon-google")
        self.assertNotIn("boundsCoordinates", payload)
        self.assertTrue(region_geometry(payload).equals(region_geometry(source)))

    def test_google_geometry_service_capability_is_required(self):
        request = {"regionGeometry": MULTI}
        for version in [{}, {"areaMetadata": {"regionGeometrySchemaVersion": 1}},
                        {"areaMetadata": {"regionGeometrySchemaVersion": 2, "regionGeometryTypes": ["Polygon"]}}]:
            with self.assertRaises(ValueError):
                validate_region_service_capabilities(version, request)
        validate_region_service_capabilities({"areaMetadata": {"regionGeometrySchemaVersion": 2,
                                             "regionGeometryTypes": ["Polygon", "MultiPolygon"]}}, request)
        validate_region_service_capabilities({}, {"boundsCoordinates": FIRST})

    def test_session_round_trip_and_version_two_reading(self):
        directory = ROOT / ".integration" / "test-temp"
        directory.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=directory) as temporary:
            root = initialize_session(Path(temporary) / "project")
            manifest = read_manifest(root)
            batch = create_batch(root, manifest, {"provider": "mapillary"}, source_parameters({"regionGeometry": MULTI}))
            save_manifest(root, manifest)
            restored = read_manifest(root)
            self.assertEqual(restored["version"], PROJECT_VERSION)
            self.assertTrue(region_geometry(restored["batches"][0]["source"]).equals(region_geometry(batch["source"])))
            restored["version"] = 2
            restored["batches"][0]["source"] = {"kind": "area", "boundsCoordinates": FIRST}
            (root / "session.json").write_text(json.dumps(restored), encoding="utf-8")
            upgraded = read_manifest(root)
            self.assertEqual(upgraded["version"], PROJECT_VERSION)
            self.assertIn("regionGeometry", upgraded["batches"][0]["source"])
            save_manifest(root, upgraded)
            self.assertEqual(json.loads((root / "session.json").read_text(encoding="utf-8"))["version"], PROJECT_VERSION)


if __name__ == "__main__":
    unittest.main()
