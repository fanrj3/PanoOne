import hashlib
from pathlib import Path
import sys

from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from shapely.geometry import mapping

from flow_files import _flow, _read, _relative_asset
from session_sources import region_geometry


PARAMETER_TYPES = {
    "string": {"type": "string"},
    "number": {"type": "number"},
    "integer": {"type": "integer"},
    "boolean": {"type": "boolean"},
    "array": {"type": "array"},
    "geojson": {"type": "object"},
}


def _validated_parameters(template, supplied):
    declarations = {item["name"]: item for item in template["parameters"]}
    if len(declarations) != len(template["parameters"]):
        raise ValueError("工作流参数名称重复")
    schema = {
        "type": "object",
        "properties": {name: PARAMETER_TYPES[item["type"]] for name, item in declarations.items()},
        "required": [name for name, item in declarations.items() if item["required"]],
        "additionalProperties": False,
    }
    if error := next(Draft202012Validator(schema).iter_errors(supplied), None):
        raise ValueError(f"工作流参数无效：{error.json_path} {error.message}")
    return supplied


def _parameter(supplied, name, expected):
    value = supplied.get(name)
    if not Draft202012Validator(PARAMETER_TYPES[expected]).is_valid(value):
        raise ValueError(f"工作流引用的参数 {name} 需要提供 {expected} 值")
    return value


def _existing_asset(directory, name):
    path = _relative_asset(directory, name)
    if not path.is_file():
        raise ValueError(f"工作流中没有资源文件：{name}")
    return path


def validate_workflow(request):
    path = Path(request["path"]).expanduser().resolve()
    template = _read(path)
    root = Path(sys._MEIPASS) / "runtime-source" if getattr(sys, "frozen", False) else Path(__file__).resolve().parent.parent
    schema_dir = root / "schemas"
    flow_schema = _read(schema_dir / "flow-3.json")
    registry = Registry().with_resource(flow_schema["$id"], Resource.from_contents(flow_schema))
    validator = Draft202012Validator(_read(schema_dir / "workflow-1.json"), registry=registry)
    if error := next(validator.iter_errors(template), None):
        raise ValueError(f"工作流格式无效：{error.json_path} {error.message}")

    supplied = _validated_parameters(template, request.get("parameters", {}))
    source = template["source"]
    flow_ref = template["flow"]
    flow_path = _existing_asset(path.parent, flow_ref) if isinstance(flow_ref, str) else None
    flow = _flow(_read(flow_path) if flow_path else flow_ref)
    if "sources" in flow and source["namespace"] not in flow["sources"]:
        raise ValueError("工作流的数据来源与处理流程不一致")
    flow_directory = flow_path.parent if flow_path else path.parent
    for name, expected in flow.get("assets", {}).items():
        asset = _existing_asset(flow_directory, name)
        with asset.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                raise ValueError(f"流程资源校验失败：{name}")
    result = {"name": template["name"], "source": source, "flow": flow,
              "flowPath": str(flow_path) if flow_path else None,
              "acquisition": dict(template["acquisition"]),
              "requires": template["requires"]}
    if source["mode"] == "region":
        region = template["region"]
        if "file" in region:
            geometry = _read(_existing_asset(path.parent, region["file"]))
        else:
            geometry = _parameter(supplied, region["parameter"], "geojson")
        result["region"] = mapping(region_geometry({"regionGeometry": geometry}))
    else:
        inputs = template["input"]
        if "files" in inputs:
            result["inputPaths"] = [str(_existing_asset(path.parent, name)) for name in inputs["files"]]
        else:
            files = _parameter(supplied, inputs["parameter"], "array")
            if not files or any(not isinstance(name, str) or not Path(name).is_absolute() or not Path(name).is_file()
                                for name in files):
                raise ValueError("工作流输入参数需要使用已存在的绝对文件路径数组")
            result["inputPaths"] = files
    if output := result["acquisition"].get("outputDir"):
        directory = _parameter(supplied, output["parameter"], "string")
        if not Path(directory).is_absolute():
            raise ValueError("工作流输出目录需要使用绝对路径")
        result["acquisition"]["outputDir"] = directory
    return result
