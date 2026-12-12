"""Record identity and source record validation shared by the data engine."""

from functools import lru_cache
import json
from pathlib import Path
import re
import sys

from jsonschema import Draft202012Validator

from source_catalog import legacy_provider, source_of


RECORD_SCHEMA_VERSION = 1
RECORD_VIEW_FIELDS = ("source", "key", "kind")


def validate_namespace(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", value):
        raise ValueError("记录的数据来源标识无效")
    return value


def record_identity(record):
    namespace = source_of(record.get("provider") or record.get("source") or "unknown")
    kind = record.get("kind") if legacy_provider(namespace) is None else None
    if not kind:
        image_type = record.get("image_type")
        if image_type in ("panorama", "perspective"):
            kind = image_type
        elif isinstance(record.get("is_pano"), bool):
            kind = "panorama" if record["is_pano"] else "perspective"
        else:
            kind = "other"
    return namespace, f"{namespace}:{record['id']}", kind


@lru_cache
def _validator():
    root = Path(sys._MEIPASS) / "runtime-source" if getattr(sys, "frozen", False) else Path(__file__).resolve().parent.parent
    schema = json.loads((root / "schemas" / "record-1.json").read_bytes())
    return Draft202012Validator(schema)


def validate_plugin_record(record, namespace):
    if record.get("source", namespace) != namespace:
        raise ValueError("记录声明的数据来源与插件不一致")
    if error := next(_validator().iter_errors(record), None):
        raise ValueError(f"记录字段不符合 schema v1：{error.json_path}")
    return record


def normalize_canonical_record(record, namespace):
    validate_namespace(namespace)
    if legacy_provider(namespace) is not None:
        raise ValueError("记录批次需要使用该来源的旧 provider 标识")
    if not isinstance(record, dict) or record.get("provider", namespace) != namespace:
        raise ValueError("记录的数据来源与批次不一致")
    row = dict(record, provider=namespace, source=record.get("source", namespace))
    validate_plugin_record(row, namespace)
    row.setdefault("source_id", row["id"])
    row.setdefault("kind", record_identity(row)[2])
    row.pop("key", None)
    return row
