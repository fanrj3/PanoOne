"""Goldens for the built-in operations (design §9.2, M2 exit criterion).

Runs every built-in operation on synthetic GSV ("google") and Mapillary
records: with its defaults and fixture inputs, once per value of each choice
parameter, and in a few chains. For each case it records the validation
report, the output's record count and SHA-256, and the step reports (or the
error), and compares them with baselines/goldens/operations.json.

De-providering the operations must leave this file unchanged.

Usage: python scripts/goldens/operations.py [--update] [--dump DIR]
Run it with the bundled CPython (it has the data engine's packages).
"""

import argparse
import copy
import hashlib
import json
import math
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BASELINE = ROOT / "baselines" / "goldens" / "operations.json"
sys.path.insert(0, str(ROOT / "mapillary-runtime"))
os.environ.setdefault("PANOON_DIAGNOSTICS_DIR", str(Path(tempfile.gettempdir()) / "panoone-golden-diagnostics"))

import operations  # noqa: E402
from session_sources import normalize_record  # noqa: E402

BASE_LATITUDE, BASE_LONGITUDE = 31.2304, 121.4737
EARTH = 6371008.8


def offset(north, east):
    return (BASE_LATITUDE + math.degrees(north / EARTH),
            BASE_LONGITUDE + math.degrees(east / (EARTH * math.cos(math.radians(BASE_LATITUDE)))))


# (cluster offset north/east in metres, date (year, month, day or None), hour, heading, pano, sequence)
LAYOUT = []
for index in range(36):
    cluster = index % 3
    north = cluster * 200.0 + (index * 7 % 11) - 5
    east = (index * 13 % 17) - 8.0
    year = 2019 + index % 6
    month = 1 + index * 5 % 12
    day = None if index % 4 == 0 else 1 + index * 3 % 28
    LAYOUT.append((north, east, (year, month, day), index % 24, (index * 37) % 360, index % 3 != 0, f"seq{index % 4}"))
# Invalid or missing times: GSV without month, with an impossible day, without date; Mapillary without or with an unreadable time.
INVALID = [({"year": 2021}, None), ({"year": 2020, "month": 2, "day": 30}, 10 ** 18), (None, "missing")]


def gsv_records():
    items = []
    for index, (north, east, (year, month, day), _, heading, _, _) in enumerate(LAYOUT):
        latitude, longitude = offset(north, east)
        date = {"year": year, "month": month, **({"day": day} if day else {})}
        items.append({"panoId": f"gsvPano{index:03d}AAAAAAAAAAA", "location": {"lat": latitude, "lng": longitude}, "date": date,
                      "heading": heading, "copyright": "© Google" if index % 5 else "© Someone", "captureType": ["current", "historic", "adjacent"][index % 3],
                      "capture_type": ["current", "historic", "adjacent"][index % 3], "width": 16384 if index % 2 else 8192, "height": 8192 if index % 2 else 4096})
    records = [normalize_record(item, "google") for item in items]
    # Invalid times as older projects may hold them (import rejects them today), set after normalising.
    for number, (date, _) in enumerate(INVALID):
        latitude, longitude = offset(10.0 * number, 300.0)
        row = normalize_record({"panoId": f"gsvBad{number:03d}AAAAAAAAAAAA", "location": {"lat": latitude, "lng": longitude}, "heading": 10.0}, "google")
        if date is not None:
            row["date"] = date
        records.append(row)
    return records


def mapillary_records():
    items = []
    for index, (north, east, (year, month, day), hour, heading, pano, sequence) in enumerate(LAYOUT):
        latitude, longitude = offset(north, east)
        captured = int(datetime(year, month, day or 1, hour, tzinfo=timezone.utc).timestamp() * 1000)
        items.append({"id": str(100000000000000 + index), "geometry": {"type": "Point", "coordinates": [longitude, latitude]},
                      "computed_geometry": {"type": "Point", "coordinates": [longitude + 1e-6, latitude]}, "captured_at": captured,
                      "compass_angle": heading, "computed_compass_angle": (heading + 1) % 360, "is_pano": pano,
                      "camera_type": "spherical" if pano else "perspective", "width": 4000 if pano else 1920,
                      "height": 2000 if pano else 1080, "sequence": sequence, "creator": {"id": "1", "username": "golden"}})
    records = [normalize_record(item, "mapillary") for item in items]
    for number, (_, captured) in enumerate(INVALID):
        latitude, longitude = offset(10.0 * number, 300.0)
        row = normalize_record({"id": str(200000000000000 + number), "geometry": {"type": "Point", "coordinates": [longitude, latitude]},
                                "compass_angle": 10.0, "is_pano": True, "sequence": "seqBad"}, "mapillary")
        if captured != "missing":
            row["captured_at"] = captured
        records.append(row)
    return records


def fixture_files(directory, records):
    directory.mkdir(parents=True, exist_ok=True)
    ids = [row["id"] for row in records]
    (directory / "ids.txt").write_text("\n".join(ids[::3]) + "\n", encoding="utf-8")
    (directory / "sequences.txt").write_text("seq1\nseq3\n", encoding="utf-8")
    latitude, longitude = offset(200.0, 0.0)
    (directory / "points.csv").write_text(f"latitude,longitude\n{BASE_LATITUDE},{BASE_LONGITUDE}\n{latitude},{longitude}\n", encoding="utf-8")
    (directory / "labels.csv").write_text("matched_id,response\n" + "".join(f"{key},{'A' if position % 2 else 'B'}\n" for position, key in enumerate(ids[::2])),
                                          encoding="utf-8")
    south, west = offset(-20.0, -20.0)
    north, east = offset(220.0, 20.0)
    polygon = {"type": "Polygon", "coordinates": [[[west, south], [east, south], [east, north], [west, north], [west, south]]]}
    (directory / "shape.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {}, "geometry": polygon}]}), encoding="utf-8")
    return {"polygon": polygon}


def base_parameters(directory, extras):
    files = {name: str(directory / name) for name in ("ids.txt", "sequences.txt", "points.csv", "labels.csv", "shape.geojson")}
    return {
        "filter_year": {"years": [2020, 2022]},
        "filter_date_range": {"from": "2020-02", "to": "2022-06"},
        "filter_by_polygon": {"polygon": extras["polygon"]},
        "filter_by_csv_points": {"csv_path": files["points.csv"], "radius": 30},
        "filter_by_point_distance": {"latitude": BASE_LATITUDE, "longitude": BASE_LONGITUDE, "radius": 100},
        "resample_grid": {"spacing": 20, "origin_latitude": BASE_LATITUDE, "origin_longitude": BASE_LONGITUDE},
        "select_group_images": {"group_by": "history"},
        "analyze_history": {"radius": 30, "min_captures": 2},
        "analyze_density": {"spacing": 20},
        "split_by_grid": {"spacing": 100},
        "filter_by_ids": {"txt_path": files["ids.txt"]},
        "filter_by_labels": {"path": files["labels.csv"]},
        "filter_heading": {"minimum": 90, "maximum": 270},
        "filter_dimensions": {"min_width": 2000},
        "filter_by_keyvalue": {"conditions": [{"key": "heading", "op": ">", "value": 90}, {"key": "year", "op": ">=", "value": 2021}]},
        "filter_by_shape": {"shape_path": files["shape.geojson"]},
        "filter_by_sequence_txt": {"txt_path": files["sequences.txt"]},
        "filter_copyright": {"text": "Google"},
        "random_sample": {"frac": 0.5, "count": 10},
        "sample_by_sequence": {"sample_per_sequence": 2},
        "filter_by_random_sequence": {"keep_count": 2},
    }


# Steps that run before an operation that needs their output.
BEFORE = {"select_group_images": [{"name": "analyze_history", "radius": 30, "min_captures": 2}]}
# Parameters a choice needs to go with.
WITH_CHOICE = {("filter_date_range", "precision", "day"): {"from": "2020-02-01", "to": "2022-06-30"}}


def cases(provider, directory, extras):
    base = base_parameters(directory, extras)
    for entry in operations.catalog(provider):
        name = entry["name"]
        step = {"name": name, **base.get(name, {})}
        before = BEFORE.get(name, [])
        yield f"{name}", [*before, step]
        for field in entry["fields"]:
            if field["type"] != "choice":
                continue
            for choice in field["choices"]:
                if step.get(field["key"], entry["defaults"].get(field["key"])) != choice:
                    variant = dict(step, **{field["key"]: choice}, **WITH_CHOICE.get((name, field["key"], choice), {}))
                    yield f"{name}[{field['key']}={choice}]", [*before, variant]
    yield "chain:history>select", [{"name": "analyze_history", "radius": 30, "min_captures": 2},
                                   {"name": "select_group_images", "group_by": "history", "selection": "both"}]
    yield "chain:split_time>resample_newest", [{"name": "split_by_time", "unit": "month"},
                                               {"name": "resample_grid", "spacing": 20, "keep": "newest"}]
    yield "chain:date_range_day>history_latest", [{"name": "filter_date_range", "precision": "day", "from": "2020-02-01", "to": "2023-06-30"},
                                                  {"name": "analyze_history", "radius": 30, "min_captures": 2, "mode": "latest_only"}]


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str).encode()).hexdigest()


def masked(value, directory):
    return json.loads(json.dumps(value, ensure_ascii=False, default=str).replace(json.dumps(str(directory))[1:-1], "<fixtures>"))


def run_case(records, steps, provider, directory):
    outcome = {}
    try:
        validation = operations.validate_steps(copy.deepcopy(records), copy.deepcopy(steps), provider)
        outcome["validation"] = digest(masked(validation, directory))
    except Exception as error:  # noqa: BLE001 - the golden records any failure
        outcome["validationError"] = f"{type(error).__name__}: {error}"
    try:
        result, reports, dependencies = operations.execute_steps(copy.deepcopy(records), copy.deepcopy(steps), provider, lambda **_: None)
        outcome.update(count=len(result), records=digest(result), reports=digest(masked(reports, directory)),
                       dependencies=digest(masked(dependencies, directory)))
        return outcome, {"records": result, "reports": masked(reports, directory)}
    except Exception as error:  # noqa: BLE001
        outcome["error"] = f"{type(error).__name__}: {error}"
        return outcome, None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--update", action="store_true")
    parser.add_argument("--dump", help="write every case's output to this folder")
    args = parser.parse_args()
    results = {}
    with tempfile.TemporaryDirectory() as temporary:
        for provider, records in (("google", gsv_records()), ("mapillary", mapillary_records())):
            directory = Path(temporary) / provider
            extras = fixture_files(directory, records)
            # Every case runs on all records, including invalid times, and on the valid ones only.
            valid = records[:len(LAYOUT)]
            results[provider] = {"input": digest(records)}
            for name, steps in cases(provider, directory, extras):
                for label, rows in (("", records), ("valid:", valid)):
                    outcome, full = run_case(rows, steps, provider, directory)
                    results[provider][label + name] = outcome
                    if args.dump and full is not None:
                        target = Path(args.dump) / provider
                        target.mkdir(parents=True, exist_ok=True)
                        (target / f"{(label + name).replace(':', '_').replace('>', '_')}.json").write_text(
                            json.dumps(full, ensure_ascii=False, indent=1, sort_keys=True, default=str), encoding="utf-8")
    if args.update:
        BASELINE.write_text(json.dumps(results, ensure_ascii=False, indent=1, sort_keys=True) + "\n", encoding="utf-8")
        total = sum(len(cases_) - 1 for cases_ in results.values())
        print(f"wrote {BASELINE.relative_to(ROOT)}: {total} cases")
        return 0
    baseline = json.loads(BASELINE.read_text(encoding="utf-8"))
    differences = []
    for provider in sorted(set(baseline) | set(results)):
        for name in sorted(set(baseline.get(provider, {})) | set(results.get(provider, {}))):
            if baseline.get(provider, {}).get(name) != results.get(provider, {}).get(name):
                differences.append(f"{provider} {name}: expected {baseline.get(provider, {}).get(name)} got {results.get(provider, {}).get(name)}")
    for line in differences:
        print(line)
    total = sum(len(cases_) - 1 for cases_ in results.values())
    print(f"{total} cases, {len(differences)} differ")
    return 1 if differences else 0


if __name__ == "__main__":
    sys.exit(main())
