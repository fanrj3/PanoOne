import json
import math
import os
from pathlib import Path
import sqlite3
import uuid
from itertools import chain

import ijson
from filelock import FileLock
from capture_calendar import CaptureCalendar
from record_schema import RECORD_VIEW_FIELDS, record_identity


INDEX_VERSION = 4
PAGE_SIZE = 100
POINT_LIMIT = 5000
FIELD_LIMIT = 200
FIELD_EXAMPLES = 3
FIELD_EXAMPLE_MAX_CHARS = 200
FIELD_MAX_DEPTH = 6
FIELD_JSON_KEYS = frozenset({"geometry", "computed_geometry"})


def collect_fields(catalog, value, prefix, depth):
    for key, item in value.items():
        if isinstance(item, dict) and key not in FIELD_JSON_KEYS and depth < FIELD_MAX_DEPTH:
            collect_fields(catalog, item, f"{prefix}.{key}" if prefix else key, depth + 1)
            continue
        path = f"{prefix}.{key}" if prefix else key
        entry = catalog.get(path)
        if entry is None:
            entry = catalog[path] = {"types": {}, "count": 0, "examples": [], "json": False}
        entry["count"] += 1
        if item is None:
            name = "null"
        elif isinstance(item, bool):
            name = "boolean"
        elif isinstance(item, (int, float)):
            name = "number"
        elif isinstance(item, str):
            name = "string"
        elif isinstance(item, list):
            name = "array"
        else:
            name = "json"
        entry["types"][name] = entry["types"].get(name, 0) + 1
        if name == "json":
            if entry["json"]:
                continue
            entry["json"] = True
        if len(entry["examples"]) >= FIELD_EXAMPLES or item in entry["examples"]:
            continue
        if len(json.dumps(item, ensure_ascii=False, sort_keys=True, default=str)) <= FIELD_EXAMPLE_MAX_CHARS:
            entry["examples"].append(item)


def catalog_rows(catalog, count):
    fields = [{"key": path, "types": {name: number / (count or 1) for name, number in entry["types"].items()},
               "count": entry["count"], "examples": entry["examples"]} for path, entry in catalog.items()]
    fields.sort(key=lambda item: (-item["count"], item["key"]))
    return fields[:FIELD_LIMIT]


def field_catalog(records):
    catalog = {}
    for row in records:
        collect_fields(catalog, row, "", 0)
    return catalog_rows(catalog, len(records))


def source_signature(path):
    status = path.stat()
    return {"size": status.st_size, "modified": status.st_mtime_ns,
            "created": status.st_ctime_ns, "fileId": status.st_ino}


def read_records(path):
    with path.open("rb") as stream:
        events = ijson.parse(stream, use_float=True)
        first = next(events, None)
        if first != ("", "start_array", None):
            raise ValueError("元信息查询文件必须包含记录数组")
        yield from ijson.items(chain((first,), events), "item")


def readonly_connection(path):
    return sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)


def index_state(connection):
    row = connection.execute("SELECT value FROM metadata WHERE key = 'state'").fetchone()
    if row is None:
        raise ValueError("元信息查询索引缺少版本信息")
    return json.loads(row[0])


def build_index(directory, collect_fields, record_time, records=None, on_progress=None):
    directory = Path(directory)
    source = directory / "images.json"
    signature = source_signature(source)
    target = directory / "images-index.sqlite"
    temporary = directory / f".images-index-{uuid.uuid4().hex}.sqlite"
    connection = sqlite3.connect(temporary)
    ready = False
    try:
        # 临时索引完成后统一执行文件同步，再发布到查询路径。
        # Only the final fsynced index is published. A private build needs no rollback journal.
        connection.execute("PRAGMA page_size = 32768")
        connection.execute("PRAGMA journal_mode = OFF")
        connection.execute("PRAGMA synchronous = OFF")
        connection.execute("PRAGMA cache_size = -8192")
        connection.execute("PRAGMA temp_store = FILE")
        connection.executescript("""
            CREATE TABLE records (
                ordinal INTEGER PRIMARY KEY, payload TEXT NOT NULL, source_id TEXT NOT NULL,
                sequence_id TEXT NOT NULL, year_label TEXT NOT NULL, image_type TEXT NOT NULL,
                missing_coordinates INTEGER NOT NULL, missing_year INTEGER NOT NULL,
                missing_captured INTEGER NOT NULL, capture_time INTEGER,
                source TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL
            );
            CREATE TABLE points (ordinal INTEGER PRIMARY KEY, latitude REAL NOT NULL, longitude REAL NOT NULL);
            CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        """)
        fields = {}
        calendar = CaptureCalendar()
        count = point_count = 0
        values = read_records(source) if records is None else iter(records)
        for ordinal, row in enumerate(values):
            if not isinstance(row, dict) or not isinstance(row.get("id"), str):
                raise ValueError(f"元信息查询文件第 {ordinal + 1} 条记录缺少有效影像 ID")
            collect_fields(fields, row, "", 0)
            calendar.add(row)
            payload = json.dumps(row, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            identity = record_identity(row)
            connection.execute("INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                               (ordinal, payload, row["id"], row.get("sequence") or "", str(row.get("year") or "unknown"),
                                row.get("image_type") or "unknown", int(row.get("latitude") is None),
                                int(row.get("year") is None), int(row.get("captured_at") is None), record_time(row), *identity))
            if row.get("latitude") is not None and row.get("longitude") is not None:
                connection.execute("INSERT INTO points VALUES (?, ?, ?)",
                                   (point_count, row["latitude"], row["longitude"]))
                point_count += 1
            count += 1
            if on_progress and count % 2000 == 0:
                on_progress(count)
        totals = connection.execute("""SELECT COUNT(*), COUNT(DISTINCT key),
            COALESCE(SUM(missing_coordinates), 0), COALESCE(SUM(missing_year), 0), COALESCE(SUM(missing_captured), 0),
            MIN(capture_time), MAX(capture_time) FROM records""").fetchone()
        sequence_count = connection.execute("SELECT COUNT(DISTINCT sequence_id) FROM records WHERE sequence_id != ''").fetchone()[0]
        summary = {"count": totals[0], "uniqueImages": totals[1], "sequenceCount": sequence_count,
                   "missingCoordinates": totals[2], "missingDates": totals[3],
                   "years": dict(connection.execute("SELECT year_label, COUNT(*) FROM records GROUP BY year_label ORDER BY year_label")),
                   "types": dict(connection.execute("SELECT image_type, COUNT(*) FROM records GROUP BY image_type")),
                   "captureDates": calendar.result(),
                   "timeRange": {"min": totals[5], "max": totals[6]} if totals[5] is not None else None}
        stride = max(1, math.ceil(point_count / POINT_LIMIT))
        points = [list(point) for point in connection.execute(
            "SELECT latitude, longitude FROM points WHERE ordinal % ? = 0 ORDER BY ordinal", (stride,))]
        state = {"version": INDEX_VERSION, "source": signature, "summary": summary,
                 "fields": catalog_rows(fields, count), "points": points, "pointCount": point_count,
                 "missingCapturedDates": totals[4]}
        connection.execute("INSERT INTO metadata VALUES ('state', ?)",
                           (json.dumps(state, ensure_ascii=False, allow_nan=False),))
        connection.commit()
        if source_signature(source) != signature:
            raise RuntimeError("建立查询索引期间元信息文件发生变化，请重新读取项目")
        ready = True
    finally:
        connection.close()
        if not ready:
            temporary.unlink(missing_ok=True)
    try:
        with temporary.open("r+b") as stream:
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)
    if on_progress:
        on_progress(count)
    return state


def inspect_records(directory, page, row_fields, collect_fields, record_time, missing_date_field="year"):
    directory = Path(directory)
    page = int(page)
    if page < 1:
        raise ValueError("页码必须为正整数")
    if missing_date_field not in ("year", "captured_at"):
        raise ValueError("日期统计字段必须为 year 或 captured_at")
    source = directory / "images.json"
    target = directory / "images-index.sqlite"
    with FileLock(str(directory / ".images-index.lock"), timeout=60):
        signature = source_signature(source)
        state = None
        if target.exists():
            connection = readonly_connection(target)
            try:
                state = index_state(connection)
            finally:
                connection.close()
        if state is None or state["version"] != INDEX_VERSION or state["source"] != signature:
            state = build_index(directory, collect_fields, record_time)
        connection = readonly_connection(target)
        try:
            start = (page - 1) * PAGE_SIZE
            rows = [dict(json.loads(payload), **dict(zip(RECORD_VIEW_FIELDS, identity, strict=True)))
                    for payload, *identity in connection.execute(
                "SELECT payload, source, key, kind FROM records WHERE ordinal >= ? AND ordinal < ? ORDER BY ordinal",
                (start, start + PAGE_SIZE))]
        finally:
            connection.close()
        if source_signature(source) != state["source"]:
            raise RuntimeError("查询期间元信息文件发生变化，请重新读取项目")
    summary = dict(state["summary"])
    if missing_date_field == "captured_at":
        summary["missingDates"] = state["missingCapturedDates"]
    view_fields = (*row_fields, "id", *RECORD_VIEW_FIELDS)
    return {"summary": summary, "fields": state["fields"], "points": state["points"],
            "pointCount": state["pointCount"], "page": page, "pageSize": PAGE_SIZE,
            "rows": [{key: row.get(key) for key in view_fields} for row in rows]}
