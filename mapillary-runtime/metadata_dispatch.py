import json
import os
from pathlib import Path
import subprocess
import sys

from extension_packages import handle_extension_request, resolve_operation_modules, runtime_environment


EXTENSION_ACTIONS = {"extension_install", "extension_list", "extension_validate"}
MANIFEST_ACTIONS = {"session_rename", "result_rename", "session_restore_manifest"}
SETTING_KEYS = ("operationModules", "extensions", "extensionsDir", "extensionPython")


def restore_extension_settings(request):
    directory = request.get("workspaceDir")
    if not directory or not str(request.get("action", "")).startswith("session_"):
        return
    path = Path(directory).expanduser().resolve() / "session.json"
    if not path.is_file():
        return
    manifest = json.loads(path.read_text(encoding="utf-8"))
    revision = request.get("revision", "raw")
    if revision == "raw":
        batch = next((item for item in manifest.get("batches", []) if item["id"] == request.get("batchId")), None)
        if request.get("batchId") and batch is None:
            raise ValueError("session 中没有所选元信息批次")
        revision = batch.get("rawRevision") if batch else manifest.get("rawRevision")
    entry = next((item for item in manifest.get("revisions", []) + manifest.get("rawRevisions", [])
                  if item["id"] == revision), {})
    if request.get("action") in ("session_process", "session_preview", "session_validate") and entry.get("provider"):
        request["_inputProvider"] = entry["provider"]
        batch = next((item for item in manifest.get("batches", []) if item["id"] == entry.get("batchId")), None)
        if batch:
            from source_catalog import apply_declared_fields
            source = batch.get("source", {})
            apply_declared_fields(entry["provider"], source.get("declaredFields", []), source.get("geometryType"))
    for key in SETTING_KEYS:
        if key not in request and key in entry:
            request[key] = entry[key]


def dispatch_extensions(request, emit):
    if request.get("action") in MANIFEST_ACTIONS:
        return False
    if request.get("action") in EXTENSION_ACTIONS:
        emit(workspace=handle_extension_request(request))
        return True
    restore_extension_settings(request)
    if request.get("flowPath"):
        from flow_files import import_flow
        actual_provider = request.get("_inputProvider")
        dataset = Path(request["workspaceDir"]).expanduser().resolve() / "dataset.json" if request.get("workspaceDir") else None
        if dataset and dataset.is_file() and not str(request.get("action", "")).startswith("session_"):
            actual_provider = json.loads(dataset.read_text(encoding="utf-8"))["provider"]
        from source_catalog import source_of
        if request.get("provider") and actual_provider and source_of(request["provider"]) != source_of(actual_provider):
            raise ValueError("流程来源与处理请求不一致")
        imported = import_flow(dict(request, path=request["flowPath"], _inputProvider=actual_provider))["flow"]
        request["steps"] = imported["steps"]
        for key in ("operationModules", "extensions"):
            request[key] = list(dict.fromkeys([*imported.get(key, []), *request.get(key, [])]))
        for key in ("extensionsDir", "extensionPython"):
            request[key] = request.get(key) or imported.get(key)
        if request.get("action") == "flow_export":
            request["flow"] = dict(imported, **{key: request.get(key) for key in SETTING_KEYS})
        request.pop("flowPath")
    request.setdefault("_requestedOperationModules", request.get("operationModules", []))
    resolved = resolve_operation_modules(dict(request, operationModules=request["_requestedOperationModules"]))
    request["operationModules"] = resolved["paths"]
    request["_extensionDependencies"] = resolved["dependencies"]
    python = resolved.get("python")
    if not python or Path(python).resolve() == Path(sys.executable).resolve():
        return False
    if os.environ.get("PANOON_METADATA_CHILD") == "1":
        raise RuntimeError("扩展运行环境与请求的 Python 不一致")
    environment = dict(runtime_environment(), PANOON_METADATA_CHILD="1")
    # 整个处理请求使用相同环境，父进程保留原有输出通道。
    with subprocess.Popen([python, "-u", resolved["runtimeScript"]], stdin=subprocess.PIPE,
                          encoding="utf-8", env=environment) as child:
        json.dump(request, child.stdin, ensure_ascii=False, allow_nan=False)
        child.stdin.close()
        return_code = child.wait()
    if return_code:
        raise subprocess.CalledProcessError(return_code, [python, resolved["runtimeScript"]])
    return True
