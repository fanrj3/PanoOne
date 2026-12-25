import csv
import hashlib
import json
import math
import re
import shutil
import sqlite3
import tempfile
import time
import uuid
import zipfile
from datetime import datetime, timezone
from contextlib import contextmanager
from collections import Counter
from pathlib import Path, PurePosixPath
from urllib.parse import quote, urlparse

import requests
import shapefile
from filelock import FileLock, Timeout
from area_policy import google_area_payload, google_collection_parameters
from collection_recovery import CollectionRecovery
from checkpoint_store import CollectionCheckpointStore
from google_storage import GoogleJournalCache, download_google_result
from metadata_index import collect_fields, field_catalog, inspect_records, read_records, source_signature
from metadata_groups import sample_groups, relation_document, preview_groups, validate_relation_document

from operation_geometry import (shape_buffer_preview, shape_bounds, shape_collection, shape_geometries,
                                shape_preview, shape_vertex_count)
from operations import catalog, execute_steps, final_split_field, load_custom_operations, normalize_steps
from project_manifest import (PROJECT_VERSION, acquisition_source_pins, apply_source_identity, back_up_legacy_manifest,
                              bundled_pin, migrate_manifest, pin_import_source, require_bundled_pin, restore_manifest)
from record_schema import validate_namespace, validate_plugin_record
from session_paths import directory_name, named_directory, rename_directory, replace_paths, require_idle
from session_sources import (file_columns, has_region, load_source_records, normalize_record,
                             region_geometry, region_parameters)
from source_catalog import apply_declared_fields, catalog as source_catalog, merge_field_catalog, source_of
from workspace import CSV_FIELDS, export_records as export_workspace_records, read_json, record_time, summary as workspace_summary, write_json


SESSION_VERSION = PROJECT_VERSION
DEFAULT_CRAWLING_DISTANCE_METERS = 463.0
MIN_CRAWLING_DISTANCE_METERS = 10.0
MAX_CRAWLING_DISTANCE_METERS = 5000.0
TERMINAL_STATES = ("completed", "cancelled", "failed", "interrupted")
EXPORT_FIELDS = CSV_FIELDS
MANIFEST_FIELDS = ["provider", "source_id", "captured_at", "image_type", "sequence_id", "metadata_path", "schemaVersion",
                   "panoid", "status", "stage", "failure_stage", "failure_category", "lat", "lon", "year", "month", "heading",
                   "width", "height", "zoom", "filename", "depthMapStatus", "depthMapPath", "depthMapWidth", "depthMapHeight",
                   "depthMapError", "error"]
PART_RESERVED_NAMES = {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$",
                       *(f"COM{number}" for number in "123456789¹²³"), *(f"LPT{number}" for number in "123456789¹²³")}
PREVIEW_POINT_LIMIT = 2000
SHAPE_MAX_FILE_BYTES = 100 * 1024 * 1024
SHAPE_MAX_FEATURES = 200000
SHAPE_MAX_VERTICES = 2000000
SHAPE_ZIP_MAX_ENTRIES = 32
SHAPE_ZIP_MAX_BYTES = 300 * 1024 * 1024
SHAPE_ZIP_SUFFIXES = (".shp", ".shx", ".dbf", ".prj", ".cpg")
SHAPE_SUFFIXES = (".geojson", ".json", ".shp", ".zip")


def summary(records):
    value = workspace_summary(records)
    value["missingDates"] = sum(row.get("year") is None for row in records)
    return value


def export_records(directory, records, emit=None, *, replay_records=None):
    stage_started = time.monotonic()

    def report_progress(stage, count, total):
        nonlocal stage_started
        if not count:
            stage_started = time.monotonic()
        elapsed = time.monotonic() - stage_started
        eta = max(1, math.ceil(elapsed * (total - count) / count)) if total and 0 < count < total and elapsed >= 0.5 else None
        emit(stage=stage, completed=count, total=total, images=count, etaSeconds=eta)

    state = export_workspace_records(directory, records, report_progress if emit else None, replay_records=replay_records)
    statistics = read_json(directory / "statistics.json")
    statistics.update(state["summary"])
    write_json(directory / "statistics.json", statistics)
    return state["summary"]


def now():
    return datetime.now(timezone.utc).isoformat()


def display_name(value, default):
    value = str(value or "").strip() or default
    if len(value) > 120 or any(ord(character) < 32 for character in value):
        raise ValueError("名称最多允许 120 个字符，不能包含控制字符")
    return value


def read_manifest(root):
    manifest = migrate_manifest(read_json(root / "session.json"))
    for batch in manifest["batches"]:
        validate_namespace(batch["provider"])
        for source in [batch.get("source", {}), *(entry.get("source", {}) for entry in batch.get("collectionHistory", []))]:
            if source.get("kind") == "area" and has_region(source):
                source.update(region_parameters(source))
    return manifest


def save_manifest(root, manifest):
    back_up_legacy_manifest(root)
    migrate_manifest(manifest)
    manifest["updatedAt"] = now()
    write_json(root / "session.json", manifest)


def digest(value):
    checksum = hashlib.sha256()
    encoder = json.JSONEncoder(ensure_ascii=False, sort_keys=True, allow_nan=False)
    for chunk in encoder.iterencode(value):
        checksum.update(chunk.encode("utf-8"))
    return checksum.hexdigest()


def crawling_distance(value):
    """校验 Street View 采集的搜索间隔。"""
    if value in (None, ""):
        return DEFAULT_CRAWLING_DISTANCE_METERS
    try:
        distance = float(value)
    except (TypeError, ValueError):
        raise ValueError("搜索间隔必须是数值") from None
    if not math.isfinite(distance) or not MIN_CRAWLING_DISTANCE_METERS <= distance <= MAX_CRAWLING_DISTANCE_METERS:
        raise ValueError(
            f"搜索间隔需要位于 {MIN_CRAWLING_DISTANCE_METERS:g} 至 {MAX_CRAWLING_DISTANCE_METERS:g} 米之间"
        )
    return distance


def source_parameters(request):
    return {"kind": "area", **region_parameters(request),
            "workers": int(request.get("workers", 4)), "timeoutSecs": int(request.get("timeoutSecs", 30)),
            "retries": int(request.get("retries", 3)),
            "crawlingDistanceMeters": crawling_distance(request.get("crawlingDistanceMeters")),
            "outdoorOnly": bool(request.get("outdoorOnly", True)),
            "includeHistory": bool(request.get("includeHistory", True)),
            **google_collection_parameters(request)}


def validate_region_service_capabilities(version, request):
    if request.get("collectionMode") is not None and "gsv-collection-modes-v1" not in version.get("features", []):
        raise ValueError("当前控制服务不支持 GSV 采集模式，请升级控制服务")
    if request.get("collectionMode") is not None:
        planner_version = request.get("collectionPlannerVersion")
        if planner_version not in ("gsv-collection-units-v1", "gsv-collection-units-v2"):
            raise ValueError("采集请求必须显式提供 collectionPlannerVersion（gsv-collection-units-v1 或 v2）")
        if planner_version != "gsv-collection-units-v1" and "gsv-query-unit-boundary-v1" not in version.get("features", []):
            raise ValueError("当前控制服务不支持宽容边界采集，请升级控制服务")
    geometry = request.get("regionGeometry")
    if geometry is None:
        return
    metadata = version.get("areaMetadata", {})
    schema = metadata.get("regionGeometrySchemaVersion", 0)
    if isinstance(schema, bool) or not isinstance(schema, int) or schema < 2:
        raise ValueError("当前控制服务不支持完整区域几何，请升级至支持 regionGeometrySchemaVersion 2 的版本")
    geometry_types = metadata.get("regionGeometryTypes", [])
    if not isinstance(geometry_types, list) or geometry.get("type") not in geometry_types:
        raise ValueError("当前控制服务不支持所选区域几何类型，请升级控制服务")


def ensure_region_service_support(service_url, request, version=None):
    if version is None:
        version = service_request(service_url, "GET", "/version")
    if "area-journal-recovery-v1" not in version.get("features", []):
        raise ValueError("控制服务需要支持 area-journal-recovery-v1，请升级控制服务")
    validate_region_service_capabilities(version, request)


def initialize_session(root, name=None):
    """创建项目目录和空的批次清单。"""
    root.mkdir(parents=True, exist_ok=True)
    for folder in ("raw", "processed", "downloads", "source"):
        (root / folder).mkdir(exist_ok=True)
    manifest = {"version": SESSION_VERSION, "id": uuid.uuid4().hex,
                "name": display_name(name or root.name, root.name),
                "createdAt": now(), "status": "created", "batches": [], "activeBatchId": None,
                "rawRevision": None, "rawRevisions": [], "revisions": [], "downloads": []}
    save_manifest(root, manifest)
    write_json(root / "project.pano", {"version": 2, "kind": "pano-project", "name": manifest["name"],
                                       "createdAt": manifest["createdAt"]})
    return root


def create_session(request):
    parent = Path(request["parentDir"]).expanduser().resolve()
    parent.mkdir(parents=True, exist_ok=True)
    name = directory_name(display_name(request.get("name"), f"项目-{datetime.now().strftime('%Y%m%d-%H%M%S')}"))
    preferred = parent / name
    if preferred.is_dir() and not any(preferred.iterdir()):
        root = preferred
    else:
        root = named_directory(parent, name)
    return initialize_session(root, name=root.name)


def open_session(request):
    """打开现有项目，或者将空文件夹初始化为项目。"""
    root = Path(request["workspaceDir"]).expanduser().resolve()
    if not root.exists():
        raise ValueError(f"项目文件夹不存在：{root}")
    if not root.is_dir():
        raise ValueError(f"项目路径不是文件夹：{root}")
    if (root / "session.json").is_file():
        return root
    ignored = {".DS_Store", "Thumbs.db", "project.pano"}
    leftovers = [
        item for item in root.iterdir()
        if item.name not in ignored and not item.name.startswith("._")
    ]
    if leftovers:
        raise ValueError(
            "该文件夹不是 PanoOne 项目（缺少 session.json）。"
            "请选择空文件夹，或选择包含 session.json 的项目文件夹。"
        )
    return initialize_session(root, name=root.name)


def find_batch(manifest, batch_id):
    batch = next((item for item in manifest["batches"] if item["id"] == batch_id), None)
    if batch is None:
        raise ValueError("session 中没有所选元信息批次")
    return batch


def batch_source_directory(root, batch):
    directory = (root / batch["directory"]).resolve()
    if not directory.is_relative_to((root / "source").resolve()):
        raise ValueError("采集目录超出 session 范围")
    return directory


def create_batch(root, manifest, request, source):
    provider = validate_namespace(request["provider"])
    apply_source_identity(manifest, provider, source)
    batch_id = uuid.uuid4().hex
    batch = {"id": batch_id, "name": display_name(request.get("batchName"),
             f"{'GSV' if provider == 'google' else source_catalog(provider)['label']} 元信息 {len(manifest['batches']) + 1:03d}"),
             "provider": provider, "source": source, "directory": f"source/{batch_id}",
             "createdAt": now(), "status": "created", "rawRevision": None, "summary": summary([])}
    batch_source_directory(root, batch).mkdir()
    manifest["batches"].append(batch)
    manifest["activeBatchId"] = batch_id
    save_manifest(root, manifest)
    return batch


def revision_entry(manifest, revision):
    if revision in (None, "raw"):
        revision = manifest["rawRevision"]
    for key in ("rawRevisions", "revisions"):
        entry = next((item for item in manifest[key] if item["id"] == revision), None)
        if entry is not None:
            batch = find_batch(manifest, entry["batchId"])
            if entry["provider"] != batch["provider"]:
                raise ValueError("元信息版本来源与批次来源不一致")
            apply_declared_fields(batch["provider"], batch["source"].get("declaredFields", []),
                                  batch["source"].get("geometryType"))
            return entry
    raise ValueError("session 中没有所选元信息结果")


def batch_relations(root, batch, records):
    directory = batch_source_directory(root, batch)
    candidates = [directory / "google-result.json"]
    if batch["source"].get("jobId"):
        candidates.append(directory / "google" / f"area-metadata-{batch['source']['jobId']}.json")
    samples = []
    history = []
    for path in candidates:
        if path.is_file():
            samples.extend(sample_groups(read_json(path)))
            break
    if batch["source"]["kind"] == "import":
        for item in batch["source"].get("inputs", []):
            path = Path(item["path"])
            if path.is_file() and path.suffix.lower() in (".json", ".geojson"):
                if item.get("sha256") and hashlib.sha256(path.read_bytes()).hexdigest() != item["sha256"]:
                    raise ValueError(f"导入来源文件内容与保存的 SHA256 不一致：{path.name}")
                if path.name == "group-relations.json":
                    imported = validate_relation_document(read_json(path))
                    samples.extend(imported["sampleResults"])
                    history.extend(imported["historyGroups"])
                    continue
                samples.extend(sample_groups(read_json(path)))
    result = relation_document(records, samples)
    for group in history:
        if group not in result["historyGroups"]:
            result["historyGroups"].append(group)
    return validate_relation_document(result)


def publish_raw(root, manifest, batch, original, state, relations=None, emit=None):
    def original_records():
        return read_records(original) if isinstance(original, Path) else iter(original)

    def normalized_records():
        return (normalize_record(item, batch["provider"]) for item in original_records())

    relations = relations if relations is not None else batch_relations(root, batch, normalized_records())
    checksum = hashlib.sha256(b'{"records": [')
    encoder = json.JSONEncoder(ensure_ascii=False, sort_keys=True, allow_nan=False)
    for index, item in enumerate(original_records()):
        if index:
            checksum.update(b", ")
        for chunk in encoder.iterencode(item, _one_shot=True):
            checksum.update(chunk.encode("utf-8"))
    checksum.update(b'], "relations": ')
    for chunk in encoder.iterencode(relations, _one_shot=True):
        checksum.update(chunk.encode("utf-8"))
    checksum.update(b"}")
    content_hash = checksum.hexdigest()
    manifest["status"] = batch["status"] = state
    batch["updatedAt"] = now()
    previous = next((item for item in manifest["rawRevisions"] if item["id"] == batch["rawRevision"]), None)
    if batch.get("rawHash") == content_hash and previous is not None and previous["state"] == state:
        save_manifest(root, manifest)
        return
    revision = uuid.uuid4().hex
    directory = named_directory(root / "raw", f"原始元信息 {len(manifest['rawRevisions']) + 1:03d}")
    # Imports already hold the source rows in memory. Replay them lazily for
    # the index and spatial exports instead of parsing images.json twice.
    replay = normalized_records if isinstance(original, list) else None
    statistics = export_records(directory, normalized_records(), emit, replay_records=replay)
    if emit:
        emit(stage="finalizing_metadata", images=statistics["count"], etaSeconds=None)
    write_json(directory / "original.json", original_records())
    write_json(directory / "group-relations.json", relations)
    entry = {"id": revision, "name": directory.name, "directory": directory.relative_to(root).as_posix(),
             "batchId": batch["id"], "provider": batch["provider"], "createdAt": now(),
             "state": state, "sha256": content_hash, "summary": statistics,
             "groupRelations": (directory / "group-relations.json").relative_to(root).as_posix()}
    manifest["rawRevisions"].append(entry)
    batch.update(rawRevision=revision, rawHash=content_hash, summary=entry["summary"])
    manifest["rawRevision"] = revision
    save_manifest(root, manifest)


def needs_partial_sync(manifest):
    return any(batch["source"]["kind"] == "area"
               and (batch["status"] != "completed" or not batch.get("rawRevision"))
               for batch in manifest["batches"])


def published_batch_matches(root, manifest, batch, state):
    previous = next((item for item in manifest["rawRevisions"] if item["id"] == batch.get("rawRevision")), None)
    return (previous is not None and previous["state"] == state
            and (root / previous["directory"] / "images.json").is_file())


def google_sync_revision(directory, batch):
    source = batch["source"]
    revision = {"jobId": source["jobId"], "executionId": source.get("executionId")}
    for key, candidate in (("result", directory / "google-result.json"),
                           ("localResult", directory / "google" / f"area-metadata-{source['jobId']}.json")):
        if candidate.is_file():
            revision[key] = source_signature(candidate)
    state_path = directory / "google-journal-state.json"
    if state_path.is_file():
        state = read_json(state_path)
        committed = state.get("committedBytes")
        if state.get("jobId") != source["jobId"] or type(committed) is not int or committed < 0:
            raise ValueError("本地 journal 进度与当前采集任务不一致")
        journal = directory / "google-journal.ndjson"
        status = source_signature(journal) if journal.is_file() else None
        if (status["size"] if status else 0) < committed:
            raise ValueError("本地 journal 缺少已经确认的记录")
        revision.update(committedBytes=committed, journal=status)
    elif not any(key in revision for key in ("result", "localResult")) and (directory / "partial.json").is_file():
        revision["partial"] = source_signature(directory / "partial.json")
    return revision


def synchronize_batch(root, manifest, batch, emit=None):
    directory = batch_source_directory(root, batch)
    partial = directory / "partial.json"
    state = "interrupted" if batch["status"] == "fetching" else batch["status"]
    google_revision = None
    if batch["provider"] == "mapillary" and batch["source"]["kind"] == "area":
        caches = [path for path in (directory / "mapillary" / ".discovery").glob("*") if path.is_dir()]
        if len(caches) > 1:
            raise ValueError("采集批次包含多个区域缓存，请检查项目来源")
        if caches:
            cache_signature = source_signature(caches[0])
            store = CollectionCheckpointStore(caches[0] / "checkpoints.sqlite")
            try:
                revision = store.revision()
                if (batch["source"].get("checkpointRevision") == revision
                        and batch["source"].get("checkpointDirectorySignature") == cache_signature
                        and published_batch_matches(root, manifest, batch, state)):
                    return
                paths = sorted(caches[0].glob("sequence-*.json"))
                if emit:
                    emit(stage="restoring_metadata", completed=0, total=len(paths), images=store.record_count)
                for index, path in enumerate(paths):
                    store.import_cache(path)
                    if emit and (index + 1) % 100 == 0:
                        emit(stage="restoring_metadata", completed=index + 1, total=len(paths), images=store.record_count)
                revision = store.revision()
                if (batch["source"].get("checkpointRevision") == revision
                        and published_batch_matches(root, manifest, batch, state)):
                    batch["source"]["checkpointDirectorySignature"] = source_signature(caches[0])
                    save_manifest(root, manifest)
                    return
                if store.record_count:
                    if emit:
                        emit(stage="saving_metadata", completed=0, total=store.record_count, images=store.record_count)
                    store.export_records(partial, (lambda count: emit(stage="saving_metadata", completed=count,
                        total=store.record_count, images=store.record_count)) if emit else None)
            finally:
                store.connection.close()
    if batch["provider"] == "google" and batch["source"].get("jobId"):
        google_revision = google_sync_revision(directory, batch)
        if (batch["source"].get("publishedSourceRevision") == google_revision
                and published_batch_matches(root, manifest, batch, state)):
            return
        journal_ready = "committedBytes" in google_revision
        journal_modified = (google_revision.get("journal") or {}).get("modified", 0)
        candidates = [(key, candidate) for key, candidate in (
            ("result", directory / "google-result.json"),
            ("localResult", directory / "google" / f"area-metadata-{batch['source']['jobId']}.json"))
            if key in google_revision and google_revision[key]["modified"] >= journal_modified]
        candidates.sort(key=lambda item: google_revision[item[0]]["modified"], reverse=True)
        final_result = None
        for key, candidate in candidates:
            result = read_json(candidate)
            if key == "result":
                if result.get("jobId") != batch["source"]["jobId"]:
                    raise ValueError("保存的 Google 结果与当前采集任务不一致")
                if result.get("executionId") != batch["source"].get("executionId"):
                    continue
            elif (result.get("jobId", batch["source"]["jobId"]) != batch["source"]["jobId"]
                    or result.get("executionId", batch["source"].get("executionId")) != batch["source"].get("executionId")):
                continue
            if result.get("state") not in TERMINAL_STATES or not isinstance(result.get("successResults"), list):
                raise ValueError("保存的 Google 结果缺少有效的终态或元信息数组")
            snapshot = batch["source"].get("snapshot") or {}
            if (snapshot.get("executionId") == batch["source"].get("executionId")
                    and len(result["successResults"]) < (snapshot.get("progress") or {}).get("uniquePanoIds", 0)):
                raise ValueError("保存的 Google 结果数量少于任务已经确认的元信息数量")
            final_result = result
            break
        if final_result is not None:
            batch["status"] = final_result["state"]
            write_json(partial, final_result["successResults"])
        elif journal_ready:
            write_json(partial, GoogleJournalCache(directory, batch["source"]["jobId"]).records())
    if partial.exists():
        state = "interrupted" if batch["status"] == "fetching" else batch["status"]
        original = partial if batch["provider"] == "mapillary" else read_json(partial)
        publish_raw(root, manifest, batch, original, state, emit=emit)
        if batch["provider"] == "mapillary" and batch["source"]["kind"] == "area" and caches:
            batch["source"]["checkpointRevision"] = revision
            batch["source"]["checkpointDirectorySignature"] = source_signature(caches[0])
            save_manifest(root, manifest)
        elif google_revision is not None:
            batch["source"]["publishedSourceRevision"] = google_revision
            save_manifest(root, manifest)
    elif batch["status"] == "fetching":
        manifest["status"] = batch["status"] = "interrupted"
        batch["updatedAt"] = now()
        save_manifest(root, manifest)


def synchronize_partial(root, manifest, emit=None):
    for batch in manifest["batches"]:
        if batch["source"]["kind"] == "area" and (batch["status"] != "completed" or not batch.get("rawRevision")):
            synchronize_batch(root, manifest, batch, emit)


def result_directory(root, manifest, revision):
    if revision in (None, "raw"):
        revision = manifest["rawRevision"]
    for category, key in (("raw", "rawRevisions"), ("processed", "revisions")):
        entry = next((entry for entry in manifest[key] if entry["id"] == revision), None)
        if entry is not None:
            directory = (root / entry.get("directory", f"{category}/{revision}")).resolve()
            if not directory.is_relative_to((root / category).resolve()):
                raise ValueError("元信息目录超出 session 范围")
            return directory, revision, category
    raise ValueError("session 中没有所选元信息结果")


def inspect_session(root, revision="raw", page=1, batch_id=None, *, acquisition_input_only=False):
    manifest = read_manifest(root)
    batch = find_batch(manifest, batch_id) if batch_id else None
    if batch is not None and revision in (None, "", "raw"):
        revision = batch["rawRevision"] or ""
    has_revision = bool(revision and (revision != "raw" or manifest["rawRevision"]))
    directory, resolved, category = result_directory(root, manifest, revision) if has_revision else (None, None, None)
    entry = revision_entry(manifest, resolved) if has_revision else None
    selected_entry = entry
    if batch is not None and entry is not None and entry["batchId"] != batch["id"]:
        raise ValueError("所选元信息版本不属于当前批次")
    batch = find_batch(manifest, entry["batchId"]) if entry else batch
    if acquisition_input_only:
        summaries = {}
        downloads = []
        fields = ("id", "provider", "revision", "mode", "engine", "state", "outputDir")
        for download in manifest["downloads"]:
            if download.get("revision") != resolved or download.get("mode") != "local":
                continue
            if download.get("outputDir"):
                download["outputDir"] = str(root / download["outputDir"])
                if download.get("jobId") and download.get("engine") != "acquisition":
                    refresh_download_summary(download, summaries)
            downloads.append({key: download[key] for key in fields if key in download})
        return {"workspaceDir": str(root), "manifest": {"id": manifest["id"], "downloads": downloads},
                "revision": resolved or "", "provider": batch["provider"] if batch else None,
                "source": public_config(batch["source"]) if batch else None,
                "sourcePins": acquisition_source_pins(manifest, batch["source"]) if batch else None,
                "files": {"json": str(directory / "images.json")} if has_revision else {}}
    page = int(page)
    if page < 1:
        raise ValueError("页码必须为正整数")
    declared = batch["source"].get("declaredFields", []) if batch else []
    row_fields = [*EXPORT_FIELDS, "date", *(field["key"] for field in declared)]
    preview = inspect_records(directory, page, row_fields, collect_fields, record_time) if has_revision else {
        "summary": summary([]), "fields": [], "rows": [], "points": [], "pointCount": 0, "page": page, "pageSize": 100}
    if batch:
        apply_declared_fields(batch["provider"], declared, batch["source"].get("geometryType"))
        preview["fields"] = merge_field_catalog(preview["fields"], declared)
    download_summaries = {}
    for entry in manifest["downloads"]:
        for key in ("inputPath", "outputDir", "imageDir", "manifestPath", "configPath", "metadataDir", "metadataFile"):
            if entry.get(key):
                entry[key] = str(root / entry[key])
        if entry.get("configPath"):
            entry["config"] = read_json(Path(entry["configPath"]))
        if entry.get("mode") == "local" and entry.get("jobId") and entry.get("outputDir"):
            refresh_download_summary(entry, download_summaries)
    return {"workspaceDir": str(root), "manifest": manifest, "revision": resolved or "",
            "provider": batch["provider"] if batch else None, "batchId": batch["id"] if batch else None,
            "source": public_config(batch["source"]) if batch else None,
            "inputRevision": resolved, **preview,
            "recipe": normalize_steps(read_json(directory / "recipe.json")) if category == "processed" else [],
            "report": read_json(directory / "report.json") if category == "processed" else [],
            "operations": catalog(batch["provider"]) if batch else [],
            **{key: (selected_entry or {}).get(key, [] if key in ("operationModules", "extensions") else None)
               for key in ("operationModules", "extensions", "extensionsDir", "extensionPython")},
            **(preview_groups(read_json(directory / "groups.json")) if has_revision and (directory / "groups.json").is_file() else {}),
            "files": {key: str(directory / filename) for key, filename in
                      {"json": "images.json", "csv": "points.csv", "geojson": "points.geojson", "ids": "ids.txt",
                       "sequences": "sequences.txt", "statistics": "statistics.json",
                       **({"groups": "groups.json"} if has_revision and (directory / "groups.json").is_file() else {}),
                       **({"groupRelations": "group-relations.json"} if has_revision and (directory / "group-relations.json").is_file() else {})}.items()} if has_revision else {}}


def mapillary_auto_acquisition_ready(path, bounds):
    if not isinstance(bounds, list) or len(bounds) != 2 or not all(type(value) is int and 0 <= value <= 0xFFFFFFFF for value in bounds):
        raise ValueError("Mapillary 自动规格需要有效的缩放尺寸")
    resize_width, resize_height = bounds
    signature = source_signature(path)
    count = 0
    for record in read_records(path):
        largest = None
        # The Worker validates every supplied URL before selecting an image variant.
        for variant in ("256", "1024", "2048", "original"):
            link = record.get(f"thumb_{variant}_url")
            if link is None or link == "":
                continue
            if not isinstance(link, str) or any(character.isspace() or character == "\\" for character in link):
                return False
            try:
                url = urlparse(link)
                if (url.scheme != "https" or not (url.hostname or "").endswith(".fbcdn.net")
                        or url.port not in (None, 443) or url.username is not None or url.password is not None or "#" in link):
                    return False
            except ValueError:
                return False
            largest = variant
        if largest is None:
            return False
        if resize_width and resize_height:
            width, height = record.get("width"), record.get("height")
            if not all(type(value) is int and 0 < value <= 0xFFFFFFFF for value in (width, height)):
                return False
            if largest != "original":
                available_width = min(width, int(largest))
                available_height = math.ceil(height * available_width / width)
                scale = min(1, resize_width / width, resize_height / height)
                target_width = max(1, math.floor(width * scale + 0.5))
                target_height = max(1, math.floor(height * scale + 0.5))
                if available_width < target_width or available_height < target_height:
                    return False
        count += 1
    return count > 0 and source_signature(path) == signature


def refresh_download_summary(entry, summaries):
    path = Path(entry["outputDir"]) / ".panoon" / "downloads.sqlite"
    if path not in summaries:
        summaries[path] = {}
        if path.is_file():
            connection = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)
            connection.row_factory = sqlite3.Row
            try:
                connection.execute("BEGIN")
                if connection.execute("PRAGMA user_version").fetchone()[0] != 1:
                    raise ValueError("下载索引版本不受支持")
                rows = connection.execute("""SELECT job_id,state,total,pending,inflight,success,exists_count,
                    failed,no_metadata,no_streetview,bytes_written,updated_at_millis FROM jobs""")
                summaries[path] = {row["job_id"]: dict(row) for row in rows}
            finally:
                connection.close()
    row = summaries[path].get(entry["jobId"])
    if row is None:
        return
    state = row["state"]
    if entry.get("state") == "interrupted" and entry.get("updatedAt"):
        updated = datetime.fromisoformat(entry["updatedAt"].replace("Z", "+00:00"))
        if updated.utcoffset() is None:
            raise ValueError("下载记录更新时间缺少时区")
        if updated.timestamp() * 1000 > row["updated_at_millis"]:
            state = "interrupted"
    completed = row["success"] + row["exists_count"] + row["failed"] + row["no_metadata"] + row["no_streetview"]
    snapshot = dict(entry.get("snapshot") or {})
    snapshot.update(id=row["job_id"], state=state, total=row["total"], completed=completed,
                    queued=row["pending"], inFlightWorkers=row["inflight"], success=row["success"], exists=row["exists_count"],
                    failed=row["failed"], noStreetview=row["no_streetview"], noMetadata=row["no_metadata"],
                    bytesWritten=row["bytes_written"], restoredCompleted=row["success"] + row["exists_count"], runCompleted=0, runSuccess=0,
                    stage="done" if state in ("completed", "completed_with_errors") else snapshot.get("stage", "tiles"))
    entry["snapshot"] = snapshot
    entry["state"] = state


def service_request(service_url, method, path, payload=None, timeout=30):
    from runtime_network import request
    response = request(method, service_url + path, endpoint="area-controller", propagate=True, json=payload, timeout=timeout, proxies={"http": "", "https": ""})
    response.raise_for_status()
    return response.json()


def google_job_path(source):
    if source.get("jobId"):
        return "/v1/area/jobs/" + quote(source["jobId"], safe="")
    if source.get("collectionRequestId"):
        return "/v1/area/jobs/by-request/" + quote(source["collectionRequestId"], safe="")
    raise ValueError("Google 采集操作缺少任务标识")


def google_result_path(path, snapshot):
    execution_id = quote(snapshot["executionId"], safe="")
    revision = snapshot.get("terminalRevision", snapshot["revision"])
    return f"{path}/result?executionId={execution_id}&revision={revision}"


def google_operation_event(source, emit):
    emit(areaJob={key: source[key] for key in ("serviceUrl", "collectionRequestId", "jobId", "executionId", "expectedExecutionId") if source.get(key)})


def stop_google_collection(root, manifest, batch, emit):
    source = batch["source"]
    if not source.get("jobId") and not source.get("collectionRequestId"):
        return
    source["cancelRequestedAt"] = now()
    save_manifest(root, manifest)
    google_operation_event(source, emit)
    path = google_job_path(source)
    emit(state="cancelling", stage="cancelling", jobId=source.get("jobId"), executionId=source.get("executionId"))
    snapshot = service_request(source["serviceUrl"], "POST", path + "/cancel",
                               {key: source[key] for key in ("executionId", "expectedExecutionId") if source.get(key)}, timeout=5)
    if not snapshot.get("jobId"):
        if snapshot.get("state") not in TERMINAL_STATES:
            raise ValueError("控制服务的取消响应缺少采集任务标识")
        source["snapshot"] = snapshot
        save_manifest(root, manifest)
        return
    directory = batch_source_directory(root, batch)
    cache = GoogleJournalCache(directory, snapshot["jobId"])
    deadline = time.monotonic() + 30
    saved_bytes = 0
    checked_bytes = 0
    while True:
        journal_state = cache.check_state(snapshot)
        journal_progress = (snapshot.get("result") or {}).get("journalCheckProgress") or {}
        checked = journal_progress.get("checkedBytes", 0)
        written_bytes = (snapshot.get("finalization") or {}).get("writtenBytes", 0)
        if written_bytes > saved_bytes or checked > checked_bytes:
            deadline = time.monotonic() + 30
        saved_bytes = max(saved_bytes, written_bytes)
        checked_bytes = max(checked_bytes, checked)
        emit(state="cancelling", stage="checking_journal" if journal_state == "checking" else "cancelling",
             jobId=snapshot["jobId"], executionId=snapshot["executionId"], journalCheckProgress=journal_progress,
             images=(snapshot.get("progress") or {}).get("uniquePanoIds", 0))
        if snapshot["state"] == "stop_failed":
            raise RuntimeError("旧采集任务尚未确认停止，请检查控制服务的进程状态")
        if snapshot["state"] in TERMINAL_STATES and journal_state == "ready":
            break
        if time.monotonic() >= deadline:
            raise TimeoutError("等待旧采集任务停止、检查或保存连续 30 秒没有进展，取消请求已经保存")
        time.sleep(0.25)
        snapshot = service_request(source["serviceUrl"], "GET", path, timeout=5)
    source["snapshot"] = snapshot
    source["executionId"] = snapshot.get("executionId", source.get("executionId"))
    if snapshot.get("jobId") and snapshot.get("revision") is not None:
        source["jobId"] = snapshot["jobId"]
        result = download_google_result(source["serviceUrl"], google_result_path(google_job_path(source), snapshot), directory, snapshot)
        publish_raw(root, manifest, batch, result["successResults"], snapshot["state"])
    save_manifest(root, manifest)


def fetch_google(root, manifest, batch, request, emit):
    source = batch["source"]
    directory = batch_source_directory(root, batch)
    service_url = str(source.get("serviceUrl") or request.get("serviceUrl", "")).rstrip("/")
    parsed = urlparse(service_url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError("Google 元信息爬取需要有效的控制服务地址")
    source["serviceUrl"] = service_url
    def emit_recovery(**event):
        emit(**event, images=(source.get("snapshot", {}).get("progress") or {}).get("uniquePanoIds", 0))
    transport = CollectionRecovery(source.setdefault("transportRecovery", {}), lambda: save_manifest(root, manifest), emit_recovery)
    def controller_request(method, path, payload=None):
        result = transport.run(lambda: service_request(service_url, method, path, payload))
        source["controllerLastResponseAtMillis"] = int(time.time() * 1000)
        transport.progress()
        return result
    if source.get("jobId"):
        ensure_region_service_support(service_url, source, controller_request("GET", "/version"))
        path = "/v1/area/jobs/" + quote(source["jobId"], safe="")
        google_operation_event(source, emit)
        snapshot = controller_request("GET", path)
        if snapshot["state"] == "stop_failed" and request.get("resume"):
            snapshot = controller_request("POST", path + "/check-exit", {"executionId": snapshot["executionId"]})
        if snapshot["state"] == "stop_failed":
            raise RuntimeError("采集任务尚未确认停止，不能继续执行")
        if snapshot["state"] in ("cancelled", "failed", "interrupted") and request.get("resume"):
            source["expectedExecutionId"] = snapshot["executionId"]
            source["executionId"] = str(uuid.uuid4())
            save_manifest(root, manifest)
            google_operation_event(source, emit)
            snapshot = controller_request("POST", path + "/resume", {
                "executionId": source["executionId"], "expectedExecutionId": source["expectedExecutionId"],
            })
            source.pop("expectedExecutionId", None)
    else:
        if not has_region(source) and not has_region(request):
            raise ValueError("Google 元信息爬取需要区域坐标")
        source.update(region_parameters(source if has_region(source) else request))
        source["crawlingDistanceMeters"] = crawling_distance(
            source.get("crawlingDistanceMeters", request.get("crawlingDistanceMeters"))
        )
        source["outdoorOnly"] = source.get("outdoorOnly", request.get("outdoorOnly", True))
        source["includeHistory"] = source.get("includeHistory", request.get("includeHistory", False))
        source["kind"] = "area"
        # 默认回到旧版 Street View Download 360 兼容网格（限流原因见 area_policy）；
        # 显式传入的 strategy/searchMode/legacyCompatibility 仍然生效。
        payload = google_area_payload(request, source, source, directory / "google")
        ensure_region_service_support(service_url, payload)
        source.setdefault("collectionRequestId", request.get("collectionRequestId") or str(uuid.uuid4()))
        source.setdefault("collectionRequestCreatedAtMillis", request.get("collectionRequestCreatedAtMillis") or int(time.time() * 1000))
        payload["collectionRequestId"] = source["collectionRequestId"]
        payload["collectionRequestCreatedAtMillis"] = source["collectionRequestCreatedAtMillis"]
        save_manifest(root, manifest)
        google_operation_event(source, emit)
        snapshot = controller_request("POST", "/v1/area/jobs", payload)
        source["jobId"] = snapshot["jobId"]
        path = "/v1/area/jobs/" + quote(source["jobId"], safe="")
        save_manifest(root, manifest)
    source["executionId"] = snapshot["executionId"]
    google_operation_event(source, emit)
    cache = GoogleJournalCache(directory, source["jobId"])
    while True:
        progress = snapshot.get("progress", {})
        source["snapshot"] = snapshot
        save_manifest(root, manifest)
        count = progress.get("uniquePanoIds", 0)
        checked = progress.get("checkedLocations", 0)
        if snapshot.get("executionId") != source["executionId"]:
            raise RuntimeError("采集任务执行标识发生变化，当前操作已经停止读取该任务")
        if snapshot["state"] == "stop_failed":
            raise RuntimeError("采集任务的执行进程尚未确认退出，控制服务已经暂停后续调度")
        journal_state = cache.check_state(snapshot)
        if journal_state == "ready":
            transport.run(lambda: cache.sync(service_url, path, snapshot))
            transport.progress()
        preview = (snapshot.get("result") or {}).get("previewLocations") or progress.get("previewLocations") or []
        points = []
        for item in preview:
            location = item.get("location") if isinstance(item, dict) else None
            if not isinstance(location, dict):
                continue
            latitude, longitude = location.get("lat"), location.get("lng")
            if isinstance(latitude, (int, float)) and isinstance(longitude, (int, float)):
                points.append([latitude, longitude])
        eta_millis = progress.get("estimatedRemainingMillis")
        emit(state=snapshot["state"], stage="checking_journal" if journal_state == "checking" else snapshot.get("stage", "metadata"),
             jobId=snapshot["jobId"], executionId=snapshot["executionId"], revision=snapshot["revision"],
             journalCheckProgress=(snapshot.get("result") or {}).get("journalCheckProgress"),
             queue=snapshot.get("queue"), planning=snapshot.get("planning"), scheduler=snapshot.get("scheduler"),
             probeDensity=(snapshot.get("coverage") or {}).get("probeDensity"),
             controllerLastResponseAtMillis=source["controllerLastResponseAtMillis"],
             lastProgressAtMillis=(snapshot.get("recovery") or {}).get("lastProgressAtMillis"),
             recentErrors=snapshot.get("recentErrors", []), errorCount=progress.get("errorCount", 0),
             completed=progress.get("checkedLocations", 0),
             total=progress.get("totalLocations", 0), images=count, points=points, recovery=snapshot.get("recovery"),
             etaSeconds=round(eta_millis / 1000, 1) if isinstance(eta_millis, (int, float)) else None,
             rate=progress.get("requestsPerSecond"))
        if journal_state == "checking":
            time.sleep(1)
            snapshot = controller_request("GET", path)
            continue
        if snapshot["state"] in TERMINAL_STATES:
            result = transport.run(lambda: download_google_result(service_url, google_result_path(path, snapshot), directory, snapshot))
            transport.progress()
            if snapshot["state"] in ("failed", "interrupted"):
                diagnostic_path = directory / "google-error.json"
                write_json(diagnostic_path, {"jobId": source["jobId"], "state": snapshot["state"],
                    "stage": snapshot.get("stage"), "terminationReason": result.get("terminationReason"),
                    "fatalError": snapshot.get("fatalError", False), "progress": progress,
                    "recovery": snapshot.get("recovery"), "scheduler": snapshot.get("scheduler"),
                    "recentErrors": snapshot.get("recentErrors", []), "errorResults": result.get("errorResults", [])})
                reasons = list(dict.fromkeys([
                    *snapshot.get("recentErrors", []),
                    *(item["message"] for item in result.get("errorResults", []) if item.get("message")),
                ]))
                recovery = snapshot.get("recovery") or {}
                stop_reason = result.get("terminationReason") or (snapshot.get("scheduler") or {}).get("stopReason") or "未提供"
                raise RuntimeError(
                    f"Google 元信息采集失败：jobId={source['jobId']}，stage={snapshot.get('stage', '未提供')}，"
                    f"停止原因={stop_reason}，已检查位置={checked}/{progress.get('totalLocations', 0)}，"
                    f"已采集全景={count}，失败位置={progress.get('errorCount', 0)}，"
                    f"连续恢复失败次数={recovery.get('consecutiveFailures', 0)}；"
                    + "; ".join(reasons or ["控制服务未提供请求错误信息"]) + f"；诊断文件={diagnostic_path}"
                )
            return result["successResults"], snapshot["state"]
        time.sleep(1)
        snapshot = controller_request("GET", path)


def fetch_session(root, manifest, request, fetch_manager, emit):
    batch = find_batch(manifest, request["batchId"]) if request.get("batchId") else None
    provider = batch["provider"] if batch else request.get("provider")
    if provider not in ("google", "mapillary"):
        raise ValueError("此来源需要插件采集执行引擎")
    plugin_id = batch["source"].get("plugin") if batch else None
    if plugin_id:
        require_bundled_pin(manifest, plugin_id)
    has_request_region = has_region(request)
    if batch is None:
        if not has_request_region:
            raise ValueError("新采集批次需要区域坐标")
        if request.get("rangeSourceBatchId"):
            origin = find_batch(manifest, request["rangeSourceBatchId"])
            if not has_region(origin["source"]):
                raise ValueError("所选批次没有保存范围")
        batch = create_batch(root, manifest, request, source_parameters(request))
        if request.get("rangeSourceBatchId"):
            batch["source"]["rangeSourceBatchId"] = origin["id"]
    if batch["source"]["kind"] != "area":
        raise ValueError("请选择区域采集批次")
    if request.get("provider", batch["provider"]) != batch["provider"]:
        raise ValueError("采集来源与批次来源不一致")
    source = batch["source"]
    if request.get("restart"):
        if batch["summary"]["count"] and not request.get("replace"):
            raise ValueError("批次已有元信息结果，不能重新开始爬取")
        if not has_request_region:
            raise ValueError("重新采集批次需要区域坐标")
        if batch["provider"] == "google":
            stop_google_collection(root, manifest, batch, emit)
        batch.setdefault("collectionHistory", []).append({"directory": batch["directory"], "source": dict(source),
                                                         "status": batch["status"], "rawRevision": batch.get("rawRevision")})
        parameters = source_parameters(request)
        directory = named_directory(root / "source", batch["id"])
        directory.mkdir()
        batch["directory"] = directory.relative_to(root).as_posix()
        source = batch["source"] = {
            **parameters,
            **{key: source[key] for key in ("rangeSourceBatchId", "serviceUrl") if key in source},
        }
        manifest["status"] = batch["status"] = "created"
    if batch["provider"] == "google":
        source.update(google_collection_parameters(request, source))
        if source.get("collectionMode"):
            source["crawlingDistanceMeters"] = source["samplingIntervalMeters"]
    source.setdefault("proxyUrl", request.get("proxyUrl"))
    directory = batch_source_directory(root, batch)
    if has_request_region:
        region = region_geometry(request)
        if has_region(source):
            if not region.equals(region_geometry(source)):
                raise ValueError("已有批次的采集范围不能修改，请创建新的批次")
        else:
            source.update(region_parameters(request))
    if not source.get("startedAt"):
        for key in ("workers", "timeoutSecs", "retries", "crawlingDistanceMeters", "outdoorOnly", "includeHistory"):
            if key in request:
                source[key] = request[key]
        source["crawlingDistanceMeters"] = crawling_distance(source.get("crawlingDistanceMeters"))
        source["startedAt"] = now()
        source["proxyUrl"] = request.get("proxyUrl")
    manifest["activeBatchId"] = batch["id"]
    manifest["status"] = batch["status"] = "fetching"
    save_manifest(root, manifest)
    completed = False
    try:
        if batch["provider"] == "google":
            original, state = fetch_google(root, manifest, batch, request, emit)
        else:
            fetch_request = dict(source, outputDir=str(directory), accessToken=request.get("accessToken"), autoRecover=True)
            manager = fetch_manager(fetch_request)
            def emit_recovery(**event):
                emit(**event, images=manager.checkpoints.record_count, completed=manager.completed_count,
                     total=len(manager.sequences or ()), etaSeconds=None)
            recovery = CollectionRecovery(source.setdefault("recovery", {}), lambda: save_manifest(root, manifest), emit_recovery)
            manager.on_progress = recovery.progress
            original = Path(recovery.run(manager.run))
            state = "completed"
        source["finishedAt"] = now()
        if source.get("recovery"):
            source["recovery"].update(status=state, nextRetryAtMillis=None)
        publish_raw(root, manifest, batch, original, state, emit=emit)
        completed = True
    finally:
        if not completed:
            manifest["status"] = batch["status"] = "failed"
            synchronize_batch(root, manifest, batch)
            save_manifest(root, manifest)
    return batch


def import_session(root, manifest, request, emit):
    provider = validate_namespace(request["provider"])
    paths = request.get("inputPaths", [])
    if not isinstance(paths, list) or not paths:
        raise ValueError("请选择元信息文件或文件夹")
    inputs = []
    column_map = request.get("columnMap")
    for path in paths:
        source = Path(path).expanduser().resolve()
        if source == root or root in source.parents:
            raise ValueError("导入文件必须位于 session 目录之外")
        if source.is_dir() and (source / "images.json").is_file():
            inputs.append(source / "images.json")
        else:
            inputs.extend(sorted(item for item in source.iterdir() if item.suffix.lower() in (".json", ".jsonl", ".geojson", ".csv")
                                 and item.name not in ("group-relations.json", "groups.json")) if source.is_dir() else [source])
    if not inputs:
        raise ValueError("输入目录没有 JSON、JSONL、GeoJSON 或 CSV 元信息文件")
    original = []
    dependencies = []
    for index, path in enumerate(inputs):
        original.extend(load_source_records(path, column_map, plugin_records=request.get("pluginRecords") is True))
        dependencies.append({"path": str(path), "sha256": hashlib.sha256(path.read_bytes()).hexdigest()})
        relations_path = path.parent / "group-relations.json"
        if path.name == "images.json" and relations_path.is_file():
            validate_relation_document(read_json(relations_path))
            dependency = {"path": str(relations_path), "sha256": hashlib.sha256(relations_path.read_bytes()).hexdigest()}
            if dependency not in dependencies:
                dependencies.append(dependency)
        emit(stage="import", completed=index + 1, total=len(inputs), images=len(original), etaSeconds=None)
    if request.get("expectedInputHash") and dependencies[0]["sha256"] != request["expectedInputHash"]:
        raise ValueError("元信息文件已更改，请重新扫描")
    source = {"kind": "import", "inputs": dependencies, "columnMap": column_map or {}, "finishedAt": now()}
    if request.get("pluginRecords") is True:
        if "regionGeometry" in request:
            source = {"kind": "area", **region_parameters(request), "finishedAt": now(),
                      "discoverySettings": request.get("discoverySettings", {})}
            if request.get("discoveryCompleteness") in ("complete", "partial", "truncated"):
                source["discoveryCompleteness"] = request["discoveryCompleteness"]
            if request.get("rangeSourceBatchId"):
                origin = find_batch(manifest, request["rangeSourceBatchId"])
                if not has_region(origin["source"]):
                    raise ValueError("所选批次没有保存范围")
                source["rangeSourceBatchId"] = origin["id"]
        if isinstance(request.get("sourcePlugin"), dict):
            pin_import_source(manifest, provider, source, request["sourcePlugin"])
        accepted = []
        rejected = Counter()
        for item in original:
            try:
                normalized = normalize_record(item, provider)
            except (TypeError, ValueError, OverflowError, OSError):
                rejected["invalid_record"] += 1
                continue
            try:
                validate_plugin_record(normalized, source_of(provider))
            except ValueError:
                rejected["record_schema"] += 1
                continue
            accepted.append(item)
        source["rejectedRecords"] = dict(sorted(rejected.items()))
        original = accepted
    else:
        for item in original:
            normalize_record(item, provider)
    if source["kind"] == "area" and request.get("batchId"):
        batch = find_batch(manifest, request["batchId"])
        if batch["provider"] != provider or batch["source"]["kind"] != "area":
            raise ValueError("采集批次与当前数据源不匹配")
        if batch["source"].get("plugin") and batch["source"]["plugin"] != source.get("plugin"):
            raise ValueError("采集批次与当前插件不匹配")
        if batch["source"].get("rangeSourceBatchId"):
            source["rangeSourceBatchId"] = batch["source"]["rangeSourceBatchId"]
        batch.setdefault("collectionHistory", []).append({"directory": batch["directory"], "source": batch["source"],
                                                         "status": batch["status"], "rawRevision": batch["rawRevision"]})
        batch["source"] = source
        manifest["activeBatchId"] = batch["id"]
        manifest["rawRevision"] = batch["rawRevision"]
    else:
        batch = create_batch(root, manifest, request, source)
    publish_raw(root, manifest, batch, original, "completed", emit=emit)
    return batch


def part_filename(name, used):
    sanitized = "".join("_" if ord(character) < 32 or character in '<>:"/\\|?*' else character for character in name)
    sanitized = (sanitized.strip().rstrip(". ") or "part")[:80]
    if sanitized.split(".", 1)[0].rstrip().upper() in PART_RESERVED_NAMES:
        sanitized = "_" + sanitized
    candidate, number = sanitized, 2
    while candidate.casefold() in used:
        suffix = f"-{number}"
        candidate = sanitized[:80 - len(suffix)] + suffix
        number += 1
    used.add(candidate.casefold())
    return candidate + ".json"


def write_parts(directory, records, field):
    groups = {}
    for row in records:
        name = row.get(field)
        if not isinstance(name, str) or not name.strip():
            raise ValueError(f"切分操作需要为全部记录标注有效的 {field} 组键")
        groups.setdefault(name, []).append(row)
    directory.mkdir()
    used, index = {"index"}, {}
    for name in sorted(groups):
        filename = part_filename(name, used)
        write_json(directory / filename, groups[name])
        index[name] = {"path": filename, "count": len(groups[name])}
    write_json(directory / "index.json", {"field": field, "recordCount": len(records),
                                          "groupCount": len(index), "groups": index})
    return {"groupCount": len(index), "recordCount": len(records)}


def processing_input(root, manifest, request):
    revision = request.get("revision", "raw")
    if request.get("batchId") and revision == "raw":
        revision = find_batch(manifest, request["batchId"])["rawRevision"]
    directory, input_revision, category = result_directory(root, manifest, revision)
    input_entry = revision_entry(manifest, input_revision)
    records = read_json(directory / "images.json")
    entry, current, visited = input_entry, directory, set()
    while not (current / "group-relations.json").is_file() and entry.get("inputRevision"):
        if entry["id"] in visited:
            raise ValueError("元信息版本关联存在循环")
        visited.add(entry["id"])
        current, parent_revision, _ = result_directory(root, manifest, entry["inputRevision"])
        entry = revision_entry(manifest, parent_revision)
    if (current / "group-relations.json").is_file():
        context_data = read_json(current / "group-relations.json")
    else:
        batch = dict(find_batch(manifest, input_entry["batchId"]))
        history = next((item for item in batch.get("collectionHistory", []) if item.get("rawRevision") == entry["id"]), None)
        if history:
            batch.update(directory=history["directory"], source=history["source"])
        context_data = batch_relations(root, batch, read_json(current / "images.json"))
    context_data = validate_relation_document(context_data)
    return {"directory": directory, "input_revision": input_revision, "category": category,
            "input_entry": input_entry, "records": records, "context_data": context_data}


def process_session(root, manifest, request, emit, module_dependencies):
    if needs_partial_sync(manifest):
        synchronize_partial(root, manifest)
    processing = processing_input(root, manifest, request)
    input_revision, category = processing["input_revision"], processing["category"]
    input_entry, records = processing["input_entry"], processing["records"]
    steps = normalize_steps(request.get("steps"))
    if not isinstance(steps, list):
        raise ValueError("处理步骤必须使用数组")
    total_steps = max(1, len(steps))
    emit(stage="process", phase="start", completed=0, total=total_steps, images=len(records))
    artifacts = {}
    records, reports, dependencies = execute_steps(records, steps, input_entry["provider"], emit, processing["context_data"], artifacts)
    dependencies = module_dependencies + request.get("_extensionDependencies", []) + dependencies
    emit(stage="process", phase="export", step="export", completed=total_steps,
         total=total_steps, images=len(records))
    revision = uuid.uuid4().hex
    output = named_directory(root / "processed", display_name(request.get("name"), f"处理结果 {len(manifest['revisions']) + 1:03d}"))
    records.sort(key=lambda row: row["id"])
    export_records(output, records)
    write_json(output / "recipe.json", steps)
    write_json(output / "report.json", reports)
    pin = bundled_pin("panoone.ops-core") if any(report["operationSource"]["kind"] == "builtin" for report in reports) else None
    if pin:
        manifest["plugins"].setdefault("panoone.ops-core", pin)
        dependencies = [*dependencies, {"plugin": "panoone.ops-core", **pin}]
    write_json(output / "dependencies.json", dependencies)
    write_json(output / "group-relations.json", processing["context_data"])
    if artifacts.get("groups"):
        write_json(output / "groups.json", artifacts["groups"])
    entry = {"id": revision, "name": output.name, "directory": output.relative_to(root).as_posix(),
             "batchId": input_entry["batchId"], "provider": input_entry["provider"],
             "createdAt": now(), "inputRevision": input_revision, "inputKind": category, "summary": summary(records),
             "unsupportedCount": sum(item.get("unsupportedCount", 0) for item in reports),
             "groupRelations": (output / "group-relations.json").relative_to(root).as_posix(),
             **{key: request.get(key, [] if key in ("operationModules", "extensions") else None)
                for key in ("operationModules", "extensions", "extensionsDir", "extensionPython")}}
    if artifacts.get("groups"):
        entry.update(groups=(output / "groups.json").relative_to(root).as_posix(),
                     groupSummary=artifacts["groups"]["steps"][-1]["summary"])
    entry["operationModules"] = request.get("_requestedOperationModules", request.get("operationModules", []))
    split_field = final_split_field(steps)
    if split_field and records:
        relative = entry["directory"]
        entry["parts"] = {"field": split_field, "directory": f"{relative}/parts",
                          "index": f"{relative}/parts/index.json",
                          **write_parts(output / "parts", records, split_field)}
    manifest["revisions"].append(entry)
    save_manifest(root, manifest)
    emit(stage="process", phase="done", step="done", completed=total_steps,
         total=total_steps, images=len(records))
    return revision


def preview_session(root, manifest, request, emit):
    """复用 execute_steps 计算命中数与命中点采样；不写文件、不改 manifest、不建 revision。"""
    started = time.monotonic()
    processing = processing_input(root, manifest, request)
    input_entry, records = processing["input_entry"], processing["records"]
    steps = normalize_steps(request.get("steps"))
    if not isinstance(steps, list):
        raise ValueError("处理步骤必须使用数组")
    if not steps:
        raise ValueError("预览需要至少一个处理步骤")
    artifacts = {}
    records, reports, _ = execute_steps(records, steps, input_entry["provider"], emit, processing["context_data"], artifacts)
    points = [[row["latitude"], row["longitude"]] for row in records
              if row.get("latitude") is not None and row.get("longitude") is not None]
    stride = max(1, math.ceil(len(points) / PREVIEW_POINT_LIMIT))
    buffer_geometry = None
    if steps[-1].get("name") == "filter_by_shape" and isinstance(steps[-1].get("shape_path"), str):
        buffer_geometry = shape_buffer_preview(steps[-1]["shape_path"], steps[-1].get("buffer", 0))
    return {"after": len(records), "report": reports, "hitPoints": points[::stride],
            "bufferGeometry": buffer_geometry, "elapsedMs": round((time.monotonic() - started) * 1000),
            **preview_groups(artifacts.get("groups", {}))}


def shapefile_geometries(path):
    try:
        reader = shapefile.Reader(str(path))
    except shapefile.ShapefileException as error:
        raise ValueError(f"无法读取 shapefile：{error}") from error
    try:
        features = [{"type": "Feature", "properties": {}, "geometry": item.__geo_interface__} for item in reader.shapes()]
    finally:
        reader.close()
    return shape_geometries({"type": "FeatureCollection", "features": features})


def zip_shapefile(path, directory):
    try:
        archive = zipfile.ZipFile(path)
    except zipfile.BadZipFile as error:
        raise ValueError(f"ZIP 文件无法读取：{error}") from error
    with archive:
        entries = archive.infolist()
        if len(entries) > SHAPE_ZIP_MAX_ENTRIES:
            raise ValueError(f"ZIP 条目超过 {SHAPE_ZIP_MAX_ENTRIES} 个上限")
        total, shape_names = 0, []
        for info in entries:
            if info.is_dir():
                continue
            name = info.filename.replace("\\", "/")
            if PurePosixPath(name).is_absolute() or ".." in PurePosixPath(name).parts or re.match(r"^[A-Za-z]:", name):
                raise ValueError(f"ZIP 包含不安全的路径：{info.filename}")
            suffix = PurePosixPath(name).suffix.lower()
            if suffix not in SHAPE_ZIP_SUFFIXES:
                raise ValueError(f"ZIP 包含不支持的文件：{info.filename}")
            if info.file_size > SHAPE_MAX_FILE_BYTES:
                raise ValueError(f"ZIP 内文件超过 {SHAPE_MAX_FILE_BYTES // (1024 * 1024)} MB 上限：{info.filename}")
            total += info.file_size
            if total > SHAPE_ZIP_MAX_BYTES:
                raise ValueError(f"ZIP 解压总量超过 {SHAPE_ZIP_MAX_BYTES // (1024 * 1024)} MB 上限")
            if suffix == ".shp":
                shape_names.append(name)
        if len(shape_names) != 1:
            raise ValueError("ZIP 需要包含一个 .shp 文件")
        extracted = 0
        for info in entries:
            if info.is_dir():
                continue
            archive.extract(info, directory)
            extracted += (Path(directory) / info.filename.replace("\\", "/")).stat().st_size
            if extracted > SHAPE_ZIP_MAX_BYTES:
                raise ValueError(f"ZIP 解压总量超过 {SHAPE_ZIP_MAX_BYTES // (1024 * 1024)} MB 上限")
        return Path(directory) / shape_names[0]


def read_shape_geometries(path):
    suffix = path.suffix.lower()
    if suffix not in SHAPE_SUFFIXES:
        raise ValueError("形状文件需要使用 .geojson、.json、.shp 或 .zip")
    if not path.is_file():
        raise ValueError(f"形状文件不存在：{path}")
    if path.stat().st_size > SHAPE_MAX_FILE_BYTES:
        raise ValueError(f"形状文件超过 {SHAPE_MAX_FILE_BYTES // (1024 * 1024)} MB 上限")
    if suffix in (".geojson", ".json"):
        try:
            value = json.loads(path.read_text(encoding="utf-8-sig"))
        except json.JSONDecodeError as error:
            raise ValueError(f"形状 GeoJSON 无法解析：{error}") from error
        return shape_geometries(value)
    if suffix == ".shp":
        return shapefile_geometries(path)
    directory = tempfile.mkdtemp(prefix="panoon-shape-")
    try:
        return shapefile_geometries(zip_shapefile(path, directory))
    finally:
        shutil.rmtree(directory, ignore_errors=True)


def load_shape_session(root, manifest, request):
    """加载 Shapefile、ZIP 或 GeoJSON，落盘全精度规范化 GeoJSON 并返回简化预览。"""
    path = Path(request.get("path", "")).expanduser().resolve()
    geometries = read_shape_geometries(path)
    if len(geometries) > SHAPE_MAX_FEATURES:
        raise ValueError(f"形状要素超过 {SHAPE_MAX_FEATURES} 个上限")
    vertices = sum(shape_vertex_count(geometry) for geometry in geometries)
    if vertices > SHAPE_MAX_VERTICES:
        raise ValueError(f"形状顶点超过 {SHAPE_MAX_VERTICES} 个上限")
    content = (json.dumps(shape_collection(geometries), ensure_ascii=False, allow_nan=False, indent=2) + "\n").encode("utf-8")
    sha = hashlib.sha256(content).hexdigest()
    directory = root / "source" / "shapes"
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / f"{sha}.geojson"
    if not target.is_file() or target.read_bytes() != content:
        target.write_bytes(content)
    return {"shapePath": str(target), "sha256": sha, "bbox": shape_bounds(geometries),
            "featureCount": len(geometries), "vertexCount": vertices, "geometry": shape_preview(geometries)}


def public_config(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if key.lower() == "proxyurl" and item:
                parsed = urlparse(item)
                if parsed.username or parsed.password:
                    raise ValueError("代理地址不能包含凭据")
        return {key: public_config(item) for key, item in value.items()
                if not any(word in key.lower() for word in ("token", "password", "secret", "credential", "apikey", "api_key"))}
    if isinstance(value, list):
        return [public_config(item) for item in value]
    return value


def prepare_download_metadata(root, manifest, entry, records):
    if entry["provider"] != "mapillary":
        return
    path = (root / entry["inputPath"]).parent / "input.json"
    seen = set()
    for row in records:
        image_id = str(row["id"])
        if not image_id.isascii() or not image_id.isdigit():
            raise ValueError(f"无效的 Mapillary 影像 ID：{image_id}")
        if image_id in seen:
            raise ValueError(f"下载元信息包含重复的 Mapillary 影像 ID：{image_id}")
        seen.add(image_id)
    write_json(path, records)
    entry["inputPath"] = entry["metadataFile"] = path.relative_to(root).as_posix()
    entry.pop("metadataDir", None)


def prepare_download(root, manifest, request):
    if request.get("downloadId"):
        entry = next((item for item in manifest["downloads"] if item["id"] == request["downloadId"]), None)
        if entry is None:
            raise ValueError("session 中没有此下载任务")
        if entry["provider"] == "mapillary" and not entry.get("metadataFile"):
            directory, _, _ = result_directory(root, manifest, entry["revision"])
            prepare_download_metadata(root, manifest, entry, read_json(directory / "images.json"))
            save_manifest(root, manifest)
        return {**entry, **{key: str(root / entry[key]) for key in ("inputPath", "outputDir", "imageDir", "metadataFile") if entry.get(key)}}
    if needs_partial_sync(manifest):
        synchronize_partial(root, manifest)
    directory, revision, category = result_directory(root, manifest, request.get("revision", "raw"))
    input_entry = revision_entry(manifest, revision)
    provider = input_entry["provider"]
    source = find_batch(manifest, input_entry["batchId"])["source"]
    plugin_id = source.get("plugin")
    mode = request.get("mode", request.get("executionMode", "local"))
    uses_acquisition = mode == "local" and request.get("engine") == "acquisition"
    if uses_acquisition and source.get("sha256"):
        acquisition_source_pins(manifest, source)
    elif plugin_id and provider in ("google", "mapillary"):
        require_bundled_pin(manifest, plugin_id)
    records = read_json(directory / "images.json")
    if not records:
        raise ValueError("所选元信息结果为空，无法创建下载任务")
    if any(row.get("provider") != provider for row in records):
        raise ValueError("下载输入必须来自当前元信息批次的单一数据来源")
    config = request.get("config", {})
    if not isinstance(config, dict):
        raise ValueError("下载配置必须为对象")
    if config.get("provider", provider) != provider:
        raise ValueError("下载配置来源与元信息批次来源不一致")
    if mode not in ("local", "distributed"):
        raise ValueError("下载方式必须为 local 或 distributed")
    if provider not in ("google", "mapillary") and not uses_acquisition:
        raise ValueError("此来源需要插件采集执行引擎")
    acquisition_execution = request.get("acquisitionExecution", "local")
    if uses_acquisition and acquisition_execution not in ("local", "p4"):
        raise ValueError("采集执行方式必须为 local 或 p4")
    download_id = uuid.uuid4().hex
    output = named_directory(root / "downloads", display_name(request.get("name"), f"影像下载 {len(manifest['downloads']) + 1:03d}"))
    output.mkdir()
    ids = list(dict.fromkeys(row["id"] for row in records))
    is_mapillary = provider == "mapillary"
    input_path = output / ("input.json" if is_mapillary else "input.txt")
    if not is_mapillary:
        input_path.write_text("".join(value + "\n" for value in ids), encoding="utf-8")
    artifact_dir = output / "images"
    artifact_dir.mkdir()
    stored_config = public_config(dict(config, provider=provider, inputPath=input_path.name,
                                      outputDir="." if is_mapillary else "images"))
    if is_mapillary:
        stored_config["mapillary"] = dict(stored_config.get("mapillary", {}), metadataFile="input.json", imageSubdir="images/mapillary")
        stored_config["mapillary"].pop("metadataDir", None)
    write_json(output / "config.json", stored_config)
    relative = output.relative_to(root).as_posix()
    entry = {"id": download_id, "name": output.name, "directory": relative,
             "provider": provider, "batchId": input_entry["batchId"], "revision": revision, "inputKind": category, "createdAt": now(),
             "mode": mode, "state": "queued" if request.get("queue") is True else "prepared",
             "count": len(ids), "inputPath": f"{relative}/{input_path.name}",
             "outputDir": relative if is_mapillary else f"{relative}/images", "configPath": f"{relative}/config.json"}
    if uses_acquisition:
        entry["engine"] = "acquisition"
        entry["acquisitionExecution"] = acquisition_execution
    if is_mapillary:
        entry.update(imageDir=f"{relative}/images", imageSubdir="images/mapillary")
    prepare_download_metadata(root, manifest, entry, records)
    if request.get("serverUrl", request.get("serviceUrl")):
        entry["serverUrl"] = request.get("serverUrl", request.get("serviceUrl"))
    manifest["downloads"].append(entry)
    save_manifest(root, manifest)
    return {**entry, **{key: str(root / entry[key]) for key in ("inputPath", "outputDir", "imageDir", "metadataFile") if entry.get(key)}}


def record_download(root, manifest, request):
    entry = next((item for item in manifest["downloads"] if item["id"] == request.get("downloadId")), None)
    if entry is None:
        raise ValueError("session 中没有此下载任务")
    job_ids = list(entry.get("jobIds", []))
    for job_id in (entry.get("jobId"), request.get("jobId")):
        if job_id and job_id not in job_ids:
            job_ids.append(job_id)
    if job_ids:
        entry["jobIds"] = job_ids
    for key in ("jobId", "state", "mode", "serverUrl", "snapshot"):
        if key in request:
            entry[key] = public_config(request[key])
    entry["mode"] = request.get("executionMode", entry["mode"])
    # A record the legacy engine started becomes a local Kernel acquisition
    # when it resumes there (M5).
    if "engine" in request:
        execution = request.get("acquisitionExecution", entry.get("acquisitionExecution", "local"))
        if request["engine"] != "acquisition" or entry["mode"] != "local" or execution not in ("local", "p4"):
            raise ValueError("采集记录必须在本机以 local 或 p4 方式执行")
        entry.update(engine="acquisition", acquisitionExecution=execution)
    if request.get("serviceUrl"):
        entry["serverUrl"] = request["serviceUrl"]
    if entry["mode"] == "distributed" and entry["state"] in ("completed", "completed_with_errors", "cancelled", "failed"):
        result = service_request(entry["serverUrl"].rstrip("/"), "GET", "/v1/distributed/jobs/" + quote(entry["jobId"], safe="") + "/result")
        output = root / entry["outputDir"]
        path = output / "download_manifest.csv"
        previous = []
        if path.exists():
            with path.open(encoding="utf-8-sig", newline="") as stream:
                previous = list(csv.DictReader(stream))
        merged = {}
        for row in previous + result["records"]:
            if not isinstance(row, dict) or (row.get("provider") or entry["provider"]) != entry["provider"]:
                raise ValueError("分布式下载清单包含其他来源的记录")
            source_id = str(row.get("source_id") or row.get("panoid") or "").strip()
            if not source_id:
                raise ValueError("分布式下载清单缺少影像 ID")
            merged[source_id] = dict(row, provider=entry["provider"], source_id=source_id, panoid=row.get("panoid") or source_id)
        records = list(merged.values())
        temporary = path.with_suffix(".csv.part")
        with temporary.open("w", encoding="utf-8-sig", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=MANIFEST_FIELDS, extrasaction="ignore")
            writer.writeheader()
            writer.writerows(records)
        temporary.replace(path)
        failed = [row["source_id"] for row in records if row.get("status") not in ("success", "exists")]
        (output / "failed_panoids.txt").write_text("".join(value + "\n" for value in failed), encoding="utf-8")
        write_json(output / "download_run_summary.json", {"provider": entry["provider"], "jobId": entry["jobId"],
                   "jobIds": entry["jobIds"], "state": result["state"], "count": len(records), "total": entry["count"],
                   "success": sum(row.get("status") == "success" for row in records),
                   "exists": sum(row.get("status") == "exists" for row in records),
                   "cancelled": sum(row.get("status") == "cancelled" for row in records),
                   "failed": len(failed), "finishedAt": now()})
        entry["manifestPath"] = str(path.relative_to(root)).replace("\\", "/")
    elif entry["mode"] == "local":
        path = root / entry["outputDir"] / "download_manifest.csv"
        if path.exists():
            entry["manifestPath"] = str(path.relative_to(root)).replace("\\", "/")
    entry["updatedAt"] = now()
    save_manifest(root, manifest)
    write_json((root / entry["inputPath"]).parent / "task.json", entry)


@contextmanager
def session_lock(root, session_id, timeout=0):
    directory = root.parent / ".panoon-locks"
    directory.mkdir(exist_ok=True)
    lock = FileLock(str(directory / f"{session_id}.lock"), timeout=timeout)
    try:
        lock.acquire()
    except Timeout:
        raise ValueError("项目正被另一个任务占用，请稍后重试") from None
    try:
        yield
    finally:
        lock.release()


def run_session(request, fetch_manager, emit):
    action = request["action"]
    rename_action = action in ("session_rename", "result_rename")
    if action == "operations":
        load_custom_operations(request.get("operationModules", []))
        emit(workspace={"operations": catalog(request.get("source", request.get("provider")))})
        return
    if action == "session_create" or action == "session_import" and not request.get("workspaceDir"):
        root = create_session(request)
    elif action == "session_open":
        root = open_session(request)
    else:
        root = Path(request["workspaceDir"]).expanduser().resolve()
    revision = request.get("revision", "raw")
    batch_id = request.get("batchId")
    acquisition_input_only = action == "session_inspect" and request.get("acquisitionInputOnly") is True
    download = None
    renamed_paths = None
    if action == "session_scan_download_folder":
        from folder_downloads import scan_folder
        emit(workspace=scan_folder(root, read_manifest(root), request["folder"]))
        return
    session_id = read_manifest(root)["id"]
    # Acquisition inspection and desktop history writes can overlap at launch.
    timeout = 3 if action in ("session_inspect", "session_record_download") else 0
    with session_lock(root, session_id, timeout=timeout):
        manifest = read_manifest(root)
        if action == "session_restore_manifest":
            require_idle(manifest)
            restored, archived = restore_manifest(root, manifest, request.get("version"))
            emit(workspace={"workspaceDir": str(root), "restoredFrom": str(restored),
                            "archivedManifest": str(archived) if archived else None})
            return
        if not rename_action and not acquisition_input_only and "operationModules" not in request and manifest.get("rawRevision"):
            saved = revision_entry(manifest, revision)
            request = dict(request)
            for key in ("operationModules", "extensions", "extensionsDir", "extensionPython"):
                if key not in request and saved.get(key) is not None:
                    request[key] = saved[key]
        module_dependencies = [] if rename_action or acquisition_input_only else load_custom_operations(request.get("operationModules", []))
        if action == "session_create":
            pass
        elif action in ("session_open", "session_inspect"):
            if needs_partial_sync(manifest):
                synchronize_partial(root, manifest, emit)
            if action == "session_open" and back_up_legacy_manifest(root):
                save_manifest(root, manifest)
            if revision == "raw" and not batch_id and manifest["activeBatchId"]:
                active_batch = find_batch(manifest, manifest["activeBatchId"])
                if active_batch["status"] in ("failed", "interrupted", "fetching"):
                    batch_id = active_batch["id"]
        elif action == "session_fetch":
            batch = fetch_session(root, manifest, request, fetch_manager, emit)
            batch_id, revision = batch["id"], batch["rawRevision"] or ""
        elif action == "session_import":
            batch = import_session(root, manifest, request, emit)
            batch_id, revision = batch["id"], batch["rawRevision"]
        elif action == "session_process":
            revision = process_session(root, manifest, request, emit, module_dependencies)
        elif action == "session_preview":
            emit(workspace=preview_session(root, manifest, request, emit))
            return
        elif action == "session_shape_load":
            emit(workspace=load_shape_session(root, manifest, request))
            return
        elif action == "session_file_columns":
            emit(workspace=file_columns(request.get("path", "")))
            return
        elif action == "session_rename":
            require_idle(manifest)
            target = named_directory(root.parent, display_name(request.get("name"), manifest["name"]), root)
            renamed_paths = (root, target)
            root, manifest = rename_directory(root, manifest, root, target)
            manifest["name"] = root.name
            save_manifest(root, manifest)
        elif action == "result_rename":
            entry = next((item for item in manifest["revisions"] if item["id"] == revision), None)
            if entry is None:
                raise ValueError("请选择一个处理结果")
            require_idle(manifest)
            previous, _, _ = result_directory(root, manifest, revision)
            target = named_directory(previous.parent, display_name(request.get("name"), entry["name"]), previous)
            renamed_paths = (previous, target)
            root, manifest = rename_directory(root, manifest, previous, target)
            entry = next(item for item in manifest["revisions"] if item["id"] == revision)
            entry.update(name=target.name, directory=target.relative_to(root).as_posix())
            save_manifest(root, manifest)
        elif action == "session_queue_download_file":
            from folder_downloads import queue_file
            queue_file(root, manifest, request, emit)
            revision = request.get("revision") or "raw"
        elif action == "session_prepare_download":
            download = prepare_download(root, manifest, request)
        elif action == "session_record_download":
            record_download(root, manifest, request)
        else:
            raise ValueError(f"未知 session 操作：{action}")
        workspace = inspect_session(root, revision, request.get("page", 1), batch_id,
                                    acquisition_input_only=acquisition_input_only)
        bounds = request.get("mapillaryAcquisitionBounds")
        if action == "session_inspect" and bounds is not None:
            images = workspace["files"].get("json")
            workspace["mapillaryAcquisitionReady"] = (workspace["provider"] == "mapillary" and bool(images)
                                                      and mapillary_auto_acquisition_ready(Path(images), bounds))
        if rename_action and workspace.get("provider"):
            from flow_files import configured_catalog

            keys = ("operationModules", "extensions", "extensionsDir", "extensionPython")
            previous, target = renamed_paths
            settings = replace_paths({key: request[key] for key in keys if key in request},
                                     [(str(previous), str(target)), (previous.as_posix(), target.as_posix())])
            workspace.update(settings)
            workspace["operations"] = configured_catalog({key: workspace[key] for key in ("provider", *keys)})
        if download is not None:
            workspace["download"] = download
        emit(workspace=workspace)
