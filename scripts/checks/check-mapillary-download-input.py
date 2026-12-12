import argparse
import csv
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import uuid

from PIL import Image
import requests

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))
from fetch import FetchManager
from sessions import run_session


def main():
    parser = argparse.ArgumentParser(description="使用真实元信息验证完整 JSON 输入、恢复下载和纯图片输出")
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--worker", type=Path)
    parser.add_argument("--runtime", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--proxy-port", type=int, required=True)
    parser.add_argument("--server-port", type=int, default=18804)
    args = parser.parse_args()
    directory = args.output.resolve() / ("download-input-" + uuid.uuid4().hex[:8])
    directory.mkdir(parents=True)
    events = []

    def run(action, **values):
        events.clear()
        request = dict(action=action, **values)
        if args.runtime:
            runtime_result = subprocess.run([str(args.runtime.resolve())], input=json.dumps(request),
                capture_output=True, text=True, encoding="utf-8", timeout=120,
                env=dict(os.environ, PYTHONIOENCODING="utf-8", TEMP=str(directory), TMP=str(directory)))
            if runtime_result.returncode:
                raise RuntimeError(runtime_result.stderr)
            events.extend(json.loads(line) for line in runtime_result.stdout.splitlines() if line.strip())
        else:
            run_session(request, FetchManager, lambda **event: events.append(event))
        return events[-1]["workspace"]

    imported = run("session_import", parentDir=str(directory), provider="mapillary", name="完整输入验证",
                   inputPaths=[str(args.source.resolve())])
    source = json.loads(Path(imported["files"]["json"]).read_text(encoding="utf-8"))
    selected = []
    for image_type in ("panorama", "perspective"):
        selected.extend(row for row in source if row["image_type"] == image_type and row.get("thumb_256_url"))
        if selected:
            selected = list({row["image_type"]: row for row in selected}.values())
    selected_ids = {row["id"] for row in selected}
    for row in source:
        if len(selected_ids) >= 3:
            break
        if row.get("thumb_256_url"):
            selected_ids.add(row["id"])
    assert len(selected_ids) == 3, "输入需要至少三条具有真实下载链接的记录"
    selection = directory / "selected.txt"
    selection.write_text("\n".join(sorted(selected_ids)), encoding="utf-8")
    session = Path(imported["workspaceDir"])
    processed = run("session_process", workspaceDir=str(session), revision="raw", name="真实下载记录",
                    steps=[{"name": "filter_by_ids", "txt_path": str(selection), "mode": "include"}])
    config = {"provider": "mapillary", "mapillary": {"imageSize": "256"}, "resizeWidth": None,
              "resizeHeight": None, "namingTemplate": "{provider}_{source_id}.jpg", "jpegQuality": 95}
    prepared = run("session_prepare_download", workspaceDir=str(session), revision=processed["revision"], config=config)
    task = prepared["download"]
    records = json.loads(Path(task["metadataFile"]).read_text(encoding="utf-8"))
    assert task["inputPath"] == task["metadataFile"]
    assert {row["id"] for row in records} == selected_ids
    assert "metadataDir" not in task
    environment = os.environ.copy()
    environment.pop("MAPILLARY_ACCESS_TOKEN", None)
    environment["PANOON_CLI_CONFIG"] = str(directory / "cli-config.json")
    environment["PYTHONIOENCODING"] = "utf-8"
    original_hash = hashlib.sha256(Path(task["metadataFile"]).read_bytes()).hexdigest()

    def download(current_task, label, extra):
        command = [str(args.cli.resolve()), "download", "--provider", "mapillary",
                   "--mapillary-metadata-file", current_task["metadataFile"],
                   "--mapillary-image-subdir", current_task["imageSubdir"],
                   "--output", current_task["outputDir"], "--mapillary-size", "256", "--resize", "none",
                   "--workers", "2", "--proxy-port", str(args.proxy_port), "--metadata-retries", "1",
                   "--tile-retries", "1", "--timeout-secs", "30", "--naming-template", config["namingTemplate"], *extra]
        result = subprocess.run(command, env=environment, capture_output=True, text=True, encoding="utf-8", timeout=150)
        (directory / (label + ".log")).write_text(result.stdout + result.stderr, encoding="utf-8")
        if result.returncode:
            raise RuntimeError(f"下载验证失败：{label}，请查看 {directory / (label + '.log')}")
        return json.loads((Path(current_task["outputDir"]) / "download_run_summary.json").read_text(encoding="utf-8"))

    cancelled = download(task, "cancelled", ["--cancel-after-ms", "30"])
    assert cancelled["state"] == "cancelled"
    moved = directory / "reopened-session"
    shutil.copytree(session, moved)
    reopened = run("session_inspect", workspaceDir=str(moved), revision=processed["revision"])
    task = reopened["manifest"]["downloads"][-1]
    assert Path(task["metadataFile"]).is_relative_to(moved)
    completed = download(task, "resumed", ["--resume"])
    assert completed["state"] == "completed"
    output = Path(task["outputDir"])

    def read_rows():
        with (output / "download_manifest.csv").open(encoding="utf-8-sig", newline="") as stream:
            return list(csv.DictReader(stream))

    rows = read_rows()
    assert len(rows) == 3 and all(row["status"] in ("success", "exists") for row in rows), rows
    record_by_id = {row["id"]: row for row in records}
    image_results = []
    for row in rows:
        assert row["metadata_path"] == ""
        expected = record_by_id[row["source_id"]]
        assert row["image_type"] == expected["image_type"]
        path = output / row["filename"]
        with Image.open(path) as image:
            image.load()
            assert image.width == int(row["width"]) and image.height == int(row["height"])
            image_results.append({"id": row["source_id"], "type": row["image_type"], "width": image.width, "height": image.height})
    files = [path for path in Path(task["imageDir"]).rglob("*") if path.is_file()]
    assert len(files) == 3 and all(path.suffix.lower() == ".jpg" for path in files)
    assert not (output / "metadata").exists()
    download(task, "existing", [])
    existing_rows = read_rows()
    assert len(existing_rows) == 3 and all(row["status"] == "exists" for row in existing_rows)
    selected_id = rows[0]["source_id"]
    subset = download(task, "selected", ["--inline", selected_id])
    assert subset["state"] == "completed"
    assert subset["input"]["sourceCount"] == 1
    assert subset["counts"]["total"] == subset["counts"]["rows"] == subset["counts"]["existing"] == 1
    assert subset["counts"]["success"] == subset["counts"]["failed"] == subset["counts"]["unfinished"] == 0
    checkpoint_path = output / ".panoon" / "tasks" / (subset["taskId"] + ".checkpoint.json")
    checkpoint = json.loads(checkpoint_path.read_text(encoding="utf-8"))
    assert checkpoint["total"] == 1 and checkpoint["skippedExisting"] == [selected_id]
    assert checkpoint["completed"] == checkpoint["failed"] == []
    retained_rows = read_rows()
    assert len(retained_rows) == len(existing_rows) == 3
    assert {row["source_id"]: row for row in retained_rows} == {row["source_id"]: row for row in existing_rows}
    download(task, "restored-manifest", [])
    assert hashlib.sha256(Path(task["metadataFile"]).read_bytes()).hexdigest() == original_hash
    recorded = run("session_record_download", workspaceDir=str(moved), downloadId=task["id"], mode="local",
                   jobId=completed["taskId"], state="completed")
    task = next(item for item in recorded["manifest"]["downloads"] if item["id"] == task["id"])
    assert Path(task["manifestPath"]) == output / "download_manifest.csv"
    before_manifest = directory / "projection-before-manifest"
    before_manifest.mkdir()
    shutil.copy2(output / "input.json", before_manifest / "input.json")
    shutil.copy2(output / "config.json", before_manifest / "config.json")
    shutil.copytree(output / "images", before_manifest / "images")
    result = {"source": str(args.source.resolve()), "session": str(moved), "task": task,
              "images": image_results, "apiTokenProvided": False, "cancelResume": True,
              "existingSkipped": 3, "selectedSubset": True, "selectedSourceId": selected_id,
              "subsetManifestPreserved": True, "imageFilesOnly": True, "inputUnchanged": True,
              "projectionBeforeManifest": str(before_manifest)}

    if args.worker:
        server_url = f"http://127.0.0.1:{args.server_port}"
        pairing_code = uuid.uuid4().hex
        server_environment = dict(environment, PORT=str(args.server_port), PANOON_WORKER_PAIRING_CODE=pairing_code,
                                  PANOON_DISTRIBUTED_STATE_FILE=str(directory / "distributed-state.json"))
        distributed = directory / "distributed"
        service_root = args.runtime.resolve().parent if args.runtime else ROOT
        service_runtime = str(service_root / ("panoon-service-runtime" + args.runtime.suffix)) if args.runtime else "node"
        creation_flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        server = subprocess.Popen([service_runtime, str(service_root / "service-runtime/server.js")], cwd=ROOT,
                                  env=server_environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  text=True, encoding="utf-8", creationflags=creation_flags)
        worker = None
        worker_log = (directory / "worker.log").open("w", encoding="utf-8")
        try:
            startup = server.stdout.readline()
            assert str(args.server_port) in startup, startup
            record = records[0]
            response = requests.post(server_url + "/v1/distributed/jobs", json={
                "options": {"storageMode": "upload-back", "outputDir": str(distributed), "overwrite": False},
                "tasks": [{"payload": {"provider": "mapillary", "panoid": record["id"],
                    "mapillary": {"imageSize": "256", "imageSubdir": "images/mapillary", "metadata": record},
                    "outputMode": "upload-back", "namingTemplate": config["namingTemplate"],
                    "image": {"sourceSizeMode": "manual", "width": 0, "height": 0, "jpegQuality": 95,
                              "metadataRetries": 1, "tileRetries": 1, "timeoutSecs": 30}}}]}, timeout=15)
            response.raise_for_status()
            job = response.json()
            worker = subprocess.Popen([str(args.worker.resolve()), "run", "--server", server_url,
                "--pairing-code", pairing_code, "--workers", "1", "--max-tasks", "1", "--real",
                "--proxy-port", str(args.proxy_port), "--temp-dir", str(directory / "worker-files")],
                cwd=ROOT, env=environment, stdout=worker_log, stderr=subprocess.STDOUT,
                creationflags=creation_flags)
            deadline = time.monotonic() + 120
            while time.monotonic() < deadline:
                response = requests.get(server_url + f"/v1/distributed/jobs/{job['jobId']}/result", timeout=10)
                response.raise_for_status()
                document = response.json()
                if document["state"] in ("completed", "completed_with_errors", "failed"):
                    break
                if worker.poll() is not None and worker.returncode != 0:
                    raise RuntimeError(f"Worker 验证失败，请查看 {directory / 'worker.log'}")
                time.sleep(0.2)
            assert document["state"] == "completed", document
            assert len(document["records"]) == 1 and document["records"][0]["status"] == "success"
            distributed_files = [path for path in (distributed / "images").rglob("*") if path.is_file()]
            assert len(distributed_files) == 1 and distributed_files[0].suffix == ".jpg"
            assert document["records"][0]["metadata_path"] == ""
            result["distributed"] = {"jobId": job["jobId"], "success": 1, "imageFilesOnly": True}
        finally:
            if worker is not None and worker.poll() is None:
                worker.terminate()
                worker.wait(timeout=15)
            server.terminate()
            server.wait(timeout=15)
            worker_log.close()
    report = directory / "report.json"
    report.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"report": str(report), "images": image_results, "distributed": result.get("distributed")}, ensure_ascii=True))


if __name__ == "__main__":
    main()
