import csv
import json
import math
import os
import uuid
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

from filelock import FileLock

from operations import execute_steps, normalize_steps, validate_steps, load_custom_operations, catalog
from metadata_groups import relation_document, preview_groups
from json_storage import read_json, write_json
from metadata_index import build_index, collect_fields, inspect_records, read_records
from capture_calendar import capture_dates
from runtime_logging import get_logger


CSV_FIELDS = ["provider", "source_id", "longitude", "latitude", "captured_at", "year", "image_type", "sequence_id", "heading", "width", "height",
              "month", "day", "time_precision", "capture_type", "location_source"]


def image_id(value):
    if isinstance(value, bool) or not isinstance(value, (str, int)) or not str(value).isascii() or not str(value).isdigit():
        raise ValueError(f"无效的 Mapillary 影像 ID：{value}")
    return str(value)


def timestamp(value):
    if value in (None, ""):
        return None
    if isinstance(value, (int, float)) or str(value).isdigit():
        return datetime.fromtimestamp(float(value) / 1000, tz=timezone.utc)
    parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed.astimezone(timezone.utc)


def normalize(item):
    if not isinstance(item, dict):
        raise ValueError("元信息必须包含影像记录，只有 ID 的文件请使用影像下载入口")
    if item.get("provider", "mapillary") != "mapillary":
        raise ValueError("元信息中包含其他来源的记录")
    row = dict(item)
    row["id"] = image_id(item.get("id", item.get("source_id")))
    row["provider"] = "mapillary"
    row["source_id"] = row["id"]
    geometry = item.get("computed_geometry") or item.get("geometry")
    if geometry is None and item.get("longitude") not in (None, "") and item.get("latitude") not in (None, ""):
        geometry = {"type": "Point", "coordinates": [float(item["longitude"]), float(item["latitude"])]}
        row["geometry"] = geometry
    row["longitude"], row["latitude"] = None, None
    if geometry is not None:
        if geometry.get("type") != "Point" or len(geometry["coordinates"]) < 2:
            raise ValueError(f"影像 {row['id']} 的坐标必须为 GeoJSON Point")
        lon, lat = (float(value) for value in geometry["coordinates"][:2])
        if not math.isfinite(lon) or not math.isfinite(lat) or not (-180 <= lon <= 180 and -90 <= lat <= 90):
            raise ValueError(f"影像 {row['id']} 的坐标无效")
        row["longitude"], row["latitude"] = lon, lat
    captured = timestamp(item.get("captured_at"))
    row["captured_at"] = round(captured.timestamp() * 1000) if captured else None
    row["year"] = captured.year if captured else None
    row["sequence"] = str(item.get("sequence") or item.get("sequence_id") or "")
    row["sequence_id"] = row["sequence"]
    pano = item.get("is_pano")
    if pano is None and item.get("image_type") in ("panorama", "perspective"):
        pano = item["image_type"] == "panorama"
    if pano is not None and not isinstance(pano, bool):
        raise ValueError(f"影像 {row['id']} 的 is_pano 必须为布尔值")
    row["is_pano"] = pano
    row["image_type"] = "unknown" if pano is None else "panorama" if pano else "perspective"
    row["heading"] = item.get("computed_compass_angle") if item.get("computed_compass_angle") is not None else item.get("compass_angle", item.get("heading"))
    return row


def load_records(path):
    source = Path(path)
    if source.suffix.lower() == ".csv":
        with source.open(encoding="utf-8-sig", newline="") as stream:
            return list(csv.DictReader(stream))
    value = read_json(source)
    if isinstance(value, dict):
        if value.get("type") == "FeatureCollection":
            return [dict(feature["properties"], geometry=feature["geometry"]) for feature in value["features"]]
        if "id" in value or "source_id" in value:
            return [value]
        value = value.get("data", value.get("images"))
    if not isinstance(value, list):
        raise ValueError(f"{source.name} 需要包含元信息数组、data 或 images")
    return value


def record_time(row):
    captured = row.get("captured_at")
    if captured is not None:
        try:
            return int(captured)
        except (TypeError, ValueError):
            return None
    date = row.get("date") if isinstance(row.get("date"), dict) else None
    year = date.get("year") if date else row.get("year")
    if not year:
        return None
    month = date.get("month") if date else row.get("month")
    day = date.get("day") if date else row.get("day")
    # 年/月精度没有具体日期时，以该期间的起点（UTC）近似表达；非法值按无时间处理。
    try:
        return round(datetime(year, month or 1, day or 1, tzinfo=timezone.utc).timestamp() * 1000)
    except (TypeError, ValueError):
        return None


def time_range(records):
    values = []
    for row in records:
        value = record_time(row)
        if value is not None:
            values.append(value)
    return {"min": min(values), "max": max(values)} if values else None


def summary(records):
    sequences = {sequence for row in records if (sequence := row.get("sequence"))}
    return {"count": len(records), "uniqueImages": len({row["id"] for row in records}),
            "sequenceCount": len(sequences), "years": dict(sorted(Counter(str(row.get("year") or "unknown") for row in records).items())),
            "types": dict(Counter(row.get("image_type") or "unknown" for row in records)),
            "captureDates": capture_dates(records),
            "missingCoordinates": sum(row.get("latitude") is None for row in records),
            "missingDates": sum(row.get("captured_at") is None for row in records),
            "timeRange": time_range(records)}


def export_records(directory, records, on_progress=None, *, replay_records=None):
    directory.mkdir(parents=True, exist_ok=True)
    fields = set(CSV_FIELDS)
    record_count = 0

    def exported_records():
        nonlocal record_count
        for row in records:
            fields.update(row)
            record_count += 1
            if on_progress and record_count % 1000 == 0:
                on_progress("saving_metadata", record_count, None)
            yield row

    if on_progress:
        on_progress("saving_metadata", 0, None)
    write_json(directory / "images.json", exported_records())
    if on_progress:
        on_progress("building_metadata_index", 0, record_count)
    state = build_index(directory, collect_fields, record_time,
                        records=replay_records() if replay_records else None,
                        on_progress=(lambda count: on_progress("building_metadata_index", count, record_count)) if on_progress else None)
    if on_progress:
        on_progress("saving_metadata", 0, record_count)
    fields = CSV_FIELDS + sorted(fields - set(CSV_FIELDS))
    identifiers = set()
    counts = Counter()
    geojson = directory / "points.geojson"
    temporary = geojson.with_suffix(".geojson.part")
    logger = get_logger()
    logger.record_event("info", "file.write.started", "保存 JSON 文件", {"pathHint": str(geojson), "fileKind": "json"})
    with (directory / "points.csv").open("w", buffering=1024 * 1024, encoding="utf-8-sig", newline="") as stream, temporary.open("w", buffering=1024 * 1024, encoding="utf-8", newline="\n") as features:
        writer = csv.DictWriter(stream, fieldnames=fields, extrasaction="raise")
        writer.writeheader()
        features.write('{"type": "FeatureCollection", "features": [')
        feature_count = 0
        rows = replay_records() if replay_records else read_records(directory / "images.json")
        for index, row in enumerate(rows, 1):
            writer.writerow({key: json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False, separators=(",", ":"))
                             if isinstance(value, (dict, list)) else value for key, value in row.items()})
            identifiers.add(row["id"])
            if sequence := row.get("sequence"):
                counts[sequence] += 1
            if row.get("longitude") is not None and row.get("latitude") is not None:
                feature = {"type": "Feature", "geometry": {"type": "Point", "coordinates": [row["longitude"], row["latitude"]]},
                           "properties": {key: row.get(key) for key in fields if key not in ("longitude", "latitude", "geometry", "computed_geometry")}}
                if feature_count:
                    features.write(", ")
                features.write(json.dumps(feature, ensure_ascii=False, allow_nan=False))
                feature_count += 1
            if on_progress and index % 1000 == 0:
                on_progress("saving_metadata", index, record_count)
        features.write("]}")
        features.flush()
        os.fsync(features.fileno())
    temporary.replace(geojson)
    logger.record_event("info", "file.write.finished", "JSON 文件保存完成", {"pathHint": str(geojson), "fileKind": "json",
                        "bytesWritten": geojson.stat().st_size, "recordCount": 2})
    (directory / "ids.txt").write_text("".join(f"{value}\n" for value in sorted(identifiers)), encoding="utf-8")
    (directory / "sequences.txt").write_text("".join(f"{value}\n" for value in sorted(counts)), encoding="utf-8")
    write_json(directory / "statistics.json", dict(state["summary"], missingDates=state["missingCapturedDates"], sequences=dict(sorted(counts.items()))))
    if on_progress:
        on_progress("saving_metadata", record_count, record_count)
    return state


def process_steps(records, steps, emit):
    """CLI/TUI 处理链：把旧步骤名（only_pano 等）规范为 catalog 操作后，复用 operations 引擎。"""
    return execute_steps(records, normalize_steps(steps), "mapillary", emit)


def process_step(records, step):
    """单步兼容入口，保留旧调用形态；报告与依赖由 process_steps 调用方消费。"""
    result, _, _ = process_steps(records, [step], lambda **event: None)
    return result


def revision_path(root, revision):
    if revision == "raw":
        return root / "raw"
    if not isinstance(revision, str) or len(revision) != 32 or any(value not in "0123456789abcdef" for value in revision):
        raise ValueError("处理结果编号无效")
    return root / "processed" / revision


def inspect_workspace(root, revision="raw", page=1):
    manifest = read_json(root / "dataset.json")
    if manifest["version"] != 1 or manifest["provider"] != "mapillary":
        raise ValueError("元信息数据集版本或来源不受支持")
    if revision != "raw" and not any(item["id"] == revision for item in manifest["revisions"]):
        raise ValueError("数据集中没有此处理结果")
    directory = revision_path(root, revision)
    preview = inspect_records(directory, page, CSV_FIELDS, collect_fields, record_time, missing_date_field="captured_at")
    return {"workspaceDir": str(root), "manifest": manifest, "revision": revision, **preview,
            "recipe": read_json(directory / "recipe.json") if revision != "raw" else [],
            "report": read_json(directory / "report.json") if revision != "raw" else [],
            **(preview_groups(read_json(directory / "groups.json")) if (directory / "groups.json").is_file() else {}),
            "files": {name: str(directory / filename) for name, filename in
                      {"json": "images.json", "csv": "points.csv", "geojson": "points.geojson", "ids": "ids.txt", "sequences": "sequences.txt", "statistics": "statistics.json",
                       **({"groups": "groups.json"} if (directory / "groups.json").is_file() else {})}.items()}}


def run_workspace(request, fetch_manager, emit):
    from session_sources import region_parameters

    root = Path(request["workspaceDir"]).expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True)
    action = request["action"]
    module_dependencies = load_custom_operations(request.get("operationModules", [])) + request.get("_extensionDependencies", [])
    with FileLock(str(root / ".metadata.lock"), timeout=0):
        manifest_path = root / "dataset.json"
        if action in ("fetch", "import"):
            if manifest_path.exists():
                raise ValueError("此目录已有数据集，请打开数据集，或选择新的目录获取元信息")
            if action == "fetch":
                fetch_request = dict(request, outputDir=str(root))
                path = fetch_manager(fetch_request).run()
                original = read_json(path)
                source = {"kind": "area", **region_parameters(request)}
            else:
                paths = request["inputPaths"]
                if not paths:
                    raise ValueError("请选择元信息文件或文件夹")
                inputs = []
                for path in paths:
                    source_path = Path(path).resolve()
                    if source_path == root or root in source_path.parents:
                        raise ValueError("导入文件需要位于新数据集目录之外")
                    inputs.extend(sorted(source_path.glob("*.json")) if source_path.is_dir() else [source_path])
                if not inputs:
                    raise ValueError("输入文件夹中没有 JSON 文件")
                original = []
                for index, path in enumerate(inputs):
                    original.extend(load_records(path))
                    emit(stage="import", completed=index + 1, total=len(inputs), images=len(original))
                source = {"kind": "import", "paths": [str(path) for path in inputs]}
            records = [normalize(row) for row in original]
            export_records(root / "raw", records)
            write_json(root / "raw" / "original.json", original)
            write_json(manifest_path, {"version": 1, "provider": "mapillary", "createdAt": datetime.now(timezone.utc).isoformat(),
                                      "source": source, "summary": summary(records), "revisions": []})
            revision = "raw"
        elif action in ("process", "preview", "validate"):
            manifest = read_json(manifest_path)
            input_revision = request.get("revision", "raw")
            if input_revision != "raw" and not any(item["id"] == input_revision for item in manifest["revisions"]):
                raise ValueError("数据集中没有此处理结果")
            input_directory = revision_path(root, input_revision)
            records = read_json(input_directory / "images.json")
            relations_path = input_directory / "group-relations.json"
            context_data = read_json(relations_path) if relations_path.is_file() else relation_document(records, [])
            steps = request["steps"]
            if not isinstance(steps, list):
                raise ValueError("处理步骤需要使用数组")
            steps = normalize_steps(steps)
            if action == "validate":
                emit(workspace=validate_steps(records, steps, "mapillary", context_data))
                return
            artifacts = {}
            records, reports, dependencies = execute_steps(records, steps, "mapillary", emit, context_data, artifacts)
            if action == "preview":
                points = [[row["latitude"], row["longitude"]] for row in records if row.get("latitude") is not None and row.get("longitude") is not None]
                emit(workspace={"after": len(records), "report": reports,
                                "hitPoints": points[::max(1, math.ceil(len(points) / 2000))],
                                **preview_groups(artifacts.get("groups", {}))})
                return
            records.sort(key=lambda row: row["id"])
            revision = uuid.uuid4().hex
            directory = revision_path(root, revision)
            export_records(directory, records)
            write_json(directory / "recipe.json", normalize_steps(steps))
            write_json(directory / "report.json", reports)
            write_json(directory / "dependencies.json", module_dependencies + dependencies)
            write_json(directory / "group-relations.json", context_data)
            if artifacts.get("groups"):
                write_json(directory / "groups.json", artifacts["groups"])
            manifest["revisions"].append({"id": revision, "createdAt": datetime.now(timezone.utc).isoformat(), "summary": summary(records),
                                          "inputRevision": input_revision,
                                          **{key: request.get(key) for key in ("operationModules", "extensions", "extensionsDir", "extensionPython")}})
            manifest["revisions"][-1]["operationModules"] = request.get("_requestedOperationModules", request.get("operationModules", []))
            write_json(manifest_path, manifest)
        elif action == "inspect":
            revision = request.get("revision", "raw")
        else:
            raise ValueError(f"未知的元信息任务：{action}")
        emit(workspace=inspect_workspace(root, revision, request.get("page", 1)))
