import argparse
import csv
import hashlib
import json
import os
import subprocess
from collections import Counter
from pathlib import Path


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cli", required=True)
    parser.add_argument("--input", required=True, help="真实 API 元信息数组文件")
    parser.add_argument("--output", required=True)
    parser.add_argument("--proxy-port", type=int)
    args = parser.parse_args()
    output = Path(args.output).resolve()
    output.mkdir(parents=True, exist_ok=False)
    cli = str(Path(args.cli).resolve())
    workspace = output / "dataset"
    recipe = output / "recipe.json"

    def command(action, *extra, success=True):
        result = subprocess.run([cli, "metadata", action, "--workspace", str(workspace), *extra],
                                capture_output=True, encoding="utf-8", timeout=180)
        if success and result.returncode:
            raise RuntimeError(result.stderr)
        if not success:
            assert result.returncode != 0, "无效参数需要立即报告错误"
            return None
        return json.loads(result.stdout)

    original = command("import", "--input", str(Path(args.input).resolve()))
    original_records = read_json(original["files"]["json"])
    assert len(original_records) >= 2, "验收输入需要至少两条真实影像记录"
    assert not list(workspace.rglob("*.jpg")), "导入元信息不应下载影像"
    digest = hashlib.sha256(Path(original["files"]["json"]).read_bytes()).hexdigest()
    checks = []

    def process(steps):
        recipe.write_text(json.dumps(steps), encoding="utf-8")
        result = command("process", "--recipe", str(recipe))
        records = read_json(result["files"]["json"])
        assert result["summary"]["count"] == len(records)
        assert {row["id"] for row in records} <= {row["id"] for row in original_records}
        assert hashlib.sha256(Path(original["files"]["json"]).read_bytes()).hexdigest() == digest
        assert Path(result["files"]["geojson"]).is_file()
        with Path(result["files"]["csv"]).open(encoding="utf-8-sig", newline="") as stream:
            assert len(list(csv.DictReader(stream))) == len(records)
        checks.append({"steps": steps, "count": len(records), "revision": result["revision"]})
        return result, records

    result, records = process([{"name": "deduplicate"}])
    assert len(records) == len({row["id"] for row in original_records})
    for operation, pano in [("only_pano", True), ("only_perspective", False)]:
        _, records = process([{"name": operation}])
        assert len(records) == sum(row["is_pano"] is pano for row in original_records)
        assert all(row["is_pano"] is pano for row in records)
    year = next(row["year"] for row in original_records if row["year"] is not None)
    _, records = process([{"name": "filter_year", "years": [year]}])
    assert records and all(row["year"] == year for row in records)
    _, records = process([{"name": "filter_year", "years": [1]}, {"name": "sample_by_frac", "frac": 0.5}])
    assert records == []
    steps = [{"name": "sample_count", "count": 2, "seed": 7}]
    _, first = process(steps)
    _, second = process(steps)
    assert first == second and len(first) == 2
    _, records = process([{"name": "sample_by_frac", "frac": 0.5, "seed": 42}])
    assert len(records) == max(1, len(original_records) // 2)
    _, records = process([{"name": "sample_by_sequence", "sample_per_sequence": 1}])
    assert len(records) == len({row["sequence"] for row in original_records})
    assert all(count == 1 for count in Counter(row["sequence"] for row in records).values())
    _, records = process([{"name": "filter_by_random_sequence", "keep_count": 1}])
    sequences = {row["sequence"] for row in records}
    assert len(sequences) == 1
    assert {row["id"] for row in records} == {row["id"] for row in original_records if row["sequence"] in sequences}
    _, records = process([{"name": "filter_by_sequence_txt", "txt_path": original["files"]["sequences"]}])
    assert len(records) == len(original_records)
    _, records = process([{"name": "remove_missing_fields", "required_fields": ["id", "captured_at", "latitude"]}, {"name": "normalize_fields"}])
    assert all(row["captured_at"] and row["latitude"] is not None for row in records)
    _, records = process([{"name": "filter_by_csv_points", "csv_path": original["files"]["csv"], "radius": 1}])
    assert len(records) == len(original_records)
    _, records = process([{"name": "filter_by_interval", "interval": 50}])
    assert 0 < len(records) <= len(original_records)
    point = next(row for row in original_records if row["latitude"] is not None and row["longitude"] is not None)
    _, records = process([{"name": "filter_by_point_distance", "latitude": point["latitude"], "longitude": point["longitude"], "radius": 1}])
    assert 0 < len(records) <= len(original_records)
    _, records = process([{"name": "resample_grid", "spacing": 50}])
    assert 0 < len(records) <= len(original_records)
    _, records = process([{"name": "split_by_time", "unit": "year"}, {"name": "filter_by_keyvalue", "conditions": [{"key": "time_group", "op": "not_empty"}]}])
    assert 0 < len(records) <= len(original_records) and all(row["time_group"] for row in records)
    _, records = process([{"name": "filter_by_labels", "path": original["files"]["json"], "id_field": "id", "label_field": "year", "value": str(year), "scope": "image"}])
    assert records and all(row["year"] == year for row in records)
    groups = Counter(row["sequence"] for row in original_records)
    sequence = next(iter(groups))
    labels_path = output / "sequence-labels.json"
    labels = [row for row in original_records if row["sequence"] == sequence]
    labels_path.write_text(json.dumps(labels), encoding="utf-8")
    _, records = process([{"name": "filter_by_labels", "path": str(labels_path), "id_field": "id", "label_field": "sequence", "value": sequence, "scope": "sequence", "samples_per_sequence": len(labels)}])
    assert len(records) == len(labels) and all(row["sequence"] == sequence for row in records)
    for invalid in [[{"name": "unknown"}], [{"name": "filter_by_interval", "interval": -1}], [{"name": "sample_count", "count": 1.5}], [{"name": "filter_year", "years": []}]]:
        recipe.write_text(json.dumps(invalid), encoding="utf-8")
        command("process", "--recipe", str(recipe), success=False)
    command("import", "--input", args.input, success=False)
    command("inspect", "--revision", "../../outside", success=False)
    current, records = process([{"name": "deduplicate"}, {"name": "sample_count", "count": 2}])
    reopened = command("inspect", "--revision", current["revision"])
    assert reopened["summary"] == current["summary"] and reopened["recipe"] == current["recipe"]
    assert not list(workspace.rglob("*.jpg")), "处理元信息不应下载影像"
    download = [cli, "download", "--provider", "mapillary", "--input", current["files"]["json"],
                "--output", str(output / "images"), "--mapillary-size", "256", "--workers", "2"]
    if args.proxy_port:
        download.extend(["--proxy-port", str(args.proxy_port)])
    completed = subprocess.run(download, capture_output=True, encoding="utf-8", timeout=180)
    if completed.returncode:
        raise RuntimeError(completed.stderr)
    with (output / "images" / "download_manifest.csv").open(encoding="utf-8-sig", newline="") as stream:
        manifest = list(csv.DictReader(stream))
    assert len(manifest) == 2 and all(row["status"] == "success" for row in manifest)
    assert {row["source_id"] for row in manifest} == {row["id"] for row in records}
    token = os.environ.get("MAPILLARY_ACCESS_TOKEN")
    if token:
        for path in output.rglob("*"):
            if path.suffix in (".json", ".csv", ".txt", ".geojson"):
                assert token not in path.read_text(encoding="utf-8-sig"), str(path)
    report = {"input": str(Path(args.input).resolve()), "count": len(original_records), "checks": checks,
              "downloaded": len(manifest), "rawUnchanged": True, "reopened": True}
    (output / "acceptance-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"checks": len(checks), "downloaded": len(manifest), "report": str(output / "acceptance-report.json")}, ensure_ascii=False))


if __name__ == "__main__":
    main()
