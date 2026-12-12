import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import sys
import time
from functools import lru_cache
from urllib.parse import urlparse

# Load native dependencies before the plugin SDK starts its stdio reader.
from mapbox_vector_tile import decode as decode_vector_tile

from runtime_logging import initialize, operation, register_secret, submit_with_context

_last_log_stage = None
_last_log_time = 0
_progress_count = 0

FIELDS = "id,geometry,computed_geometry,captured_at,compass_angle,computed_compass_angle,is_pano,camera_type,width,height,sequence,creator,thumb_256_url,thumb_1024_url,thumb_2048_url,thumb_original_url"


@lru_cache(maxsize=1)
def collector_logger():
    import jsonschema

    logger = initialize()
    schema_path = (Path(__file__).with_name("runtime-event.schema.json") if getattr(sys, "frozen", False)
                   else Path(__file__).parent.parent / "service-runtime" / "observability" / "runtime-event.schema.json")
    logger.validator = jsonschema.Draft202012Validator(
        json.loads(schema_path.read_text(encoding="utf-8")), format_checker=jsonschema.FormatChecker())
    return logger


def region_cache_key(region):
    from session_sources import region_parameters

    geometry = region_parameters({"regionGeometry": region.__geo_interface__})["regionGeometry"]
    return hashlib.sha256(json.dumps([4, geometry, FIELDS], sort_keys=True, allow_nan=False).encode()).hexdigest()[:24]


def region_tiles(region, zoom=14):
    import mercantile
    from shapely.geometry import box

    polygons = list(region.geoms) if region.geom_type == "MultiPolygon" else [region]
    tiles = {}
    for polygon in polygons:
        for tile in mercantile.tiles(*polygon.bounds, zooms=zoom):
            if polygon.intersects(box(*mercantile.bounds(tile))):
                tiles[(tile.z, tile.x, tile.y)] = tile
    return [tiles[key] for key in sorted(tiles)]


def discovery_directory(output_directory, region, request):
    from shapely.geometry import Polygon, box
    from session_sources import legacy_points

    root = Path(output_directory) / "mapillary" / ".discovery"
    directory = root / region_cache_key(region)
    if not directory.exists() and region.geom_type == "Polygon" and not region.interiors:
        coordinates = request.get("boundsCoordinates")
        if coordinates is None and request.get("regionGeometry") is None and request.get("bbox") is not None:
            coordinates = list(box(*request["bbox"]).exterior.coords)
        if coordinates is not None:
            exterior = list(Polygon(legacy_points(coordinates)).exterior.coords)
            key = hashlib.sha256(json.dumps([3, exterior, FIELDS]).encode()).hexdigest()[:24]
            previous = root / key
            if previous.is_dir():
                previous.rename(directory)
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def emit(**event):
    global _last_log_stage, _last_log_time, _progress_count
    _progress_count += 1
    now = time.monotonic()
    stage = event.get("stage")
    if stage != _last_log_stage or now - _last_log_time >= 1 or event.get("result"):
        collector_logger().record_event("info", "operation.stage_changed", "元信息处理进度", {
            "stage": stage, "completed": event.get("completed"), "total": event.get("total"),
            "recordCount": event.get("images", event.get("count")), "count": _progress_count,
            "windowMs": max(0, (now - _last_log_time) * 1000) if _last_log_time else 0,
        })
        _last_log_stage, _last_log_time, _progress_count = stage, now, 0
    print(json.dumps(event, ensure_ascii=False), flush=True)


def write_json(path, value):
    temporary = path.with_suffix(".part")
    with temporary.open("w", encoding="utf-8", newline="\n") as stream:
        json.dump(value, stream, ensure_ascii=False, allow_nan=False)
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(path)


class FetchManager:
    def __init__(self, request):
        from checkpoint_store import CollectionCheckpointStore
        from session_sources import region_geometry

        collector_logger()
        self.token = request["accessToken"]
        if not isinstance(self.token, str) or not self.token.strip():
            raise ValueError("Mapillary Token 不能为空")
        self.region = region_geometry(request)
        self.bbox = list(self.region.bounds)
        self.workers = max(1, min(int(request.get("workers", 8)), 32))
        self.timeout = max(5, int(request.get("timeoutSecs", 30)))
        self.retries = max(1, int(request.get("retries", 3)))
        if request.get("autoRecover"):
            self.retries = 1
        self.proxy = request.get("proxyUrl")
        self.cache = discovery_directory(request["outputDir"], self.region, request)
        self.checkpoints = CollectionCheckpointStore(self.cache / "checkpoints.sqlite")
        self.completed_tiles = self.checkpoints.completed("tile")
        self.on_progress = None
        self.report = emit
        self.retry_after = 0
        self.sequences = None
        self.started_at = None
        self.initial_completed = 0
        self.completed_count = 0

    def get(self, url, params=None):
        import requests
        from collection_recovery import CollectionRequestError, retry_after_seconds
        from runtime_network import request as logged_request

        # 分页地址限定为 Mapillary 服务。
        host = urlparse(url)
        if host.scheme != "https" or host.netloc not in ("graph.mapillary.com", "tiles.mapillary.com"):
            raise ValueError("Mapillary 返回了无效的分页地址")
        for attempt in range(self.retries):
            try:
                response = logged_request(
                    "GET", url, endpoint="mapillary", attempt=attempt + 1, params=params, headers={"Authorization": f"OAuth {self.token}"},
                    proxies={"http": self.proxy or "", "https": self.proxy or ""},
                    timeout=self.timeout,
                )
            except (requests.ConnectionError, requests.Timeout) as error:
                if attempt + 1 == self.retries:
                    raise CollectionRequestError("Mapillary 请求连接失败或超时") from error
                time.sleep(min(2 ** attempt, 15))
                continue
            if response.status_code == 200:
                return response
            if response.status_code not in (408, 429, 500, 502, 503, 504):
                raise RuntimeError(f"Mapillary 请求失败，HTTP {response.status_code}")
            self.retry_after = max(self.retry_after, retry_after_seconds(response.headers.get("Retry-After", "")))
            if attempt + 1 == self.retries:
                raise CollectionRequestError(f"Mapillary 请求失败，HTTP {response.status_code}", self.retry_after)
            time.sleep(max(min(2 ** attempt, 15), self.retry_after))
        raise RuntimeError("Mapillary 请求没有返回结果")

    def fetch_tile(self, tile):
        import requests
        from collection_recovery import CollectionRequestError

        tile_key = f"{tile.z}-{tile.x}-{tile.y}"
        path = self.cache / f"tile-{tile.z}-{tile.x}-{tile.y}.json"
        if path.exists():
            if tile_key not in self.completed_tiles:
                self.checkpoints.update("tile", tile_key, "completed")
                self.completed_tiles.add(tile_key)
            return json.loads(path.read_text(encoding="utf-8"))
        try:
            response = self.get(f"https://tiles.mapillary.com/maps/vtp/mly1_public/2/{tile.z}/{tile.x}/{tile.y}", {"access_token": self.token})
        except (CollectionRequestError, requests.ConnectionError, requests.Timeout) as error:
            self.checkpoints.update("tile", tile_key, "temporarily_failed", error=str(error))
            raise
        decoded = decode_vector_tile(response.content)
        layer = decoded.get("sequence", {})
        # sequence 的瓦片几何与影像坐标存在差异，区域判断统一使用影像元信息。
        sequences = sorted({str(feature["properties"]["id"])
                            for feature in layer.get("features", [])})
        write_json(path, sequences)
        self.checkpoints.update("tile", tile_key, "completed")
        self.completed_tiles.add(tile_key)
        if self.on_progress:
            self.on_progress()
        return sequences

    def fetch_sequence(self, sequence):
        import requests
        from collection_recovery import CollectionRequestError
        from shapely.geometry import Point

        key = hashlib.sha256(sequence.encode()).hexdigest()[:24]
        path = self.cache / f"sequence-{key}.json"
        if path.exists():
            self.checkpoints.import_cache(path)
            self.checkpoints.update("sequence", sequence, "completed")
            return json.loads(path.read_text(encoding="utf-8"))
        checkpoint = self.cache / f"sequence-{key}.partial.json"
        url = "https://graph.mapillary.com/images"
        params = {"sequence_ids": sequence, "fields": FIELDS, "limit": 500}
        images = {}
        if checkpoint.exists():
            self.checkpoints.import_cache(checkpoint)
            saved = json.loads(checkpoint.read_text(encoding="utf-8"))
            images = {item["id"]: item for item in saved["images"]}
            if "after" in saved and saved["after"] is None:
                result = [images[key] for key in sorted(images)]
                write_json(path, result)
                self.checkpoints.update("sequence", sequence, "completed")
                return result
            if saved.get("after"):
                params["after"] = saved["after"]
        visited = set()
        while url:
            page_key = json.dumps([url, params], sort_keys=True)
            if page_key in visited:
                raise RuntimeError("Mapillary 分页地址重复")
            visited.add(page_key)
            try:
                page = self.get(url, params).json()
            except (CollectionRequestError, requests.ConnectionError, requests.Timeout) as error:
                self.checkpoints.update("sequence", sequence, "temporarily_failed", after=params.get("after"), error=str(error))
                raise
            accepted = []
            for item in page["data"]:
                image_id = str(item["id"])
                if not image_id.isdecimal():
                    raise ValueError("Mapillary 返回了无效的影像 ID")
                points = [point for point in (item.get("computed_geometry"), item.get("geometry"))
                          if isinstance(point, dict) and isinstance(point.get("coordinates"), (list, tuple))
                          and len(point["coordinates"]) >= 2]
                # 每条记录返回的所有坐标都必须落在请求几何内；只保留 computed
                # 在框内、原 geometry 在框外的记录会让下游误判 region_match。
                if points and all(self.region.covers(Point(point["coordinates"][:2])) for point in points):
                    item["id"] = image_id
                    item["region_match"] = "inside"
                    images[image_id] = item
                    accepted.append(item)
            paging = page.get("paging", {})
            after = paging.get("cursors", {}).get("after")
            if paging.get("next") and not after:
                raise ValueError("Mapillary 分页结果缺少 after 游标")
            write_json(checkpoint, {"images": list(images.values()), "after": after if paging.get("next") else None})
            self.checkpoints.save_records(accepted)
            self.checkpoints.update("sequence", sequence, "unfinished" if paging.get("next") else "completed", after=after if paging.get("next") else None)
            if self.on_progress:
                self.on_progress()
            url = "https://graph.mapillary.com/images" if paging.get("next") else None
            params = {"sequence_ids": sequence, "fields": FIELDS, "limit": 500, "after": after} if url else None
        result = [images[key] for key in sorted(images)]
        # 完整结果与分页检查点分别保存，恢复时继续读取未完成的分页。
        write_json(path, result)
        self.checkpoints.update("sequence", sequence, "completed")
        return result

    def run(self):
        if self.sequences is None:
            tiles = region_tiles(self.region)
            self.checkpoints.pending("tile", [f"{tile.z}-{tile.x}-{tile.y}" for tile in tiles])
            sequences = set()
            for index, tile in enumerate(tiles):
                sequences.update(self.fetch_tile(tile))
                self.report(stage="discovery", completed=index + 1, total=len(tiles), images=self.checkpoints.record_count, etaSeconds=None)
            completed_sequences = self.checkpoints.completed("sequence")
            sequence_files = {f"sequence-{hashlib.sha256(sequence.encode()).hexdigest()[:24]}.json": sequence for sequence in sequences}
            for path in sorted(self.cache.glob("sequence-*.json")):
                self.checkpoints.import_cache(path)
                sequence = sequence_files.get(path.name)
                if sequence is not None and sequence not in completed_sequences:
                    self.checkpoints.update("sequence", sequence, "completed")
            self.checkpoints.pending("sequence", sorted(sequences))
            self.sequences = sequences
        completed_sequences = self.checkpoints.completed("sequence") & self.sequences
        completed_sequences = {sequence for sequence in completed_sequences
                               if (self.cache / f"sequence-{hashlib.sha256(sequence.encode()).hexdigest()[:24]}.json").is_file()}
        if self.started_at is None:
            self.started_at = time.monotonic()
            self.initial_completed = len(completed_sequences)
        completed = len(completed_sequences)

        def report_progress():
            self.completed_count = completed
            elapsed = time.monotonic() - self.started_at
            rate = (completed - self.initial_completed) / elapsed if elapsed > 0 else 0
            self.report(stage="metadata", completed=completed, total=len(self.sequences), images=self.checkpoints.record_count,
                        rate=rate, etaSeconds=(len(self.sequences) - completed) / rate if rate > 0 else None)

        report_progress()
        executor = concurrent.futures.ThreadPoolExecutor(max_workers=self.workers)
        try:
            remaining = iter(sorted(self.sequences - completed_sequences))
            pending = {submit_with_context(executor, self.fetch_sequence, sequence)
                       for sequence in [next(remaining, None) for _ in range(self.workers)] if sequence is not None}
            while pending:
                done, pending = concurrent.futures.wait(pending, return_when=concurrent.futures.FIRST_COMPLETED)
                for future in done:
                    future.result()
                    completed += 1
                    report_progress()
                    sequence = next(remaining, None)
                    if sequence is not None:
                        pending.add(submit_with_context(executor, self.fetch_sequence, sequence))
        finally:
            executor.shutdown(wait=True, cancel_futures=True)
        result = self.cache / "images.json"
        self.checkpoints.export_records(result)
        self.report(result=str(result.resolve()), count=self.checkpoints.record_count)
        return result


if __name__ == "__main__":
    collector_logger()
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    if sys.argv[1:] == ["--depth-decoder"]:
        from depth_maps import run_depth_decoder
        run_depth_decoder()
        sys.exit(0)
    request = json.load(sys.stdin)
    register_secret(request.get("accessToken"))
    with operation(request.get("action", "fetch"), request.get("diagnosticsContext")):
        from metadata_dispatch import dispatch_extensions
        if dispatch_extensions(request, emit):
            pass
        elif request.get("action") in ("flow_import", "flow_export"):
            from flow_files import import_flow, export_flow
            emit(workspace=import_flow(request) if request["action"] == "flow_import" else export_flow(request))
        elif request.get("action") == "workflow_validate":
            from workflow_files import validate_workflow
            emit(workspace=validate_workflow(request))
        elif request.get("action") in ("session_validate", "session_export"):
            from metadata_actions import run_metadata_action
            emit(workspace=run_metadata_action(request))
        elif request.get("action") == "mapillary_scan":
            manager = FetchManager(request)
            path = manager.run()
            count = manager.checkpoints.record_count
            preview = manager.checkpoints.preview_ids(200)
            emit(workspace={"kind": "mapillary-scan", "path": str(Path(path).resolve()),
                            "count": count, "previewIds": preview,
                            "previewTruncated": count > len(preview)})
        elif request.get("action", "").startswith("session_") or request.get("action") in ("operations", "result_rename"):
            from sessions import run_session
            run_session(request, FetchManager, emit)
        elif request.get("action", "").startswith("quick_"):
            from quick import run_quick
            run_quick(request, emit, FetchManager)
        elif request.get("action"):
            from workspace import run_workspace
            run_workspace(request, FetchManager, emit)
        else:
            FetchManager(request).run()
