import argparse
import copy
import csv
import faulthandler
import hashlib
import json
import os
import sys
import uuid
from collections import defaultdict
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

from metadata_groups import relation_document, sample_groups, preview_groups
from operations import catalog, execute_steps, validate_steps
from session_sources import load_source_records, normalize_record
from sessions import (initialize_session, import_session, inspect_session, processing_input,
                      process_session, preview_session, read_manifest, write_json)
from metadata_actions import run_metadata_action


def checksum(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def expected_google(source, allowed, selection, relations):
    lookup = {row["panoId"]: row for row in source["successResults"]}
    expected = {}
    for sample in source["sampleResults"]:
        phases = defaultdict(set)
        for match in sample["matches"]:
            key = match["panoId"]
            if key not in allowed or key not in lookup or relations == "root_history" and match["relation"] == "adjacent":
                continue
            date = lookup[key].get("date") or {}
            if date.get("year") and date.get("month"):
                phases[(date["year"], date["month"])].add(key)
        dates = sorted(phases)
        selected = set()
        if dates and (selection != "both" or len(dates) > 1):
            if selection in ("oldest", "both"):
                selected.update(phases[dates[0]])
            if selection in ("newest", "both"):
                selected.update(phases[dates[-1]])
        expected[sample["sampleId"]] = selected
    return expected


def assert_expected(document, expected):
    for group in document["steps"][-1]["groups"]:
        assert set(group["selectedIds"]) == expected[group["sampleId"]], group


def run(args):
    output = args.output.resolve() / uuid.uuid4().hex
    output.mkdir(parents=True)
    os.environ["PANOON_DIAGNOSTICS_DIR"] = str(output / "diagnostics")
    sources = [args.google.resolve(), args.mapillary.resolve(), args.single_phase.resolve()]
    hashes = {str(path): checksum(path) for path in sources}
    source = json.loads(sources[0].read_text(encoding="utf-8-sig"))
    assert source.get("sampleResults"), "真实输入必须包含采样关系"
    rows = [normalize_record(row, "google") for row in source["successResults"]]
    preserved = copy.deepcopy(rows)
    context = relation_document(rows, sample_groups(source))
    default = next(item["defaults"] for item in catalog("google") if item["name"] == "select_group_images")
    checks = []
    for relations in ("root_history", "all"):
        for selection in ("newest", "oldest", "both"):
            step = dict(default, relations=relations, selection=selection)
            expected = expected_google(source, {row["id"] for row in rows}, selection, relations)
            artifacts = {}
            result, reports, _ = execute_steps(rows, [step], "google", lambda **event: None, context, artifacts)
            assert {row["id"] for row in result} == set().union(*expected.values())
            assert len(result) == len({row["id"] for row in result})
            assert_expected(artifacts["groups"], expected)
            repeated = {}
            again, _, _ = execute_steps(rows, [step], "google", lambda **event: None, context, repeated)
            assert again == result and repeated == artifacts
            assert rows == preserved
            assert reports[0]["before"] == reports[0]["unsupported"] + reports[0]["filtered"] + reports[0]["after"]
            checks.append({"relations": relations, "selection": selection, "images": len(result), "groups": artifacts["groups"]["steps"][-1]["summary"]})
    single = json.loads(sources[2].read_text(encoding="utf-8-sig"))
    single_rows = [normalize_record(row, "google") for row in single["successResults"]]
    single_context = relation_document(single_rows, sample_groups(single))
    artifacts = {}
    execute_steps(single_rows, [dict(default, selection="both")], "google", lambda **event: None, single_context, artifacts)
    assert artifacts["groups"]["steps"][-1]["summary"]["singlePhaseCount"] > 0
    assert all(not group["selectedIds"] for group in artifacts["groups"]["steps"][-1]["groups"] if group["phaseCount"] == 1)
    kept_artifacts = {}
    execute_steps(single_rows, [dict(default, selection="both", single_phase="keep")], "google", lambda **event: None, single_context, kept_artifacts)
    assert all(group["selectedIds"] for group in kept_artifacts["groups"]["steps"][-1]["groups"] if group["phaseCount"] == 1)
    for step, supplied_context, message in ((default, {}, "缺少 sampleResults"),
                                            (dict(default, relations="all", missing_date="error"), context, "缺少有效的")):
        try:
            execute_steps(rows, [step], "google", lambda **event: None, supplied_context)
        except ValueError as error:
            assert message in str(error)
        else:
            raise AssertionError("缺少必要数据时必须返回错误")
    for parameter, value, reason in (("max_distance_meters", 0.000001, "pair_distance_exceeded"),
                                     ("min_time_gap_days", 3650000, "insufficient_time_gap")):
        artifacts = {}
        result, _, _ = execute_steps(rows, [dict(default, selection="both", **{parameter: value})], "google", lambda **event: None, context, artifacts)
        pairs = [pair for group in artifacts["groups"]["steps"][-1]["groups"] for pair in group["pairs"]]
        assert pairs and any(reason in pair["reasons"] for pair in pairs)
        assert all(not pair.get("selected") for pair in pairs if reason in pair["reasons"])
    nearest_artifacts = {}
    execute_steps(rows, [dict(default, ties="nearest", relations="all")], "google", lambda **event: None, context, nearest_artifacts)
    for group in nearest_artifacts["groups"]["steps"][-1]["groups"]:
        expected = expected_google(source, {row["id"] for row in rows}, "newest", "all")[group["sampleId"]]
        sample = next(item for item in source["sampleResults"] if item["sampleId"] == group["sampleId"])
        measured = {match["panoId"]: match["distanceMeters"] for match in sample["matches"] if match["panoId"] in expected}
        assert group["selectedIds"] == ([min(measured, key=lambda key: (measured[key], key))] if measured else [])
    project = output / "project"
    initialize_session(project, "真实分组验证")
    manifest = read_manifest(project)
    batch = import_session(project, manifest, {"provider": "google", "inputPaths": [str(sources[0])]}, lambda **event: None)
    raw = inspect_session(project)
    raw_hash = checksum(Path(raw["files"]["json"]))
    request = {"revision": batch["rawRevision"], "steps": [dict(default, selection="both")], "name": "时间配对"}
    manifest_hash = checksum(project / "session.json")
    validation = validate_steps(rows, request["steps"], "google", context)
    assert validation["valid"] and not validation["executed"]
    preview = preview_session(project, manifest, request, lambda **event: None)
    assert checksum(project / "session.json") == manifest_hash
    revision = process_session(project, manifest, request, lambda **event: None, [])
    inspected = inspect_session(project, revision)
    document = json.loads(Path(inspected["files"]["groups"]).read_text(encoding="utf-8"))
    assert document["steps"][-1]["summary"] == preview["groupSummary"]
    assert inspected["summary"]["count"] == preview["after"]
    assert checksum(Path(raw["files"]["json"])) == raw_hash
    processed = json.loads(Path(inspected["files"]["json"]).read_text(encoding="utf-8"))
    expected = expected_google(source, {row["id"] for row in rows}, "both", "root_history")
    assert_expected(document, expected)
    inherited = processing_input(project, manifest, {"revision": revision})
    assert inherited["context_data"] == context
    repeated_preview = preview_session(project, manifest, {"revision": revision, "steps": [default]}, lambda **event: None)
    retained = expected_google(source, {row["id"] for row in processed}, "newest", "root_history")
    assert repeated_preview["after"] == len(set().union(*retained.values()))
    with Path(inspected["files"]["csv"]).open(encoding="utf-8-sig", newline="") as stream:
        exported = list(csv.DictReader(stream))
    assert exported and "selected_group_ids" in exported[0]
    assert [json.loads(row["selected_group_ids"]) for row in exported] == [row["selected_group_ids"] for row in processed]
    geojson = json.loads(Path(inspected["files"]["geojson"]).read_text(encoding="utf-8"))
    assert [feature["properties"]["selected_group_ids"] for feature in geojson["features"]] == [row["selected_group_ids"] for row in processed if row["longitude"] is not None]
    exported_directory = output / "exported"
    run_metadata_action({"action": "session_export", "workspaceDir": str(project), "revision": revision,
                         "outputDir": str(exported_directory), "formats": ["json", "csv", "geojson", "groups"]})
    reopened = output / "reimported"
    initialize_session(reopened, "导出关系导入验证")
    reopened_manifest = read_manifest(reopened)
    reopened_batch = import_session(reopened, reopened_manifest, {"provider": "google", "inputPaths": [str(exported_directory)]}, lambda **event: None)
    reopened_input = processing_input(reopened, reopened_manifest, {"revision": reopened_batch["rawRevision"]})
    assert reopened_input["context_data"] == context
    assert {row["id"] for row in reopened_input["records"]} == {row["id"] for row in processed}
    legacy = output / "legacy"
    initialize_session(legacy, "历史关系恢复验证")
    legacy_manifest = read_manifest(legacy)
    legacy_batch = import_session(legacy, legacy_manifest, {"provider": "google", "inputPaths": [str(sources[0])]}, lambda **event: None)
    legacy_input = processing_input(legacy, legacy_manifest, {"revision": legacy_batch["rawRevision"]})
    relations_path = legacy_input["directory"] / "group-relations.json"
    relations_path.unlink()
    legacy_batch["source"] = {"kind": "area"}
    write_json(legacy / legacy_batch["directory"] / "google-result.json", source)
    recovered = processing_input(legacy, legacy_manifest, {"revision": legacy_batch["rawRevision"]})
    assert recovered["context_data"] == context
    mapillary = [normalize_record(row, "mapillary") for row in load_source_records(sources[1])]
    annotated, _, _ = execute_steps(mapillary, [{"name": "analyze_history", "radius": 15, "min_captures": 1, "mode": "mark"}], "mapillary", lambda **event: None)
    groups = defaultdict(list)
    for row in annotated:
        groups[row["history_group"]].append(row)
    expected_mapillary = {row["id"] for group in groups.values() for row in group if row["captured_at"] == max(item["captured_at"] for item in group)}
    actual, _, _ = execute_steps(annotated, [dict(default, group_by="history")], "mapillary", lambda **event: None)
    assert {row["id"] for row in actual} == expected_mapillary
    assert all(checksum(path) == hashes[str(path)] for path in sources)
    report = {"googleRecords": len(rows), "sampleGroups": len(context["sampleResults"]), "mapillaryRecords": len(mapillary),
              "checks": checks, "sessionPreviewMatchesProcess": True, "relationInheritance": True,
              "legacyResultRecovery": True, "sourceFilesUnchanged": True, "output": str(output)}
    write_json(output / "report.json", report)
    print(json.dumps(report, ensure_ascii=False))


def verify_preview(args):
    output = args.output.resolve() / ("preview-" + uuid.uuid4().hex)
    output.mkdir(parents=True)
    os.environ["PANOON_DIAGNOSTICS_DIR"] = str(output / "diagnostics")
    source_path = args.google.resolve()
    source_hash = checksum(source_path)
    source = json.loads(source_path.read_text(encoding="utf-8-sig"))
    rows = [normalize_record(row, "google") for row in source["successResults"]]
    context = relation_document(rows, sample_groups(source))
    artifacts = {}
    execute_steps(rows, [{"name": "select_group_images", "relations": "all", "selection": "both"}],
                  "google", lambda **event: None, context, artifacts)
    document = artifacts["groups"]
    preserved = copy.deepcopy(document)
    preview = preview_groups(document)
    assert len(preview["groups"]) <= 50 and preview["groupCount"] == len(document["steps"][-1]["groups"])
    originals = {group["groupId"]: group for group in document["steps"][-1]["groups"]}
    lookup = {row["id"]: row for row in rows}
    for group in preview["groups"]:
        original = originals[group["groupId"]]
        assert len(group["members"]) <= 100 and len(group["pairs"]) <= 100
        for field, count in group["previewCounts"].items():
            assert count == len(original[field])
            assert (field in group["truncatedFields"]) == (len(group[field]) < count)
        selected = set(original["selectedIds"])
        visible_selected = [item["id"] for item in group["members"] if item["id"] in selected]
        assert len(visible_selected) == min(100, len(selected))
        assert [item["id"] for item in group["members"][:len(visible_selected)]] == visible_selected
        for member in group["members"]:
            row = lookup[member["id"]]
            assert member["coordinates"] == {"lat": row["latitude"], "lng": row["longitude"]}
    assert document == preserved and checksum(source_path) == source_hash
    result = {"passed": True, "records": len(rows), "groupCount": preview["groupCount"],
              "selectedImageCount": preview["groupSummary"]["selectedImageCount"], "fullReportUnchanged": True,
              "sourceUnchanged": True, "preview": preview}
    write_json(output / "report.json", result)
    print(json.dumps({key: value for key, value in result.items() if key != "preview"}, ensure_ascii=False))
    print(str(output / "report.json"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--google", type=Path, required=True)
    parser.add_argument("--mapillary", type=Path, required=True)
    parser.add_argument("--single-phase", type=Path, required=True)
    parser.add_argument("--output", type=Path, default=ROOT / ".integration" / "metadata-groups-real")
    parser.add_argument("--preview-only", action="store_true")
    faulthandler.dump_traceback_later(60, repeat=True)
    args = parser.parse_args()
    if args.preview_only:
        verify_preview(args)
    else:
        run(args)
    faulthandler.cancel_dump_traceback_later()
