import json
import math
from pathlib import Path

import numpy as np
from shapely import make_valid, simplify, transform
from shapely.errors import ShapelyError
from shapely.geometry import mapping, shape
from shapely.ops import unary_union


EARTH_RADIUS = 6371008.8
SHAPE_GEOMETRY_TYPES = ("Point", "MultiPoint", "LineString", "MultiLineString", "Polygon", "MultiPolygon", "GeometryCollection")
SHAPE_POINT_TYPES = ("Point", "MultiPoint")
SHAPE_PREVIEW_TOLERANCE = 1e-5
SHAPE_PREVIEW_VERTEX_LIMIT = 4000
SHAPE_PREVIEW_VERTEX_TOTAL = 50000
SHAPE_PREVIEW_FEATURE_LIMIT = 5000


def finite_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def grid_index(coordinates, spacing, origin=None):
    if origin is None:
        origin = (float(coordinates[:, 0].mean()), float(coordinates[:, 1].mean()))
    x = EARTH_RADIUS * (coordinates[:, 1] - origin[1]) * math.cos(origin[0])
    y = EARTH_RADIUS * (coordinates[:, 0] - origin[0])
    cells = np.column_stack((np.floor(x / spacing), np.floor(y / spacing)))
    return x, y, cells


def shape_geometries(value):
    """从 GeoJSON 值提取有效几何，忽略属性与空几何。"""
    if isinstance(value, dict) and value.get("type") == "FeatureCollection":
        features = value.get("features")
        if not isinstance(features, list):
            raise ValueError("形状 GeoJSON 需要 features 数组")
        items = [feature.get("geometry") if isinstance(feature, dict) else None for feature in features]
    elif isinstance(value, dict) and value.get("type") == "Feature":
        items = [value.get("geometry")]
    elif isinstance(value, dict) and value.get("type") in SHAPE_GEOMETRY_TYPES:
        items = [value]
    else:
        raise ValueError("形状文件需要 GeoJSON FeatureCollection、Feature 或几何对象")
    geometries = []
    for item in items:
        if not isinstance(item, dict):
            continue
        try:
            geometry = shape(item)
            if geometry.is_empty:
                continue
            if not geometry.is_valid:
                geometry = make_valid(geometry)
            if geometry.is_empty:
                continue
            west, south, east, north = geometry.bounds
        except (ShapelyError, TypeError, ValueError) as error:
            raise ValueError(f"形状包含无效几何：{item.get('type')}") from error
        if not -180 <= west <= east <= 180 or not -90 <= south <= north <= 90:
            raise ValueError("形状坐标需要为 WGS84 经纬度（经度 -180 至 180、纬度 -90 至 90）")
        geometries.append(geometry)
    if not geometries:
        raise ValueError("形状文件没有有效几何")
    return geometries


def shape_is_points(geometries):
    return all(geometry.geom_type in SHAPE_POINT_TYPES for geometry in geometries)


def shape_vertex_count(geometry):
    kind = geometry.geom_type
    if kind == "Point":
        return 1
    if kind == "MultiPoint":
        return len(geometry.geoms)
    if kind in ("LineString", "LinearRing"):
        return len(geometry.coords)
    if kind == "MultiLineString":
        return sum(len(part.coords) for part in geometry.geoms)
    if kind == "Polygon":
        return len(geometry.exterior.coords) + sum(len(ring.coords) for ring in geometry.interiors)
    if kind in ("MultiPolygon", "GeometryCollection"):
        return sum(shape_vertex_count(part) for part in geometry.geoms)
    return 0


def shape_origin(geometries):
    """局部平面投影原点（弧度），使用合并几何的质心。"""
    centroid = unary_union(geometries).centroid
    return math.radians(centroid.y), math.radians(centroid.x)


def shape_bounds(geometries):
    return list(unary_union(geometries).bounds)


def project_shape(geometry, origin):
    """将经纬度几何投影到以 origin（弧度）为原点的米制局部平面。"""

    def project(coordinates):
        return np.column_stack((
            EARTH_RADIUS * (np.radians(coordinates[:, 0]) - origin[1]) * math.cos(origin[0]),
            EARTH_RADIUS * (np.radians(coordinates[:, 1]) - origin[0]),
        ))

    return transform(geometry, project)


def unproject_shape(geometry, origin):
    """将米制局部平面几何还原为经纬度。"""

    def restore(coordinates):
        longitudes = origin[1] + coordinates[:, 0] / (EARTH_RADIUS * math.cos(origin[0]))
        latitudes = origin[0] + coordinates[:, 1] / EARTH_RADIUS
        return np.column_stack((np.degrees(longitudes), np.degrees(latitudes)))

    return transform(geometry, restore)


def simplify_shape(geometry, tolerance=SHAPE_PREVIEW_TOLERANCE, vertex_limit=SHAPE_PREVIEW_VERTEX_LIMIT):
    result = simplify(geometry, tolerance, preserve_topology=True)
    for _ in range(8):
        if shape_vertex_count(result) <= vertex_limit:
            break
        tolerance *= 4
        result = simplify(geometry, tolerance, preserve_topology=True)
    return result


def shape_collection(geometries):
    """全精度规范化 GeoJSON（FeatureCollection，属性为空）。"""
    return {"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {}, "geometry": mapping(geometry)} for geometry in geometries]}


def shape_preview(geometries):
    """简化后的 GeoJSON 预览（FeatureCollection）；要素数与顶点总量受限。"""
    tolerance = SHAPE_PREVIEW_TOLERANCE
    simplified = [simplify_shape(geometry, tolerance) for geometry in geometries]
    for _ in range(8):
        if sum(shape_vertex_count(geometry) for geometry in simplified) <= SHAPE_PREVIEW_VERTEX_TOTAL:
            break
        tolerance *= 4
        simplified = [simplify_shape(geometry, tolerance) for geometry in geometries]
    if len(simplified) > SHAPE_PREVIEW_FEATURE_LIMIT:
        stride = math.ceil(len(simplified) / SHAPE_PREVIEW_FEATURE_LIMIT)
        simplified = simplified[::stride]
    return {"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {}, "geometry": mapping(geometry)} for geometry in simplified]}


def shape_buffer_preview(shape_path, buffer_meters):
    """线/面形状的 buffer 预览几何（经纬度）；点状形状或 buffer 不大于 0 时返回 None。"""
    value = json.loads(Path(shape_path).expanduser().resolve().read_text(encoding="utf-8-sig"))
    geometries = shape_geometries(value)
    if shape_is_points(geometries) or not finite_number(buffer_meters) or float(buffer_meters) <= 0:
        return None
    origin = shape_origin(geometries)
    buffered = project_shape(unary_union(geometries), origin).buffer(float(buffer_meters), quad_segs=8)
    return mapping(simplify_shape(unproject_shape(buffered, origin)))
