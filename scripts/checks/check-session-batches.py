import argparse
import copy
import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mapillary-runtime"))

from fetch import FetchManager
from sessions import (batch_source_directory, create_batch, publish_raw, read_manifest,
                      run_session, source_parameters)
from workspace import read_json, write_json


def rejected(operation, message):
    try:
        operation()
    except ValueError as error:
        assert message in str(error), str(error)
    else:
        raise AssertionError("无效请求需要报告错误")


def main():
    parser = argparse.ArgumentParser(description="使用真实元信息验证多来源批次和无元信息项目")
    parser.add_argument("--google", required=True, type=Path)
    parser.add_argument("--mapillary", required=True, type=Path)
    parser.add_argument("--zero-result", required=True, type=Path)
    parser.add_argument("--source-session", required=True, type=Path)
    parser.add_argument("--interrupted-session", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    arguments = parser.parse_args()
    output = arguments.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    events = []
    checks = []

    def emit(**event):
        events.append(event)

    def run(action, **request):
        events.clear()
        run_session(dict(action=action, **request), FetchManager, emit)
        return events[-1]["workspace"]

    empty = run("session_create", parentDir=str(output), name="多来源批次检查", kind="project")
    root = Path(empty["workspaceDir"])
    assert empty["revision"] == "" and empty["provider"] is None
    assert empty["manifest"]["batches"] == empty["manifest"]["rawRevisions"] == []
    assert empty["files"] == {} and not list((root / "raw").iterdir())
    assert "provider" not in read_json(root / "project.pano")
    reopened = run("session_inspect", workspaceDir=str(root))
    assert reopened["revision"] == "" and reopened["rows"] == []
    checks.append("新建和重新打开项目均无元信息")

    inputs = {"google": arguments.google.resolve(), "mapillary": arguments.mapillary.resolve()}
    revisions = {}
    raw_bytes = {}
    for provider, path in inputs.items():
        imported = run("session_import", workspaceDir=str(root), provider=provider,
                       batchName=f"{provider} 实际记录", inputPaths=[str(path)])
        assert imported["summary"]["count"] > 0, "输入需要包含真实影像记录"
        assert imported["provider"] == provider
        entry = imported["manifest"]["rawRevisions"][-1]
        assert entry["batchId"] == imported["batchId"] and entry["provider"] == provider
        assert all(row["provider"] == provider for row in read_json(imported["files"]["json"]))
        revisions[provider] = imported
        raw_bytes[provider] = Path(imported["files"]["json"]).read_bytes()
    assert len(read_manifest(root)["batches"]) == 2
    assert revisions["google"]["batchId"] != revisions["mapillary"]["batchId"]
    checks.append("同一个 session 保存 GSV 和 Mapillary 两个批次")
    rejected(lambda: run("session_inspect", workspaceDir=str(root), batchId=revisions["google"]["batchId"],
             revision=revisions["mapillary"]["revision"]), "不属于当前批次")
    preview = run("session_preview", workspaceDir=str(root), revision=revisions["mapillary"]["revision"],
                  steps=[{"name": "filter_image_type", "image_type": "perspective"}])
    assert preview["after"] == revisions["mapillary"]["summary"]["count"]
    rejected(lambda: run("session_preview", workspaceDir=str(root), revision=revisions["google"]["revision"],
             steps=[{"name": "filter_image_type", "image_type": "perspective"}]), "google 不支持处理操作")
    checks.append("版本与批次关联校验及来源专属处理预览")

    tasks = {}
    for provider, imported in revisions.items():
        selected = run("session_inspect", workspaceDir=str(root), revision=imported["revision"])
        assert selected["provider"] == provider and selected["batchId"] == imported["batchId"]
        processed = run("session_process", workspaceDir=str(root), revision=selected["revision"],
                        steps=[{"name": "deduplicate"}])
        chained = run("session_process", workspaceDir=str(root), revision=processed["revision"], steps=[])
        assert chained["provider"] == provider and chained["batchId"] == imported["batchId"]
        result = chained["manifest"]["revisions"][-1]
        assert result["provider"] == provider and result["inputRevision"] == processed["revision"]
        assert Path(imported["files"]["json"]).read_bytes() == raw_bytes[provider]
        prepared = run("session_prepare_download", workspaceDir=str(root), revision=chained["revision"],
                       config={"provider": provider}, mode="local")
        task = prepared["download"]
        assert task["provider"] == provider and task["batchId"] == imported["batchId"]
        records = read_json(chained["files"]["json"])
        if provider == "mapillary":
            assert read_json(task["metadataFile"]) == records
        else:
            assert set(Path(task["inputPath"]).read_text(encoding="utf-8").splitlines()) == {row["id"] for row in records}
        tasks[provider] = task
        other = "mapillary" if provider == "google" else "google"
        rejected(lambda: run("session_prepare_download", workspaceDir=str(root),
                 revision=chained["revision"], config={"provider": other}), "批次来源不一致")
    resumed = run("session_prepare_download", workspaceDir=str(root),
                  revision=revisions["mapillary"]["revision"], downloadId=tasks["google"]["id"])
    assert resumed["download"]["provider"] == "google"
    checks.append("跨来源选择版本、连续处理和下载准备继承输入批次")
    checks.append("下载任务恢复保持自身来源")

    before = (root / "session.json").read_bytes()
    rejected(lambda: run("session_import", workspaceDir=str(root), provider="google",
             inputPaths=[revisions["google"]["files"]["json"], revisions["mapillary"]["files"]["json"]]),
             "session 目录之外")
    mixed = output / "mixed.json"
    write_json(mixed, read_json(revisions["google"]["files"]["json"]) + read_json(revisions["mapillary"]["files"]["json"]))
    rejected(lambda: run("session_import", workspaceDir=str(root), provider="google", inputPaths=[str(mixed)]),
             "批次不能包含其他来源")
    assert (root / "session.json").read_bytes() == before
    checks.append("单个批次拒绝混合来源且不创建无效批次")
    repeated = run("session_import", workspaceDir=str(root), provider="google", inputPaths=[str(inputs["google"])])
    assert repeated["batchId"] != revisions["google"]["batchId"]
    assert repeated["inputRevision"] != revisions["google"]["inputRevision"]
    checks.append("相同来源和内容的再次导入形成独立批次")

    saved_source = read_json(arguments.source_session.resolve())["source"]
    zero = read_json(arguments.zero_result.resolve())
    assert zero["state"] == "completed" and zero["successResults"] == []
    manifest = read_manifest(root)
    batch = create_batch(root, manifest, {"provider": "google", "batchName": "零条记录采集结果"},
                         source_parameters(saved_source))
    batch["source"].update({key: copy.deepcopy(value) for key, value in saved_source.items()
                          if key in ("jobId", "serviceUrl", "startedAt", "snapshot")})
    publish_raw(root, manifest, batch, zero["successResults"], zero["state"])
    inspected = run("session_inspect", workspaceDir=str(root), batchId=batch["id"])
    assert inspected["revision"] and inspected["summary"]["count"] == 0
    assert inspected["source"]["boundsCoordinates"] == batch["source"]["boundsCoordinates"]
    assert inspected["source"]["crawlingDistanceMeters"] == saved_source["crawlingDistanceMeters"]
    assert read_json(inspected["files"]["json"]) == []
    rejected(lambda: run("session_prepare_download", workspaceDir=str(root), revision=inspected["revision"]), "结果为空")
    rejected(lambda: run("session_fetch", workspaceDir=str(root), batchId=batch["id"], provider="mapillary"), "批次来源不一致")
    bounds = list(saved_source["bbox"])
    bounds[0] -= 0.0001
    rejected(lambda: run("session_fetch", workspaceDir=str(root), batchId=batch["id"], provider="google", bbox=bounds),
             "已有批次的采集范围不能修改")
    checks.append("实际零条记录结果保留范围、GSV 参数及元信息版本")

    if arguments.interrupted_session:
        captured_path = arguments.interrupted_session.resolve()
        captured = read_json(captured_path)
        assert captured["status"] in ("failed", "interrupted", "fetching", "cancelled")
        manifest = read_manifest(root)
        batch = create_batch(root, manifest, {"provider": captured["provider"], "batchName": "中断采集记录恢复"},
                             copy.deepcopy(captured["source"]))
        source = batch_source_directory(root, batch)
        shutil.copytree(captured_path.parent / "source", source, dirs_exist_ok=True)
        batch["status"] = captured["status"]
        write_json(root / "session.json", manifest)
        recovered = run("session_inspect", workspaceDir=str(root), batchId=batch["id"])
        assert recovered["batchId"] == batch["id"] and recovered["provider"] == captured["provider"]
        assert recovered["source"] == captured["source"]
        count = len(recovered["manifest"]["batches"])
        again = run("session_inspect", workspaceDir=str(root), batchId=batch["id"])
        assert len(again["manifest"]["batches"]) == count and again["inputRevision"] == recovered["inputRevision"]
        checks.append("实际中断采集缓存恢复到原批次并保持参数")

    result = subprocess.run([sys.executable, str(ROOT / "mapillary-runtime" / "fetch.py")],
                            input=json.dumps({"action": "session_inspect", "workspaceDir": str(root),
                                              "revision": revisions["google"]["revision"]}),
                            capture_output=True, encoding="utf-8", timeout=120, check=True)
    runtime = json.loads(result.stdout.splitlines()[-1])["workspace"]
    assert runtime["provider"] == "google" and runtime["batchId"] == revisions["google"]["batchId"]
    checks.append("真实 runtime 子进程返回所选批次的来源和数据")

    evidence = {"zeroResult": arguments.zero_result, "sourceSession": arguments.source_session}
    if arguments.interrupted_session:
        evidence["interruptedSession"] = arguments.interrupted_session
    report = {"session": str(root), "checks": checks,
              "evidence": {name: {"path": str(path.resolve()), "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
                           for name, path in evidence.items()},
              "inputs": {provider: {"path": str(path), "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                                    "count": revisions[provider]["summary"]["count"]} for provider, path in inputs.items()}}
    write_json(output / "report.json", report)
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
