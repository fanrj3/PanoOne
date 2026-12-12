"""Discover Mapillary metadata and bind each queued job to its own raw revision."""
import hashlib
import os
import re
import shutil
from pathlib import Path

import ijson
from ijson.common import ObjectBuilder

from session_sources import file_columns, record_id

FORMATS = {".json", ".geojson", ".jsonl", ".csv"}


def fingerprint(path):
    with path.open("rb") as stream:
        digest = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
        return digest.hexdigest()


def sample_record(path):
    if path.suffix.lower() in (".jsonl", ".csv"):
        return file_columns(path)["sample"]
    # Inspect one record even when a JSON array contains tens of thousands.
    with path.open("rb") as stream:
        events = iter(ijson.parse(stream))
        prefix, event, _ = next(events, ("", "", None))
        if event not in ("start_array", "start_map"):
            return {}
        top = {}
        for prefix, event, value in events:
            if prefix in ("item", "data.item", "images.item", "successResults.item", "features.item") and event == "start_map":
                record = ObjectBuilder()
                record.event(event, value)
                for key, token, data in events:
                    record.event(token, data)
                    if key == prefix and token == "end_map":
                        break
                return record.value.get("properties", {}) if prefix == "features.item" else record.value
            if "." not in prefix and event in ("string", "number", "boolean"):
                top[prefix] = value
        return top


def raw_batches(manifest, digest):
    matches = []
    for batch in manifest["batches"]:
        inputs = [item for item in batch["source"].get("inputs", []) if Path(item["path"]).name != "group-relations.json"]
        if (batch["provider"] == "mapillary" and batch.get("rawRevision")
                and len(inputs) == 1 and inputs[0].get("sha256") == digest):
            matches.append(batch)
    return matches


def task_name(folder, path):
    relative = path.relative_to(folder)
    parent = path.parent.name
    if re.fullmatch(r"(?:part|p)[-_ ]*\d+", parent, re.IGNORECASE):
        return parent
    return " - ".join((*relative.parts[:-1], path.stem))


def scan_folder(root, manifest, folder):
    folder = Path(folder).expanduser().resolve(strict=True)
    if not folder.is_dir() or folder == root or root in folder.parents:
        raise ValueError("请选择项目目录以外的元信息文件夹")
    rows, warnings = [], []
    def warn(error):
        warnings.append(str(error))
    for current, directories, files in os.walk(folder, onerror=warn):
        current = Path(current)
        directories[:] = [name for name in directories if not name.startswith(".")
                          and not (current / name).is_symlink() and (current / name).resolve() != root]
        for name in files:
            path = current / name
            if path.suffix.lower() not in FORMATS or path.is_symlink() or name in ("groups.json", "group-relations.json"):
                continue
            relative = path.relative_to(folder).as_posix()
            try:
                sample = sample_record(path)
                if not isinstance(sample, dict) or sample.get("provider", "mapillary") != "mapillary":
                    continue
                if not any(key in sample for key in ("id", "source_id", "panoId", "panoid", "pano_id")):
                    continue
                record_id(sample, "mapillary")
                digest = fingerprint(path)
                rows.append({"relativePath": relative, "name": task_name(folder, path), "sha256": digest,
                             "revisions": [batch["rawRevision"] for batch in raw_batches(manifest, digest)]})
            except (ValueError, OSError, ijson.JSONError) as error:
                warnings.append(f"{relative} · {error}")
    rows.sort(key=lambda row: [int(s) if s.isdigit() else s.casefold() for s in re.split(r"(\d+)", row["relativePath"])])
    return {"folder": str(folder), "rows": rows, "warnings": warnings}


def queue_file(root, manifest, request, emit):
    from sessions import import_session, prepare_download

    folder = Path(request["folder"]).resolve(strict=True)
    path = (folder / request["relativePath"]).resolve(strict=True)
    if (not path.is_relative_to(folder) or root == path or root in path.parents
            or not path.is_file() or path.suffix.lower() not in FORMATS):
        raise ValueError("所选元信息文件不在来源文件夹中")
    digest = fingerprint(path)
    if digest != request["sha256"]:
        raise ValueError("元信息文件已更改，请重新扫描")
    matches = raw_batches(manifest, digest)
    revisions = {batch["rawRevision"] for batch in matches}
    if any(job["revision"] in revisions for job in manifest["downloads"]):
        return
    if not shutil.disk_usage(root).free:
        raise ValueError("项目所在磁盘空间已满，请释放空间后再入队")
    name = task_name(folder, path)
    if matches:
        batch = matches[0]
    else:
        batch = import_session(root, manifest, {"provider": "mapillary", "batchName": name, "inputPaths": [str(path)],
                                                "expectedInputHash": digest}, emit)
    prepare_download(root, manifest, {"revision": batch["rawRevision"], "name": name, "config": request["config"],
                                      "mode": "distributed", "serverUrl": request["serverUrl"], "queue": True})
