import argparse
import hashlib
import json
from pathlib import Path
import sys

import requests

repository = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(repository / "mapillary-runtime"))

from google_storage import GoogleJournalCache, download_google_result
from json_storage import read_json, write_json
from sessions import digest, google_result_path


arguments = argparse.ArgumentParser()
arguments.add_argument("--url", required=True)
arguments.add_argument("--job-id", required=True)
arguments.add_argument("--directory", type=Path, required=True)
arguments.add_argument("--original", type=Path, required=True)
arguments.add_argument("--prefix-bytes", type=int, required=True)
options = arguments.parse_args()
path = "/v1/area/jobs/" + options.job_id
response = requests.get(options.url + path, proxies={"http": "", "https": ""}, timeout=10)
response.raise_for_status()
snapshot = response.json()
cache = GoogleJournalCache(options.directory, options.job_id)
prefix = {**snapshot, "result": {**snapshot["result"], "journalBytes": options.prefix_bytes}}
cache.sync(options.url, path, prefix)
assert cache.offset == options.prefix_bytes
prefix_hash = hashlib.sha256(cache.path.read_bytes()).hexdigest()
cache.sync(options.url, path, prefix)
assert hashlib.sha256(cache.path.read_bytes()).hexdigest() == prefix_hash
cache.sync(options.url, path, snapshot)
assert cache.offset == snapshot["result"]["journalBytes"]
original = read_json(options.original)
expected = {record["panoId"] for record in original["successResults"]}
assert {record["panoId"] for record in cache.records()} == expected
result = download_google_result(options.url, google_result_path(path, snapshot), options.directory, snapshot)
assert result["successResults"] == original["successResults"]
assert read_json(options.directory / "partial.json") == original["successResults"]
assert digest(original["successResults"]) == hashlib.sha256(json.dumps(
    original["successResults"], ensure_ascii=False, sort_keys=True, allow_nan=False).encode("utf-8")).hexdigest()
write_json(options.directory / "roundtrip.json", original["successResults"])
assert read_json(options.directory / "roundtrip.json") == original["successResults"]
restored = GoogleJournalCache(options.directory, options.job_id)
assert restored.offset == cache.offset
assert {record["panoId"] for record in restored.records()} == expected
print(json.dumps({"records": len(expected), "journalBytes": cache.offset, "incrementalCache": True,
                  "download": True, "digest": True, "reopen": True}, ensure_ascii=False))
