"""Version 4 project manifests and byte-preserving backups."""

import hashlib
import json
import os
from pathlib import Path
import re
import sys
import uuid

from record_schema import RECORD_SCHEMA_VERSION
from source_catalog import declared_fields, source_of


PROJECT_VERSION = 4
LEGACY_VERSIONS = (2, 3)
SOURCE_PLUGINS = {"gsv": "panoone.gsv", "mapillary": "panoone.mapillary"}

# These bundled 0.1.0 manifests produced the same downloadable record format.
# The scan migration retains the image plan and record schema.
MAPILLARY_SCAN_DIGEST = "e1770ff3efaa0bff330814cf8bdb4b4dfd315b344f71ba1d4f8aa37715c41d59"
MAPILLARY_PREVIOUS_DIGESTS = frozenset({
    "3b51df8b95e683619033a4d100407028cef973cba0e269ac492b1e0eb812af41",
    "80bf364d8e3407042ab46f1f5f9cd9a788849a2949cf7dc857c75e591d4c801e",
    "94e23e0be2aeda95e18352490e09c23d3fe2ffd209af4d10c00024f7ab37d735",
})


def compatible_source_pin(plugin_id, pinned, candidate):
    return pinned == candidate or (
        plugin_id == SOURCE_PLUGINS["mapillary"]
        and isinstance(pinned, dict)
        and pinned.get("version") == "0.1.0"
        and pinned.get("sha256") in MAPILLARY_PREVIOUS_DIGESTS
        and candidate == {"version": "0.1.0", "sha256": MAPILLARY_SCAN_DIGEST}
    )


def bundled_pin(plugin_id):
    if plugin_id not in (*SOURCE_PLUGINS.values(), "panoone.ops-core"):
        return None
    root = Path(sys._MEIPASS) / "runtime-source" if getattr(sys, "frozen", False) else Path(__file__).resolve().parent.parent
    manifest = root / "plugins" / plugin_id / "plugin.json"
    if not manifest.is_file():
        return None
    payload = manifest.read_bytes()
    value = json.loads(payload)
    if value["id"] != plugin_id:
        raise ValueError("内置插件与项目插件标识不一致")
    return {"version": value["version"], "sha256": hashlib.sha256(payload).hexdigest()}


def apply_source_identity(manifest, provider, source):
    namespace = source_of(provider)
    source.setdefault("namespace", namespace)
    plugin_id = source.get("plugin") or SOURCE_PLUGINS.get(namespace)
    if not plugin_id:
        return
    source["plugin"] = plugin_id
    pin = manifest["plugins"].get(plugin_id)
    if pin is None and (pin := bundled_pin(plugin_id)):
        manifest["plugins"][plugin_id] = pin
    if pin:
        source.setdefault("version", pin["version"])


def pin_import_source(manifest, provider, source, identity):
    namespace = source_of(provider)
    plugin_id, version, sha256 = (identity.get(key) for key in ("plugin", "version", "sha256"))
    if (identity.get("namespace") != namespace or not isinstance(plugin_id, str)
        or not re.fullmatch(r"[a-z][a-z0-9-]*\.[a-z][a-z0-9.-]*", plugin_id)
        or not isinstance(version, str) or not version
        or not isinstance(sha256, str) or not re.fullmatch(r"[0-9a-f]{64}", sha256)):
        raise ValueError("来源插件的版本或文件校验值无效")
    pin = {"version": version, "sha256": sha256}
    pinned = manifest["plugins"].get(plugin_id)
    if pinned is not None and not compatible_source_pin(plugin_id, pinned, pin):
        raise ValueError(f"项目固定使用另一个版本的插件 {plugin_id}")
    manifest["plugins"].setdefault(plugin_id, pin)
    source.update(namespace=namespace, plugin=plugin_id, version=version, sha256=sha256)
    if "fields" in identity:
        source["declaredFields"] = declared_fields(identity["fields"])
    if identity.get("geometry") == "point":
        source["geometryType"] = "point"


def migrate_manifest(manifest):
    if manifest.get("version") not in (*LEGACY_VERSIONS, PROJECT_VERSION):
        raise ValueError("session 版本不受支持")
    manifest["version"] = PROJECT_VERSION
    manifest.setdefault("recordSchema", RECORD_SCHEMA_VERSION)
    manifest.setdefault("plugins", {})
    for batch in manifest["batches"]:
        apply_source_identity(manifest, batch["provider"], batch.setdefault("source", {}))
    return manifest


def _installed_plugins_dir():
    # Same location as defaultPluginsDir in service-runtime/plugins/plugin-installer.js.
    if directory := os.getenv("PANOONE_PLUGINS_DIR"):
        return Path(directory)
    if sys.platform == "win32":
        return Path(os.getenv("LOCALAPPDATA") or Path.home() / "AppData/Local") / "PanoOne/plugins"
    if sys.platform == "darwin":
        return Path.home() / "Library/Application Support/PanoOne/plugins"
    return Path(os.getenv("XDG_DATA_HOME") or Path.home() / ".local/share") / "panoone/plugins"


def _matches_installed_source(plugin_id, pin):
    version = pin.get("version")
    if (plugin_id not in SOURCE_PLUGINS.values() or not isinstance(version, str)
            or not re.fullmatch(r"[0-9][a-zA-Z0-9.+-]*", version)):
        return False
    root = _installed_plugins_dir()
    try:
        registry = json.loads((root / "installed.json").read_bytes())
        if registry["version"] != 1 or registry.get("disabled", {}).get(plugin_id):
            return False
        expected = registry["plugins"][plugin_id][version]["packageHash"]
        if pin.get("sha256") != expected:
            return False
        payload = (root / "packages" / plugin_id / version / "plugin.json").read_bytes()
        if hashlib.sha256(payload).hexdigest() != expected:
            return False
        package = json.loads(payload)
        return package["id"] == plugin_id and package["version"] == version
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return False


def require_source_pin(manifest, plugin_id):
    pin = manifest["plugins"].get(plugin_id)
    if pin and not compatible_source_pin(plugin_id, pin, bundled_pin(plugin_id)) and not _matches_installed_source(plugin_id, pin):
        raise ValueError(f"此项目需要插件 {plugin_id}@{pin['version']}（SHA-256 {pin['sha256']}）")


def acquisition_source_pins(manifest, source):
    if not source.get("sha256"):
        return None
    plugin_id = source["plugin"]
    pinned = manifest["plugins"][plugin_id]
    recorded = {"version": source["version"], "sha256": source["sha256"]}
    if not compatible_source_pin(plugin_id, pinned, recorded):
        raise ValueError(f"采集批次使用的插件 {plugin_id} 与项目记录不一致")
    # 独立安装包包含 SDK。只有已确认兼容的内置版本可以替代项目记录的插件包。
    bundled = bundled_pin(plugin_id)
    if bundled and bundled != pinned and compatible_source_pin(plugin_id, pinned, bundled):
        return [pinned, bundled]
    return [pinned]


def write_manifest_bytes(path, payload):
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.part")
    try:
        with temporary.open("xb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def back_up_manifest(root, payload, version):
    backup = root / f"session.v{version}.json"
    if backup.exists():
        if backup.read_bytes() != payload:
            backup = root / f"session.v{version}.{hashlib.sha256(payload).hexdigest()[:12]}.json"
        else:
            return backup
    if not backup.exists():
        write_manifest_bytes(backup, payload)
    return backup


def back_up_legacy_manifest(root):
    path = root / "session.json"
    if path.is_file():
        payload = path.read_bytes()
        version = json.loads(payload.decode("utf-8-sig")).get("version")
        if version in LEGACY_VERSIONS:
            return back_up_manifest(root, payload, version)
    return None


def restore_manifest(root, current, version):
    if version not in LEGACY_VERSIONS:
        raise ValueError("可恢复的项目清单版本为 2 或 3")
    backup = root / f"session.v{version}.json"
    if not backup.is_file():
        raise ValueError(f"项目没有 {backup.name} 备份")
    payload = backup.read_bytes()
    previous = json.loads(payload.decode("utf-8-sig"))
    if previous.get("version") != version or previous.get("id") != current["id"]:
        raise ValueError("项目清单备份与当前项目不一致")
    path = root / "session.json"
    saved = path.read_bytes()
    if saved == payload:
        return backup, None
    archived = back_up_manifest(root, saved, json.loads(saved.decode("utf-8-sig"))["version"])
    write_manifest_bytes(path, payload)
    return backup, archived
