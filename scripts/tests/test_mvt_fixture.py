"""The fixture MVT encoder produces tiles that the 0.6.6 discovery runtime decodes."""
import json
import subprocess
import sys
import unittest
from pathlib import Path

import mapbox_vector_tile

ROOT = Path(__file__).resolve().parents[2]

SCRIPT = """
import { encodeTile } from "./scripts/fixtures/mvt.mjs";
const tile = encodeTile([{ name: "sequence", features: [
  { id: 1, properties: { id: "seqA", image_id: 1001, is_pano: true, captured_at: 1623456789000 }, line: [[10, 20], [400, 300], [800, 260]] },
  { id: 2, properties: { id: "seqB", score: -3, ratio: 0.5 }, line: [[0, 0], [4096, 4096]] },
] }]);
process.stdout.write(tile.toString("base64"));
"""


class MvtFixtureTest(unittest.TestCase):
    def test_sequences_decode_as_mapillary_tiles_do(self):
        encoded = subprocess.run(["node", "--input-type=module", "-e", SCRIPT], cwd=ROOT,
                                 capture_output=True, text=True, check=True, timeout=60).stdout
        import base64
        decoded = mapbox_vector_tile.decode(base64.b64decode(encoded))
        features = decoded["sequence"]["features"]
        self.assertEqual(decoded["sequence"]["extent"], 4096)
        self.assertEqual([feature["properties"]["id"] for feature in features], ["seqA", "seqB"])
        self.assertEqual(features[0]["properties"]["image_id"], 1001)
        self.assertIs(features[0]["properties"]["is_pano"], True)
        self.assertEqual(features[1]["properties"]["score"], -3)
        self.assertEqual(features[1]["properties"]["ratio"], 0.5)
        self.assertEqual(features[0]["geometry"]["type"], "LineString")
        self.assertEqual(len(features[0]["geometry"]["coordinates"]), 3)
        self.assertEqual(mapbox_vector_tile.decode(b""), {})
        json.dumps(decoded)


if __name__ == "__main__":
    unittest.main(verbosity=2 if "-v" in sys.argv else 1)
