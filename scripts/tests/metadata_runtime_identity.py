import importlib.metadata
import sys

from panoon_sdk import Operation


def record_runtime(records, params, context):
    versions = {name: importlib.metadata.version(name) for name in ("requests", "jsonschema", "packaging")}
    return [dict(row, processing_python=sys.executable, processing_frozen=bool(getattr(sys, "frozen", False)),
                 processing_versions=versions) for row in records]


def register_operations(register):
    register(Operation(
        name="verify_runtime_identity",
        labels=("验证运行环境", "Verify runtime environment", "Verificar entorno", "実行環境を確認"),
        providers=("mapillary",),
        execute=record_runtime,
        version="1.0.0",
    ))
