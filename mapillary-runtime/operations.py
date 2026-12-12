import copy
import hashlib
import importlib.util
import json
import math
import sys
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from jsonschema import Draft202012Validator
from referencing import Registry
from record_schema import validate_namespace
from source_catalog import (LEGACY_PROVIDERS, legacy_provider, operation_choices, operation_defaults,
                            source_fields, source_of, time as record_time, time_field)


API_VERSION = 1
OPERATION_API_VERSION = 2
FIELD_TYPES = {"text", "number", "file", "list", "choice", "json", "boolean"}
OPERATION_LOCALES = ("zh-CN", "en", "es", "ja")
_registry = {}
_loaded_modules = {}
_operation_sources = {}
_operation_plugins = {}
_plugin_versions = {}


@dataclass(frozen=True)
class Operation:
    name: str
    labels: tuple
    providers: tuple
    execute: Callable
    required_fields: tuple = ()
    defaults: dict = field(default_factory=dict)
    fields: tuple = ()
    description: str = ""
    api_version: int = API_VERSION
    version: str = "1"
    validate: Callable | None = None
    prepare: Callable | None = None
    requirements: Callable | None = None
    record_requirements: Callable | None = None
    split_field: str | None = None  # 记录组键字段名（如 time_group/grid_group），仅切分操作声明


@dataclass(frozen=True, kw_only=True)
class OperationV2:
    """Source capabilities determine availability. Row requirements run for each record."""

    name: str
    labels: dict
    execute: Callable
    requires: tuple = ()
    sources: str | tuple = "*"
    required_fields: tuple = ()
    defaults: dict = field(default_factory=dict)
    fields: dict = field(default_factory=lambda: {"type": "object", "additionalProperties": False})
    description: str = ""
    api_version: int = OPERATION_API_VERSION
    version: str = "1"
    validate: Callable | None = None
    prepare: Callable | None = None
    requirements: Callable | None = None
    record_requirements: Callable | None = None
    split_field: str | None = None
    validate_batch: Callable | None = None
    _legacy_fields: tuple | None = field(default=None, repr=False)


def _legacy_fields(operation):
    return operation.fields if isinstance(operation, Operation) else operation._legacy_fields


def _parameter_schema(fields, defaults):
    properties = {}
    required = []
    conditions = []
    for spec in fields:
        key, kind = spec["key"], spec["type"]
        schema = {"title": spec["label"]}
        if kind in ("text", "file", "choice"):
            schema["type"] = "string"
            if kind == "file":
                schema.update(format="file-path", minLength=1)
            if kind == "choice":
                schema["enum"] = spec["choices"]
        elif kind == "number":
            schema["type"] = "integer" if spec.get("integer") else "number"
            for bound, keyword in (("min", "minimum"), ("max", "maximum")):
                if bound in spec:
                    schema[keyword] = spec[bound]
        elif kind == "list":
            schema["type"] = "array"
            if spec.get("itemType"):
                schema["items"] = {"type": spec["itemType"]}
        else:
            schema["type"] = ["object", "array"] if kind == "json" else "boolean"
        if key in defaults:
            schema["default"] = defaults[key]
        properties[key] = schema
        if visibility := spec.get("visibleWhen"):
            conditions.append({
                "if": {"properties": {name: {"const": value} for name, value in visibility.items()},
                       "required": list(visibility)},
                "then": {"required": [key]},
            })
        else:
            required.append(key)
    result = {"type": "object", "properties": properties, "additionalProperties": False, "required": required}
    if conditions:
        result["allOf"] = conditions
    return result


def _schema_fields(schema):
    fields = []
    for key, spec in schema.get("properties", {}).items():
        spec = spec if isinstance(spec, dict) else {}
        kind = spec.get("type")
        entry = {"key": key, "label": spec.get("title") or key}
        if spec.get("enum") and all(isinstance(value, str) for value in spec["enum"]):
            entry.update(type="choice", choices=spec["enum"])
        elif kind in ("number", "integer"):
            entry.update(type="number", integer=kind == "integer")
            for bound, keyword in (("min", "minimum"), ("max", "maximum")):
                if keyword in spec:
                    entry[bound] = spec[keyword]
        elif kind == "string":
            entry["type"] = "file" if spec.get("format") == "file-path" else "text"
        elif kind == "array":
            entry["type"] = "list"
            if isinstance(spec.get("items"), dict) and spec["items"].get("type") in ("integer", "number", "string", "boolean"):
                entry["itemType"] = spec["items"]["type"]
        else:
            entry["type"] = "boolean" if kind == "boolean" else "json"
        fields.append(entry)
    return fields


def _supports_source(operation, source):
    if isinstance(operation, Operation):
        return legacy_provider(source) in operation.providers
    return ((operation.sources == "*" or source in operation.sources)
            and source_fields(source).issuperset(operation.requires))


def _callback_source(operation, source):
    return legacy_provider(source) if isinstance(operation, Operation) else source


def register_operation(operation):
    if not isinstance(operation, (Operation, OperationV2)):
        raise TypeError("处理操作必须使用 Operation 声明")
    legacy = isinstance(operation, Operation)
    if operation.api_version != (API_VERSION if legacy else OPERATION_API_VERSION):
        raise ValueError(f"处理操作接口版本不受支持：{operation.api_version}")
    if not operation.name or not operation.name.isascii() or not operation.name.isidentifier():
        raise ValueError("处理操作名称需要使用有效的 Python identifier")
    if operation.name in _registry:
        raise ValueError(f"处理操作名称重复：{operation.name}")
    labels = operation.labels if legacy else (
        [operation.labels.get(locale) for locale in OPERATION_LOCALES] if isinstance(operation.labels, dict) else [])
    if len(labels) != 4 or any(not isinstance(label, str) or not label for label in labels):
        raise ValueError("处理操作需要提供中文、英文、西班牙文和日文名称")
    if legacy:
        if not operation.providers or any(not isinstance(provider, str) or legacy_provider(provider) != provider
                                          for provider in operation.providers):
            raise ValueError("处理操作的数据来源无效")
    else:
        if operation.sources != "*" and (
            not isinstance(operation.sources, (list, tuple)) or not operation.sources
            or any(not isinstance(source, str) or not source or source_of(source) != source
                   for source in operation.sources)
        ):
            raise ValueError("处理操作的数据来源无效")
        if not isinstance(operation.requires, (list, tuple)) or any(
            not isinstance(key, str) or not key for key in operation.requires
        ):
            raise ValueError("操作所需的来源字段声明无效")
    if not callable(operation.execute):
        raise TypeError("处理操作需要提供 execute 函数")
    if not isinstance(operation.version, str) or not operation.version:
        raise ValueError("处理操作需要提供非空版本号")
    if any(not isinstance(key, str) or not key for key in operation.required_fields):
        raise ValueError("所需字段声明无效")
    specs = _legacy_fields(operation)
    if specs is None:
        if not isinstance(operation.fields, dict) or operation.fields.get("type") != "object":
            raise ValueError("处理操作参数需要使用 object JSON Schema")
        Draft202012Validator.check_schema(operation.fields)
        specs = _schema_fields(operation.fields)
    keys = set()
    for spec in specs:
        key = spec.get("key")
        if not isinstance(key, str) or not key or key == "name" or key in keys:
            raise ValueError("处理操作的参数名称无效或重复")
        if spec.get("type") not in FIELD_TYPES:
            raise ValueError(f"参数类型不受支持：{spec.get('type')}")
        if not isinstance(spec.get("label"), str) or not spec["label"]:
            raise ValueError(f"参数 {key} 需要提供显示名称")
        if spec["type"] == "choice" and not spec.get("choices"):
            raise ValueError(f"参数 {key} 需要提供 choices")
        keys.add(key)
    if set(operation.defaults) - keys:
        raise ValueError("默认参数包含没有声明的字段")
    for callback in (operation.validate, operation.prepare, operation.requirements, operation.record_requirements,
                     getattr(operation, "validate_batch", None)):
        if callback is not None and not callable(callback):
            raise TypeError("处理操作回调必须为函数")
    _registry[operation.name] = operation
    _operation_sources[operation.name] = {"kind": "registered"}


def load_custom_operations(paths):
    if not isinstance(paths, list) or any(not isinstance(path, str) or not path for path in paths):
        raise ValueError("operationModules 需要使用 Python 文件路径数组")
    dependencies = []
    for filename in paths:
        path = Path(filename).expanduser().resolve()
        if path.suffix.lower() != ".py":
            raise ValueError("自定义处理操作需要使用 Python 文件")
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        key = str(path)
        dependencies.append({"path": key, "sha256": digest})
        if key in _loaded_modules:
            if _loaded_modules[key] != digest:
                raise ValueError("自定义操作文件在当前运行期间发生修改，请重新启动元信息任务")
            continue
        previous_names = set(_registry)
        module_name = f"panoon_operation_{digest}_{hashlib.sha256(key.encode('utf-8')).hexdigest()[:16]}"
        spec = importlib.util.spec_from_file_location(module_name, path, submodule_search_locations=[str(path.parent)])
        if spec is None or spec.loader is None:
            raise ValueError(f"无法加载自定义操作文件：{path}")
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        registration = getattr(module, "register_operations", None)
        if not callable(registration):
            raise ValueError(f"自定义操作文件需要提供 register_operations(register) 函数：{path}")
        registration(register_operation)
        for name in set(_registry) - previous_names:
            _operation_sources[name] = {"kind": "custom", "path": key, "sha256": digest}
        _loaded_modules[key] = digest
    return dependencies


def catalog(provider):
    source = _check_source(provider)
    result = []
    for operation in _registry.values():
        if operation.name in ("only_pano", "only_perspective", "sample_by_frac", "sample_count"):
            continue
        if not _supports_source(operation, source):
            continue
        fields = _legacy_fields(operation)
        native_schema = fields is None
        if native_schema:
            fields = _schema_fields(operation.fields)
        fields = [dict(spec, choices=list(limited)) if (limited := operation_choices(source, operation.name, spec["key"])) is not None
                  else spec for spec in copy.deepcopy(list(fields))]
        defaults = _parameter_defaults(operation, source)
        legacy = isinstance(operation, Operation)
        labels = list(operation.labels) if legacy else [operation.labels[locale] for locale in OPERATION_LOCALES]
        providers = list(operation.providers) if legacy else [
            provider for namespace, provider in LEGACY_PROVIDERS.items() if _supports_source(operation, namespace)]
        entry = {"name": operation.name, "labels": labels, "label": labels[0],
                       "description": operation.description, "apiVersion": operation.api_version,
                       "version": operation.version, "providers": providers,
                       "operationSource": copy.deepcopy(_operation_sources[operation.name]),
                       "defaults": dict(defaults, name=operation.name),
                       "fields": fields, "requiredFields": list(operation.required_fields)}
        if not legacy:
            entry.update(requires=list(operation.requires),
                         sources="*" if operation.sources == "*" else list(operation.sources),
                         parameterSchema=copy.deepcopy(operation.fields) if native_schema else _parameter_schema(fields, defaults))
        if operation.name in _operation_plugins:
            entry["plugin"] = _operation_plugins[operation.name]
        result.append(entry)
    return result


def _check_source(provider):
    return source_of(validate_namespace(provider))


def field_value(row, name):
    value = row
    for key in name.split("."):
        if not isinstance(value, dict):
            return None
        value = value.get(key)
    if name == "captureType" and value is None:
        return row.get("capture_type")
    return value


def _numeric(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _field_source_reason(row, key):
    alias = "capture_type" if key == "captureType" else key
    validity = row.get("field_validity", {})
    sources = row.get("field_sources", {})
    if validity.get(key) is False or validity.get(alias) is False:
        return f"unverified:{key}"
    source = sources.get(key, sources.get(alias))
    if source in ("default", "probe", "search", "synthetic", "unknown"):
        return f"unverified:{key}"
    return None


def _capture_year(row, context):
    year = row.get("year")
    if (year is None and legacy_provider(context.source) is None
        and not _field_reason(row, time_field(context.source))):
        capture = context.time(row)
        return capture[0] if capture else None
    return year


def _field_reason(row, key, context=None):
    value = _capture_year(row, context) if key == "year" and context is not None else field_value(row, key)
    if value is None or value == "" or value == [] or value == {}:
        return f"missing:{key}"
    source_reason = _field_source_reason(row, key)
    if source_reason:
        return source_reason
    if key in ("year", "captured_at"):
        date_reason = _field_source_reason(row, "date")
        if date_reason:
            return date_reason
    if key in ("latitude", "longitude"):
        if row.get("location_source") in ("probe", "search", "default", "unknown"):
            return f"unverified:{key}"
        limit = 90 if key == "latitude" else 180
        if not _numeric(value) or not -limit <= value <= limit:
            return f"invalid:{key}"
    elif key in ("width", "height", "year"):
        if not _numeric(value) or not float(value).is_integer() or value <= 0 or (key == "year" and value > 9999):
            return f"invalid:{key}"
    elif key == "heading":
        if not _numeric(value) or not 0 <= value <= 360:
            return f"invalid:{key}"
    elif key == "captured_at":
        if not _numeric(value) or value < 0:
            return f"invalid:{key}"
    elif key == "is_pano":
        if not isinstance(value, bool):
            return f"invalid:{key}"
    elif key == "captureType":
        if value not in ("current", "historic", "adjacent"):
            return f"invalid:{key}"
    elif key in ("id", "sequence", "copyright") and (not isinstance(value, str) or not value.strip()):
        return f"invalid:{key}"
    return None


def _parameter_defaults(operation, source):
    defaults = {}
    if _legacy_fields(operation) is None:
        defaults = {key: spec["default"] for key, spec in operation.fields.get("properties", {}).items()
                    if isinstance(spec, dict) and "default" in spec}
    return copy.deepcopy({**defaults, **operation.defaults, **operation_defaults(source, operation.name)})


def _parameters(operation, step, source):
    if not isinstance(step, dict):
        raise ValueError("处理步骤需要使用对象")
    if "plugin" in step and step["plugin"] != _operation_plugins.get(operation.name):
        raise ValueError(f"{operation.name} 不属于插件 {step['plugin']}")
    specs = _legacy_fields(operation)
    overrides = {key: value for key, value in step.items() if key not in ("name", "plugin")}
    params = _parameter_defaults(operation, source) | copy.deepcopy(overrides)
    if specs is None:
        validator = Draft202012Validator(operation.fields, registry=Registry())
        if error := next(validator.iter_errors(params), None):
            raise ValueError(f"{operation.name} 的参数无效：{error.json_path} {error.message}")
        if operation.validate:
            operation.validate(params, source)
        return params
    declared = {spec["key"] for spec in specs}
    unknown = set(overrides) - declared
    if unknown:
        raise ValueError(f"{operation.name} 包含未知参数：{', '.join(sorted(unknown))}")
    for spec in specs:
        key, kind = spec["key"], spec["type"]
        if spec.get("visibleWhen") and any(params.get(name) != value for name, value in spec["visibleWhen"].items()):
            params.pop(key, None)
            continue
        if key not in params:
            raise ValueError(f"缺少处理参数：{key}")
        value = params[key]
        if kind in ("text", "file", "choice") and not isinstance(value, str):
            raise ValueError(f"{key} 必须为字符串")
        if kind in ("file", "choice") and not value:
            raise ValueError(f"{key} 不能为空")
        if kind == "number":
            if not _numeric(value):
                raise ValueError(f"{key} 必须为有限数值")
            if spec.get("integer") and not float(value).is_integer():
                raise ValueError(f"{key} 必须为整数")
            if "min" in spec and value < spec["min"] or "max" in spec and value > spec["max"]:
                raise ValueError(f"{key} 超出允许范围")
        if kind == "list" and not isinstance(value, list):
            raise ValueError(f"{key} 必须为数组")
        if kind == "choice" and value not in spec["choices"]:
            raise ValueError(f"{key} 的选项不受支持：{value}")
        if kind == "boolean" and not isinstance(value, bool):
            raise ValueError(f"{key} 必须为布尔值")
        if kind == "json" and not isinstance(value, (dict, list)):
            raise ValueError(f"{key} 必须为 JSON 对象或数组")
    if operation.validate:
        operation.validate(params, _callback_source(operation, source))
    return params


class OperationContext:
    def __init__(self, provider, dependencies, base_dir=None, shared=None, artifacts=None, step_index=0):
        self.provider = legacy_provider(provider) or provider
        self.source = source_of(provider)
        self.dependencies = dependencies
        self.data = {}
        self.base_dir = Path(base_dir) if base_dir else None
        self.shared = shared if shared is not None else {}
        self.artifacts = artifacts if artifacts is not None else {}
        self.step_index = step_index
        self.report = {}

    def time(self, row):
        """(year, month, day, precision) of a record's capture time, whichever shape the source stores (design §9.2)."""
        return record_time(row, self.source)

    def read_file(self, filename):
        path = Path(filename).expanduser()
        if not path.is_absolute() and self.base_dir:
            path = self.base_dir / path
        path = path.resolve()
        content = path.read_bytes()
        self.dependencies.append({"path": str(path), "sha256": hashlib.sha256(content).hexdigest()})
        return content.decode("utf-8-sig")


def operation_context(operation, params, provider, dependencies, context_data=None, artifacts=None, step_index=0):
    source = _operation_sources[operation.name]
    base_dir = Path(source["path"]).parent if source.get("path") else None
    if base_dir:
        fields = _legacy_fields(operation)
        for spec in _schema_fields(operation.fields) if fields is None else fields:
            if spec["type"] == "file" and params.get(spec["key"]):
                path = Path(params[spec["key"]]).expanduser()
                if not path.is_absolute():
                    params[spec["key"]] = str((base_dir / path).resolve())
    return OperationContext(provider, dependencies, base_dir, context_data, artifacts, step_index)


def _check_pipeline_input(records, steps, provider):
    source = _check_source(provider)
    stored_provider = legacy_provider(source) or source
    if not isinstance(records, list) or not isinstance(steps, list):
        raise ValueError("元信息和处理步骤需要使用数组")
    if any(not isinstance(row, dict) or row.get("provider") != stored_provider for row in records):
        raise ValueError("处理输入必须来自当前元信息批次的单一数据来源")
    return source, stored_provider


def validate_steps(records, steps, provider, context_data=None):
    source, _ = _check_pipeline_input(records, steps, provider)
    reports, dependencies = [], []
    for index, step in enumerate(normalize_steps(steps), 1):
        if step.get("name") not in _registry:
            raise ValueError(f"未知处理操作：{step.get('name')}")
        operation = _registry[step["name"]]
        if not _supports_source(operation, source):
            raise ValueError(f"{provider} 不支持处理操作 {operation.name}")
        params = _parameters(operation, step, source)
        context = operation_context(operation, params, source, dependencies, context_data, step_index=index)
        if operation.prepare:
            operation.prepare(params, context)
        required = list(dict.fromkeys(["id", *operation.required_fields,
                     *(operation.requirements(params, _callback_source(operation, source)) if operation.requirements else [])]))
        failures = Counter()
        excluded = 0
        for row in records:
            reasons = [reason for key in required if (reason := _field_reason(row, key, context))]
            if not reasons and operation.record_requirements:
                reasons = operation.record_requirements(row, params, context)
            if reasons:
                excluded += 1
                failures.update(set(reasons))
        validate_batch = getattr(operation, "validate_batch", None)
        group_validation = validate_batch(records, params, context) if validate_batch else None
        reports.append({"name": operation.name, "stepIndex": index, "parameters": params,
                        "requiredFields": required, "eligible": len(records) - excluded, "unsupported": excluded,
                        "unsupportedDetails": dict(sorted(failures.items())), "evaluationInput": "input_revision",
                        "priorStepOutputEvaluated": False, "groupValidation": group_validation})
    return {"valid": True, "steps": reports, "dependencies": dependencies,
            "evaluationInput": "input_revision", "executed": False}


def execute_steps(records, steps, provider, emit, context_data=None, artifacts=None):
    source, stored_provider = _check_pipeline_input(records, steps, provider)
    prepared = []
    for step in steps:
        if not isinstance(step, dict) or step.get("name") not in _registry:
            raise ValueError(f"未知处理操作：{step.get('name') if isinstance(step, dict) else step}")
        operation = _registry[step["name"]]
        if not _supports_source(operation, source):
            raise ValueError(f"{provider} 不支持处理操作 {operation.name}")
        prepared.append((operation, _parameters(operation, step, source)))
    current = copy.deepcopy(records)
    reports, dependencies = [], []
    for index, (operation, params) in enumerate(prepared):
        context = operation_context(operation, params, source, dependencies, context_data, artifacts, index + 1)
        if operation.prepare:
            operation.prepare(params, context)
        required = list(operation.required_fields)
        if operation.requirements:
            additional = operation.requirements(params, _callback_source(operation, source))
            if not isinstance(additional, (list, tuple)) or any(not isinstance(key, str) or not key for key in additional):
                raise ValueError(f"{operation.name} 的 requirements 必须返回字段名称数组")
            required.extend(additional)
        required = list(dict.fromkeys(["id", *required]))
        eligible, excluded, reasons = [], [], Counter()
        for row in current:
            failures = [reason for key in required if (reason := _field_reason(row, key, context))]
            if operation.record_requirements and not failures:
                additional = operation.record_requirements(row, params, context)
                if not isinstance(additional, (list, tuple)) or any(not isinstance(reason, str) or not reason for reason in additional):
                    raise ValueError(f"{operation.name} 的 record_requirements 必须返回原因字符串数组")
                failures.extend(additional)
            failures = list(dict.fromkeys(failures))
            if failures:
                excluded.append({"id": row.get("id"), "reasons": failures})
                reasons.update(failures)
            else:
                eligible.append(row)
        before = len(current)
        eligible.sort(key=lambda row: row["id"])
        expected = Counter(row["id"] for row in eligible)
        emit(stage="process", phase="step", step=operation.name, stepIndex=index + 1,
             stepTotal=len(prepared), completed=index, total=len(prepared), images=len(current))
        from runtime_logging import operation as logging_operation
        with logging_operation(operation.name) as logger:
            logger.record_event("info", "configuration.applied", "元信息处理配置生效", {
                "action": operation.name, "configuration": params, "recordCount": len(eligible),
                "configurationSource": "processing-step", "version": str(operation.version)})
            result = operation.execute(copy.deepcopy(eligible), params, context)
        if not isinstance(result, list) or any(not isinstance(row, dict) for row in result):
            raise ValueError(f"{operation.name} 必须返回影像记录数组")
        if any(row.get("provider") != stored_provider or _field_reason(row, "id") for row in result):
            raise ValueError(f"{operation.name} 返回无效的来源或影像 ID")
        actual = Counter(row["id"] for row in result)
        if any(count > expected[key] for key, count in actual.items()):
            raise ValueError(f"{operation.name} 返回了输入范围之外的影像或额外重复记录")
        report = {"name": operation.name, "version": operation.version,
                  "operationSource": copy.deepcopy(_operation_sources[operation.name]), "before": before,
                  "unsupported": len(excluded), "unsupportedCount": len(excluded), "eligible": len(eligible),
                  "filtered": len(eligible) - len(result), "after": len(result),
                  "removed": before - len(result), "unsupportedReasons": dict(sorted(Counter(
                      key for item in excluded for key in {reason.split(":", 1)[-1] for reason in item["reasons"]}).items())),
                  "unsupportedDetails": dict(sorted(reasons.items())),
                  "excludedRecords": excluded, **context.report}
        reports.append(report)
        current = result
        emit(stage="process", phase="step-complete", step=operation.name, stepIndex=index + 1,
             stepTotal=len(prepared), completed=index + 1, total=len(prepared), images=len(current), report=report)
    return current, reports, dependencies


def normalize_steps(steps):
    if not isinstance(steps, list):
        raise ValueError("处理步骤需要使用数组")
    result = []
    for step in steps:
        if not isinstance(step, dict):
            raise ValueError("处理步骤需要使用对象")
        value = dict(step)
        name = value.get("name")
        if name in ("only_pano", "only_perspective"):
            value.update(name="filter_image_type", image_type="panorama" if name == "only_pano" else "perspective")
        elif name == "sample_count":
            value.update(name="random_sample", mode="count")
        elif name == "sample_by_frac":
            frac = value.get("frac", 0.3)
            if _numeric(frac) and frac > 1 and float(frac).is_integer():
                value.pop("frac", None)
                value.update(name="random_sample", mode="count", count=int(frac))
            else:
                value.update(name="random_sample", mode="fraction")
        result.append(value)
    return result


def final_split_field(steps):
    """返回处理链最后一步的切分组键字段名；最后一步不是切分操作时返回 None。"""
    if not isinstance(steps, list) or not steps:
        return None
    step = steps[-1]
    operation = _registry.get(step.get("name")) if isinstance(step, dict) else None
    return operation.split_field if operation is not None else None


def _load_builtin_operations():
    plugin_id = "panoone.ops-core"
    package = Path(__file__).resolve().parent.parent / "plugins" / plugin_id
    if getattr(sys, "frozen", False):
        package = Path(sys._MEIPASS) / "runtime-source" / "plugins" / plugin_id
    manifest = json.loads((package / "plugin.json").read_bytes())
    if manifest["id"] != plugin_id:
        raise ValueError(f"核心操作包标识不匹配：{manifest['id']}")

    def read_verified(relative):
        path = package / relative
        payload = path.read_bytes()
        if hashlib.sha256(payload).hexdigest() != manifest["files"][relative]:
            raise ValueError(f"核心操作包文件校验失败：{relative}")
        return payload

    contributions = manifest["contributes"]
    names = {item["name"] for item in contributions["operations"]}
    translations = {locale: json.loads(read_verified(f"i18n/{locale}.json")) for locale in OPERATION_LOCALES}
    if any(set(messages) != names for messages in translations.values()):
        raise ValueError("核心操作包的翻译和操作清单不一致")
    labels = {name: {locale: translations[locale][name] for locale in OPERATION_LOCALES} for name in names}

    entry = "main.py"
    namespace = {"__name__": "panoone_ops_core", "__file__": str(package / entry)}
    exec(compile(read_verified(entry), namespace["__file__"], "exec"), namespace)
    before = set(_registry)
    namespace["register_operations"](register_operation, labels)
    registered = _registry.keys() - before
    if registered != names:
        raise ValueError("核心操作包注册的操作和清单不一致")
    for name in registered:
        _operation_sources[name] = {"kind": "builtin"}
        _operation_plugins[name] = plugin_id
    _plugin_versions[plugin_id] = manifest["version"]


def operation_plugin_versions():
    return dict(_plugin_versions)


_load_builtin_operations()
