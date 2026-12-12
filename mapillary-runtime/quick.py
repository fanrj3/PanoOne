import csv
import json
import shutil
import tempfile
import time
import uuid
from pathlib import Path
from urllib.parse import quote, urlparse

from area_policy import google_area_payload, google_collection_parameters
from operations import execute_steps, normalize_steps
from session_sources import load_source_records, normalize_record, provider_name, region_parameters
from sessions import ensure_region_service_support, google_operation_event, google_result_path, service_request
from workspace import CSV_FIELDS, read_json, summary as workspace_summary, write_json
from google_storage import GoogleJournalCache, download_google_result

TERMINAL_STATES = ("completed", "completed_with_errors", "cancelled", "failed", "interrupted")


def record_identifier(row):
    for key in ("source_id", "id", "panoId", "panoid", "pano_id"):
        value = row.get(key)
        if value not in (None, ""):
            return str(value).strip()
    return ""


def write_records(path, records, output_format=None):
    target = Path(path).expanduser().resolve()
    if target.is_dir():
        raise ValueError("输出路径需要是文件名")
    target.parent.mkdir(parents=True, exist_ok=True)
    kind = (output_format or target.suffix.lstrip(".") or "json").lower()
    if kind == "json":
        write_json(target, records)
    elif kind == "jsonl":
        text = "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in records)
        target.write_text(text, encoding="utf-8")
    elif kind == "csv":
        rows = []
        for row in records:
            mapped = dict(row)
            if not mapped.get("source_id"):
                identifier = record_identifier(row)
                if identifier:
                    mapped["source_id"] = identifier
            rows.append(mapped)
        with target.open("w", encoding="utf-8-sig", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=CSV_FIELDS, extrasaction="ignore")
            writer.writeheader()
            writer.writerows(rows)
    elif kind == "txt":
        identifiers = [identifier for identifier in (record_identifier(row) for row in records) if identifier]
        target.write_text("\n".join(identifiers) + ("\n" if identifiers else ""), encoding="utf-8")
    elif kind in ("geojson", "geo.json"):
        features = []
        for row in records:
            longitude, latitude = row.get("longitude"), row.get("latitude")
            if longitude is None or latitude is None:
                continue
            features.append({
                "type": "Feature",
                "properties": {key: value for key, value in row.items() if key not in ("longitude", "latitude")},
                "geometry": {"type": "Point", "coordinates": [longitude, latitude]},
            })
        write_json(target, {"type": "FeatureCollection", "features": features})
    else:
        raise ValueError(f"不支持的输出格式：{kind}")
    return target


def load_quick_records(request):
    provider = request.get("provider")
    column_map = request.get("columnMap")
    source = request.get("records")
    if isinstance(source, list):
        records = [item for item in source if isinstance(item, dict)]
    else:
        paths = request.get("inputPaths")
        if not isinstance(paths, list) or not paths:
            raise ValueError("请选择输入文件")
        records = []
        for path in paths:
            records.extend(load_source_records(path, column_map))
    if provider:
        provider = provider_name(provider)
        records = [normalize_record(item, provider) for item in records]
    return records


def run_quick_fetch(request, emit, fetch_manager):
    provider = provider_name(request.get("provider"))
    output = request.get("outputPath")
    if not isinstance(output, str) or not output.strip():
        raise ValueError("请指定输出文件路径")
    region = region_parameters(request)
    if provider == "google":
        service_url = str(request.get("serviceUrl") or "").rstrip("/")
        parsed = urlparse(service_url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError("Google 元信息爬取需要有效的控制服务地址")
        collection_request_id = str(uuid.UUID(request.get("collectionRequestId") or str(uuid.uuid4())))
        collection_root = Path(request.get("collectionOutputDir") or Path(output).parent / ".panoon-collections" / Path(output).name / "google").expanduser().resolve()
        scratch = (collection_root / collection_request_id).resolve()
        if scratch.parent != collection_root:
            raise ValueError("采集任务目录必须位于指定结果目录中")
        scratch.mkdir(parents=True, exist_ok=True)
        source = {"serviceUrl": service_url, "collectionRequestId": collection_request_id, **region,
                  "crawlingDistanceMeters": float(request.get("crawlingDistanceMeters") or 463),
                  "outdoorOnly": bool(request.get("outdoorOnly", True)),
                  "includeHistory": bool(request.get("includeHistory", False)), "proxyUrl": request.get("proxyUrl"),
                  **google_collection_parameters(request)}
        payload = google_area_payload(request, source, region, scratch)
        ensure_region_service_support(service_url, payload)
        payload["collectionRequestId"] = collection_request_id
        payload["collectionRequestCreatedAtMillis"] = request.get("collectionRequestCreatedAtMillis") or int(time.time() * 1000)
        write_json(scratch / "collection.json", source)
        google_operation_event(source, emit)
        snapshot = service_request(service_url, "POST", "/v1/area/jobs", payload)
        source.update(jobId=snapshot["jobId"], executionId=snapshot["executionId"])
        write_json(scratch / "collection.json", source)
        google_operation_event(source, emit)
        path = "/v1/area/jobs/" + quote(str(snapshot["jobId"]), safe="")
        cache = GoogleJournalCache(scratch, source["jobId"])
        while True:
            if snapshot["executionId"] != source["executionId"]:
                raise RuntimeError("采集任务执行标识发生变化，当前操作已经停止读取该任务")
            if snapshot["state"] == "stop_failed":
                raise RuntimeError("采集任务进程尚未确认退出")
            progress = snapshot.get("progress", {})
            count = progress.get("uniquePanoIds", 0)
            journal_state = cache.check_state(snapshot)
            emit(state=snapshot["state"], stage="checking_journal" if journal_state == "checking" else snapshot.get("stage", "metadata"),
                 jobId=snapshot["jobId"], executionId=snapshot["executionId"], revision=snapshot["revision"],
                 journalCheckProgress=(snapshot.get("result") or {}).get("journalCheckProgress"),
                 queue=snapshot.get("queue"), planning=snapshot.get("planning"), recovery=snapshot.get("recovery"),
                 probeDensity=(snapshot.get("coverage") or {}).get("probeDensity"),
                 completed=progress.get("checkedLocations", 0), total=progress.get("totalLocations", 0),
                 images=count, errorCount=progress.get("errorCount", 0), recentErrors=snapshot.get("recentErrors", []))
            if journal_state == "checking":
                time.sleep(1)
                snapshot = service_request(service_url, "GET", path)
                continue
            cache.sync(service_url, path, snapshot)
            if snapshot["state"] in TERMINAL_STATES:
                result = download_google_result(service_url, google_result_path(path, snapshot), scratch, snapshot)
                records = result["successResults"]
                if snapshot["state"] != "completed":
                    reasons = "; ".join(snapshot.get("recentErrors", []))
                    raise RuntimeError(f"Google 采集已结束，状态={snapshot['state']}，已保存记录={len(records)}；{reasons}；结果目录={scratch}")
                break
            time.sleep(1)
            snapshot = service_request(service_url, "GET", path)
    else:
        if fetch_manager is None:
            raise ValueError("Mapillary 爬取不可用")
        scratch = tempfile.mkdtemp(prefix="panoon-quick-mapillary-")
        try:
            fetch_request = {"provider": "mapillary", **region,
                             "crawlingDistanceMeters": float(request.get("crawlingDistanceMeters") or 463),
                             "outdoorOnly": bool(request.get("outdoorOnly", True)),
                             "includeHistory": bool(request.get("includeHistory", False)),
                             "workers": request.get("workers"), "timeoutSecs": request.get("timeoutSecs"),
                             "retries": request.get("retries"), "outputDir": scratch,
                             "accessToken": request.get("accessToken"), "proxyUrl": request.get("proxyUrl")}
            manager = fetch_manager(fetch_request)
            records = read_json(manager.run())
        finally:
            shutil.rmtree(scratch, ignore_errors=True)
        if not isinstance(records, list):
            raise ValueError("爬取结果格式无效")
    target = write_records(output, records, request.get("format"))
    emit(workspace={"count": len(records), "outputPath": str(target), "provider": provider})


def run_quick(request, emit, fetch_manager=None):
    action = request.get("action")
    output = request.get("outputPath")
    if not isinstance(output, str) or not output.strip():
        raise ValueError("请指定输出文件路径")
    if action == "quick_process":
        provider = provider_name(request.get("provider"))
        records = load_quick_records(request)
        if not records:
            raise ValueError("输入文件没有有效的元信息记录")
        steps = normalize_steps(request.get("steps"))
        if not isinstance(steps, list):
            raise ValueError("处理步骤需要使用数组")
        emit(stage="process", completed=0, total=max(1, len(steps)), images=len(records))
        records, reports, _ = execute_steps(records, steps, provider, emit)
        records.sort(key=lambda row: row["id"])
        target = write_records(output, records, request.get("format"))
        emit(workspace={"count": len(records), "summary": workspace_summary(records), "report": reports,
                        "outputPath": str(target)})
        return
    if action == "quick_export":
        records = load_quick_records(request)
        target = write_records(output, records, request.get("format"))
        emit(workspace={"count": len(records), "outputPath": str(target)})
        return
    if action == "quick_fetch":
        run_quick_fetch(request, emit, fetch_manager)
        return
    raise ValueError(f"未知的 quick 动作：{action}")
