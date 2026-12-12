import argparse
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys
import uuid

import jsonschema
from filelock import FileLock
from packaging.requirements import Requirement
from packaging.version import Version


MANIFEST_NAME = "panoon-extension.json"
INSTALL_NAME = ".panoon-install.json"
EXTENSION_SCHEMA = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object", "additionalProperties": False,
    "required": ["id", "version", "apiVersion", "entrypoint", "dependencies", "files"],
    "properties": {
        "id": {"type": "string", "pattern": "^[a-z][a-z0-9_-]{0,63}$"},
        "version": {"type": "string", "pattern": "^[0-9][A-Za-z0-9.!+_-]*$"},
        "apiVersion": {"const": 1},
        "entrypoint": {"type": "string", "minLength": 1},
        "description": {"type": "string"},
        "dependencies": {"type": "array", "items": {"type": "string", "minLength": 1}, "uniqueItems": True},
        "files": {"type": "object", "minProperties": 1,
                  "additionalProperties": {"type": "string", "pattern": "^[a-f0-9]{64}$"}},
    },
}


def package_file(root, name):
    relative = PurePosixPath(name)
    if not isinstance(name, str) or not name or "\\" in name or ":" in name or relative.is_absolute() or any(part in (".", "..") for part in name.split("/")):
        raise ValueError(f"扩展文件需要使用包内相对路径：{name}")
    result = (root / Path(*relative.parts)).resolve()
    if not result.is_relative_to(root) or result == root:
        raise ValueError(f"扩展文件路径超出包目录：{name}")
    return result


def read_package(path):
    root = Path(path).expanduser().resolve()
    manifest_path = root / MANIFEST_NAME
    manifest = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
    jsonschema.Draft202012Validator(EXTENSION_SCHEMA).validate(manifest)
    Version(manifest["version"])
    for value in manifest["dependencies"]:
        requirement = Requirement(value)
        if requirement.url:
            raise ValueError("扩展依赖需要使用包名称和版本要求")
    if manifest["entrypoint"] not in manifest["files"] or not manifest["entrypoint"].endswith(".py"):
        raise ValueError("扩展 entrypoint 需要指向 files 中的 Python 文件")
    dependencies = []
    for name, expected in sorted(manifest["files"].items()):
        if name in (MANIFEST_NAME, INSTALL_NAME):
            raise ValueError(f"扩展文件名称保留用于清单：{name}")
        source = package_file(root, name)
        if not source.is_file():
            raise ValueError(f"扩展文件不存在：{name}")
        digest = hashlib.sha256(source.read_bytes()).hexdigest()
        if digest != expected:
            raise ValueError(f"扩展文件 SHA256 不一致：{name}")
        dependencies.append({"path": str(source), "sha256": digest, "extensionId": manifest["id"], "extensionVersion": manifest["version"]})
    declared = set(manifest["files"]) | {MANIFEST_NAME, INSTALL_NAME}
    actual = {item.relative_to(root).as_posix() for item in root.rglob("*")
              if item.is_file() and "__pycache__" not in item.parts and item.suffix != ".pyc"}
    if actual - declared:
        raise ValueError(f"扩展包含没有登记的文件：{', '.join(sorted(actual - declared))}")
    dependencies.append({"path": str(manifest_path), "sha256": hashlib.sha256(manifest_path.read_bytes()).hexdigest(),
                         "extensionId": manifest["id"], "extensionVersion": manifest["version"]})
    return root, manifest, dependencies


def extensions_directory(request):
    value = request.get("extensionsDir")
    if not isinstance(value, str) or not value or not Path(value).is_absolute():
        raise ValueError("extensionsDir 需要使用明确的绝对目录")
    return Path(value).expanduser().resolve()


def extension_path(directory, reference):
    if not isinstance(reference, str) or reference.count("@") != 1:
        raise ValueError("扩展标识需要使用 id@version")
    identifier, version = reference.split("@")
    jsonschema.validate(identifier, EXTENSION_SCHEMA["properties"]["id"])
    jsonschema.validate(version, EXTENSION_SCHEMA["properties"]["version"])
    Version(version)
    path = (directory / identifier / version).resolve()
    if not path.is_relative_to(directory):
        raise ValueError("扩展目录超出 extensionsDir")
    return path


def python_executable(value=None):
    if value:
        candidate = shutil.which(value) or value
        path = Path(candidate).expanduser().resolve()
        if not path.is_file():
            raise ValueError(f"Python 程序不存在：{value}")
        return str(path)
    if app_runtime():
        return None
    return str(Path(sys.executable).resolve())


def app_runtime():
    """Whether this is the app's own data engine: frozen by PyInstaller, or the
    bundled CPython (python-runtime/, marked by its runtime.json). Either one
    serves extensions from its own packages, and a new extension environment
    needs extensionPython."""
    return getattr(sys, "frozen", False) or (Path(sys.prefix).resolve().parent / "runtime.json").is_file()


def runtime_source_directory():
    directory = Path(__file__).resolve().parent
    candidates = [directory / "runtime-source" / "mapillary-runtime", directory]
    if getattr(sys, "frozen", False):
        candidates.insert(0, Path(sys._MEIPASS) / "runtime-source" / "mapillary-runtime")
    for candidate in candidates:
        if (candidate / "fetch.py").is_file() and (candidate / "requirements.txt").is_file():
            return candidate
    raise ValueError("扩展运行需要安装包中的 runtime-source/mapillary-runtime Python 源码目录")


def dependency_versions(requirements):
    result = {}
    for value in requirements:
        requirement = Requirement(value)
        if requirement.marker and not requirement.marker.evaluate():
            continue
        installed = importlib.metadata.version(requirement.name)
        if requirement.specifier and not requirement.specifier.contains(installed, prereleases=True):
            raise ValueError(f"扩展依赖版本不满足要求：{value}；当前版本 {installed}")
        result[requirement.name] = installed
    return result


def checked_process(arguments, **options):
    result = subprocess.run(arguments, text=True, encoding="utf-8", capture_output=True, **options)
    if result.returncode:
        raise RuntimeError(f"扩展 Python 命令失败（{result.returncode}）：{result.stderr.strip() or result.stdout.strip()}")
    return result.stdout


def check_dependencies(python, requirements):
    if python is None or Path(python).resolve() == Path(sys.executable).resolve():
        return dependency_versions(requirements)
    script = runtime_source_directory() / "extension_packages.py"
    output = checked_process([python, "-u", str(script), "--check-dependencies"], input=json.dumps(requirements))
    return json.loads(output)


def check_runtime(python):
    if python is None or Path(python).resolve() == Path(sys.executable).resolve():
        return
    script = runtime_source_directory() / "extension_packages.py"
    checked_process([python, "-u", str(script), "--check-runtime"])


def runtime_environment():
    from runtime_logging import get_logger

    logger = get_logger()
    identity = logger.identity
    return dict(os.environ, PYTHONIOENCODING="utf-8", PANOON_DIAGNOSTICS_DIR=str(logger.root),
                PANOON_LOG_RUN_ID=identity["runId"], PANOON_LOG_DIRECTORY_ID=identity["hostId"],
                PANOON_LOG_PARENT_PROCESS_ID=identity["processInstanceId"],
                PANOON_LOG_PROCESS_ID=str(uuid.uuid4()))


def installed_package(path):
    root, manifest, dependencies = read_package(path)
    installation = json.loads((root / INSTALL_NAME).read_text(encoding="utf-8"))
    manifest_digest = dependencies[-1]["sha256"]
    if installation.get("manifestSha256") != manifest_digest:
        raise ValueError("安装后的扩展清单发生变化，请安装新的扩展版本")
    return root, manifest, dependencies, installation


def install_extension(request):
    _, manifest, _ = read_package(request["extensionPath"])
    directory = extensions_directory(request)
    locks = (directory / ".install-locks").resolve()
    if not locks.is_relative_to(directory):
        raise ValueError("扩展安装锁目录超出 extensionsDir")
    locks.mkdir(parents=True, exist_ok=True)
    with FileLock(str(locks / f"{manifest['id']}@{manifest['version']}.lock"), timeout=0):
        return _install_extension(request)


def _install_extension(request):
    source, manifest, _ = read_package(request["extensionPath"])
    destination_root = extensions_directory(request)
    destination = extension_path(destination_root, f"{manifest['id']}@{manifest['version']}")
    if destination.exists():
        raise ValueError("此扩展版本已经安装，请使用新的版本号")
    python = python_executable(request.get("extensionPython"))
    create_environment = request.get("createEnvironment", False)
    install_dependencies = request.get("installDependencies", False)
    if not isinstance(create_environment, bool) or not isinstance(install_dependencies, bool):
        raise ValueError("createEnvironment 和 installDependencies 需要使用布尔值")
    if install_dependencies and not create_environment:
        raise ValueError("安装依赖需要 createEnvironment=true，以使用扩展专用环境")
    if create_environment and not install_dependencies:
        raise ValueError("新扩展环境需要 installDependencies=true，以安装元信息运行依赖")
    destination_root.mkdir(parents=True, exist_ok=True)
    environment = None
    if create_environment:
        if not python:
            raise ValueError("创建扩展环境需要 extensionPython 指定已安装的 Python")
        environment = (destination_root / ".environments" / manifest["id"] / manifest["version"]).resolve()
        if not environment.is_relative_to(destination_root):
            raise ValueError("扩展环境目录超出 extensionsDir")
        if environment.exists():
            raise ValueError(f"扩展环境目录已经存在：{environment}")
    temporary = destination_root / f".install-{uuid.uuid4().hex}"
    temporary.mkdir()
    installed = False
    try:
        if environment is not None:
            checked_process([python, "-m", "venv", "--without-pip", str(environment)])
            python = str(environment / ("Scripts/python.exe" if os.name == "nt" else "bin/python"))
            checked_process([python, "-m", "ensurepip", "--upgrade", "--default-pip"])
            requirements = runtime_source_directory() / "requirements.txt"
            checked_process([python, "-m", "pip", "install", "-r", str(requirements), *manifest["dependencies"]])
        check_runtime(python)
        versions = check_dependencies(python, manifest["dependencies"])
        for name in manifest["files"]:
            target = package_file(temporary, name)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(package_file(source, name), target)
        shutil.copy2(source / MANIFEST_NAME, temporary / MANIFEST_NAME)
        _, _, dependencies = read_package(temporary)
        installation = {"python": python, "installedDependencies": versions, "manifestSha256": dependencies[-1]["sha256"]}
        (temporary / INSTALL_NAME).write_text(json.dumps(installation, ensure_ascii=False, indent=2), encoding="utf-8")
        destination.parent.mkdir(parents=True, exist_ok=True)
        temporary.rename(destination)
        installed = True
    finally:
        if temporary.exists():
            resolved_temporary = temporary.resolve()
            if not resolved_temporary.is_relative_to(destination_root) or not resolved_temporary.name.startswith(".install-"):
                raise ValueError("安装暂存目录超出 extensionsDir")
            shutil.rmtree(temporary)
        if not installed and environment is not None and environment.exists():
            if not environment.resolve().is_relative_to(destination_root):
                raise ValueError("扩展环境目录超出 extensionsDir")
            shutil.rmtree(environment)
    return {"extension": manifest, "path": str(destination), "python": python, "installedDependencies": versions}


def resolve_operation_modules(request):
    modules = request.get("operationModules", [])
    references = request.get("extensions", [])
    if not isinstance(modules, list) or any(not isinstance(value, str) or not value for value in modules):
        raise ValueError("operationModules 需要使用 Python 文件路径数组")
    if not isinstance(references, list):
        raise ValueError("extensions 需要使用扩展标识数组")
    paths = [str(Path(value).expanduser().resolve()) for value in modules]
    dependencies, environments = [], set()
    explicit_python = python_executable(request["extensionPython"]) if request.get("extensionPython") else None
    directory = extensions_directory(request) if references else None
    for reference in references:
        root, manifest, package_dependencies, installation = installed_package(extension_path(directory, reference))
        expected_reference = f"{manifest['id']}@{manifest['version']}"
        if expected_reference != reference:
            raise ValueError(f"扩展目录与清单标识不一致：{reference}")
        python = explicit_python or installation["python"]
        check_dependencies(python, manifest["dependencies"])
        if python:
            environments.add(str(Path(python).resolve()))
        paths.append(str(package_file(root, manifest["entrypoint"])))
        dependencies.extend(package_dependencies)
    if explicit_python:
        environments.add(explicit_python)
    if len(environments) > 1:
        raise ValueError("同一处理流程的扩展需要共享 Python 环境，请通过 extensionPython 指定包含全部依赖的环境")
    python = next(iter(environments), None)
    check_runtime(python)
    active = str(Path(sys.executable).resolve())
    if python == active:
        python = None
    return {"paths": list(dict.fromkeys(paths)), "dependencies": dependencies, "python": python,
            "runtimeScript": str(runtime_source_directory() / "fetch.py") if python else None}


def handle_extension_request(request):
    action = request["action"]
    if action == "extension_install":
        return install_extension(request)
    if action == "extension_list":
        directory = extensions_directory(request)
        result = []
        for path in sorted(directory.glob(f"*/*/{MANIFEST_NAME}")):
            root, manifest, _, installation = installed_package(path.parent)
            result.append({"extension": manifest, "path": str(root), **installation})
        return {"extensions": result}
    if action == "extension_validate":
        if request.get("extensionPath"):
            root, manifest, dependencies = read_package(request["extensionPath"])
            python = python_executable(request.get("extensionPython"))
            check_runtime(python)
            return {"valid": True, "extension": manifest, "path": str(root), "dependencies": dependencies,
                    "installedDependencies": check_dependencies(python, manifest["dependencies"])}
        if not request.get("extensions"):
            raise ValueError("扩展验证需要 extensionPath 或非空 extensions 数组")
        resolved = resolve_operation_modules(request)
        return {"valid": True, **resolved}
    raise ValueError(f"扩展管理操作不受支持：{action}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check-dependencies", action="store_true")
    mode.add_argument("--check-runtime", action="store_true")
    options = parser.parse_args()
    if options.check_runtime:
        import requests
        import ijson
        import mercantile
        import mapbox_vector_tile
        import shapely
        import shapefile
        import sklearn.cluster
        import sklearn.neighbors
        import numpy
        import filelock
        import streetlevel.streetview.depth
        print(json.dumps({"valid": True, "python": sys.executable}))
    else:
        print(json.dumps(dependency_versions(json.load(sys.stdin)), ensure_ascii=False))
