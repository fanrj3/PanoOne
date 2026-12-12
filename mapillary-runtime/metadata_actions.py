import hashlib
from pathlib import Path
import shutil
from json_storage import write_json

from operations import load_custom_operations, normalize_steps, validate_steps
from sessions import processing_input, read_manifest, session_lock


EXPORT_FILES = {"json": "images.json", "csv": "points.csv", "geojson": "points.geojson",
                "ids": "ids.txt", "groups": "groups.json"}


def run_metadata_action(request):
    root = Path(request["workspaceDir"]).expanduser().resolve()
    load_custom_operations(request.get("operationModules", []))
    manifest = read_manifest(root)
    with session_lock(root, manifest["id"]):
        manifest = read_manifest(root)
        inputs = processing_input(root, manifest, request)
        if request["action"] == "session_validate":
            if "flowRequirements" in request:
                from flow_files import validate_flow_requirements
                validate_flow_requirements(request["flowRequirements"])
            steps = normalize_steps(request.get("steps", []))
            checks = validate_steps(inputs["records"], steps, inputs["input_entry"]["provider"],
                                    context_data=inputs["context_data"])
            return {**checks, "revision": inputs["input_revision"],
                    "inputCount": len(inputs["records"]),
                    "fieldCheckScope": "input-revision", "executesOperations": False}
        if request["action"] != "session_export":
            raise ValueError("元信息操作不受支持")
        target = Path(request["outputDir"]).expanduser().resolve()
        if target == root or target == inputs["directory"] or target in inputs["directory"].parents:
            raise ValueError("请选择独立的结果导出目录")
        formats = request.get("formats", ["json", "csv", "geojson", "ids"])
        if not isinstance(formats, list) or not formats or any(value not in EXPORT_FILES for value in formats):
            raise ValueError("导出格式需要使用 json、csv、geojson、ids 或 groups 数组")
        selected = [(name, inputs["directory"] / EXPORT_FILES[name]) for name in dict.fromkeys(formats)]
        for _, source in selected:
            if not source.is_file():
                raise ValueError(f"当前结果没有导出文件：{source.name}")
        if target.exists() and (not target.is_dir() or any(target.iterdir())):
            raise ValueError("结果导出目录必须为空目录或尚未存在")
        target.mkdir(parents=True, exist_ok=True)
        files, hashes = {}, {}
        # 保留采集对应关系，使导出的影像仍能按原采样点选择。
        for name, source in selected:
            destination = target / source.name
            shutil.copyfile(source, destination)
            files[name] = str(destination)
            hashes[name] = hashlib.sha256(destination.read_bytes()).hexdigest()
        if "json" in formats:
            destination = target / "group-relations.json"
            write_json(destination, inputs["context_data"])
            files["relations"] = str(destination)
            hashes["relations"] = hashlib.sha256(destination.read_bytes()).hexdigest()
        return {"directory": str(target), "files": files, "sha256": hashes,
                "revision": inputs["input_revision"], "count": len(inputs["records"])}
