from session_sources import region_parameters

LEGACY_STRATEGY = "fast-geophoto"
LEGACY_SEARCH_MODE = "geophoto"
SEARCH_TYPE = "SVV_TILE_RPC_PHOTO"
ALLOWED_SEARCH_MODES = frozenset({"geophoto", "rpc", "race"})
SEARCH_MODE_BY_STRATEGY = {
    "dense-rpc-grid": "rpc",
    "dense-rpc-probe": "rpc",
    "official-metadata": "metadata",
    "hybrid": "geophoto",
    "hybrid-race-probe": "geophoto",
}
STRATEGY_BY_SEARCH_MODE = {"rpc": "dense-rpc-grid", "race": "hybrid"}


def _first_value(*values):
    """返回第一个非 None 的值；空字符串等"未提供"写法由调用方过滤。"""
    for value in values:
        if value is not None:
            return value
    return None


def _option_value(options, camel_name, snake_name):
    if camel_name in options:
        return options[camel_name]
    return options.get(snake_name)


def _normalize_search_mode(value):
    if value in (None, ""):
        return None
    if not isinstance(value, str):
        raise ValueError("searchMode 必须是字符串")
    mode = value.strip().lower()
    if mode not in ALLOWED_SEARCH_MODES:
        allowed = "、".join(sorted(ALLOWED_SEARCH_MODES))
        raise ValueError(f"searchMode 必须是 {allowed} 之一，收到：{value!r}")
    return mode


def _normalize_legacy_compatibility(value):
    if value is None:
        return None
    if not isinstance(value, bool):
        raise ValueError("legacyCompatibility 必须是布尔值")
    return value


def resolve_area_collection_policy(source=None, request=None):
    """返回 (strategy, searchMode, legacyCompatibility)。

    request 的显式值优先于 source（批次里保存的上次生效策略），两者都缺省时使用
    旧版 Street View Download 360 兼容网格。request/source 同时接受 camelCase
    （桌面/服务端 JSON）与 snake_case（命令行风格）两种写法。
    """
    source = source if isinstance(source, dict) else {}
    request = request if isinstance(request, dict) else {}
    mode = request.get("collectionMode", source.get("collectionMode"))
    if mode is not None:
        if mode not in ("tile", "sample"):
            raise ValueError("collectionMode 必须是 tile 或 sample")
        return ("fast-geophoto", "geophoto", False) if mode == "tile" else ("dense-rpc-grid", "rpc", False)
    options = request.get("options") if isinstance(request.get("options"), dict) else {}
    explicit_search_mode = _normalize_search_mode(_first_value(
        request.get("searchMode"), request.get("search_mode"),
        _option_value(options, "searchMode", "search_mode"),
        source.get("searchMode"), source.get("search_mode")))
    strategy = _first_value(request.get("strategy"), options.get("strategy"), source.get("strategy"))
    if not strategy and explicit_search_mode:
        # 只给 search mode 时按 service-runtime 的 strategyFromLegacyOptions 反推策略。
        strategy = STRATEGY_BY_SEARCH_MODE.get(explicit_search_mode, LEGACY_STRATEGY)
    strategy = str(strategy or LEGACY_STRATEGY)
    search_mode = explicit_search_mode or SEARCH_MODE_BY_STRATEGY.get(strategy, LEGACY_SEARCH_MODE)
    legacy_compatibility = _normalize_legacy_compatibility(_first_value(
        request.get("legacyCompatibility"), request.get("legacy_compatibility"),
        _option_value(options, "legacyCompatibility", "legacy_compatibility"),
        source.get("legacyCompatibility"), source.get("legacy_compatibility")))
    return strategy, search_mode, True if legacy_compatibility is None else legacy_compatibility


def google_area_payload(request, source, coordinates, output_dir):
    """组装 POST /v1/area/jobs 的请求体。

    生效策略同时写回 source，便于批次清单展示以及后续重试沿用同一策略。
    """
    collection = google_collection_parameters(request, source)
    source.update(collection)
    if collection:
        source["crawlingDistanceMeters"] = collection["samplingIntervalMeters"]
    strategy, search_mode, legacy_compatibility = resolve_area_collection_policy(source, request)
    source["strategy"], source["searchMode"], source["legacyCompatibility"] = (
        strategy, search_mode, legacy_compatibility)
    region = region_parameters(coordinates if isinstance(coordinates, dict) else {"boundsCoordinates": coordinates})
    bounds = region.pop("boundsCoordinates", None)
    if not isinstance(coordinates, dict):
        bounds = coordinates
    return {
        "strategy": strategy,
        **collection,
        **region,
        **({"boundsCoordinates": [{"lng": point[0], "lat": point[1]} for point in bounds]} if bounds else {}),
        "crawlingDistanceMeters": source["crawlingDistanceMeters"],
        "options": {"outdoorOnly": source["outdoorOnly"], "searchType": SEARCH_TYPE,
                    "searchMode": search_mode, "legacyCompatibility": legacy_compatibility,
                    "includeHistory": source["includeHistory"], "proxyUrl": source.get("proxyUrl")},
        "filters": {"date": {"from": "", "to": ""}, "copyright": "", "sampleSize": 0,
                    "includeOutOfBounds": bool(collection and collection["resultBoundaryPolicy"] == "query-unit")},
        "outputDir": str(output_dir),
    }


def google_collection_parameters(request, source=None):
    source = source or {}
    mode = request.get("collectionMode", source.get("collectionMode"))
    if mode is None:
        return {}
    if mode not in ("tile", "sample"):
        raise ValueError("collectionMode 必须是 tile 或 sample")
    spacing = request.get("samplingIntervalMeters", source.get("samplingIntervalMeters",
                          request.get("crawlingDistanceMeters", source.get("crawlingDistanceMeters", 100))))
    if isinstance(spacing, bool) or not isinstance(spacing, (int, float)) or not 10 <= spacing <= 5000:
        raise ValueError("采样间隔必须在 10 至 5000 米之间")
    multiplier = request.get("radiusMultiplier", source.get("radiusMultiplier", 1))
    if isinstance(multiplier, bool) or multiplier not in (0.5, 1, 2):
        raise ValueError("半径倍数必须是 0.5、1 或 2")
    radius = spacing * multiplier if mode == "sample" else None
    if "searchRadiusMeters" in request and request["searchRadiusMeters"] != radius:
        raise ValueError("搜索半径与采样间隔及倍数不一致")
    saved_version = source.get("collectionPlannerVersion")
    if saved_version is None and (source.get("startedAt") or source.get("jobId")):
        saved_version = "gsv-collection-units-v1"
    version = request.get("collectionPlannerVersion") or saved_version
    if not version:
        raise ValueError("新的采集请求必须显式提供 collectionPlannerVersion（gsv-collection-units-v1 或 v2）")
    if version not in ("gsv-collection-units-v1", "gsv-collection-units-v2"):
        raise ValueError("不支持当前采集规划版本")
    boundary_policy = "region" if version == "gsv-collection-units-v1" else "query-unit"
    if request.get("resultBoundaryPolicy", boundary_policy) != boundary_policy:
        raise ValueError("结果边界规则与采集规划版本不一致")
    if source.get("startedAt") and not request.get("restart") and saved_version != version:
        raise ValueError("已开始的批次需要保持原有采集参数，请创建新批次")
    result = {"collectionMode": mode, "samplingIntervalMeters": spacing,
              "radiusMultiplier": multiplier, "searchRadiusMeters": radius,
              "historySpatialPolicy": "root-linked", "collectionPlannerVersion": version,
              "resultBoundaryPolicy": boundary_policy}
    for name in ("includeHistory", "includeAdjacent"):
        value = request.get(name, source.get(name, mode == "sample"))
        if not isinstance(value, bool):
            raise ValueError(f"{name} 必须是布尔值")
        if mode == "tile" and value:
            raise ValueError("瓦片采集仅支持当前覆盖记录")
        result[name] = value
    if source.get("startedAt") and not request.get("restart"):
        for name, value in result.items():
            if name in source and source[name] != value:
                raise ValueError("已开始的批次需要保持原有采集参数，请创建新批次")
    return result
