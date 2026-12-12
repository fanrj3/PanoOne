import copy
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import uuid

from jsonschema import Draft202012Validator
from packaging.specifiers import InvalidSpecifier, SpecifierSet
from packaging.version import Version

from operations import catalog, load_custom_operations, normalize_steps, operation_plugin_versions
from extension_packages import extension_path, install_extension, installed_package, read_package, resolve_operation_modules, runtime_environment
from source_catalog import CATALOGS, LEGACY_SOURCES, legacy_provider, source_of


FLOW_VERSION = 3
FLOW_FORMAT = "panoone-flow"
LEGACY_FORMAT = "panoon-flow"
RUNTIME_KEYS = ("provider", "extensionsDir", "extensionPython", "dependencies")


def _read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def _validate_document(document):
    root = Path(sys._MEIPASS) / "runtime-source" if getattr(sys, "frozen", False) else Path(__file__).resolve().parent.parent
    schema = _read(root / "schemas" / "flow-3.json")
    if error := next(Draft202012Validator(schema).iter_errors(document), None):
        raise ValueError(f"流程格式无效：{error.json_path} {error.message}")


def _flow(value, *, runtime_input=False):
    if not isinstance(value, dict):
        raise ValueError("流程需要使用 JSON 对象")
    document = copy.deepcopy(value)
    version = value.get("schemaVersion", 1)
    if version in (1, 2) and value.get("format", LEGACY_FORMAT) == LEGACY_FORMAT:
        if value.get("provider") not in LEGACY_SOURCES:
            raise ValueError("旧流程需要声明有效的数据来源")
        document.update(format=FLOW_FORMAT, schemaVersion=FLOW_VERSION, sources=[source_of(value["provider"])])
        for key in RUNTIME_KEYS:
            document.pop(key, None)
    elif version == FLOW_VERSION and value.get("format") == FLOW_FORMAT:
        if runtime_input:
            for key in RUNTIME_KEYS:
                document.pop(key, None)
    else:
        raise ValueError("流程文件版本不受支持")
    _validate_document(document)
    document.setdefault("operationModules", [])
    document.setdefault("extensions", [])
    document["steps"] = normalize_steps(document["steps"])
    return document


def _version_matches(version, requirement):
    for alternative in requirement.split("||"):
        alternative = alternative.strip()
        if alternative == "*":
            return True
        if match := re.fullmatch(r"([~^])(\d+)\.(\d+)\.(\d+)", alternative):
            operator, major, minor, patch = match.groups()
            lower = [int(major), int(minor), int(patch)]
            upper_index = 1 if operator == "~" else next((index for index, value in enumerate(lower) if value), 2)
            upper = lower[:upper_index] + [lower[upper_index] + 1] + [0] * (2 - upper_index)
            alternative = f">={'.'.join(map(str, lower))},<{'.'.join(map(str, upper))}"
        else:
            tokens = re.sub(r"([<>=!]+)\s+", r"\1", alternative).replace(",", " ").split()
            alternative = ",".join(token if token.startswith(("<", ">", "!", "=")) and not re.match(r"^=[^=]", token)
                                   else "==" + token.lstrip("=") for token in tokens)
        if not alternative:
            raise ValueError(f"流程插件版本范围无效：{requirement}")
        try:
            if SpecifierSet(alternative).contains(Version(version), prereleases=True):
                return True
        except InvalidSpecifier as error:
            raise ValueError(f"流程插件版本范围无效：{requirement}") from error
    return False


def _check_plugin_requirements(flow):
    requirements = flow.get("requires", {}).get("plugins", {})
    if not requirements:
        return
    versions = operation_plugin_versions()
    for plugin_id, requirement in requirements.items():
        if plugin_id not in versions or not _version_matches(versions[plugin_id], requirement):
            raise ValueError(f"流程需要插件 {plugin_id} {requirement}，当前版本：{versions.get(plugin_id) or '未加载'}")


def validate_flow_requirements(requirements):
    flow = {"format": FLOW_FORMAT, "schemaVersion": FLOW_VERSION, "steps": [], "requires": requirements}
    _validate_document(flow)
    _check_plugin_requirements(flow)


def _relative_asset(directory, name):
    path = Path(name)
    if path.is_absolute() or ".." in path.parts:
        raise ValueError("流程资源需要使用包内相对路径")
    result = (directory / path).resolve()
    if not result.is_relative_to(directory.resolve()):
        raise ValueError("流程资源超出流程目录")
    return result


def configured_catalog(flow, source=None):
    source = source or flow["provider"]
    resolved = resolve_operation_modules(flow)
    if not resolved["python"]:
        load_custom_operations(resolved["paths"])
        return catalog(source)
    request = dict(flow, action="operations", source=source)
    result = subprocess.run([resolved["python"], "-u", resolved["runtimeScript"]],
                            input=json.dumps(request), text=True, encoding="utf-8", capture_output=True, check=True,
                            env=runtime_environment())
    events = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
    workspaces = [event["workspace"] for event in events if "workspace" in event]
    if not workspaces:
        raise RuntimeError("扩展环境没有返回操作目录")
    return workspaces[-1]["operations"]


def _flow_sources(flow, provider=None):
    restriction = flow.get("sources")
    if provider:
        source = source_of(provider)
        if source not in CATALOGS or (restriction is not None and source not in restriction):
            raise ValueError("流程来源与处理请求不一致")
        return [source]
    candidates = [source for source in (restriction if restriction is not None else CATALOGS) if source in CATALOGS]
    if not candidates:
        raise ValueError("流程没有可用的数据来源")
    return candidates


def _catalog_for_flow(flow, candidates):
    for source in candidates:
        operations = {item["name"]: item for item in configured_catalog(flow, source)}
        unsupported = [step for step in flow["steps"] if step["name"] not in operations or (
            "plugin" in step and operations[step["name"]].get("plugin") != step["plugin"])]
        if not unsupported:
            return source, operations
    step = unsupported[0]
    name = f"{step['plugin']}:{step['name']}" if "plugin" in step else step["name"]
    raise ValueError(f"当前来源没有处理操作：{name}")


def import_flow(request):
    path = Path(request["path"]).expanduser().resolve()
    original = _read(path)
    flow = _flow(original)
    _check_plugin_requirements(flow)
    candidates = _flow_sources(flow, request.get("_inputProvider") or request.get("source") or request.get("provider"))
    versioned = original.get("schemaVersion", 1) >= 2
    dependencies = ([{"path": name, "sha256": digest} for name, digest in flow.get("assets", {}).items()]
                    if original.get("schemaVersion") == FLOW_VERSION else original.get("dependencies", []))
    if not isinstance(dependencies, list):
        raise ValueError("流程依赖需要使用数组")
    verified = {}
    for item in dependencies:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str) or not isinstance(item.get("sha256"), str):
            raise ValueError("流程依赖缺少路径或 SHA256")
        asset = _relative_asset(path.parent, item["path"])
        if item["path"] in verified:
            raise ValueError(f"流程资源校验记录重复：{item['path']}")
        if hashlib.sha256(asset.read_bytes()).hexdigest() != item["sha256"]:
            raise ValueError(f"流程资源校验失败：{item['path']}")
        verified[item["path"]] = str(asset)

    def resolve_asset(name):
        if versioned:
            if name not in verified:
                raise ValueError(f"流程资源缺少校验记录：{name}")
            return verified[name]
        source = Path(name).expanduser()
        return str((path.parent / source).resolve())

    flow["operationModules"] = [resolve_asset(name) for name in flow["operationModules"]]
    packages = original.get("extensionPackages", [])
    if not isinstance(packages, list):
        raise ValueError("流程扩展清单需要使用数组")
    package_inputs = []
    for package in packages:
        if (not isinstance(package, dict) or not isinstance(package.get("path"), str)
                or not isinstance(package.get("reference"), str)):
            raise ValueError("流程扩展清单需要提供 path 与 reference")
        package_root = _relative_asset(path.parent, package["path"])
        _, manifest, _ = read_package(package_root)
        reference = f"{manifest['id']}@{manifest['version']}"
        if reference != package["reference"]:
            raise ValueError("流程扩展标识与清单不一致")
        if versioned:
            for filename in ["panoon-extension.json", *manifest["files"]]:
                relative = (package_root / filename).relative_to(path.parent).as_posix()
                resolve_asset(relative)
        package_inputs.append((package_root, manifest, reference))
    if versioned or packages:
        if sorted(item[2] for item in package_inputs) != sorted(flow.get("extensions", [])):
            raise ValueError("流程扩展清单与 extensions 不一致")
    if packages:
        extensions_dir = Path(request.get("extensionsDir") or path.parent / f"{path.stem}.extensions").resolve()
        references = []
        for package_root, manifest, reference in package_inputs:
            destination = extension_path(extensions_dir, reference)
            if destination.exists():
                _, installed, _, _ = installed_package(destination)
                if installed != manifest:
                    raise ValueError(f"已安装的扩展与流程包含的版本内容不同：{reference}")
            else:
                install_extension({"extensionPath": str(package_root), "extensionsDir": str(extensions_dir),
                                   "extensionPython": request.get("extensionPython")})
            references.append(reference)
        flow["extensionsDir"] = str(extensions_dir)
    elif flow.get("extensions"):
        flow["extensionsDir"] = request.get("extensionsDir")
    flow["extensionPython"] = request.get("extensionPython")
    source, operations = _catalog_for_flow(flow, candidates)
    flow["provider"] = legacy_provider(source) or source
    for step in flow["steps"]:
        operation = operations[step["name"]]
        parameters = {**operation["defaults"], **step}
        for field in operation["fields"]:
            if field.get("visibleWhen") and any(parameters.get(key) != value for key, value in field["visibleWhen"].items()):
                continue
            if (versioned and field["type"] == "file" and field["key"] not in step
                    and operation["defaults"].get(field["key"])):
                raise ValueError(f"流程文件参数缺少明确资源路径：{field['key']}")
            if field["type"] == "file" and step.get(field["key"]):
                step[field["key"]] = resolve_asset(step[field["key"]])
    flow["dependencies"] = dependencies
    return {"flow": flow, "operations": list(operations.values())}


def export_flow(request):
    target = Path(request["path"]).expanduser().resolve()
    if not target.parent.is_dir():
        raise ValueError("流程输出目录不存在")
    value = request["flow"]
    flow = _flow(value, runtime_input=True)
    _check_plugin_requirements(flow)
    candidates = _flow_sources(flow, value.get("provider"))
    for key in ("extensionsDir", "extensionPython"):
        if value.get(key):
            flow[key] = value[key]
    _, operations = _catalog_for_flow(flow, candidates)
    # 每次导出使用独立资源目录，旧流程仍然能够读取自己的资源。
    assets = target.parent / f"{target.stem}.assets-{uuid.uuid4().hex[:12]}"
    dependencies = []
    copied = {}
    assets_by_content = {}

    def copy_asset(filename):
        source = Path(filename).expanduser().resolve()
        if not source.is_file():
            raise ValueError(f"流程资源文件不存在：{source}")
        content = source.read_bytes()
        digest = hashlib.sha256(content).hexdigest()
        key = str(source)
        if key in copied:
            return copied[key]
        content_key = (digest, source.suffix.lower())
        if content_key in assets_by_content:
            copied[key] = assets_by_content[content_key]
            return copied[key]
        assets.mkdir(exist_ok=True)
        destination = assets / f"{digest}{source.suffix.lower()}"
        shutil.copyfile(source, destination)
        relative = destination.relative_to(target.parent).as_posix()
        copied[key] = relative
        assets_by_content[content_key] = relative
        dependencies.append({"path": relative, "sha256": digest})
        return relative

    flow["operationModules"] = [copy_asset(name) for name in flow["operationModules"]]
    packages = []
    for reference in flow.get("extensions", []):
        package_root, manifest, _, _ = installed_package(extension_path(Path(flow["extensionsDir"]).resolve(), reference))
        destination = assets / "extensions" / manifest["id"] / manifest["version"]
        for filename in [*manifest["files"], "panoon-extension.json"]:
            source = package_root / filename
            copied_file = destination / filename
            copied_file.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, copied_file)
            dependencies.append({"path": copied_file.relative_to(target.parent).as_posix(),
                                 "sha256": hashlib.sha256(copied_file.read_bytes()).hexdigest()})
        packages.append({"reference": reference, "path": destination.relative_to(target.parent).as_posix()})
    for step in flow["steps"]:
        operation = operations[step["name"]]
        parameters = {**operation["defaults"], **step}
        for field in operation["fields"]:
            if field["type"] != "file" or not parameters.get(field["key"]):
                continue
            if field.get("visibleWhen") and any(parameters.get(key) != value for key, value in field["visibleWhen"].items()):
                continue
            source = Path(parameters[field["key"]]).expanduser()
            module = operation.get("operationSource", {}).get("path")
            if not source.is_absolute() and module:
                source = Path(module).parent / source
            step[field["key"]] = copy_asset(source)
    flow["assets"] = {item["path"]: item["sha256"] for item in dependencies}
    flow["extensionPackages"] = packages
    flow.pop("extensionsDir", None)
    flow.pop("extensionPython", None)
    _validate_document(flow)
    temporary = target.with_name(f".{target.name}.{uuid.uuid4().hex}.part")
    temporary.write_text(json.dumps(flow, ensure_ascii=False, allow_nan=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(target)
    return {"path": str(target), "resourceDirectory": str(assets) if dependencies else None,
            "dependencies": dependencies, "flow": flow}
