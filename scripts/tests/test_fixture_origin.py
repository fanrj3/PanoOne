"""PANOONE_TEST_FIXTURE_ORIGIN: test-only redirection of source requests to a loopback
fixture server (all-in-plugin M0 goldens). Loopback targets must never be rewritten."""
import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

import runtime_network  # noqa: E402
from runtime_network import TEST_FIXTURE_ORIGIN_ENV, fixture_url  # noqa: E402

ORIGIN = "http://127.0.0.1:8123"


class FixtureUrlTest(unittest.TestCase):
    def test_remote_urls_move_under_the_origin(self):
        self.assertEqual(fixture_url("https://graph.mapillary.com/images?fields=id&bbox=1,2,3,4", ORIGIN),
                         f"{ORIGIN}/graph.mapillary.com/images?fields=id&bbox=1,2,3,4")
        self.assertEqual(fixture_url("https://example.com:8443/a", ORIGIN), f"{ORIGIN}/example.com:8443/a")

    def test_loopback_targets_and_bad_origins_are_left_alone(self):
        for url in ("http://127.0.0.1:5000/health", "http://localhost:5000/x", "http://[::1]:5000/x"):
            self.assertEqual(fixture_url(url, ORIGIN), url)
        for origin in ("", "https://127.0.0.1:8123", "http://192.168.1.2:8123", "http://127.0.0.1:8123/prefix", "not a url"):
            self.assertEqual(fixture_url("https://graph.mapillary.com/images", origin), "https://graph.mapillary.com/images")

    def test_the_environment_variable_is_read_when_no_origin_is_given(self):
        previous = os.environ.get(TEST_FIXTURE_ORIGIN_ENV)
        try:
            os.environ.pop(TEST_FIXTURE_ORIGIN_ENV, None)
            self.assertEqual(fixture_url("https://graph.mapillary.com/x"), "https://graph.mapillary.com/x")
            os.environ[TEST_FIXTURE_ORIGIN_ENV] = ORIGIN
            self.assertEqual(fixture_url("https://graph.mapillary.com/x"), f"{ORIGIN}/graph.mapillary.com/x")
        finally:
            if previous is None:
                os.environ.pop(TEST_FIXTURE_ORIGIN_ENV, None)
            else:
                os.environ[TEST_FIXTURE_ORIGIN_ENV] = previous


class Handler(BaseHTTPRequestHandler):
    seen = []

    def do_GET(self):
        Handler.seen.append(self.path)
        body = b"fixture"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class RuntimeRequestTest(unittest.TestCase):
    def test_runtime_requests_reach_the_fixture_server(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        previous = os.environ.get(TEST_FIXTURE_ORIGIN_ENV)
        os.environ[TEST_FIXTURE_ORIGIN_ENV] = f"http://127.0.0.1:{server.server_address[1]}"
        try:
            response = runtime_network.request("GET", "https://tiles.mapillary.com/maps/vtp/mly1_public/2/14/1/2",
                                               endpoint="mapillary", params={"access_token": "test"},
                                               proxies={"http": "", "https": ""}, timeout=30)
            self.assertEqual(response.text, "fixture")
            self.assertEqual(Handler.seen, ["/tiles.mapillary.com/maps/vtp/mly1_public/2/14/1/2?access_token=test"])
        finally:
            server.shutdown()
            server.server_close()
            if previous is None:
                os.environ.pop(TEST_FIXTURE_ORIGIN_ENV, None)
            else:
                os.environ[TEST_FIXTURE_ORIGIN_ENV] = previous


if __name__ == "__main__":
    unittest.main()
