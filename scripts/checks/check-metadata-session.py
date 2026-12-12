import argparse
import json
import shutil
import sys
import uuid
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path


repository = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(repository / "mapillary-runtime"))

from fetch import FetchManager
from sessions import run_session


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


FIELD_LIMIT = 200
FIELD_MAX_DEPTH = 6
FIELD_JSON_KEYS = {"geometry", "computed_geometry"}


def field_type(value):
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    return "json"


def expected_field_stats(records):
    catalog = {}

    def collect(value, prefix, depth):
        for key, item in value.items():
            path = f"{prefix}.{key}" if prefix else key
            if isinstance(item, dict) and key not in FIELD_JSON_KEYS and depth < FIELD_MAX_DEPTH:
                collect(item, path, depth + 1)
                continue
            entry = catalog.setdefault(path, {"count": 0, "types": Counter()})
            entry["count"] += 1
            entry["types"][field_type(item)] += 1

    for row in records:
        collect(row, "", 0)
    return catalog


def expected_time_range(records):
    values = []
    for row in records:
        value = row.get("captured_at")
        if value is None:
            date = row.get("date") if isinstance(row.get("date"), dict) else None
            year = date.get("year") if date else row.get("year")
            if not year:
                continue
            month = date.get("month") if date else row.get("month")
            day = date.get("day") if date else row.get("day")
            value = round(datetime(year, month or 1, day or 1, tzinfo=timezone.utc).timestamp() * 1000)
        values.append(int(value))
    return {"min": min(values), "max": max(values)} if values else None


def check_fields(workspace):
    records = read_json(workspace["files"]["json"])
    fields = workspace.get("fields")
    assert isinstance(fields, list), "session_inspect 需要返回字段清单"
    assert len(fields) <= FIELD_LIMIT, "字段清单超过数量上限"
    order = [(-item["count"], item["key"]) for item in fields]
    assert order == sorted(order), "字段清单需要按出现次数降序、键名字典序排序"
    expected = expected_field_stats(records)
    total = len(records) or 1
    if len(expected) <= FIELD_LIMIT:
        assert {item["key"] for item in fields} == set(expected), "字段清单 key 集合与记录不一致"
    for item in fields:
        assert isinstance(item["key"], str) and item["key"], "字段 key 需要为非空字符串"
        assert isinstance(item["count"], int) and item["count"] > 0, "字段计数需要为正整数"
        assert item["types"] and all(isinstance(name, str) and name for name in item["types"]), "字段类型清单无效"
        assert all(0 < ratio <= 1 for ratio in item["types"].values()), "字段类型占比需要位于 0 至 1"
        assert isinstance(item["examples"], list) and len(item["examples"]) <= 3, "字段示例最多允许 3 个"
        reference = expected.get(item["key"])
        if reference is not None:
            assert item["count"] == reference["count"], f"字段计数与记录不一致：{item['key']}"
            assert item["types"] == {name: count / total for name, count in reference["types"].items()}, f"字段类型占比与记录不一致：{item['key']}"
    statistics = read_json(workspace["files"]["statistics"])
    assert statistics.get("timeRange") == workspace["summary"]["timeRange"], "statistics.json 的时间范围与摘要不一致"


def check_time_range(workspace):
    records = read_json(workspace["files"]["json"])
    assert workspace["summary"].get("timeRange") == expected_time_range(records), "时间范围与全量记录不一致"


def expected_time_group(row, provider):
    if provider == "mapillary":
        captured = datetime.fromtimestamp(row["captured_at"] / 1000, tz=timezone.utc)
        return f"{captured.year:04d}"
    return f"{(row.get('date') or {}).get('year'):04d}"


def check_parts(workspace, provider, field="time_group"):
    root = Path(workspace["workspaceDir"])
    entry = next(item for item in workspace["manifest"]["revisions"] if item["id"] == workspace["revision"])
    merged = read_json(workspace["files"]["json"])
    assert len(merged) == workspace["summary"]["count"], "合并清单与摘要不一致"
    assert len({row["id"] for row in merged}) == len(merged), "合并清单包含重复影像"
    for row in merged:
        assert row.get(field) == expected_time_group(row, provider), "切分组键与影像时间不一致"
    if not merged:
        assert "parts" not in entry, "空结果不应登记 parts"
        assert not (root / entry["directory"] / "parts").exists(), "空结果不应产生切分目录"
        return None
    parts = entry.get("parts", {})
    assert parts.get("field") == field, "切分结果缺少 parts 清单"
    directory = root / parts["directory"]
    index_path = root / parts["index"]
    assert directory.is_dir() and index_path.is_file(), "parts 路径无效"
    index = read_json(index_path)
    assert index["field"] == field, "parts 索引缺少字段名"
    assert index["recordCount"] == parts["recordCount"] == len(merged), "parts 记录计数不一致"
    assert index["groupCount"] == parts["groupCount"] == len(index["groups"]), "parts 分组计数不一致"
    assert list(index["groups"]) == sorted(index["groups"]), "组顺序需要确定"
    counts = {name: item["count"] for name, item in index["groups"].items()}
    assert counts == dict(Counter(row[field] for row in merged)), "组计数与合并清单不一致"
    seen = set()
    for name, item in index["groups"].items():
        assert isinstance(item["path"], str) and "/" not in item["path"] and "\\" not in item["path"] \
            and item["path"].endswith(".json"), "组路径需要使用相对文件名"
        path = directory / item["path"]
        assert path.parent == directory and path.is_file(), "组文件需要位于 parts 目录"
        group = read_json(path)
        assert len(group) == item["count"], "组文件计数与索引不一致"
        assert all(row.get(field) == name for row in group), "组文件内容与组名不一致"
        identifiers = {row["id"] for row in group}
        assert len(identifiers) == len(group) and seen.isdisjoint(identifiers), "组文件包含重复记录"
        seen.update(identifiers)
    assert seen == {row["id"] for row in merged}, "组文件合集与合并清单不一致"
    return index


def check_session(arguments):
    directory = arguments.output.expanduser().resolve() / ("session-check-" + uuid.uuid4().hex[:8])
    directory.mkdir(parents=True)
    events = []

    def emit(**event):
        events.append(event)

    def run(action, **parameters):
        events.clear()
        run_session(dict(action=action, **parameters), FetchManager, emit)
        return events[-1]["workspace"]

    imported = run("session_import", parentDir=str(directory), provider=arguments.provider,
                   name="Session 检查", inputPaths=[str(path.resolve()) for path in arguments.input])
    session = Path(imported["workspaceDir"])
    check_fields(imported)
    check_time_range(imported)
    original_path = Path(imported["files"]["json"])
    original_content = original_path.read_bytes()
    if arguments.recipe:
        value = json.loads(arguments.recipe.read_text(encoding="utf-8-sig"))
        if isinstance(value, dict) and value.get("provider", arguments.provider) != arguments.provider:
            raise ValueError("处理方案来源与 session 来源不一致")
        steps = value["steps"] if isinstance(value, dict) else value
    else:
        steps = [{"name": "deduplicate"}, {"name": "sample_count", "count": 3, "seed": 42}]
    processed = run("session_process", workspaceDir=str(session), revision="raw", name="保存的处理结果", steps=steps)
    assert original_path.read_bytes() == original_content, "处理操作修改了原始元信息"
    assert processed["manifest"]["revisions"][-1]["inputRevision"] == imported["inputRevision"], "输入版本引用改变"
    for report in processed["report"]:
        assert report["before"] == report["unsupportedCount"] + report["filtered"] + report["after"], "处理数量统计不一致"
    repeated = run("session_process", workspaceDir=str(session), revision="raw", name="重复执行结果", steps=steps)
    assert Path(repeated["files"]["json"]).read_bytes() == Path(processed["files"]["json"]).read_bytes(), "相同输入与参数产生不同结果"
    check_fields(processed)
    check_time_range(processed)

    # 切分处理：处理链以切分操作结尾时写 parts/，合并 images.json 保持全量。
    split = run("session_process", workspaceDir=str(session), revision="raw", name="切分结果", steps=[{"name": "split_by_time"}])
    for report in split["report"]:
        assert report["before"] == report["unsupportedCount"] + report["filtered"] + report["after"], "切分数量统计不一致"
        assert report["filtered"] == 0 and report["after"] == report["before"] - report["unsupportedCount"], "切分操作不应删除有效记录"
    check_fields(split)
    check_time_range(split)
    split_index = check_parts(split, arguments.provider)
    split_directory = next(item for item in split["manifest"]["revisions"] if item["id"] == split["revision"])["directory"]

    renamed = run("session_rename", workspaceDir=str(session), name="已命名的 session")
    session = Path(renamed["workspaceDir"])
    assert renamed["manifest"]["name"] == "已命名的 session"
    renamed_result = run("result_rename", workspaceDir=str(session), revision=processed["revision"], name="已命名的处理结果")
    processed = renamed_result
    assert next(item for item in renamed_result["manifest"]["revisions"] if item["id"] == processed["revision"])["name"] == "已命名的处理结果"
    renamed_split = run("result_rename", workspaceDir=str(session), revision=split["revision"], name="已命名的切分结果")
    split = renamed_split
    split_entry = next(item for item in split["manifest"]["revisions"] if item["id"] == split["revision"])
    assert split_entry["directory"] != split_directory, "切分结果重命名未生效"
    if split_entry.get("parts"):
        assert split_entry["parts"]["directory"].startswith(split_entry["directory"] + "/"), "重命名后 parts 目录引用无效"
        assert split_entry["parts"]["index"].startswith(split_entry["directory"] + "/"), "重命名后 parts 索引引用无效"
    check_parts(split, arguments.provider)
    if processed["summary"]["count"]:
        prepared = run("session_prepare_download", workspaceDir=str(session), revision=processed["revision"], mode="local",
                       name="保存的下载任务", config={"provider": arguments.provider})
        task = prepared["download"]
        selected = json.loads(Path(processed["files"]["json"]).read_text(encoding="utf-8"))
        if arguments.provider == "mapillary":
            saved = json.loads(Path(task["metadataFile"]).read_text(encoding="utf-8"))
            assert saved == selected, "下载元信息与处理结果不一致"
            assert task["inputPath"] == task["metadataFile"], "下载需要使用完整 JSON 输入"
            assert not (Path(task["inputPath"]).parent / "metadata").exists(), "下载任务产生逐张元信息文件"
            assert Path(task["imageDir"]).parent == Path(task["outputDir"]), "图片目录需要位于下载任务目录中"
            input_ids = [row["id"] for row in saved]
        else:
            input_ids = Path(task["inputPath"]).read_text(encoding="utf-8").splitlines()
        assert set(input_ids) == {row["id"] for row in selected}, "下载清单与选择结果不一致"
    moved = directory / "reopened-session"
    assert session.resolve().is_relative_to(directory) and moved.resolve().is_relative_to(directory)
    shutil.copytree(session, moved)
    reopened = run("session_inspect", workspaceDir=str(moved), revision=processed["revision"])
    assert reopened["summary"] == processed["summary"], "重新打开后统计改变"
    check_fields(reopened)
    check_time_range(reopened)
    assert Path(reopened["files"]["json"]).is_file(), "移动 session 后文件引用无效"
    for download in reopened["manifest"]["downloads"]:
        assert Path(download["inputPath"]).is_file() and Path(download["outputDir"]).is_dir(), "移动 session 后下载路径无效"
        if arguments.provider == "mapillary":
            assert Path(download["metadataFile"]).is_relative_to(moved), "移动 session 后元信息路径无效"
    reopened_split = run("session_inspect", workspaceDir=str(moved), revision=split["revision"])
    assert reopened_split["summary"] == split["summary"], "重新打开后切分统计改变"
    check_fields(reopened_split)
    check_time_range(reopened_split)
    reopened_index = check_parts(reopened_split, arguments.provider)
    result = {"provider": arguments.provider, "session": str(moved), "inputCount": imported["summary"]["count"],
              "resultCount": processed["summary"]["count"], "rawRevision": imported["inputRevision"],
              "resultRevision": processed["revision"], "splitRevision": split["revision"],
              "splitGroups": len(reopened_index["groups"]) if reopened_index else 0,
              "reports": processed["report"]}
    (directory / "report.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({key: value for key, value in result.items() if key != "reports"}, ensure_ascii=False))


def main():
    parser = argparse.ArgumentParser(description="使用真实元信息文件验证 session 保存、处理、下载准备与重新打开")
    parser.add_argument("--input", nargs="+", type=Path)
    parser.add_argument("--provider", choices=("google", "mapillary"))
    parser.add_argument("--mapillary-input", nargs="+", type=Path)
    parser.add_argument("--google-input", nargs="+", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--recipe", type=Path)
    arguments = parser.parse_args()
    if arguments.input:
        if not arguments.provider:
            parser.error("--input 需要同时指定 --provider")
        check_session(arguments)
    for provider in ("mapillary", "google"):
        paths = getattr(arguments, provider + "_input")
        if paths:
            check_session(argparse.Namespace(input=paths, provider=provider, output=arguments.output, recipe=arguments.recipe))
    if not arguments.input and not arguments.mapillary_input and not arguments.google_input:
        parser.error("请指定真实元信息输入文件")


if __name__ == "__main__":
    main()
