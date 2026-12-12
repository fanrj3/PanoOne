import csv
import json
import math
from datetime import datetime, timezone
from pathlib import Path

from shapely import from_geojson, get_coordinate_dimension, get_coordinates, normalize, union_all
from shapely.geometry import Polygon, box, mapping, shape
from shapely.validation import explain_validity

from workspace import read_json, timestamp
from record_schema import normalize_canonical_record


PROVIDERS = ("google", "mapillary")


def provider_name(value):
    if value not in PROVIDERS:
        raise ValueError("数据来源必须为 google 或 mapillary")
    return value


def has_region(request):
    return any(request.get(key) is not None for key in ("regionGeometry", "boundsCoordinates", "bbox"))


def validated_region(region):
    if region.geom_type not in ("Polygon", "MultiPolygon") or region.is_empty:
        raise ValueError("范围需要使用非空的 GeoJSON Polygon 或 MultiPolygon")
    polygons = list(region.geoms) if region.geom_type == "MultiPolygon" else [region]
    for polygon in polygons:
        if polygon.is_empty or not polygon.is_valid or polygon.area <= 0:
            raise ValueError(f"范围多边形无效：{explain_validity(polygon)}")
        for longitude, latitude in get_coordinates(polygon):
            valid_point(longitude, latitude)
            if not -85 <= latitude <= 85:
                raise ValueError("范围纬度必须位于 -85 至 85")
        if polygon.bounds[2] - polygon.bounds[0] > 180:
            raise ValueError("单个多边形经度跨度不能超过 180 度")
    return normalize(union_all(polygons))


def legacy_points(coordinates):
    if not isinstance(coordinates, list) or len(coordinates) < 3:
        raise ValueError("范围至少需要三个经纬度坐标")
    points = []
    for value in coordinates:
        point = [value.get("lng"), value.get("lat")] if isinstance(value, dict) else value
        if not isinstance(point, (list, tuple)) or len(point) != 2:
            raise ValueError("范围坐标需要使用 longitude、latitude 数组")
        points.append(valid_point(*point))
    return points


def legacy_region(coordinates):
    return validated_region(Polygon(legacy_points(coordinates)))


def region_geometry(request):
    geometry = request.get("regionGeometry")
    coordinates = request.get("boundsCoordinates")
    if geometry is not None:
        if not isinstance(geometry, dict) or geometry.get("type") not in ("Polygon", "MultiPolygon"):
            raise ValueError("regionGeometry 需要使用 GeoJSON Polygon 或 MultiPolygon")
        parsed = from_geojson(json.dumps(geometry, allow_nan=False))
        if get_coordinate_dimension(shape(geometry)) != 2:
            raise ValueError("范围坐标需要使用二维 [longitude, latitude]")
        region = validated_region(parsed)
        if coordinates is not None and not region.equals(legacy_region(coordinates)):
            raise ValueError("regionGeometry 与 boundsCoordinates 的范围不一致")
        return region
    if coordinates is not None:
        return legacy_region(coordinates)
    elif request.get("bbox") is not None:
        bounds = request["bbox"]
        if not isinstance(bounds, list) or len(bounds) != 4:
            raise ValueError("bbox 必须包含 west、south、east、north")
        west, south = valid_point(bounds[0], bounds[1])
        east, north = valid_point(bounds[2], bounds[3])
        if not (west < east and -85 <= south < north <= 85):
            raise ValueError("bbox 范围无效")
        return validated_region(box(west, south, east, north))
    else:
        raise ValueError("请提供经纬度范围或多边形坐标")


def region_parameters(request):
    region = region_geometry(request)
    parameters = {"regionGeometry": json.loads(json.dumps(mapping(region), allow_nan=False)),
                  "bbox": list(region.bounds)}
    if region.geom_type == "Polygon" and not region.interiors:
        legacy = request.get("boundsCoordinates")
        if legacy is not None:
            exterior = Polygon(legacy_points(legacy)).exterior
        elif request.get("regionGeometry") is None and request.get("bbox") is not None:
            exterior = box(*request["bbox"]).exterior
        else:
            exterior = region.exterior
        parameters["boundsCoordinates"] = [list(point) for point in exterior.coords]
    return parameters


def valid_point(longitude, latitude):
    if isinstance(longitude, bool) or isinstance(latitude, bool):
        raise ValueError("坐标必须为有限数值")
    lon, lat = float(longitude), float(latitude)
    if not (math.isfinite(lon) and math.isfinite(lat) and -180 <= lon <= 180 and -90 <= lat <= 90):
        raise ValueError("坐标必须在有效经纬度范围内")
    return lon, lat


def optional_number(value, field):
    if value in (None, ""):
        return None
    if isinstance(value, bool):
        raise ValueError(f"{field} 必须为数值")
    number = float(value)
    if not math.isfinite(number):
        raise ValueError(f"{field} 必须为有限数值")
    return number


def record_id(item, provider):
    value = item.get("source_id", item.get("id", item.get("panoId", item.get("panoid", item.get("pano_id")))))
    if isinstance(value, bool) or not isinstance(value, (str, int)) or not str(value).strip():
        raise ValueError("元信息记录缺少有效影像 ID")
    value = str(value).strip()
    if provider == "mapillary" and (not value.isascii() or not value.isdecimal()):
        raise ValueError(f"Mapillary 影像 ID 无效：{value}")
    if any(character.isspace() for character in value):
        raise ValueError("影像 ID 不能包含空白字符")
    return value


def normalize_record(item, provider):
    if provider not in PROVIDERS:
        return normalize_canonical_record(item, provider)
    if not isinstance(item, dict):
        raise ValueError("元信息记录必须为对象")
    if item.get("provider", provider) != provider:
        raise ValueError("元信息批次不能包含其他来源的记录")
    row = dict(item)
    row.update(id=record_id(item, provider), provider=provider)
    row["source_id"] = row["id"]
    geometry = item.get("computed_geometry") or item.get("geometry")
    location = item.get("location")
    longitude, latitude = item.get("longitude", item.get("lon")), item.get("latitude", item.get("lat"))
    location_source = item.get("location_source", item.get("locationSource"))
    if geometry is not None:
        if not isinstance(geometry, dict) or geometry.get("type") != "Point" or len(geometry.get("coordinates", [])) < 2:
            raise ValueError(f"影像 {row['id']} 的 geometry 必须为 GeoJSON Point")
        longitude, latitude = geometry["coordinates"][:2]
        location_source = location_source or ("computed_geometry" if item.get("computed_geometry") else "geometry")
    elif isinstance(location, dict):
        longitude, latitude = location.get("lng"), location.get("lat")
        location_source = location_source or "location"
    if longitude not in (None, "") and latitude not in (None, ""):
        longitude, latitude = valid_point(longitude, latitude)
    else:
        longitude, latitude = None, None
    if location_source in ("probe", "search", "default", "unknown"):
        longitude, latitude = None, None
    row.update(longitude=longitude, latitude=latitude, location_source=location_source or "imported")
    row["sequence"] = str(item.get("sequence") or item.get("sequence_id") or "")
    row["sequence_id"] = row["sequence"]
    if provider == "mapillary":
        captured = timestamp(item.get("captured_at"))
        row["captured_at"] = round(captured.timestamp() * 1000) if captured else None
        row["year"] = captured.year if captured else None
        row["time_precision"] = "millisecond" if captured else None
        heading = item.get("computed_compass_angle")
        if heading is None:
            heading = item.get("compass_angle", item.get("heading"))
        pano = item.get("is_pano")
        if isinstance(pano, str) and pano.lower() in ("true", "false"):
            pano = pano.lower() == "true"
        if pano is None and item.get("image_type") in ("panorama", "perspective"):
            pano = item["image_type"] == "panorama"
        if pano is not None and not isinstance(pano, bool):
            raise ValueError(f"影像 {row['id']} 的 is_pano 必须为布尔值")
    else:
        normalize_google_date(row, item)
        heading = item.get("heading", item.get("north_angle"))
        pano = True
        row["capture_type"] = item.get("capture_type", item.get("captureType"))
        row["current_pano_id"] = item.get("current_pano_id", item.get("_currentPanoId"))
    row["heading"] = optional_number(heading, "heading")
    if row["heading"] is not None and not 0 <= row["heading"] <= 360:
        raise ValueError(f"影像 {row['id']} 的 heading 必须位于 0 至 360")
    row["is_pano"] = pano
    row["image_type"] = "unknown" if pano is None else "panorama" if pano else "perspective"
    for field in ("width", "height"):
        value = optional_number(item.get(field), field)
        if value is not None and (value < 0 or not value.is_integer()):
            raise ValueError(f"影像 {row['id']} 的 {field} 必须为正整数")
        row[field] = int(value) if value else None
    return row


def normalize_google_date(row, item):
    raw = item.get("date")
    year, month, day = item.get("year"), item.get("month"), item.get("day")
    if isinstance(raw, dict):
        year, month, day = raw.get("year"), raw.get("month"), raw.get("day")
    elif isinstance(raw, str) and raw:
        # strptime 保留来源提供的日期精度。
        formats = {4: "%Y", 7: "%Y-%m", 10: "%Y-%m-%d"}
        if len(raw) not in formats:
            raise ValueError(f"Google 日期格式无效：{raw}")
        parsed = datetime.strptime(raw, formats[len(raw)])
        year, month, day = parsed.year, parsed.month if len(raw) >= 7 else None, parsed.day if len(raw) == 10 else None
    elif raw is not None:
        raise ValueError("Google date 必须为日期对象或日期文本")
    year, month, day = (int(value) if value not in (None, "", 0, "0") else None for value in (year, month, day))
    if not year and item.get("captured_at") not in (None, ""):
        parsed = timestamp(item["captured_at"])
        year, month, day = parsed.year, parsed.month, parsed.day
    if (month or day) and not year or day and not month:
        raise ValueError("Google 日期缺少年份或月份")
    if year:
        datetime(year, month or 1, day or 1)
    row["date"] = {"year": year, "month": month, "day": day}
    row["year"] = year
    row["month"] = month
    row["day"] = day
    row["time_precision"] = "day" if day else "month" if month else "year" if year else None
    row["captured_at"] = round(datetime(year, month, day, tzinfo=timezone.utc).timestamp() * 1000) if day else None


COLUMN_TARGETS = ("id", "latitude", "longitude", "captured_at", "date", "year", "month", "day",
                  "sequence", "heading", "width", "height")


def apply_column_map(record, column_map):
    mapped = dict(record)
    for target, column in column_map.items():
        if not isinstance(target, str) or not isinstance(column, str):
            raise ValueError("列映射需要使用“目标字段: 来源列名”的对象")
        if target not in COLUMN_TARGETS:
            raise ValueError(f"列映射不支持目标字段：{target}")
        if column in record and record[column] not in (None, ""):
            mapped[target] = record[column]
    return mapped


def load_source_records(path, column_map=None, *, plugin_records=False):
    path = Path(path)
    suffix = path.suffix.lower()
    if suffix == ".csv":
        with path.open(encoding="utf-8-sig", newline="") as stream:
            records = list(csv.DictReader(stream))
    elif suffix == ".jsonl":
        records = []
        with path.open(encoding="utf-8-sig") as stream:
            for number, line in enumerate(stream, 1):
                if not line.strip():
                    continue
                try:
                    item = json.loads(line)
                except json.JSONDecodeError as error:
                    raise ValueError(f"{path.name} 第 {number} 行不是有效的 JSON") from error
                if not isinstance(item, dict) and not plugin_records:
                    raise ValueError(f"{path.name} 第 {number} 行需要使用 JSON 对象")
                records.append(item)
    else:
        value = read_json(path)
        if isinstance(value, dict):
            if value.get("type") == "FeatureCollection":
                records = [dict(feature.get("properties") or {}, geometry=feature.get("geometry")) for feature in value["features"]]
            elif any(key in value for key in ("id", "source_id", "panoId", "pano_id", "panoid")):
                records = [value]
            else:
                value = value.get("successResults", value.get("data", value.get("images")))
                records = value if isinstance(value, list) else None
        else:
            records = value if isinstance(value, list) else None
        if records is None:
            raise ValueError(f"{path.name} 需要包含元信息数组、data、images 或 successResults")
    if column_map:
        if not isinstance(column_map, dict):
            raise ValueError("列映射需要使用对象")
        records = [apply_column_map(item, column_map) if isinstance(item, dict) else item for item in records]
    return records


def file_columns(path):
    """读取输入文件的列名与示例值，供前端做列映射（不解析全部记录）。"""
    source = Path(path).expanduser().resolve()
    if not source.is_file():
        raise ValueError(f"文件不存在：{source}")
    suffix = source.suffix.lower()
    if suffix == ".csv":
        with source.open(encoding="utf-8-sig", newline="") as stream:
            reader = csv.DictReader(stream)
            first = next(reader, None)
        sample = {key: str(value)[:80] for key, value in (first or {}).items()} if first else {}
        return {"kind": "csv", "columns": list(reader.fieldnames or []), "sample": sample}
    if suffix == ".jsonl":
        with source.open(encoding="utf-8-sig") as stream:
            for line in stream:
                if not line.strip():
                    continue
                try:
                    item = json.loads(line)
                except json.JSONDecodeError as error:
                    raise ValueError(f"{source.name} 第 1 行不是有效的 JSON") from error
                if not isinstance(item, dict):
                    raise ValueError(f"{source.name} 需要使用 JSON 对象")
                return {"kind": "jsonl", "columns": list(item.keys()), "sample": {key: str(value)[:80] for key, value in item.items()}}
        raise ValueError(f"{source.name} 没有可用的 JSON 记录")
    records = load_source_records(source)
    first = next((item for item in records if isinstance(item, dict)), None)
    if first is None:
        raise ValueError(f"{source.name} 没有可用的元信息记录")
    kind = "geojson" if suffix in (".geojson",) or first.get("geometry") else "json"
    return {"kind": kind, "columns": list(first.keys()), "sample": {key: str(value)[:80] for key, value in first.items()}}
