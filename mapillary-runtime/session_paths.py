from workspace import read_json, write_json


def directory_name(value):
    value = str(value).strip()
    if not value or len(value) > 120 or value.endswith((".", " ")):
        raise ValueError("目录名称需要包含 1 至 120 个字符，末尾不能包含句点或空格")
    if any(ord(character) < 32 or character in '<>:"/\\|?*' for character in value):
        raise ValueError('目录名称不能包含控制字符或 <>:"/\\|?*')
    reserved = {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", *(f"COM{number}" for number in "123456789¹²³"), *(f"LPT{number}" for number in "123456789¹²³")}
    if value.split(".", 1)[0].rstrip().upper() in reserved or value in (".", ".."):
        raise ValueError("目录名称不能使用 Windows 保留名称")
    return value


def named_directory(parent, name, current=None):
    name = directory_name(name)
    target = parent / name
    # 重名后缀与客户端 dedupeTaskName 一致：base → base_1 → base_2
    number = 1
    while target.exists() and (current is None or target.resolve() != current.resolve()):
        suffix = f"_{number}"
        target = parent / (name[:120 - len(suffix)] + suffix)
        number += 1
    if target.resolve().parent != parent.resolve():
        raise ValueError("目录必须位于指定父目录中")
    return target


def require_idle(manifest):
    if manifest["status"] == "fetching" or any(item.get("state", "prepared") not in
            ("prepared", "completed", "completed_with_errors", "cancelled", "failed") for item in manifest["downloads"]):
        raise ValueError("请等待当前 session 的采集和下载任务结束后修改名称")


def replace_paths(value, replacements):
    if isinstance(value, dict):
        return {key: replace_paths(item, replacements) for key, item in value.items()}
    if isinstance(value, list):
        return [replace_paths(item, replacements) for item in value]
    if isinstance(value, str):
        for previous, updated in replacements:
            if value == previous or value.startswith(previous + "/") or value.startswith(previous + "\\"):
                return updated + value[len(previous):]
    return value


def rename_directory(root, manifest, previous, target):
    require_idle(manifest)
    root, previous, target = root.resolve(), previous.resolve(), target.parent.resolve() / target.name
    if str(previous) == str(target):
        return root, manifest
    if not previous.is_relative_to(root) or previous.parent != target.parent or (target.exists() and target.resolve() != previous):
        raise ValueError("重命名目录的位置无效或目标目录已经存在")
    replacements = [(str(previous), str(target)), (previous.as_posix(), target.as_posix())]
    if previous != root:
        replacements.append((previous.relative_to(root).as_posix(), target.relative_to(root).as_posix()))
    updates = []
    names = {"session.json", "task.json", "config.json", "recipe.json", "download_run_summary.json", "dependencies.json", ".panoon-install.json"}
    for path in root.rglob("*.json"):
        if path.parent != root and path.name not in names and not path.name.endswith(".checkpoint.json"):
            continue
        original = read_json(path)
        updated = replace_paths(original, replacements)
        if updated != original:
            destination = target / path.relative_to(previous) if path.is_relative_to(previous) else path
            updates.append((destination, updated))
    previous.rename(target)
    for path, value in updates:
        write_json(path, value)
    return (target if previous == root else root), replace_paths(manifest, replacements)
