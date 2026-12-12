"""What the data engine knows about each source (design §6.2, §6.3, §9.2).

Built-in operations read source facts from here instead of branching on the
provider name. Project field declarations supply names, types and semantics.
The two legacy source entries also describe capture-time storage and
compatibility defaults until the first-party migrations in M4 and M5.
"""

import calendar
from datetime import datetime, timezone
import re

# Stored provider name → source namespace (design §6.2: `source` is derived for existing data).
LEGACY_SOURCES = {"google": "gsv", "mapillary": "mapillary"}
LEGACY_PROVIDERS = {source: provider for provider, source in LEGACY_SOURCES.items()}

_COMMON_FIELDS = frozenset({"id", "source_id", "latitude", "longitude", "geometry.point",
                            "time", "time.year", "year", "heading", "width", "height"})
_DECLARED_TYPES = {"string", "number", "integer", "boolean", "array", "object", "json"}
_DERIVED_FIELDS = {"source", "provider", "key", "kind"}

CATALOGS = {
    "gsv": {
        "label": "Google",
        "fields": _COMMON_FIELDS | {"date", "month", "day", "captured_at", "copyright", "captureType"},
        # Time is stored as date parts ({year, month, day?}); a day is not always known.
        "time": {"field": "date", "nativePrecision": "month", "precisions": ["month", "day"]},
        "operationDefaults": {
            "remove_missing_fields": {"required_fields": ["year", "latitude", "longitude"]},
            "filter_copyright": {"text": "Google"},
        },
        "operationChoices": {"filter_by_labels": {"scope": ["image"]}},
    },
    "mapillary": {
        "label": "Mapillary",
        "fields": _COMMON_FIELDS | {"captured_at", "is_pano", "image_type", "sequence", "sequence_id"},
        # Time is stored as UTC epoch milliseconds.
        "time": {"field": "captured_at", "nativePrecision": "timestamp", "precisions": ["month", "day", "timestamp"]},
        "operationDefaults": {},
        "operationChoices": {},
    },
}


def source_of(provider):
    """The source namespace for a stored provider name."""
    return LEGACY_SOURCES.get(provider, provider)


def legacy_provider(source):
    return LEGACY_PROVIDERS.get(source_of(source))


def source_fields(source):
    return catalog(source).get("fields", frozenset({"id", "source_id"}))


def declared_fields(value):
    if not isinstance(value, list) or len(value) > 200:
        raise ValueError("来源字段目录需要包含至多 200 条字段声明")
    result = {}
    for item in value:
        if not isinstance(item, dict):
            raise ValueError("来源字段声明需要使用对象")
        key, kind, label = (item.get(name) for name in ("name", "type", "label"))
        if (not isinstance(key, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,99}", key)
            or key in result or key in _DERIVED_FIELDS or not isinstance(kind, str) or kind not in _DECLARED_TYPES
            or not isinstance(label, dict) or not label.get("en")
            or any(not isinstance(text, str) or not text for text in label.values())):
            raise ValueError("来源字段目录包含无效或重复的声明")
        entry = {"key": key, "declaredType": kind, "label": label}
        if isinstance(item.get("unit"), str) and item["unit"]:
            entry["unit"] = item["unit"]
        if isinstance(item.get("semantics"), list) and all(isinstance(value, str) and value for value in item["semantics"]):
            entry["semantics"] = item["semantics"]
        result[key] = entry
    return list(result.values())


def apply_declared_fields(provider, fields, geometry=None):
    if not fields and geometry is None:
        return
    namespace = source_of(provider)
    current = catalog(provider)
    available = set(source_fields(provider))
    for field in fields:
        available.add(field["key"])
        available.update(field.get("semantics", []))
    if geometry == "point":
        available.update(("geometry.point", "latitude", "longitude"))
    if "captured_at" in available or "date" in available:
        available.update(("time", "time.year"))
    elif "year" in available:
        available.add("time.year")
    time = current["time"]
    if not time and "date" in available and "captured_at" not in available:
        time = {"field": "date", "nativePrecision": "month", "precisions": ["month", "day"]}
    CATALOGS[namespace] = dict(current, fields=available, time=time)


def merge_field_catalog(observed, declared, limit=200):
    observed_by_key = {item["key"]: item for item in observed}
    merged = {item["key"]: {**observed_by_key.get(item["key"], {"types": {}, "count": 0, "examples": []}), **item}
              for item in declared}
    for item in observed:
        merged.setdefault(item["key"], item)
    return list(merged.values())[:limit]


def catalog(provider):
    return CATALOGS.get(source_of(provider), {"label": provider, "time": {}, "operationDefaults": {}, "operationChoices": {}})


def time_field(provider):
    """The field that holds a record's capture time: "date" (date parts) or "captured_at" (epoch ms)."""
    return catalog(provider)["time"].get("field", "captured_at")


def native_precision(provider):
    return catalog(provider)["time"].get("nativePrecision", "timestamp")


def time_precisions(provider):
    return list(catalog(provider)["time"].get("precisions", ["month", "day", "timestamp"]))


def operation_defaults(provider, operation):
    """Defaults a source sets for one operation's parameters."""
    return catalog(provider)["operationDefaults"].get(operation, {})


def operation_choices(provider, operation, key):
    """The choices a source allows for one operation parameter, or None for all."""
    return catalog(provider)["operationChoices"].get(operation, {}).get(key)


def time_parts(row, provider):
    """(year, month, day) of a record's capture time; day may be None for date parts.

    Raises for a captured_at that cannot be read, as callers check validity first.
    """
    if time_field(provider) == "captured_at":
        captured = datetime.fromtimestamp(row["captured_at"] / 1000, tz=timezone.utc)
        return captured.year, captured.month, captured.day
    value = row.get("date") or {}
    return value.get("year"), value.get("month"), value.get("day")


def time(row, provider):
    """(year, month, day, precision) of a record's capture time, or None when it has none (design §9.2)."""
    try:
        year, month, day = time_parts(row, provider)
    except (KeyError, TypeError, ValueError, OverflowError, OSError):
        return None
    if not isinstance(year, int) or isinstance(year, bool):
        return None
    if time_field(provider) == "captured_at":
        return year, month, day, "millisecond"
    valid_month = isinstance(month, int) and not isinstance(month, bool) and 1 <= month <= 12
    valid_day = valid_month and isinstance(day, int) and not isinstance(day, bool) and 1 <= day <= calendar.monthrange(year, month)[1]
    return year, month if valid_month else None, day if valid_day else None, "day" if valid_day else "month" if valid_month else "year"
